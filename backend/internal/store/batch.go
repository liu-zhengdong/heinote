package store

import (
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type rawPageEntry struct {
	scope, pageID, action string
}

type pageEventTouch struct {
	scope   string
	pageID  string
	targets []string
	labels  []string
	deleted bool
}

type batchState struct {
	touches             map[string]*planeTouch
	rawPages            map[string]*rawPageEntry
	rawPageOrder        []string
	eventTouches        map[string]*pageEventTouch
	eventOrder          []string
	touchedVersionPages map[string]map[string]bool
	touchedPinnedPages  map[string]map[string]bool
}

func newBatchState() *batchState {
	return &batchState{
		touches:             make(map[string]*planeTouch),
		rawPages:            make(map[string]*rawPageEntry),
		eventTouches:        make(map[string]*pageEventTouch),
		touchedVersionPages: make(map[string]map[string]bool),
		touchedPinnedPages:  make(map[string]map[string]bool),
	}
}

func (st *batchState) touch(scope string) *planeTouch {
	t, ok := st.touches[scope]
	if !ok {
		t = &planeTouch{
			putPages:     make(map[string]bool),
			deletedPages: make(map[string]bool),
			putBlocks:    make(map[string]Row),
			putVersions:  make(map[string]Row),
		}
		st.touches[scope] = t
	}
	return t
}

// RawPageWriteNeedsEpochReset reports whether a raw update to a `pages` record
// changes collaboration-governed fields (`title_content`, `kind`,
// `share_space_id`, `purging`). Pure page-level metadata writes (`full_width`,
// `icon`, `cover`, `font`, `sidebar_order`, `pinned`, `shelved`, `archived`,
// `properties`, `database`, `updated_at`, etc.) do not touch block trees or
// `title_content` and must not rotate epoch or break concurrent `pageOps`.
func RawPageWriteNeedsEpochReset(current, next Row) bool {
	if current == nil || next == nil {
		return true
	}
	for _, field := range []string{"title_content", "kind", "share_space_id", "purging"} {
		if !JSONDeepEqual(current[field], next[field]) {
			return true
		}
	}
	return false
}

func (st *batchState) markRawPage(scope, pageID, action string) {
	if pageID == "" {
		return
	}
	k := scope + "\x00" + pageID
	prev, ok := st.rawPages[k]
	if !ok {
		st.rawPages[k] = &rawPageEntry{scope: scope, pageID: pageID, action: action}
		st.rawPageOrder = append(st.rawPageOrder, k)
		return
	}
	if action == "deleted" {
		prev.action = "deleted"
		return
	}
	if prev.action != "created" || action == "updated" {
		prev.action = "updated"
	}
}

func (st *batchState) addEventTouch(scope, pageID, target, label string, deleted bool) {
	k := scope + "\x00" + pageID
	et, ok := st.eventTouches[k]
	if !ok {
		et = &pageEventTouch{scope: scope, pageID: pageID}
		st.eventTouches[k] = et
		st.eventOrder = append(st.eventOrder, k)
	}
	if deleted {
		et.deleted = true
	}
	et.targets = append(et.targets, target)
	et.labels = append(et.labels, label)
}

func (s *Store) ApplyBatch(actor Actor, writes []Write, requestID string, pageOps ...collab.PageOpSubmission) (*BatchResult, error) {
	if (len(writes) == 0 && len(pageOps) == 0) || len(writes) > 10000 || len(pageOps) > 1000 {
		return nil, httpx.Fail(400, "写入数量无效。")
	}

	var out BatchResult
	err := s.Collab.Transaction(requestID, func(b *collab.Batch) error {
		return s.applyBatchTx(b, actor, writes, requestID, pageOps, &out)
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *Store) applyBatchTx(
	b *collab.Batch,
	actor Actor,
	writes []Write,
	requestID string,
	pageOps []collab.PageOpSubmission,
	out *BatchResult,
) error {
	tx := b.Tx
	digest, hit, err := s.lookupCachedBatchQ(tx, actor, writes, requestID, pageOps, out)
	if err != nil || hit {
		return err
	}

	if err := s.preValidateBatchQ(tx, actor, writes, pageOps); err != nil {
		return err
	}

	opOutcome, err := b.ApplyPageOps(actor.ToCollab(), pageOps)
	if err != nil {
		return err
	}

	state := newBatchState()
	for _, item := range opOutcome.Touches {
		for _, tgt := range item.Targets {
			for _, lbl := range item.Labels {
				state.addEventTouch(item.Scope, item.PageID, tgt, lbl, false)
			}
		}
	}

	results := make([]Row, 0, len(writes))
	for _, w := range writes {
		next, err := s.applyBatchWriteTx(b, actor, w, state)
		if err != nil {
			return err
		}
		results = append(results, next)
	}

	// Notify collaboration layer of non-OT raw page/block writes.
	for _, k := range state.rawPageOrder {
		entry := state.rawPages[k]
		if err := b.HandleRawPageMutation(entry.scope, entry.pageID, entry.action); err != nil {
			return err
		}
	}

	// Validate plane invariants per touched scope.
	for scope, pt := range state.touches {
		if err := s.validatePlaneQ(tx, &actor, scope, pt); err != nil {
			return err
		}
	}

	// Check pinned version limits and prune unpinned history.
	if err := checkPinnedVersionLimitsQ(tx, state.touchedPinnedPages); err != nil {
		return err
	}
	for scope, pageSet := range state.touchedVersionPages {
		for pageID := range pageSet {
			s.pruneHistoryPageQ(tx, scope, pageID)
		}
	}

	// Record timeline events.
	for _, k := range state.eventOrder {
		et := state.eventTouches[k]
		if et.deleted {
			continue
		}
		s.recordPageEventQ(tx, actor, et.scope, et.pageID, et.labels, et.targets)
		s.pruneEventsQ(tx, et.scope, et.pageID)
	}

	*out = BatchResult{Writes: results, PageResults: opOutcome.Results}
	if requestID != "" {
		resJSON, _ := MarshalCanonicalJSON(*out)
		_, err := tx.Exec("INSERT INTO requests(user_id,request_id,digest,result,created_at) VALUES(?,?,?,?,?)",
			actor.User.ID, requestID, digest, string(resJSON), httpx.NowISO())
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) lookupCachedBatchQ(
	tx *sql.Tx,
	actor Actor,
	writes []Write,
	requestID string,
	pageOps []collab.PageOpSubmission,
	out *BatchResult,
) (digest string, hit bool, err error) {
	if requestID == "" {
		return "", false, nil
	}
	opsForDigest := pageOps
	if opsForDigest == nil {
		opsForDigest = []collab.PageOpSubmission{}
	}
	writesForDigest := writes
	if writesForDigest == nil {
		writesForDigest = []Write{}
	}
	rawReq, _ := MarshalCanonicalJSON(map[string]any{"requested": writesForDigest, "pageOps": opsForDigest})
	digest = httpx.SHA256BytesHex(rawReq)

	var cachedDigest, cachedResult string
	if err := tx.QueryRow("SELECT digest, result FROM requests WHERE user_id=? AND request_id=?", actor.User.ID, requestID).
		Scan(&cachedDigest, &cachedResult); err != nil {
		return digest, false, nil
	}
	for _, w := range writes {
		if _, err := s.ScopeQ(tx, actor, w.Scope, true); err != nil {
			return digest, false, err
		}
	}
	for _, sub := range pageOps {
		if _, err := s.ScopeQ(tx, actor, sub.Scope, true); err != nil {
			return digest, false, err
		}
	}
	if cachedDigest != digest {
		return digest, false, httpx.Fail(409, "请求 ID 已用于其他内容。", "request_id_conflict")
	}
	var arr []Row
	if json.Unmarshal([]byte(cachedResult), &arr) == nil {
		*out = BatchResult{Writes: arr, PageResults: []collab.PageOpCommitResult{}}
		return digest, true, nil
	}
	if err := json.Unmarshal([]byte(cachedResult), out); err != nil {
		return digest, false, err
	}
	if out.PageResults == nil {
		out.PageResults = []collab.PageOpCommitResult{}
	}
	return digest, true, nil
}

func (s *Store) preValidateBatchQ(tx *sql.Tx, actor Actor, writes []Write, pageOps []collab.PageOpSubmission) error {
	for _, w := range writes {
		if w.Scope == "" || len(w.Scope) > 256 || w.ID == "" || len(w.ID) > 512 || !isValidWriteCollection(w.Collection) {
			return httpx.Fail(400, "输入格式无效。", "bad_request")
		}
		scope, err := s.ScopeQ(tx, actor, w.Scope, true)
		if err != nil {
			return err
		}
		pageID := writeTargetPageID(w)
		if pageID != "" {
			if err := s.assertPageLocationQ(tx, scope, pageID, &actor); err != nil {
				return err
			}
		}
		if w.Collection == "pages" {
			if err := s.preValidatePageWriteQ(tx, actor, scope, w); err != nil {
				return err
			}
		} else if pageID != "" && s.hasPendingPurgeQ(tx, scope) && (w.Collection == "blocks" || w.Collection == "versions") {
			if _, p := s.pageTrashStateQ(tx, scope, pageID); p {
				return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
			}
		}
	}

	for _, sub := range pageOps {
		scope, err := s.ScopeQ(tx, actor, sub.Scope, true)
		if err != nil {
			return err
		}
		if err := s.assertPageLocationQ(tx, scope, sub.PageID, &actor); err != nil {
			return err
		}
		if s.hasPendingPurgeQ(tx, scope) {
			if _, p := s.pageTrashStateQ(tx, scope, sub.PageID); p {
				return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
			}
		}
	}
	return nil
}

func writeTargetPageID(w Write) string {
	switch w.Collection {
	case "pages":
		return w.ID
	case "blocks":
		if pid, _, ok := ParseBlockRecordID(w.ID); ok {
			return pid
		}
	case "versions":
		if pid, _, _, ok := ParseHistoryID(w.ID); ok {
			return pid
		}
	}
	return ""
}

func (s *Store) preValidatePageWriteQ(tx *sql.Tx, actor Actor, scope string, w Write) error {
	if w.Action == "patch" && w.Patch != nil {
		if _, has := w.Patch["purging"]; has {
			return httpx.Fail(403, "不能直接修改删除状态。", "forbidden")
		}
	}
	if w.Action == "put" && w.Value != nil {
		if pv, has := w.Value["purging"]; has {
			existing, _ := s.recordQ(tx, scope, "pages", w.ID)
			exPurging, _ := existing["purging"].(bool)
			nvPurging, _ := pv.(bool)
			if nvPurging != exPurging {
				return httpx.Fail(403, "不能直接修改删除状态。", "forbidden")
			}
		}
	}
	if !strings.HasPrefix(scope, "user:") && s.KnowledgeBaseQ(tx, scope) == nil && (w.Action == "patch" || w.Action == "put") {
		existing, _ := s.recordQ(tx, scope, "pages", w.ID)
		if existing != nil && existing["share_space_id"] == scope {
			nextArch, _ := existing["archived"].(bool)
			nextShelved, _ := existing["shelved"].(bool)
			curParent, _ := existing["parent_id"].(string)
			nextParent := curParent
			if w.Action == "put" && w.Value != nil {
				nextArch, _ = w.Value["archived"].(bool)
				nextShelved, _ = w.Value["shelved"].(bool)
				nextParent, _ = w.Value["parent_id"].(string)
			} else if w.Action == "patch" && w.Patch != nil {
				if v, ok := w.Patch["archived"]; ok {
					nextArch, _ = v.(bool)
				}
				if v, ok := w.Patch["shelved"]; ok {
					nextShelved, _ = v.(bool)
				}
				if v, ok := w.Patch["parent_id"]; ok {
					nextParent, _ = v.(string)
				}
			}
			curArch, _ := existing["archived"].(bool)
			curShelved, _ := existing["shelved"].(bool)
			if nextArch != curArch || nextShelved != curShelved || nextParent != curParent {
				if role, _ := s.RoleQ(tx, actor, scope); role != "owner" {
					return httpx.Fail(403, "只有所有者可以移入、归档或恢复共享根页面。", "owner_required")
				}
			}
		}
	}
	if s.hasPendingPurgeQ(tx, scope) {
		if _, p := s.pageTrashStateQ(tx, scope, w.ID); p {
			return httpx.Fail(409, "页面正在删除中，无法修改。", "purging")
		}
	}
	return nil
}

func (s *Store) applyBatchWriteTx(b *collab.Batch, actor Actor, w Write, state *batchState) (Row, error) {
	tx := b.Tx
	scope, err := s.ScopeQ(tx, actor, w.Scope, true)
	if err != nil {
		return nil, err
	}
	if scope != "user:"+actor.User.ID && w.Collection == "workspace_settings" {
		return nil, httpx.Fail(403, "设置仅属于个人。")
	}
	current, err := s.recordQ(tx, scope, w.Collection, w.ID)
	if err != nil {
		return nil, err
	}
	if kb := s.KnowledgeBaseQ(tx, scope); kb != nil && w.Collection == "pages" && w.Action == "delete" {
		if w.ID == kb.HomePageID {
			return nil, httpx.Fail(403, "知识库首页不能删除。", "knowledge_base_home")
		}
		role, _ := s.RoleQ(tx, actor, scope)
		if role != "owner" && role != "admin" {
			return nil, httpx.Fail(403, "永久删除需要知识库管理权限。", "forbidden")
		}
	}

	next, err := s.computeNextWriteRowQ(tx, actor, scope, w, current)
	if err != nil {
		return nil, err
	}

	pt := state.touch(scope)
	if next != nil {
		if err := s.commitUpsertWriteTx(tx, actor, scope, w, current, next, pt, state); err != nil {
			return nil, err
		}
	} else {
		if err := s.commitDeleteWriteTx(b, actor, scope, w, current, pt, state); err != nil {
			return nil, err
		}
	}
	b.NoteScope(scope)
	s.trackWriteEventQ(tx, scope, w, current, next, state)
	return next, nil
}

func (s *Store) computeNextWriteRowQ(tx *sql.Tx, actor Actor, scope string, w Write, current Row) (Row, error) {
	switch w.Action {
	case "put":
		if w.Value == nil {
			return nil, httpx.Fail(400, "缺少记录内容。")
		}
		if current != nil && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Base)) && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Value)) {
			return nil, httpx.Fail(409, "记录已修改。", "conflict")
		}
		next := make(Row, len(w.Value))
		for k, v := range w.Value {
			next[k] = v
		}
		if w.Collection == "blocks" && current != nil {
			if _, has := next["edited_by"]; !has {
				if v, ok := current["edited_at"]; ok {
					next["edited_at"] = v
				}
				if v, ok := current["edited_by"]; ok {
					next["edited_by"] = v
				}
			}
		}
		return next, nil
	case "patch":
		if current == nil {
			return nil, httpx.Fail(409, "记录已删除。", "conflict")
		}
		if w.Patch == nil || w.Base == nil {
			return nil, httpx.Fail(400, "修改必须携带原记录。")
		}
		return Patched(current, w.Patch, w.Base)
	case "delete":
		if w.Collection == "versions" && current != nil {
			if err := s.assertCanModifyVersionRecordQ(tx, actor, scope, current); err != nil {
				return nil, err
			}
		}
		if current != nil && !JSONDeepEqual(comparableRow(w.Collection, current), comparableRow(w.Collection, w.Base)) {
			return nil, httpx.Fail(409, "记录已修改，无法删除。", "conflict")
		}
		return nil, nil
	default:
		return nil, httpx.Fail(400, "无效的写入操作。", "bad_request")
	}
}

