package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const defaultURL = "http://localhost:3000"

func envFilePath() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ".config/heinote/env"
	}
	return filepath.Join(home, ".config", "heinote", "env")
}

func configDirPath() string {
	return filepath.Dir(envFilePath())
}

func expandHome(p string) string {
	if p == "" {
		return p
	}
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func die(message string, code int) {
	fmt.Fprintf(os.Stderr, "heinote: %s\n", message)
	os.Exit(code)
}

func loadConfig() map[string]string {
	cfg := map[string]string{}
	envPath := envFilePath()
	if f, err := os.Open(envPath); err == nil {
		defer f.Close()
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "" || strings.HasPrefix(line, "#") || !strings.Contains(line, "=") {
				continue
			}
			parts := strings.SplitN(line, "=", 2)
			k := strings.TrimSpace(parts[0])
			v := strings.TrimSpace(parts[1])
			v = strings.Trim(v, `"'`)
			cfg[k] = v
		}
	} else if !os.IsNotExist(err) {
		die(fmt.Sprintf("无法读取 %s: %v", envPath, err), 2)
	}
	for _, key := range []string{"HEINOTE_URL", "HEINOTE_TOKEN", "HEINOTE_AUTO_UPDATE"} {
		if val := os.Getenv(key); val != "" {
			cfg[key] = val
		}
	}
	return cfg
}

func saveConfig(urlVal, tokenVal *string) {
	envPath := envFilePath()
	cfg := map[string]string{}
	if f, err := os.Open(envPath); err == nil {
		scanner := bufio.NewScanner(f)
		for scanner.Scan() {
			line := scanner.Text()
			if strings.Contains(line, "=") {
				parts := strings.SplitN(line, "=", 2)
				cfg[strings.TrimSpace(parts[0])] = strings.TrimRight(parts[1], "\r\n")
			}
		}
		f.Close()
	}
	if urlVal != nil {
		cfg["HEINOTE_URL"] = strings.TrimRight(*urlVal, "/")
	}
	if tokenVal != nil {
		cfg["HEINOTE_TOKEN"] = *tokenVal
	}
	if err := os.MkdirAll(filepath.Dir(envPath), 0o700); err != nil {
		die(fmt.Sprintf("无法创建配置目录: %v", err), 2)
	}
	keys := make([]string, 0, len(cfg))
	for k := range cfg {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(cfg[k])
		b.WriteByte('\n')
	}
	if err := os.WriteFile(envPath, []byte(b.String()), 0o600); err != nil {
		die(fmt.Sprintf("无法写入 %s: %v", envPath, err), 2)
	}
	_ = os.Chmod(envPath, 0o600)
}

func readValue(val string) string {
	if val == "-" {
		b, err := io.ReadAll(os.Stdin)
		if err != nil {
			die(fmt.Sprintf("读取标准输入失败: %v", err), 2)
		}
		return string(b)
	}
	return val
}

func readJSON(val string) any {
	text := readValue(val)
	if info, err := os.Stat(text); err == nil && !info.IsDir() {
		b, err := os.ReadFile(text)
		if err != nil {
			die(fmt.Sprintf("无法读取 %s: %v", text, err), 2)
		}
		text = string(b)
	}
	var out any
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		die(fmt.Sprintf("JSON 解析失败: %v", err), 2)
	}
	return out
}

func marshalJSONNoEscape(v any, indent bool) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if indent {
		enc.SetIndent("", "  ")
	}
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

func emit(status int, payload any) {
	if payload == nil {
		fmt.Println("null")
	} else {
		b, err := marshalJSONNoEscape(payload, true)
		if err != nil {
			die(fmt.Sprintf("JSON 序列化失败: %v", err), 2)
		}
		fmt.Println(string(b))
	}
	if status >= 400 {
		os.Exit(1)
	}
}

func isDuplicateConflict(payload any) bool {
	m, ok := payload.(map[string]any)
	if !ok {
		return false
	}
	code, _ := m["code"].(string)
	errText := fmt.Sprint(m["error"])
	return code == "conflict" && strings.Contains(errText, "已用于其他操作")
}

func makeRequestID(parts ...any) string {
	b, _ := marshalJSONNoEscape(parts, false)
	sum := sha256.Sum256(b)
	return "heinote-" + hex.EncodeToString(sum[:])[:32]
}

type Client struct {
	URL        string
	Token      string
	AutoUpdate bool
	HTTP       *http.Client
	updateDone bool
}

