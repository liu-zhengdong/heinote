package collab

import (
	"encoding/json"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

func validID(s string, limit int) bool { return s != "" && ot.UTF16Len(s) <= limit }

func (sub PageOpSubmission) validate() error {
	if !validID(sub.Scope, 256) || !validID(sub.PageID, 256) || !validID(sub.Epoch, 100) ||
		sub.BaseSeq < 0 || sub.BaseSeq > 9007199254740991 || len(sub.Ops) == 0 || len(sub.Ops) > 2000 {
		return httpx.Fail(400, "协作提交格式不正确。", "bad_request")
	}
	for _, op := range sub.Ops {
		if err := ot.ValidatePageOp(op); err != nil {
			return httpx.Fail(400, err.Error(), "bad_request")
		}
		if err := checkField(sub.PageID, op); err != nil {
			return err
		}
	}
	return nil
}

func checkField(id string, op ot.PageOp) error {
	if op["type"] == "text" {
		field, _ := op["field"].(string)
		if f := ot.ParseFieldKey(field); f == nil || f.PageID != id {
			return httpx.Fail(400, "文字字段不属于目标页面。", "bad_request")
		}
	}
	return nil
}

// ApplyPageOps implements the HTTP contract. The browser owns its pending
// journal and must receive 409 to refresh its snapshot before retrying.
func (b *Batch) ApplyPageOps(a Actor, subs []PageOpSubmission) (AppliedPageOpsOutcome, error) {
	return b.apply(a, subs, false)
}

// ReplayPageOps is for an explicit journal replay. Only all-text submissions
// with complete baselines may cross an epoch reset or a pruned log.
func (b *Batch) ReplayPageOps(a Actor, subs []PageOpSubmission) (AppliedPageOpsOutcome, error) {
	return b.apply(a, subs, true)
}

func (b *Batch) apply(a Actor, subs []PageOpSubmission, replay bool) (AppliedPageOpsOutcome, error) {
	out := AppliedPageOpsOutcome{Results: []PageOpCommitResult{}, TouchedScopes: map[string]bool{}}
	for _, sub := range subs {
		if err := sub.validate(); err != nil {
			return AppliedPageOpsOutcome{}, err
		}
		p, page, err := accessiblePage(b.Tx, a, sub.Scope, sub.PageID, true)
		if err != nil {
			return AppliedPageOpsOutcome{}, err
		}
		meta, err := PageCursor(b.Tx, p.scope, sub.PageID)
		if err != nil {
			return AppliedPageOpsOutcome{}, err
		}
		stale := staleCursor(sub, meta)
		if stale != nil && (!replay || stale.Code == "seq_conflict") {
			return AppliedPageOpsOutcome{}, stale
		}
		blocks, err := loadBlocks(b.Tx, p.scope, sub.PageID)
		if err != nil {
			return AppliedPageOpsOutcome{}, err
		}
		before := ot.Records{Page: page, Blocks: blocks}
		state := ot.PageStateFromRecords(sub.PageID, page, blocks)
		ops := sub.Ops
		orphaned := []ot.OrphanedText{}
		if stale != nil {
			var ok bool
			ops, orphaned, ok = rebaseFallback(state, sub)
			if !ok {
				return AppliedPageOpsOutcome{}, stale
			}
		} else if sub.BaseSeq < meta.Seq {
			log, err := readLog(b.Tx, p.scope, sub.PageID, sub.BaseSeq, meta)
			if err != nil {
				return AppliedPageOpsOutcome{}, err
			}
			if log == nil {
				return AppliedPageOpsOutcome{}, prunedError()
			}
			var history []ot.PageOp
			for _, item := range log {
				history = append(history, item.Ops...)
			}
			ops = ot.TransformPageOps(ops, history)
		}
		applied, drafts, err := materialize(state, ops)
		if err != nil {
			return AppliedPageOpsOutcome{}, err
		}
		result := PageOpCommitResult{Scope: sub.Scope, PageID: sub.PageID, Epoch: meta.Epoch, Seq: meta.Seq,
			Ops: applied, Orphaned: append(orphaned, drafts...)}
		if len(applied) == 0 {
			result.Revision = b.store.revision(before)
		} else {
			now := httpx.NowISO()
			after := ot.RecordsFromPageState(state)
			touch, err := b.persist(p, sub.PageID, a.Author, now, before, after)
			if err != nil {
				return AppliedPageOpsOutcome{}, err
			}
			result.Seq++
			result.Revision = b.store.revision(after)
			if err = b.appendLog(p.scope, a.UserID, now, result); err != nil {
				return AppliedPageOpsOutcome{}, err
			}
			out.TouchedScopes[p.scope] = true
			if len(touch.Targets) > 0 {
				out.Touches = append(out.Touches, touch)
			}
		}
		out.Results = append(out.Results, result)
	}
	return out, nil
}

func staleCursor(sub PageOpSubmission, m PageMeta) *httpx.APIError {
	switch {
	case sub.Epoch != m.Epoch:
		return httpx.Fail(409, "页面版本或位置已重置。", "epoch_conflict")
	case sub.BaseSeq < m.PrunedBefore:
		return prunedError()
	case sub.BaseSeq > m.Seq:
		return httpx.Fail(409, "提交序号超前于服务端。", "seq_conflict")
	}
	return nil
}

func prunedError() *httpx.APIError {
	return httpx.Fail(409, "协作日志已超出同步窗口，请重新拉取最新页面。", "seq_pruned")
}

// Derive both deltas from the same base. The live edit wins insert ordering.
// Follow submission order, not Go map iteration, and merge each field once.
func rebaseFallback(state *ot.PageState, sub PageOpSubmission) ([]ot.PageOp, []ot.OrphanedText, bool) {
	seen := map[string]bool{}
	ops := []ot.PageOp{}
	drafts := []ot.OrphanedText{}
	for _, op := range sub.Ops {
		key, _ := op["field"].(string)
		intent, ok := sub.FallbackFields[key]
		if op["type"] != "text" || !ok || intent.Base == nil || intent.Next == nil {
			return nil, nil, false
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		live := ot.ReadField(state, key)
		if live == nil {
			drafts = append(drafts, ot.OrphanedText{Field: key, Content: intent.Next})
			continue
		}
		remote := ot.DiffRichText(intent.Base, live)
		local := ot.DiffRichText(intent.Base, intent.Next)
		_, steps := ot.TransformTextPair(remote, local)
		if len(steps) > 0 {
			ops = append(ops, ot.PageOp{"type": "text", "field": key, "ops": steps})
		}
	}
	return ops, drafts, len(seen) == len(sub.FallbackFields)
}

func materialize(state *ot.PageState, ops []ot.PageOp) ([]ot.PageOp, []ot.OrphanedText, error) {
	applied := []ot.PageOp{}
	var drafts []ot.OrphanedText
	for _, op := range ops {
		if op["type"] == "text" {
			if err := checkField(state.PageID, op); err != nil {
				return nil, nil, err
			}
			if runs := ot.ReadField(state, op["field"].(string)); runs != nil {
				if err := ot.ValidateTextOps(runs, ot.Steps(op["ops"])); err != nil {
					return nil, nil, httpx.Fail(400, err.Error(), "bad_request")
				}
			}
		}
		change := ot.ApplyPageOp(state, op, ot.Materialize)
		if change.Applied != nil {
			applied = append(applied, change.Applied)
		}
		drafts = append(drafts, change.Orphaned...)
	}
	return applied, drafts, nil
}

func (b *Batch) appendLog(scope, actorID, now string, r PageOpCommitResult) error {
	data, err := json.Marshal(r.Ops)
	if err != nil {
		return err
	}
	_, err = b.Tx.Exec(`INSERT INTO collaboration_pages(scope,page_id,epoch,seq,pruned_before) VALUES(?,?,?,?,0)
  ON CONFLICT(scope,page_id) DO UPDATE SET epoch=excluded.epoch,seq=excluded.seq`, scope, r.PageID, r.Epoch, r.Seq)
	if err != nil {
		return err
	}
	_, err = b.Tx.Exec(`INSERT INTO collaboration_ops(scope,page_id,seq,epoch,request_id,actor_id,ops,created_at)
 VALUES(?,?,?,?,NULLIF(?,''),?,?,?)`, scope, r.PageID, r.Seq, r.Epoch, b.pending.RequestID, actorID, string(data), now)
	if err != nil {
		return err
	}
	b.recordEvent(DocumentEvent{Type: "op", Scope: scope, PageID: r.PageID, Epoch: r.Epoch, Generation: r.Epoch, Seq: r.Seq, Revision: r.Revision, Ops: r.Ops})
	return nil
}

// AppendServerOps turns a server-generated edit into an incremental event.
// The caller consumes the same touches as for ordinary batch submissions.
func (b *Batch) AppendServerOps(a Actor, name, id string, ops []ot.PageOp) (AppliedPageOpsOutcome, error) {
	p, err := authorize(b.Tx, a, name, true)
	if err != nil {
		return AppliedPageOpsOutcome{}, err
	}
	m, err := PageCursor(b.Tx, p.scope, id)
	if err != nil {
		return AppliedPageOpsOutcome{}, err
	}
	return b.ApplyPageOps(a, []PageOpSubmission{{Scope: name, PageID: id, Epoch: m.Epoch, BaseSeq: m.Seq, Ops: ops}})
}