func (s *Store) commitUpsertWriteTx(
	tx *sql.Tx,
	actor Actor,
	scope string,
	w Write,
	current, next Row,
	pt *planeTouch,
	state *batchState,
) error {
	if err := validateStrictFields(w.Collection, next); err != nil {
		return err
	}
	if w.Collection == "versions" && current != nil {
		if err := s.assertCanModifyVersionRecordQ(tx, actor, scope, current); err != nil {
			return err
		}
	}
	switch w.Collection {
	case "pages":
		kind, _ := next["kind"].(string)
		if kind == "memo" && !strings.HasPrefix(scope, "user:") {
			return httpx.Fail(400, "闪念仅支持个人空间。", "bad_request")
		}
		if kind == "todo" && !strings.HasPrefix(scope, "user:") {
			return httpx.Fail(400, "待办仅支持个人空间。", "bad_request")
		}
		if next["id"] != w.ID {
			return httpx.Fail(400, "页面 ID 不一致。")
		}
		if ssid, ok := next["share_space_id"].(string); ok && ssid != "" {
			if strings.HasPrefix(scope, "user:") && s.KnowledgeBaseQ(tx, ssid) != nil {
				return httpx.Fail(403, "团队知识库不使用个人分享指针。", "knowledge_base_boundary")
			}
			curSSID, _ := current["share_space_id"].(string)
			if current == nil || curSSID != ssid {
				if role, err := s.RoleQ(tx, actor, ssid); err != nil {
					return err
				} else if role != "owner" {
					return httpx.Fail(403, "只有所有者可设置分享位置。", "owner_required")
				}
			}
			if scope != "user:"+actor.User.ID && ssid != scope {
				return httpx.Fail(400, "分享空间不一致。")
			}
		}
		if current == nil {
			state.markRawPage(scope, w.ID, "created")
		} else if RawPageWriteNeedsEpochReset(current, next) {
			state.markRawPage(scope, w.ID, "updated")
		}
		pt.putPages[w.ID] = true
		delete(pt.deletedPages, w.ID)
	case "blocks":
		pid, _ := next["page"].(string)
		if prev, ok := state.rawPages[scope+"\x00"+pid]; ok && prev.action == "created" {
			state.markRawPage(scope, pid, "created")
		} else {
			state.markRawPage(scope, pid, "updated")
		}
		pt.putBlocks[w.ID] = next
	case "versions":
		pt.putVersions[w.ID] = next
		if verPage, _ := next["page"].(string); verPage != "" {
			if state.touchedVersionPages[scope] == nil {
				state.touchedVersionPages[scope] = make(map[string]bool)
			}
			state.touchedVersionPages[scope][verPage] = true
			if pinned, _ := next["pinned"].(bool); pinned {
				if state.touchedPinnedPages[scope] == nil {
					state.touchedPinnedPages[scope] = make(map[string]bool)
				}
				state.touchedPinnedPages[scope][verPage] = true
			}
		}
	}
	return s.putQ(tx, scope, w.Collection, w.ID, next)
}