func newClient(requireToken bool) *Client {
	cfg := loadConfig()
	baseURL := strings.TrimRight(cfg["HEINOTE_URL"], "/")
	if baseURL == "" {
		baseURL = defaultURL
	}
	token := cfg["HEINOTE_TOKEN"]
	if requireToken && token == "" {
		die("缺少 HEINOTE_TOKEN。先用 `heinote auth-request` 申请一条，或在账号 → Agent 令牌创建后 export HEINOTE_TOKEN=notes_... 或写入 "+envFilePath(), 2)
	}
	auto := true
	if raw := strings.ToLower(strings.TrimSpace(cfg["HEINOTE_AUTO_UPDATE"])); raw == "0" || raw == "false" || raw == "off" || raw == "no" {
		auto = false
	}
	return &Client{
		URL:        baseURL,
		Token:      token,
		AutoUpdate: auto,
		HTTP:       &http.Client{Timeout: 60 * time.Second},
	}
}

func (c *Client) observeServerVersion(hdr http.Header) {
	if c.updateDone || !c.AutoUpdate {
		return
	}
	serverVer := strings.TrimSpace(hdr.Get("X-HeiNote-Version"))
	if serverVer == "" {
		return
	}
	c.updateDone = true
	maybeTriggerBackgroundUpdate(c.URL, serverVer)
}

func decodePayload(raw []byte) any {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var out any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		return string(raw)
	}
	return out
}

func (c *Client) request(method, path string, body any) (int, any) {
	var bodyReader io.Reader
	if body != nil {
		b, err := marshalJSONNoEscape(body, false)
		if err != nil {
			die(fmt.Sprintf("请求体序列化失败: %v", err), 2)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, c.URL+path, bodyReader)
	if err != nil {
		die(fmt.Sprintf("构造请求失败: %v", err), 2)
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	res, err := c.HTTP.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", c.URL, err), 2)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	raw, _ := io.ReadAll(res.Body)
	fmt.Fprintf(os.Stderr, "# %s %s -> %d\n", method, path, res.StatusCode)
	return res.StatusCode, decodePayload(raw)
}

func anonRequest(baseURL, method, path string, body any) (int, any, http.Header) {
	var bodyReader io.Reader
	if body != nil {
		b, err := marshalJSONNoEscape(body, false)
		if err != nil {
			die(fmt.Sprintf("请求体序列化失败: %v", err), 2)
		}
		bodyReader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, strings.TrimRight(baseURL, "/")+path, bodyReader)
	if err != nil {
		die(fmt.Sprintf("构造请求失败: %v", err), 2)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := &http.Client{Timeout: 30 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", baseURL, err), 2)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	fmt.Fprintf(os.Stderr, "# %s %s -> %d\n", method, path, res.StatusCode)
	return res.StatusCode, decodePayload(raw), res.Header
}

func mutate(c *Client, method, path string, body map[string]any, seed any, reqIDArg string, force bool) {
	if _, exists := body["requestId"]; !exists {
		if reqIDArg != "" {
			body["requestId"] = reqIDArg
		} else {
			body["requestId"] = makeRequestID(method, path, seed)
		}
	}
	if force {
		body["requestId"] = makeRequestID(method, path, seed, "force")
	}
	status, payload := c.request(method, path, body)
	if status == 409 && isDuplicateConflict(payload) {
		fmt.Fprintf(os.Stderr, "# %s %s -> 409（相同命令已应用，未重复写入）\n", method, path)
		out := map[string]any{
			"deduplicated": true,
			"requestId":    body["requestId"],
			"hint":         "上次同命令已成功；如需再次应用请加 --force 或 --request-id",
		}
		b, _ := marshalJSONNoEscape(out, false)
		fmt.Println(string(b))
		os.Exit(0)
	}
	emit(status, payload)
}

func pageState(c *Client, pageID string) map[string]any {
	status, payload := c.request("GET", "/api/v1/pages/"+pageID, nil)
	m, ok := payload.(map[string]any)
	if status != 200 || !ok {
		emit(status, payload)
	}
	return m
}

func scopeOfPage(c *Client, pageID string) string {
	raw, _ := pageState(c, pageID)["scope"].(string)
	if raw == "" || strings.HasPrefix(raw, "user:") {
		return "personal"
	}
	return raw
}

func dbState(c *Client, dbID string) map[string]any {
	status, payload := c.request("GET", "/api/v1/databases/"+dbID, nil)
	m, ok := payload.(map[string]any)
	if status != 200 || !ok {
		emit(status, payload)
	}
	return m
}

func opsBody(c *Client, pageID string, operations any, reqIDArg string, force bool) {
	page := pageState(c, pageID)
	collab, _ := page["collaboration"].(map[string]any)
	gen, _ := collab["generation"].(string)
	if gen == "" {
		die("页面响应缺少 collaboration.generation，无法提交结构化修改。", 2)
	}
	body := map[string]any{
		"generation":   gen,
		"baseRevision": page["revision"],
		"operations":   operations,
	}
	mutate(c, "POST", "/api/v1/pages/"+pageID+"/operations", body, []any{"ops", pageID, operations}, reqIDArg, force)
}
