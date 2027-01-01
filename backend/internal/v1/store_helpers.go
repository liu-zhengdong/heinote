package v1

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// PageMutation captures a committed page-level change to notify post-commit hooks.
type PageMutation struct {
	Scope    string
	PageID   string
	Previous store.Row
	Next     store.Row
}

// Reply is the cached idempotent response envelope used by RunMutation.
type Reply struct {
	Status    int            `json:"status"`
	Body      any            `json:"body"`
	Scope     string         `json:"scope"`
	PageIDs   []string       `json:"pageIds"`
	Mutations []PageMutation `json:"-"`
}

func (s *Service) emitPageMutation(actor store.Actor, scope, pageID string, prev, next store.Row) {
	if s.deps.OnPageMutation != nil && scope != "" && pageID != "" {
		s.deps.OnPageMutation(actor, scope, pageID, prev, next)
	}
}

// LoadedPage holds a projected NotePage alongside its resolved storage scope.
type LoadedPage struct {
	Page      *core.NotePage
	Scope     string
	Projected core.WorkspaceState
}

// PageDTO matches server/store.ts Store.pageDto response shape.
type PageDTO struct {
	ID            string               `json:"id"`
	Title         string               `json:"title"`
	Text          string               `json:"text"`
	Revision      string               `json:"revision"`
	Scope         string               `json:"scope"`
	Page          *core.NotePage       `json:"page"`
	Trashed       bool                 `json:"trashed"`
	Collaboration PageDTOCollaboration `json:"collaboration"`
}

type PageDTOCollaboration struct {
	Scope      string `json:"scope"`
	PageID     string `json:"pageId"`
	Generation string `json:"generation"`
	Epoch      string `json:"epoch"`
	Seq        int64  `json:"seq"`
	Revision   string `json:"revision"`
}

func (s *Service) visibleSpacesQ(q store.Querier, actor store.Actor) ([]string, error) {
	rows, err := q.Query("SELECT space_id FROM members WHERE user_id=?", actor.User.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var sid string
		if rows.Scan(&sid) == nil && s.deps.Store.ScopeAllowed(actor, sid) {
			out = append(out, sid)
		}
	}
	return out, rows.Err()
}

// PageRecordQ locates a raw page record across personal and member spaces.
func blockRecordOf(pageID string, block core.Block) core.Row {
	row := core.StoredBlockRecord(block)
	row["page"] = pageID
	return row
}

func newNotePage(id, kind string, parentID *string, author, now, firstBlockID string) *core.NotePage {
	var tree core.BlockTree
	switch kind {
	case "canvas":
		tree = core.BlockTree{ByID: map[string]*core.Block{}}
	case "typst":
		tree = core.BlockTree{ByID: map[string]*core.Block{
			firstBlockID: core.CreateTypstSourceBlock(firstBlockID, "", "", core.BlockOrderStep),
		}}
	case "slides":
		tree = core.BlockTree{ByID: createDefaultDeckBlocks(firstBlockID, "")}
	default:
		tree = core.BlockTree{ByID: map[string]*core.Block{
			firstBlockID: core.CreateBlock(firstBlockID, "text", core.CreateBlockOptions{}),
		}}
	}
	page := &core.NotePage{
		ID:        id,
		Title:     "",
		Icon:      "",
		Kind:      kind,
		ParentID:  parentID,
		BlockTree: &tree,
		CreatedAt: now,
		UpdatedAt: now,
		CreatedBy: author,
		UpdatedBy: author,
	}
	if kind == "canvas" {
		page.Canvas = &core.CanvasConfig{Background: "dot"}
	}
	if kind == "slides" {
		page.Slides = &core.SlidesConfig{Theme: "paper", Ratio: "16:9", Transition: "fade"}
	}
	return page
}

func (s *Service) PageRecordQ(q store.Querier, actor store.Actor, pageID string) (store.Row, string) {
	st := s.deps.Store
	personal := "user:" + actor.User.ID
	if st.ScopeAllowed(actor, "personal") {
		if rec, _ := st.RecordQ(q, personal, "pages", pageID); rec != nil {
			return rec, personal
		}
	}
	spaces, _ := s.visibleSpacesQ(q, actor)
	for _, sid := range spaces {
		if rec, _ := st.RecordQ(q, sid, "pages", pageID); rec != nil {
			return rec, sid
		}
	}
	return nil, ""
}