func (s *Store) commitDeleteWriteTx(
	b *collab.Batch,
	actor Actor,
	scope string,
	w Write,
	current Row,
	pt *planeTouch,
	state *batchState,
) error {
	tx := b.Tx
	if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection=? AND id=?", scope, w.Collection, w.ID); err != nil {
		return err
	}
	switch w.Collection {
	case "pages":
		if current == nil {
			return nil
		}
		_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='blocks' AND json_extract(value,'$.page')=?", scope, w.ID)
		_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=?", scope, w.ID)
		_, _ = tx.Exec("DELETE FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?", scope, w.ID)
		state.markRawPage(scope, w.ID, "deleted")
		pt.deletedPages[w.ID] = true
		delete(pt.putPages, w.ID)

		if current["share_space_id"] == scope {
			role, err := s.RoleQ(tx, actor, scope)
			if err != nil {
				return err
			}
			if role != "owner" {
				return httpx.Fail(403, "只有所有者可以结束页面分享。", "owner_required")
			}
			_, _ = tx.Exec("DELETE FROM members WHERE space_id=? AND role!='owner'", scope)
			_, _ = tx.Exec("UPDATE invitations SET status='revoked' WHERE space_id=? AND status='pending'", scope)
			_, _ = tx.Exec("UPDATE share_join_requests SET status='revoked', resolved_at=? WHERE status='pending' AND share_id IN (SELECT id FROM shares WHERE scope=?)", httpx.NowISO(), scope)
			_, _ = tx.Exec("DELETE FROM site_settings WHERE key='publicHomeShareId' AND value IN (SELECT id FROM shares WHERE scope=?)", scope)
			_, _ = tx.Exec("DELETE FROM shares WHERE scope=?", scope)
			b.NotifyPermissionChange(collab.PermissionChangeFilter{Scope: scope})
		}
	case "blocks":
		if current != nil {
			pid, _ := current["page"].(string)
			state.markRawPage(scope, pid, "updated")
			delete(pt.putBlocks, w.ID)
		}
	case "versions":
		delete(pt.putVersions, w.ID)
	}
	return nil
}

