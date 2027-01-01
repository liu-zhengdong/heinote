package v1

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) RunMutation(
	w http.ResponseWriter,
	r *http.Request,
	actor store.Actor,
	requestID string,
	rawInput any,
	authorize func(b *collab.Batch) (any, error),
	execute func(b *collab.Batch, target any) (Reply, error),
	verifyReplay func(b *collab.Batch, cached Reply) error,
) error {
	var reply Reply
	reqKey := "agent-db:" + requestID
	digestBytes, _ := store.MarshalCanonicalJSON(map[string]any{
		"method": r.Method,
		"path":   r.URL.Path,
		"input":  rawInput,
	})
	digest := httpx.SHA256BytesHex(digestBytes)

	err := s.deps.Store.Collab.Transaction(requestID, func(b *collab.Batch) error {
		tx := b.Tx
		target, err := authorize(b)
		if err != nil {
			return err
		}
		var cachedDigest, cachedResult string
		qErr := tx.QueryRow("SELECT digest, result FROM requests WHERE user_id=? AND request_id=?", actor.User.ID, reqKey).
			Scan(&cachedDigest, &cachedResult)
		if qErr == nil {
			if cachedDigest != digest {
				return httpx.Fail(409, "请求 ID 已用于其他操作。", "conflict")
			}
			var cached Reply
			if err := json.Unmarshal([]byte(cachedResult), &cached); err != nil {
				return err
			}
			if verifyReplay != nil {
				if err := verifyReplay(b, cached); err != nil {
					return err
				}
			} else {
				for _, pid := range cached.PageIDs {
					cur, err := s.ActivePageQ(tx, actor, pid, true)
					if err != nil {
						return err
					}
					if cur.Scope != cached.Scope {
						return httpx.Fail(409, "内容位置已变化。请重新读取。", "conflict")
					}
				}
			}
			reply = cached
			return nil
		}
		if qErr != sql.ErrNoRows {
			return qErr
		}
		res, err := execute(b, target)
		if err != nil {
			return err
		}
		resJSON, _ := core.MarshalJSONNoEscape(res)
		if _, err := tx.Exec(
			"INSERT INTO requests(user_id,request_id,digest,result,created_at) VALUES(?,?,?,?,?)",
			actor.User.ID, reqKey, digest, string(resJSON), httpx.NowISO(),
		); err != nil {
			return err
		}
		reply = res
		return nil
	})
	if err != nil {
		return err
	}
	for _, mut := range reply.Mutations {
		s.emitPageMutation(actor, mut.Scope, mut.PageID, mut.Previous, mut.Next)
	}
	httpx.WriteJSON(w, reply.Status, reply.Body)
	return nil
}

// applyWritesTx executes store.Write entries inside an active collab.Batch transaction
func resolveWriteNextRow(w store.Write, current store.Row) (store.Row, error) {
	switch w.Action {
	case "put":
		if w.Value == nil {
			return nil, badReq("缺少记录内容。")
		}
		if current != nil && !store.JSONDeepEqual(current, w.Base) && !store.JSONDeepEqual(current, w.Value) {
			return nil, httpx.Fail(409, "记录已修改。", "conflict")
		}
		next := make(store.Row, len(w.Value))
		for k, v := range w.Value {
			next[k] = v
		}
		return next, nil
	case "patch":
		if current == nil {
			return nil, httpx.Fail(409, "记录已删除。", "conflict")
		}
		return store.Patched(current, w.Patch, w.Base)
	case "delete":
		if current != nil && !store.JSONDeepEqual(current, w.Base) {
			return nil, httpx.Fail(409, "记录已修改，无法删除。", "conflict")
		}
		return nil, nil
	default:
		return nil, badReq("无效的写入操作。")
	}
}

func pageWriteEventLabel(current store.Row, patch store.Row, isRow bool) string {
	if current == nil {
		if isRow {
			return "新增了一行"
		}
		return "创建了页面"
	}
	if isRow {
		if patch != nil && patch["title_content"] != nil {
			return "修改了行名"
		}
		return "修改了行属性"
	}
	if patch != nil && patch["title_content"] != nil {
		return "修改了标题"
	}
	return "修改了页面属性"
}

