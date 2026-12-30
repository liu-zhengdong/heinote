package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

var supportedProtocolVersions = []string{"2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"}

const defaultProtocolVersion = "2025-06-18"

func (s *Service) registerMCPRoutes(mux *http.ServeMux) {
	mux.HandleFunc("OPTIONS /mcp", func(w http.ResponseWriter, _ *http.Request) {
		setOAuthCORS(w, true)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /mcp", func(w http.ResponseWriter, r *http.Request) {
		setOAuthCORS(w, true)
		if s.AuthenticateMcp(w, r) == nil {
			return
		}
		w.Header().Set("Allow", "POST, DELETE, OPTIONS")
		httpx.WriteJSON(w, http.StatusMethodNotAllowed, map[string]any{
			"error": "请使用 POST /mcp 发送 JSON-RPC 请求。",
			"code":  "method_not_allowed",
		})
	})
	mux.HandleFunc("DELETE /mcp", func(w http.ResponseWriter, r *http.Request) {
		setOAuthCORS(w, true)
		if s.AuthenticateMcp(w, r) == nil {
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /mcp", s.handleMCPPost)
}

func rpcError(id any, code int, message string) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"error":   map[string]any{"code": code, "message": message},
	}
}

func rpcResult(id any, result any) map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"result":  result,
	}
}

func toolTextResult(payload any, isError bool) map[string]any {
	var text string
	if s, ok := payload.(string); ok {
		text = s
	} else {
		b, _ := json.MarshalIndent(payload, "", "  ")
		text = string(b)
	}
	res := map[string]any{
		"content": []map[string]any{{"type": "text", "text": text}},
	}
	if isError {
		res["isError"] = true
	}
	return res
}

func (s *Service) handleMCPPost(w http.ResponseWriter, r *http.Request) {
	setOAuthCORS(w, true)
	who := s.AuthenticateMcp(w, r)
	if who == nil {
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4<<20+1))
	if err != nil || len(raw) > 4<<20 {
		httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Invalid Request"))
		return
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Invalid Request"))
		return
	}
	if trimmed[0] == '[' {
		var batch []any
		if json.Unmarshal(trimmed, &batch) != nil || len(batch) == 0 {
			httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Batch cannot be empty"))
			return
		}
		if len(batch) > 20 {
			httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Batch size exceeds maximum of 20"))
			return
		}
		replies := make([]map[string]any, 0, len(batch))
		for _, item := range batch {
			if reply := s.handleRPCItem(*who, item); reply != nil {
				replies = append(replies, reply)
			}
		}
		if len(replies) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, replies)
		return
	}

	var single any
	if json.Unmarshal(trimmed, &single) != nil {
		httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Invalid Request"))
		return
	}
	if _, ok := single.(map[string]any); !ok {
		httpx.WriteJSON(w, http.StatusBadRequest, rpcError(nil, -32600, "Invalid Request"))
		return
	}
	reply := s.handleRPCItem(*who, single)
	if reply == nil {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, reply)
}