func (s *Store) trackWriteEventQ(tx *sql.Tx, scope string, w Write, current, next Row, state *batchState) {
	if w.Collection == "pages" {
		eventPage, isRow := s.eventPageOfQ(tx, scope, w.ID, next == nil, current)
		if next != nil {
			label := "修改了页面属性"
			if isRow {
				label = "修改了行属性"
			}
			if current == nil {
				if isRow {
					label = "新增了一行"
				} else {
					label = "创建了页面"
				}
			} else if w.Patch != nil {
				if _, ok := w.Patch["title_content"]; ok {
					if isRow {
						label = "修改了行名"
					} else {
						label = "修改了标题"
					}
				}
			}
			state.addEventTouch(scope, eventPage, w.ID, label, false)
		} else if current != nil {
			if isRow {
				state.addEventTouch(scope, eventPage, w.ID, "删除了一行", false)
			} else {
				state.addEventTouch(scope, w.ID, w.ID, "删除了页面", true)
			}
		}
		return
	}
	if w.Collection == "blocks" {
		if pid, bid, ok := ParseBlockRecordID(w.ID); ok {
			if next != nil {
				label := "编辑了段落"
				if current == nil {
					label = "新增了段落"
				}
				state.addEventTouch(scope, pid, bid, label, false)
			} else if current != nil {
				state.addEventTouch(scope, pid, bid, "删除了段落", false)
			}
		}
	}
}
