package v1

import (
	"database/sql"
	"encoding/json"
	"math"
	"net/http"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	canvasInkMaxBytes  = 64 * 1024
	canvasInkMaxPoints = 2000
	canvasInkMaxStroke = 1000
)

func isStructuralOp(op map[string]any) bool {
	t := strVal(op["type"])
	return t == "insert_block" || t == "update_block" || t == "insert_blocks" || t == "delete_block" || t == "move_block"
}

func opsNeedRevision(ops []map[string]any) bool {
	for _, op := range ops {
		if isStructuralOp(op) {
			return true
		}
		if strVal(op["type"]) != "insert_text" {
			return true
		}
		if _, isNum := asFiniteFloat(op["index"]); isNum {
			return true
		}
	}
	return false
}

func asFiniteFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, !math.IsNaN(n) && !math.IsInf(n, 0)
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	}
	return 0, false
}

func asNonNegInt(v any) (int, bool) {
	f, ok := asFiniteFloat(v)
	if !ok || f < 0 || math.Trunc(f) != f || f > 9007199254740991 {
		return 0, false
	}
	return int(f), true
}

func resolveTextIndex(runs ot.RichText, raw any) (int, error) {
	if s, ok := raw.(string); ok {
		if s == "start" {
			return 0, nil
		}
		if s == "end" {
			return ot.RichTextLength(runs), nil
		}
		return 0, badReq("文字位置参数无效。")
	}
	idx, ok := asNonNegInt(raw)
	if !ok {
		return 0, badReq("文字位置参数无效。")
	}
	return idx, nil
}

func assertTextBoundary(runs ot.RichText, index int) error {
	if index < 0 || index > ot.RichTextLength(runs) {
		return badReq("文字范围超出段落。")
	}
	if !ot.IsValidTextBoundary(runs, index) {
		return badReq("文字范围不能切开 emoji 字符。")
	}
	return nil
}

func storedRunsToOTRichText(runs []core.StoredRun) ot.RichText {
	raw, _ := core.MarshalJSONNoEscape(runs)
	var arr []ot.Record
	_ = json.Unmarshal(raw, &arr)
	return ot.NormalizeRichText(arr)
}

func runsToInsertSteps(runs ot.RichText) []ot.TextStep {
	norm := ot.NormalizeRichText(runs)
	steps := make([]ot.TextStep, 0, len(norm))
	for _, r := range norm {
		if emb, has := r["embed"]; has && emb != nil {
			st := ot.TextStep{"insert": ot.Record{"embed": deepCloneAny(emb)}}
			if marks, ok := r["marks"]; ok && marks != nil {
				st["marks"] = deepCloneAny(marks)
			}
			steps = append(steps, st)
		} else if txt, ok := r["text"].(string); ok && txt != "" {
			st := ot.TextStep{"insert": txt}
			if marks, ok := r["marks"]; ok && marks != nil {
				st["marks"] = deepCloneAny(marks)
			}
			steps = append(steps, st)
		}
	}
	return steps
}

func deepCloneAny(v any) any {
	raw, _ := core.MarshalJSONNoEscape(v)
	var out any
	_ = json.Unmarshal(raw, &out)
	return out
}

func validateCanvasFrame(raw any, partial bool) (map[string]any, error) {
	m, ok := raw.(map[string]any)
	if !ok {
		return nil, badReq("frame 格式无效。")
	}
	if err := checkAllowedKeys(m, map[string]bool{"x": true, "y": true, "w": true, "h": true, "z": true}); err != nil {
		return nil, err
	}
	for _, req := range []string{"x", "y", "w", "h"} {
		v, exists := m[req]
		if !exists {
			if !partial {
				return nil, badReq("frame 必须包含 x、y、w、h。")
			}
			continue
		}
		f, ok := asFiniteFloat(v)
		if !ok {
			return nil, badReq("frame 坐标无效。")
		}
		if (req == "w" || req == "h") && (f < 1 || f > 100000) {
			return nil, badReq("frame 尺寸超出范围。")
		}
	}
	if zv, ok := m["z"]; ok {
		if _, valid := asFiniteFloat(zv); !valid {
			return nil, badReq("frame.z 无效。")
		}
	}
	return m, nil
}