func (s *Service) handleRPCItem(who store.Actor, raw any) map[string]any {
	obj, ok := raw.(map[string]any)
	if !ok {
		return rpcError(nil, -32600, "Invalid Request")
	}
	reqID, hasID := obj["id"]
	if hasID && reqID != nil {
		switch reqID.(type) {
		case string, float64:
		default:
			return rpcError(nil, -32600, "Invalid Request")
		}
	}
	method, _ := obj["method"].(string)
	if strVal(obj["jsonrpc"]) != "2.0" || method == "" {
		return rpcError(reqID, -32600, "Invalid Request")
	}
	if method == "notifications/initialized" || method == "notifications/cancelled" || !hasID {
		return nil
	}
	var params map[string]any
	if p, exists := obj["params"]; exists && p != nil {
		pm, ok := p.(map[string]any)
		if !ok {
			return rpcError(reqID, -32600, "Invalid Request")
		}
		params = pm
	} else {
		params = map[string]any{}
	}

	switch method {
	case "initialize":
		ver := strVal(params["protocolVersion"])
		if !slices.Contains(supportedProtocolVersions, ver) {
			ver = defaultProtocolVersion
		}
		return rpcResult(reqID, map[string]any{
			"protocolVersion": ver,
			"capabilities":    map[string]any{"tools": map[string]any{}},
			"serverInfo":      map[string]any{"name": s.deps.AppName, "version": s.deps.AppVersion},
			"instructions":    "小黑笔记 (HeiNote) 远程 MCP 服务。先用 search 或 list_pages 查找页面，用 read_page 读取正文或数据库结构，再按需创建或编辑。",
		})
	case "ping":
		return rpcResult(reqID, map[string]any{})
	case "tools/list":
		canWrite := who.TokenAccess != "read"
		visible := make([]map[string]any, 0, len(mcpTools))
		for _, tool := range mcpTools {
			if !canWrite && !tool.readOnly {
				continue
			}
			visible = append(visible, map[string]any{
				"name":        tool.name,
				"description": tool.description,
				"inputSchema": tool.inputSchema,
				"annotations": tool.annotations,
			})
		}
		return rpcResult(reqID, map[string]any{"tools": visible})
	case "tools/call":
		return s.handleToolCall(who, reqID, params)
	default:
		return rpcError(reqID, -32601, "Method not found: "+method)
	}
}

func (s *Service) handleToolCall(who store.Actor, reqID any, params map[string]any) map[string]any {
	name := strVal(params["name"])
	tool := findMCPTool(name)
	if tool == nil {
		return rpcError(reqID, -32602, "未知工具: "+name)
	}
	var args map[string]any
	if rawArgs, exists := params["arguments"]; !exists || rawArgs == nil {
		args = map[string]any{}
	} else {
		m, ok := rawArgs.(map[string]any)
		if !ok {
			return rpcError(reqID, -32602, "tools/call 的 arguments 必须是对象。")
		}
		args = m
	}
	if !tool.readOnly && who.TokenAccess == "read" {
		return rpcResult(reqID, toolTextResult("当前连接为只读权限，无法执行写入操作。", true))
	}
	if !tool.readOnly && s.deps.ImportCommitting != nil && s.deps.ImportCommitting() {
		return rpcResult(reqID, toolTextResult("导入提交中，请稍后重试。", true))
	}
	out, err := tool.execute(s, who, args)
	if err != nil {
		var he *httpx.APIError
		if errors.As(err, &he) {
			return rpcResult(reqID, toolTextResult(he.Message, true))
		}
		return rpcResult(reqID, toolTextResult(err.Error(), true))
	}
	return rpcResult(reqID, toolTextResult(out, false))
}

// memResponseWriter captures in-process HTTP dispatch to v1/chatnet without sockets.
type memResponseWriter struct {
	header http.Header
	code   int
	buf    bytes.Buffer
}

func newMemResponseWriter() *memResponseWriter {
	return &memResponseWriter{header: make(http.Header), code: http.StatusOK}
}

func (m *memResponseWriter) Header() http.Header         { return m.header }
func (m *memResponseWriter) WriteHeader(statusCode int)  { m.code = statusCode }
func (m *memResponseWriter) Write(p []byte) (int, error) { return m.buf.Write(p) }

// callInternal dispatches a request directly into the in-process v1 + chatnet ServeMux.
func (s *Service) callInternal(who store.Actor, method, path string, body any) (map[string]any, error) {
	var rBody io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, badReq("请求序列化失败。")
		}
		rBody = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(s.withActor(context.Background(), who), method, "http://internal"+path, rBody)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := newMemResponseWriter()
	s.toolMux.ServeHTTP(rec, req)

	var decoded map[string]any
	if rec.buf.Len() > 0 {
		_ = json.Unmarshal(rec.buf.Bytes(), &decoded)
	}
	if rec.code >= 400 {
		msg := strVal(decoded["error"])
		if msg == "" {
			msg = http.StatusText(rec.code)
		}
		code := strVal(decoded["code"])
		return nil, httpx.Fail(rec.code, msg, code)
	}
	return decoded, nil
}