// with concurrency checks, strict validation, raw mutation notifications, and
// database-row timeline event routing (eventPageOfQ).
func (s *Service) applyWritesTx(b *collab.Batch, actor store.Actor, writes []store.Write) ([]store.Row, error) {
	st, tx := s.deps.Store, b.Tx
	results := make([]store.Row, 0, len(writes))
	type evTouch struct {
		scope, pageID   string
		targets, labels []string
		deleted         bool
	}
	evMap := make(map[string]*evTouch)
	var evOrder []string
	addEvent := func(scope, pageID, target, label string, deleted bool) {
		k := scope + "\x00" + pageID
		et, ok := evMap[k]
		if !ok {
			et = &evTouch{scope: scope, pageID: pageID}
			evMap[k] = et
			evOrder = append(evOrder, k)
		}
		if deleted {
			et.deleted = true
		}
		et.targets = append(et.targets, target)
		et.labels = append(et.labels, label)
	}
	rawPages := make(map[string]struct{ scope, pageID, action string })
	var rawOrder []string
	markRaw := func(scope, pageID, action string) {
		k := scope + "\x00" + pageID
		prev, ok := rawPages[k]
		if !ok {
			rawPages[k] = struct{ scope, pageID, action string }{scope, pageID, action}
			rawOrder = append(rawOrder, k)
			return
		}
		if action == "deleted" {
			prev.action = "deleted"
		} else if prev.action != "created" || action == "updated" {
			prev.action = "updated"
		}
		rawPages[k] = prev
	}

	for _, w := range writes {
		scope, err := st.ScopeQ(tx, actor, w.Scope, true)
		if err != nil {
			return nil, err
		}
		current, err := st.RecordQ(tx, scope, w.Collection, w.ID)
		if err != nil {
			return nil, err
		}
		next, err := resolveWriteNextRow(w, current)
		if err != nil {
			return nil, err
		}
		if next != nil {
			if err := store.ValidateStrictFields(w.Collection, next); err != nil {
				return nil, err
			}
			if err := st.PutQ(tx, scope, w.Collection, w.ID, next); err != nil {
				return nil, err
			}
			if w.Collection == "pages" {
				if current == nil {
					markRaw(scope, w.ID, "created")
				} else if store.RawPageWriteNeedsEpochReset(current, next) {
					markRaw(scope, w.ID, "updated")
				}
				evPage, isRow := s.eventPageOfQ(tx, scope, w.ID, nil)
				addEvent(scope, evPage, w.ID, pageWriteEventLabel(current, w.Patch, isRow), false)
			} else if w.Collection == "blocks" {
				if pid, bid, ok := ot.ParseBlockRecordID(w.ID); ok {
					action := "updated"
					if prev, exists := rawPages[scope+"\x00"+pid]; exists && prev.action == "created" {
						action = "created"
					}
					markRaw(scope, pid, action)
					lbl := "编辑了段落"
					if current == nil {
						lbl = "新增了段落"
					}
					addEvent(scope, pid, bid, lbl, false)
				}
			}
		} else {
			if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection=? AND id=?", scope, w.Collection, w.ID); err != nil {
				return nil, err
			}
			if w.Collection == "pages" && current != nil {
				_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=?", scope, w.ID)
				_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=?", scope, w.ID)
				_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?", scope, w.ID)
				markRaw(scope, w.ID, "deleted")
				evPage, isRow := s.eventPageOfQ(tx, scope, w.ID, current)
				if isRow {
					addEvent(scope, evPage, w.ID, "删除了一行", false)
				} else {
					addEvent(scope, evPage, w.ID, "删除了页面", true)
				}
			} else if w.Collection == "blocks" && current != nil {
				if pid, bid, ok := ot.ParseBlockRecordID(w.ID); ok {
					markRaw(scope, pid, "updated")
					addEvent(scope, pid, bid, "删除了段落", false)
				}
			}
		}
		b.NoteScope(scope)
		results = append(results, next)
	}
	for _, k := range rawOrder {
		if err := b.HandleRawPageMutation(rawPages[k].scope, rawPages[k].pageID, rawPages[k].action); err != nil {
			return nil, err
		}
	}
	for _, k := range evOrder {
		if et := evMap[k]; !et.deleted {
			st.RecordPageEventQ(tx, actor, et.scope, et.pageID, et.labels, et.targets)
		}
	}
	return results, nil
}