func (s *Service) loadPagesPlaneQ(q store.Querier, scope string) (core.PlaneRecords, error) {
	plane := core.EmptyPlane()
	rows, err := s.deps.Store.RecordsQ(q, scope, "pages")
	if err != nil {
		return plane, err
	}
	for _, r := range rows {
		plane.Pages[r.ID] = r.Value
	}
	return plane, nil
}

// ProjectPagesQ projects page metadata across visible scopes (or onlyScope when non-empty).
func (s *Service) ProjectPagesQ(q store.Querier, actor store.Actor, onlyScope string) (map[string]*core.NotePage, error) {
	st := s.deps.Store
	personal := "user:" + actor.User.ID
	planes := make(map[string]core.PlaneRecords)
	if (onlyScope == "" || onlyScope == personal) && st.ScopeAllowed(actor, "personal") {
		p, err := s.loadPagesPlaneQ(q, personal)
		if err != nil {
			return nil, err
		}
		planes[core.PersonalPlane] = p
	}
	spaces, err := s.visibleSpacesQ(q, actor)
	if err != nil {
		return nil, err
	}
	for _, sid := range spaces {
		if onlyScope != "" && onlyScope != sid {
			continue
		}
		p, err := s.loadPagesPlaneQ(q, sid)
		if err != nil {
			return nil, err
		}
		planes[sid] = p
	}
	emptyLoaded := map[string]map[string]bool{}
	state := core.NewProjector().Project(planes, emptyLoaded)
	return state.Pages, nil
}

func (s *Service) pagePlanesQ(q store.Querier, actor store.Actor, pageID string, includeVersions bool) (map[string]core.PlaneRecords, error) {
	st := s.deps.Store
	personal := "user:" + actor.User.ID
	scopes := make([]string, 0, 4)
	if st.ScopeAllowed(actor, "personal") {
		scopes = append(scopes, personal)
	}
	spaces, err := s.visibleSpacesQ(q, actor)
	if err != nil {
		return nil, err
	}
	scopes = append(scopes, spaces...)

	planes := make(map[string]core.PlaneRecords)
	getPlane := func(sc string) core.PlaneRecords {
		key := sc
		if sc == personal {
			key = core.PersonalPlane
		}
		p, ok := planes[key]
		if !ok {
			p = core.EmptyPlane()
			planes[key] = p
		}
		return p
	}

	// Collect page + ancestor chain in every visible scope holding them.
	queue := []string{pageID}
	seenIDs := map[string]bool{pageID: true}
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, sc := range scopes {
			rec, err := st.RecordQ(q, sc, "pages", pid)
			if err != nil {
				return nil, err
			}
			if rec == nil {
				continue
			}
			p := getPlane(sc)
			p.Pages[pid] = rec
			if parentID, _ := rec["parent_id"].(string); parentID != "" && !seenIDs[parentID] {
				seenIDs[parentID] = true
				queue = append(queue, parentID)
			}
		}
	}

	// Load blocks (and optionally versions) for pageID in every scope that has pageID.
	matchedScopes := make([]string, 0, len(scopes))
	for _, sc := range scopes {
		key := sc
		if sc == personal {
			key = core.PersonalPlane
		}
		p, ok := planes[key]
		if !ok || p.Pages[pageID] == nil {
			continue
		}
		matchedScopes = append(matchedScopes, sc)
		blocks, err := st.BlocksOfQ(q, sc, pageID)
		if err != nil {
			return nil, err
		}
		for _, b := range blocks {
			p.Blocks[b.ID] = b.Value
		}
	}
	if includeVersions && len(matchedScopes) > 0 {
		if err := db.QueryInChunks(
			q,
			"SELECT scope, id, value FROM records WHERE scope IN (",
			") AND collection='versions' AND json_extract(value,'$.page')=?",
			nil,
			matchedScopes,
			[]any{pageID},
			func(vRows *sql.Rows) error {
				var sc, rid, raw string
				if vRows.Scan(&sc, &rid, &raw) == nil {
					var m store.Row
					if json.Unmarshal([]byte(raw), &m) == nil {
						key := sc
						if sc == personal {
							key = core.PersonalPlane
						}
						if p, ok := planes[key]; ok {
							p.Versions[rid] = m
						}
					}
				}
				return nil
			},
		); err != nil {
			return nil, err
		}
	}
	return planes, nil
}