func validateCanvasInk(raw any) (map[string]any, error) {
	m, ok := raw.(map[string]any)
	if !ok {
		return nil, badReq("ink 格式无效。")
	}
	if err := checkAllowedKeys(m, map[string]bool{"strokes": true}); err != nil {
		return nil, err
	}
	arr, ok := m["strokes"].([]any)
	if !ok || len(arr) > canvasInkMaxStroke {
		return nil, badReq("ink.strokes 无效或超出数量上限。")
	}
	rawBytes, _ := core.MarshalJSONNoEscape(m)
	if len(rawBytes) > canvasInkMaxBytes {
		return nil, badReq("手写墨迹单块字节大小超出 64KB 上限。")
	}
	for _, item := range arr {
		sm, ok := item.(map[string]any)
		if !ok {
			return nil, badReq("ink 笔画格式无效。")
		}
		pts, ok := sm["points"].([]any)
		if !ok || len(pts) < 1 || len(pts) > canvasInkMaxPoints {
			return nil, badReq("ink 笔画点集无效。")
		}
		if strVal(sm["id"]) == "" || strVal(sm["color"]) == "" {
			return nil, badReq("ink 笔画缺少 id 或 color。")
		}
		if w, ok := asFiniteFloat(sm["width"]); !ok || w < 0.5 || w > 64 {
			return nil, badReq("ink 笔画宽度无效。")
		}
	}
	return m, nil
}

func validateMarksPatch(raw any) (map[string]any, error) {
	m, ok := raw.(map[string]any)
	if !ok {
		return nil, badReq("marks 必须是对象。")
	}
	allowed := map[string]bool{"bold": true, "italic": true, "underline": true, "strike": true, "code": true, "link": true, "color": true}
	if err := checkAllowedKeys(m, allowed); err != nil {
		return nil, err
	}
	clean := make(map[string]any, len(m))
	for k, v := range m {
		switch k {
		case "bold", "italic", "underline", "strike", "code":
			if v != nil {
				if _, ok := v.(bool); !ok {
					return nil, badReq("marks." + k + " 必须是布尔值或 null。")
				}
			}
			clean[k] = v
		case "link":
			if v != nil {
				ls, ok := v.(string)
				if !ok || len(ls) > 4096 || !core.IsKeptLink(ls) {
					return nil, badReq("链接必须使用 http、https、mailto 或页面引用。")
				}
			}
			clean[k] = v
		case "color":
			if v != nil {
				cs, ok := v.(string)
				if !ok || !core.IsContentColor(cs) {
					return nil, badReq("无效的文字颜色。")
				}
			}
			clean[k] = v
		}
	}
	return clean, nil
}

type parsedPageOpsInput struct {
	reqID         string
	expectedEpoch string
	baseRev       string
	hasBaseRev    bool
	baseSeq       *int64
	ops           []map[string]any
	digest        string
}

func parsePageOpsInput(pageID string, raw map[string]any) (*parsedPageOpsInput, error) {
	if pageID == "" || len(pageID) > 256 {
		return nil, badReq("无效的页面 ID。")
	}
	allowed := map[string]bool{"requestId": true, "generation": true, "epoch": true, "baseRevision": true, "baseSeq": true, "mode": true, "operations": true}
	if err := checkAllowedKeys(raw, allowed); err != nil {
		return nil, err
	}
	reqID := strVal(raw["requestId"])
	if reqID == "" || len(reqID) > 256 {
		return nil, badReq("缺少 requestId。")
	}
	gen, epoch := strVal(raw["generation"]), strVal(raw["epoch"])
	if gen == "" && epoch == "" {
		return nil, badReq("必须提供 epoch 或 generation。")
	}
	if gen != "" && epoch != "" && gen != epoch {
		return nil, badReq("epoch 与 generation 必须一致。")
	}
	expectedEpoch := epoch
	if expectedEpoch == "" {
		expectedEpoch = gen
	}
	if mode, ok := raw["mode"]; ok && strVal(mode) != "apply" {
		return nil, badReq("mode 仅支持 apply。")
	}
	rawOps, ok := raw["operations"].([]any)
	if !ok || len(rawOps) == 0 || len(rawOps) > 100 {
		return nil, badReq("operations 必须包含 1-100 条操作。")
	}
	ops := make([]map[string]any, len(rawOps))
	for i, item := range rawOps {
		m, ok := item.(map[string]any)
		if !ok {
			return nil, badReq("操作条目格式无效。")
		}
		ops[i] = m
	}
	baseRev, hasBaseRev := raw["baseRevision"].(string)
	var baseSeq *int64
	if bsv, has := raw["baseSeq"]; has && bsv != nil {
		n, ok := asNonNegInt(bsv)
		if !ok {
			return nil, badReq("baseSeq 无效。")
		}
		v := int64(n)
		baseSeq = &v
	}
	digestMap := make(map[string]any, len(raw)+1)
	for k, v := range raw {
		digestMap[k] = v
	}
	digestMap["pageId"] = pageID
	digestBytes, _ := store.MarshalCanonicalJSON(digestMap)
	return &parsedPageOpsInput{
		reqID: reqID, expectedEpoch: expectedEpoch,
		baseRev: baseRev, hasBaseRev: hasBaseRev, baseSeq: baseSeq,
		ops: ops, digest: httpx.SHA256BytesHex(digestBytes),
	}, nil
}