// CheckedStoredFileQ mirrors server/agent-files.ts checkedStoredFile.
func (s *Service) CheckedStoredFileQ(q store.Querier, actor store.Actor, scope string, raw any, requireImage bool) (*core.StoredFile, error) {
	norm := core.NormalizeStoredFile(raw)
	if norm == nil {
		return nil, badReq("附件引用无效。")
	}
	// Verify input had no unknown or mismatched fields.
	normJSON, _ := core.MarshalJSONNoEscape(norm)
	rawJSON, _ := core.MarshalJSONNoEscape(raw)
	var a, bVal any
	_ = json.Unmarshal(normJSON, &a)
	_ = json.Unmarshal(rawJSON, &bVal)
	if !store.JSONDeepEqual(a, bVal) {
		return nil, badReq("附件引用无效。")
	}
	if strings.HasPrefix(scope, "user:") {
		if norm.Owner != actor.User.ID || norm.Space != "" {
			return nil, badReq("附件必须属于目标空间。")
		}
	} else if norm.Space != scope {
		return nil, badReq("附件必须属于目标空间。")
	}
	var dbType string
	var dbSize int64
	if err := q.QueryRow("SELECT type, size FROM files WHERE scope=? AND path=?", scope, norm.Path).Scan(&dbType, &dbSize); err != nil {
		return nil, badReq("附件不存在，或附件元数据不匹配。")
	}
	if dbType != norm.Type || int(dbSize) != norm.Size {
		return nil, badReq("附件不存在，或附件元数据不匹配。")
	}
	if norm.Preview != "" {
		var pType string
		if err := q.QueryRow("SELECT type FROM files WHERE scope=? AND path=?", scope, norm.Preview).Scan(&pType); err != nil || !core.IsImageType(pType) {
			return nil, badReq("图片预览不存在。")
		}
	}
	if requireImage && !core.IsImageType(norm.Type) {
		return nil, badReq("附件不是图片。")
	}
	return norm, nil
}

// ValidateStoredBlockTreeQ mirrors server/agent-files.ts validateStoredBlockTree.
func (s *Service) ValidateStoredBlockTreeQ(q store.Querier, actor store.Actor, scope string, rawTree any) (core.BlockTree, error) {
	norm := core.NormalizeBlockTree(rawTree)
	nextByID := make(map[string]*core.Block, len(norm.ByID))
	for bid, blk := range norm.ByID {
		cp := *blk
		if blk.Kind == "file" && blk.File != nil {
			verified, err := s.CheckedStoredFileQ(q, actor, scope, blk.File, false)
			if err != nil {
				return core.BlockTree{}, err
			}
			cp.File = verified
		}
		if len(blk.Content) > 0 {
			content := make(core.InlineContent, len(blk.Content))
			for i, run := range blk.Content {
				r := run.Clone()
				if r.Mention != nil && (r.Mention.Kind == "image" || r.Mention.Kind == "file") {
					verified, err := s.CheckedStoredFileQ(q, actor, scope, r.Mention.File, r.Mention.Kind == "image")
					if err != nil {
						return core.BlockTree{}, err
					}
					r.Mention.File = verified
				}
				content[i] = r
			}
			cp.Content = content
		}
		nextByID[bid] = &cp
	}
	return core.BlockTree{ByID: nextByID}, nil
}

// CloneFileQ zero-copy clones a file index row between scopes inside q.
func CloneFileQ(q store.Querier, fromScope, fromPath, toScope, toPath string) error {
	var fType, hash string
	var size int64
	err := q.QueryRow("SELECT type, size, hash FROM files WHERE scope=? AND path=?", fromScope, fromPath).Scan(&fType, &size, &hash)
	if err == sql.ErrNoRows {
		return nil // missing source blob tolerated on copy, matching server/files.ts clone
	}
	if err != nil {
		return err
	}
	var existingHash string
	err = q.QueryRow("SELECT hash FROM files WHERE scope=? AND path=?", toScope, toPath).Scan(&existingHash)
	if err == nil {
		if existingHash != hash {
			return httpx.Fail(409, "附件路径冲突。", "conflict")
		}
		return nil
	}
	if err != sql.ErrNoRows {
		return err
	}
	_, err = q.Exec(
		"INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)",
		toScope, toPath, fType, size, hash, httpx.NowISO(),
	)
	return err
}

func strVal(v any) string {
	s, _ := v.(string)
	return s
}

func boolPtrVal(b bool) *bool { return &b }

func floatPtrVal(f float64) *float64 { return &f }