func (s *Service) resolvePageIDQ(q store.Querier, actor store.Actor, rawID string) (string, error) {
	if rawID == "" {
		return "", nil
	}
	resolved, _, _, err := s.deps.Store.ResolvePageIDQ(q, actor, rawID)
	if err != nil {
		return "", err
	}
	if resolved != "" {
		return resolved, nil
	}
	return rawID, nil
}

// LoadPageQ projects a single page (and optionally its versions) and resolves its scope.
func (s *Service) LoadPageQ(q store.Querier, actor store.Actor, pageID string, includeVersions bool) (*LoadedPage, error) {
	var err error
	if pageID, err = s.resolvePageIDQ(q, actor, pageID); err != nil {
		return nil, err
	}
	planes, err := s.pagePlanesQ(q, actor, pageID, includeVersions)
	if err != nil {
		return nil, err
	}
	proj := core.NewProjector().Project(planes, nil)
	page := proj.Pages[pageID]
	if page == nil || core.IsPurging(proj.Pages, pageID) {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}

	// Resolve effective scope via share_space_id ancestry chain.
	scope := "user:" + actor.User.ID
	if page.ShareSpaceID != "" {
		scope = page.ShareSpaceID
	} else {
		seen := map[string]bool{page.ID: true}
		parentID := ""
		if page.ParentID != nil {
			parentID = *page.ParentID
		}
		for parentID != "" && !seen[parentID] {
			seen[parentID] = true
			rec, _ := s.PageRecordQ(q, actor, parentID)
			if rec == nil {
				break
			}
			if ssid, _ := rec["share_space_id"].(string); ssid != "" {
				scope = ssid
				break
			}
			parentID, _ = rec["parent_id"].(string)
		}
	}
	return &LoadedPage{Page: page, Scope: scope, Projected: proj}, nil
}