func (s *Service) SubmitPageOperations(actor store.Actor, pageID string, raw map[string]any) (int, any, error) {
	in, err := parsePageOpsInput(pageID, raw)
	if err != nil {
		return 0, nil, err
	}
	var status int
	var body any
	reqKey := "agent-ops:" + in.reqID

	err = s.deps.Store.Collab.Transaction(in.reqID, func(b *collab.Batch) error {
		tx, st := b.Tx, s.deps.Store
		found, err := s.LoadPageQ(tx, actor, pageID, false)
		if err != nil {
			return err
		}
		scopeName := externalScope(found.Scope)
		actualScope, err := st.ScopeQ(tx, actor, scopeName, true)
		if err != nil {
			return err
		}
		var cachedDigest, cachedResult string
		qErr := tx.QueryRow("SELECT digest, result FROM requests WHERE user_id=? AND request_id=?", actor.User.ID, reqKey).
			Scan(&cachedDigest, &cachedResult)
		if qErr == nil {
			if cachedDigest != in.digest {
				return httpx.Fail(409, "请求 ID 已用于其他操作。", "conflict")
			}
			var cached struct {
				Status int `json:"status"`
				Body   any `json:"body"`
			}
			if err := json.Unmarshal([]byte(cachedResult), &cached); err != nil {
				return err
			}
			status, body = cached.Status, cached.Body
			return nil
		}
		if qErr != sql.ErrNoRows {
			return qErr
		}
		meta, err := collab.PageCursor(tx, actualScope, pageID)
		if err != nil {
			return err
		}
		if meta.Epoch != in.expectedEpoch {
			return httpx.Fail(409, "页面结构或版本已变化。请重新读取。", "generation_conflict")
		}
		curRev, err := s.PageRevisionQ(tx, actualScope, pageID)
		if err != nil {
			return err
		}
		if in.baseSeq == nil && opsNeedRevision(in.ops) && !in.hasBaseRev {
			return badReq("数值范围与结构操作必须携带页面基础修订。")
		}
		if in.hasBaseRev && in.baseRev != curRev {
			return httpx.Fail(409, "页面已有新修改。请重新读取。", "conflict")
		}
		planned, err := s.translateOperationsQ(tx, actor, actualScope, pageID, in.ops)
		if err != nil {
			return err
		}
		if len(planned) > 0 {
			useSeq := meta.Seq
			if in.baseSeq != nil {
				useSeq = *in.baseSeq
			}
			outcome, err := b.ApplyPageOps(actor.ToCollab(), []collab.PageOpSubmission{{
				Scope: scopeName, PageID: pageID, Epoch: meta.Epoch, BaseSeq: useSeq, Ops: planned,
			}})
			if err != nil {
				return err
			}
			for _, touch := range outcome.Touches {
				evPage, isRow := s.eventPageOfQ(tx, touch.Scope, touch.PageID, nil)
				labels := make([]string, len(touch.Labels))
				for i, l := range touch.Labels {
					if isRow && l == "修改了标题" {
						labels[i] = "修改了行名"
					} else {
						labels[i] = l
					}
				}
				st.RecordPageEventQ(tx, actor, touch.Scope, evPage, labels, touch.Targets)
			}
		}
		dto, err := s.PageDTOQ(tx, actor, pageID)
		if err != nil {
			return err
		}
		recordTokenEventQ(tx, actor.TokenID, "edit", pageID, dto.Title, nil)
		status, body = 200, dto
		cachedJSON, _ := core.MarshalJSONNoEscape(map[string]any{"status": status, "body": body})
		_, err = tx.Exec(
			"INSERT INTO requests(user_id,request_id,digest,result,created_at) VALUES(?,?,?,?,?)",
			actor.User.ID, reqKey, in.digest, string(cachedJSON), httpx.NowISO(),
		)
		return err
	})
	return status, body, err
}

func (s *Service) handleSubmitOperations(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 2<<20)
	if err != nil {
		return err
	}
	status, body, err := s.SubmitPageOperations(actor, r.PathValue("id"), raw)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, status, body)
	return nil
}