// ActivePageQ mirrors server/mutation.ts activePage.
func (s *Service) ActivePageQ(q store.Querier, actor store.Actor, pageID string, write bool) (*LoadedPage, error) {
	found, err := s.LoadPageQ(q, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	if _, err := s.deps.Store.ScopeQ(q, actor, externalScope(found.Scope), write); err != nil {
		return nil, err
	}
	// Walk ancestry chain to block purging/archived ancestors.
	seen := map[string]bool{}
	curID := found.Page.ID
	for curID != "" && !seen[curID] {
		seen[curID] = true
		rec, _ := s.PageRecordQ(q, actor, curID)
		if rec == nil {
			break
		}
		if purging, _ := rec["purging"].(bool); purging {
			return nil, httpx.Fail(404, "页面不存在。", "not_found")
		}
		if archived, _ := rec["archived"].(bool); archived {
			return nil, httpx.Fail(409, "页面或父页面已归档。", "conflict")
		}
		curID, _ = rec["parent_id"].(string)
	}
	return found, nil
}

// PageRevisionQ computes the canonical page revision hash inside q.
func (s *Service) PageRevisionQ(q store.Querier, scope, pageID string) (string, error) {
	st := s.deps.Store
	page, err := st.RecordQ(q, scope, "pages", pageID)
	if err != nil {
		return "", err
	}
	blocks, err := st.BlocksOfQ(q, scope, pageID)
	if err != nil {
		return "", err
	}
	return store.PageRevision(page, blocks), nil
}

// PageDTOQ constructs the standard /api/v1/pages/:id response payload inside q.
func (s *Service) PageDTOQ(q store.Querier, actor store.Actor, pageID string) (*PageDTO, error) {
	found, err := s.LoadPageQ(q, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	canonicalID := found.Page.ID
	rev, err := s.PageRevisionQ(q, found.Scope, canonicalID)
	if err != nil {
		return nil, err
	}
	meta, err := collab.PageCursor(q, found.Scope, canonicalID)
	if err != nil {
		return nil, err
	}
	archived, _ := s.deps.Store.PageTrashStateQ(q, found.Scope, canonicalID)
	var blocks []*core.Block
	if found.Page.BlockTree != nil {
		blocks = make([]*core.Block, 0, len(found.Page.BlockTree.ByID))
		for _, b := range found.Page.BlockTree.ByID {
			blocks = append(blocks, b)
		}
		sort.Slice(blocks, func(i, j int) bool {
			if blocks[i].Order != blocks[j].Order {
				return blocks[i].Order < blocks[j].Order
			}
			return blocks[i].ID < blocks[j].ID
		})
	}
	lines := make([]string, len(blocks))
	for i, b := range blocks {
		lines[i] = core.InlinePlainText(b.Content)
	}
	if found.Page.Database != nil {
		if found.Page.Database.Properties == nil {
			found.Page.Database.Properties = []core.DatabaseProperty{}
		}
		if found.Page.Database.Views == nil {
			found.Page.Database.Views = []core.DatabaseView{}
		}
	}
	ext := externalScope(found.Scope)
	return &PageDTO{
		ID:       found.Page.ID,
		Title:    found.Page.Title,
		Text:     strings.Join(lines, "\n"),
		Revision: rev,
		Scope:    found.Scope,
		Page:     found.Page,
		Trashed:  archived,
		Collaboration: PageDTOCollaboration{
			Scope:      ext,
			PageID:     pageID,
			Generation: meta.Epoch,
			Epoch:      meta.Epoch,
			Seq:        meta.Seq,
			Revision:   rev,
		},
	}, nil
}

// eventPageOfQ mirrors server/store.ts eventPageOf: database rows route timeline events to their parent database.
func (s *Service) eventPageOfQ(q store.Querier, scope, pageID string, prior store.Row) (eventPage string, isRow bool) {
	page := prior
	if page == nil {
		page, _ = s.deps.Store.RecordQ(q, scope, "pages", pageID)
	}
	if page != nil {
		if parentID, _ := page["parent_id"].(string); parentID != "" {
			if parent, _ := s.deps.Store.RecordQ(q, scope, "pages", parentID); parent != nil {
				if kind, _ := parent["kind"].(string); kind == "database" {
					return parentID, true
				}
			}
		}
	}
	return pageID, false
}

// SavePageTx overwrites a page and its blocks atomically inside b *collab.Batch,
// rotating epoch on updates, noting scope on creates, validating KB invariants,
// and routing timeline events via eventPageOfQ.
func (s *Service) SavePageTx(b *collab.Batch, actor *store.Actor, scope string, page *core.NotePage, label string) error {
	st := s.deps.Store
	tx := b.Tx
	if err := st.AssertPageLocationQ(tx, scope, page.ID, actor); err != nil {
		return err
	}
	kb := st.KnowledgeBaseQ(tx, scope)
	if kb != nil && kb.Archived {
		return httpx.Fail(403, "知识库已归档，仅可查看。", "archived")
	}
	prior, err := st.RecordQ(tx, scope, "pages", page.ID)
	if err != nil {
		return err
	}
	existed := prior != nil
	if actor != nil && kb == nil && !strings.HasPrefix(scope, "user:") {
		if page.ShareSpaceID != "" && (prior == nil || prior["share_space_id"] != page.ShareSpaceID) && !st.OwnsScopeQ(tx, *actor, scope) {
			return httpx.Fail(403, "只有所有者可设置分享位置。", "owner_required")
		}
		if prior != nil && prior["share_space_id"] == scope {
			prevArch, _ := prior["archived"].(bool)
			prevShelved, _ := prior["shelved"].(bool)
			nextArch := page.Archived != nil && *page.Archived
			nextShelved := page.Shelved != nil && *page.Shelved
			if (nextArch != prevArch || nextShelved != prevShelved) && !st.OwnsScopeQ(tx, *actor, scope) {
				return httpx.Fail(403, "只有所有者可以移入、归档或恢复共享根页面。", "owner_required")
			}
		}
	}

	pageRow := core.PageRecordOf(*page)
	if err := store.ValidateStrictFields("pages", pageRow); err != nil {
		return err
	}
	if err := st.PutQ(tx, scope, "pages", page.ID, pageRow); err != nil {
		return err
	}

	oldBlocks, err := st.BlocksOfQ(tx, scope, page.ID)
	if err != nil {
		return err
	}
	for _, old := range oldBlocks {
		if _, err := tx.Exec("DELETE FROM records WHERE scope=? AND collection='blocks' AND id=?", scope, old.ID); err != nil {
			return err
		}
	}
	if page.BlockTree != nil {
		for _, blk := range page.BlockTree.ByID {
			rid := store.BlockRecordID(page.ID, blk.ID)
			bRow := blockRecordOf(page.ID, *blk)
			if err := store.ValidateStrictFields("blocks", bRow); err != nil {
				return err
			}
			if err := st.PutQ(tx, scope, "blocks", rid, bRow); err != nil {
				return err
			}
		}
	}

	if kb != nil {
		if err := s.validateKBPageQ(tx, scope, kb, page.ID); err != nil {
			return err
		}
	}

	b.NoteScope(scope)
	if existed {
		if _, err := b.Reset(scope, page.ID); err != nil {
			return err
		}
	}
	if actor != nil {
		evPage, _ := s.eventPageOfQ(tx, scope, page.ID, nil)
		if label == "" {
			label = "修改了页面"
		}
		st.RecordPageEventQ(tx, *actor, scope, evPage, []string{label}, []string{page.ID})
	}
	return nil
}

func (s *Service) validateKBPageQ(q store.Querier, scope string, kb *store.KnowledgeBase, pageID string) error {
	st := s.deps.Store
	home, _ := st.RecordQ(q, scope, "pages", kb.HomePageID)
	if home == nil || home["parent_id"] != nil || home["share_space_id"] != scope {
		return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
	}
	if arch, _ := home["archived"].(bool); arch {
		return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
	}
	if shelved, _ := home["shelved"].(bool); shelved {
		return httpx.Fail(403, "知识库首页不能删除、归档或移动。", "knowledge_base_home")
	}
	page, _ := st.RecordQ(q, scope, "pages", pageID)
	if page == nil {
		return nil
	}
	if pageID != kb.HomePageID {
		if _, has := page["share_space_id"]; has {
			return httpx.Fail(400, "知识库页面必须继承首页的空间。", "knowledge_base_boundary")
		}
	}
	seen := map[string]bool{pageID: true}
	cur := page
	for {
		pid, _ := cur["parent_id"].(string)
		if pid == "" {
			break
		}
		if seen[pid] {
			return httpx.Fail(400, "页面不能形成循环。")
		}
		seen[pid] = true
		parent, _ := st.RecordQ(q, scope, "pages", pid)
		if parent == nil {
			return httpx.Fail(400, "父页面必须位于同一空间。")
		}
		cur = parent
	}
	if !seen[kb.HomePageID] {
		return httpx.Fail(400, "知识库页面必须位于首页下。", "knowledge_base_boundary")
	}
	return nil
}

// CheckpointTx saves a page version inside b *collab.Batch (mirrors store.checkpoint).
func (s *Service) CheckpointTx(b *collab.Batch, actor store.Actor, pageID, summary string, restored, pinned bool) (*core.PageVersion, error) {
	st := s.deps.Store
	tx := b.Tx
	found, err := s.LoadPageQ(tx, actor, pageID, true)
	if err != nil {
		return nil, err
	}
	if _, err := st.ScopeQ(tx, actor, externalScope(found.Scope), true); err != nil {
		return nil, err
	}
	existing := found.Projected.Versions[pageID]
	if pinned {
		pinnedCount := 0
		for _, v := range existing {
			if v.Pinned {
				pinnedCount++
			}
		}
		if pinnedCount >= store.PinnedVersionLimit {
			return nil, httpx.Fail(409, fmt.Sprintf("每页最多手动保存 %d 个固定版本，请先删除旧的固定版本。", store.PinnedVersionLimit), "pinned_limit_reached")
		}
	} else if !restored && len(existing) > 0 {
		list := make([]*core.PageVersion, 0, len(existing))
		for _, v := range existing {
			list = append(list, v)
		}
		sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt > list[j].CreatedAt })
		if core.IsCurrentVersion(*list[0], *found.Page) {
			return list[0], nil
		}
	}

	var avPtr *string
	if actor.Avatar != "" {
		av := actor.Avatar
		avPtr = &av
	}
	// Deep-clone snapshot via JSON round-trip.
	var snap core.NotePage
	snapRaw, _ := core.MarshalJSONNoEscape(found.Page)
	_ = json.Unmarshal(snapRaw, &snap)

	ver := &core.PageVersion{
		ID:              httpx.NewUUID(),
		PageID:          pageID,
		AuthorID:        actor.User.ID,
		AuthorName:      actor.AsAuthor(),
		AuthorAvatarURL: avPtr,
		Summary:         summary,
		CreatedAt:       httpx.NowISO(),
		Snapshot:        snap,
		Restored:        restored,
		Pinned:          pinned,
	}
	verBytes, _ := core.MarshalJSONNoEscape(ver)
	if len(verBytes) > core.HistoryBudgetByte {
		return nil, httpx.Fail(413, "此页面超过版本保存大小限制。", "too_large")
	}
	for _, part := range core.HistoryParts(*ver) {
		rawPart, _ := core.MarshalJSONNoEscape(part.Value)
		var m store.Row
		_ = json.Unmarshal(rawPart, &m)
		if err := st.PutQ(tx, found.Scope, "versions", part.ID, m); err != nil {
			return nil, err
		}
	}
	st.PruneHistoryPageQ(tx, found.Scope, pageID)
	b.NoteScope(found.Scope)
	return ver, nil
}

// DeleteVersionTx removes a pinned version inside b *collab.Batch (mirrors store.deleteVersion).
func (s *Service) DeleteVersionTx(b *collab.Batch, actor store.Actor, pageID, versionID string) (*core.PageVersion, string, error) {
	st := s.deps.Store
	tx := b.Tx
	found, err := s.LoadPageQ(tx, actor, pageID, true)
	if err != nil {
		return nil, "", err
	}
	if _, err := st.ScopeQ(tx, actor, externalScope(found.Scope), true); err != nil {
		return nil, "", err
	}
	ver := found.Projected.Versions[pageID][versionID]
	if ver == nil {
		return nil, "", httpx.Fail(404, "版本不存在。", "not_found")
	}
	if !ver.Pinned {
		return nil, "", httpx.Fail(400, "只能删除手动保存的固定版本。", "not_pinned")
	}
	canManage := strings.HasPrefix(found.Scope, "user:") && found.Scope == "user:"+actor.User.ID
	if !canManage {
		role, _ := st.RoleQ(tx, actor, found.Scope)
		canManage = role == "owner" || role == "admin"
	}
	if !canManage && ver.AuthorID != actor.User.ID {
		return nil, "", httpx.Fail(403, "只能删除自己保存的版本，或由空间管理员删除。", "forbidden")
	}
	if _, err := tx.Exec(
		"DELETE FROM records WHERE scope=? AND collection='versions' AND json_extract(value,'$.page')=? AND json_extract(value,'$.version')=?",
		found.Scope, pageID, versionID,
	); err != nil {
		return nil, "", err
	}
	b.NoteScope(found.Scope)
	return ver, found.Page.Title, nil
}

// PageEventsQ loads timeline events for pageID (mirrors store.pageEvents).
func (s *Service) PageEventsQ(q store.Querier, actor store.Actor, pageID string) ([]core.PageEvent, error) {
	found, err := s.LoadPageQ(q, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	rows, err := q.Query(
		"SELECT value FROM records WHERE scope=? AND collection='page_events' AND json_extract(value,'$.page')=?",
		found.Scope, pageID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := make([]core.PageEvent, 0)
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil {
			continue
		}
		var m store.Row
		if json.Unmarshal([]byte(raw), &m) != nil {
			continue
		}
		evID, _ := m["event"].(string)
		if evID == "" {
			continue
		}
		var avPtr *string
		if av, ok := m["author_avatar_url"].(string); ok && av != "" {
			avPtr = &av
		}
		targets := []string{}
		if arr, ok := m["targets"].([]any); ok {
			for _, x := range arr {
				if xs, ok := x.(string); ok {
					targets = append(targets, xs)
				}
			}
		}
		merged := 1
		if f, ok := m["merged"].(float64); ok {
			merged = int(f)
		}
		events = append(events, core.PageEvent{
			ID:              evID,
			PageID:          pageID,
			AuthorID:        strVal(m["author_id"]),
			AuthorName:      strVal(m["author_name"]),
			AuthorAvatarURL: avPtr,
			Label:           strVal(m["label"]),
			Targets:         targets,
			Merged:          merged,
			CreatedAt:       strVal(m["created_at"]),
		})
	}
	sort.Slice(events, func(i, j int) bool { return events[i].CreatedAt < events[j].CreatedAt })
	return events, nil
}

// RunMutation runs an idempotent Agent write inside a single collab.Batch transaction,
// mirroring server/mutation.ts mutation().
