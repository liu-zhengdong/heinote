package v1

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (s *Service) applyPageBodyPatchQ(tx store.Querier, actor store.Actor, scope string, page, next *core.NotePage, raw map[string]any, hasText, hasMD bool) error {
	if hasText {
		ts := strVal(raw["text"])
		if page.Kind == "typst" {
			existing := typstSourceBlocks(page.BlockTree)
			byID := map[string]*core.Block{}
			if page.BlockTree != nil {
				for k, v := range page.BlockTree.ByID {
					cp := *v
					byID[k] = &cp
				}
			}
			if len(existing) > 0 {
				cp := *existing[0]
				if ts != "" {
					cp.Content = core.InlineContent{{Text: ts}}
				} else {
					cp.Content = core.InlineContent{}
				}
				byID[cp.ID] = &cp
			} else {
				bid := httpx.NewUUID()
				byID[bid] = core.CreateTypstSourceBlock(bid, ts, defaultTypstMainFile, core.BlockOrderStep)
			}
			next.BlockTree = &core.BlockTree{ByID: byID}
		} else {
			bid := httpx.NewUUID()
			blk := core.CreateBlock(bid, "text", core.CreateBlockOptions{})
			blk.Content = core.InlineContent{{Text: ts}}
			next.BlockTree = &core.BlockTree{ByID: map[string]*core.Block{bid: blk}}
		}
	}
	if hasMD {
		tree, err := s.AgentMarkdownToBlockTreeQ(tx, actor, scope, strVal(raw["markdown"]))
		if err != nil {
			return err
		}
		if len(tree.ByID) == 0 {
			bid := httpx.NewUUID()
			tree.ByID[bid] = core.CreateBlock(bid, "text", core.CreateBlockOptions{})
		}
		next.BlockTree = &tree
	}
	if canvasRaw, ok := raw["canvas"].(map[string]any); ok {
		if err := s.assertProjectionSameScopeQ(tx, actor, scope, canvasRaw); err != nil {
			return err
		}
		merged := map[string]any{}
		if next.Canvas != nil {
			bJSON, _ := core.MarshalJSONNoEscape(next.Canvas)
			_ = json.Unmarshal(bJSON, &merged)
		}
		for k, v := range canvasRaw {
			if v == nil && k == "projection" {
				delete(merged, k)
			} else {
				merged[k] = v
			}
		}
		next.Canvas = core.NormalizeCanvasConfig(merged)
	}
	if slidesRaw, ok := raw["slides"].(map[string]any); ok {
		merged := map[string]any{}
		if next.Slides != nil {
			bJSON, _ := core.MarshalJSONNoEscape(next.Slides)
			_ = json.Unmarshal(bJSON, &merged)
		}
		for k, v := range slidesRaw {
			merged[k] = v
		}
		next.Slides = core.NormalizeSlidesConfig(merged)
	}
	return nil
}

func (s *Service) PatchDocumentPage(actor store.Actor, pageID string, raw map[string]any) (*PageDTO, error) {
	var dto *PageDTO
	err := s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx, st := b.Tx, s.deps.Store
		found, err := s.LoadPageQ(tx, actor, pageID, false)
		if err != nil {
			return err
		}
		if _, err := st.ScopeQ(tx, actor, externalScope(found.Scope), true); err != nil {
			return err
		}
		if err := checkAllowedKeys(raw, patchPageAllowedKeys); err != nil {
			return err
		}
		baseRev, ok := raw["baseRevision"].(string)
		if !ok {
			return badReq("缺少 baseRevision。")
		}
		rev, err := s.PageRevisionQ(tx, found.Scope, pageID)
		if err != nil {
			return err
		}
		if baseRev != rev {
			return httpx.Fail(409, "页面已被修改。请重新读取。", "conflict")
		}
		page := found.Page
		_, hasText := raw["text"]
		_, hasMD := raw["markdown"]
		if hasText && hasMD {
			return badReq("text 与 markdown 只能提供一个。")
		}
		if hasMD && page.Kind != "document" {
			return badReq("只有文档页面支持直接覆盖 markdown。")
		}
		if hasText && page.Kind != "document" && page.Kind != "typst" {
			return badReq("只有文档或 Typst 页面支持直接覆盖 text。")
		}
		if raw["app"] != nil && page.Kind != "app" {
			return badReq("只有应用页面接受 app 字段。")
		}
		if raw["canvas"] != nil && page.Kind != "canvas" {
			return badReq("只有画布页面接受 canvas 配置。")
		}
		if raw["slides"] != nil && page.Kind != "slides" {
			return badReq("只有演示文稿页面接受 slides 配置。")
		}
		next := *page
		next.UpdatedAt, next.UpdatedBy = httpx.NowISO(), actor.AsAuthor()
		if err := s.applyPageAppearanceQ(tx, actor, found.Scope, &next, raw); err != nil {
			return err
		}
		if appRaw, ok := raw["app"].(map[string]any); ok {
			if err := s.applyAppPatchQ(tx, actor, found.Scope, &next, appRaw); err != nil {
				return err
			}
		}
		if _, err := s.CheckpointTx(b, actor, pageID, "Agent 修改前", false, false); err != nil {
			return err
		}
		if titleVal, hasTitle := raw["title"]; hasTitle {
			ts, ok := titleVal.(string)
			if !ok || len([]rune(ts)) > 500 {
				return badReq("标题无效。")
			}
			next.Title, next.TitleContent = ts, nil
		}
		if err := s.applyPageBodyPatchQ(tx, actor, found.Scope, page, &next, raw, hasText, hasMD); err != nil {
			return err
		}
		label := "修改了页面属性"
		if _, hasTitle := raw["title"]; hasTitle {
			label = "修改了标题"
		}
		if err := s.SavePageTx(b, &actor, found.Scope, &next, label); err != nil {
			return err
		}
		recordTokenEventQ(tx, actor.TokenID, "edit", pageID, next.Title, nil)
		dto, err = s.PageDTOQ(tx, actor, pageID)
		return err
	})
	return dto, err
}

func (s *Service) applyAppPatchQ(q store.Querier, actor store.Actor, scope string, next *core.NotePage, appRaw map[string]any) error {
	if err := checkAllowedKeys(appRaw, map[string]bool{"draft": true, "databases": true}); err != nil {
		return err
	}
	cfg := core.AppConfig{}
	if next.App != nil {
		cfg = *next.App
	}
	if dVal, hasDraft := appRaw["draft"]; hasDraft {
		ds, ok := dVal.(string)
		if !ok {
			return badReq("app.draft 必须是字符串。")
		}
		if len(ds) > appSourceBudgetBytes {
			return badReq("源码超过 2MB 上限。")
		}
		if ds == "" {
			cfg.Draft = nil
		} else {
			cfg.Draft = &ds
		}
	}
	if dbRaw, hasDB := appRaw["databases"]; hasDB {
		arr, ok := dbRaw.([]any)
		if !ok || len(arr) > 50 {
			return badReq("数据源绑定无效。")
		}
		seen := map[string]bool{}
		bindings := make([]core.AppDatabaseAccess, 0, len(arr))
		for _, item := range arr {
			m, ok := item.(map[string]any)
			if !ok {
				return badReq("数据源绑定重复或无效。")
			}
			did, _ := m["id"].(string)
			rd, okR := m["read"].(bool)
			wr, okW := m["write"].(bool)
			if did == "" || len(did) > 256 || !okR || !okW || seen[did] || (!rd && !wr) {
				return badReq("数据源绑定重复或无效。")
			}
			seen[did] = true
			target, err := s.LoadPageQ(q, actor, did, false)
			if err != nil {
				return badReq("数据源不存在或不可访问。")
			}
			if target.Page.Kind != "database" {
				return badReq("数据源必须是 Database 页面。")
			}
			if target.Scope != scope {
				return badReq("数据源必须与应用处于同一权限范围。")
			}
			bindings = append(bindings, core.AppDatabaseAccess{ID: did, Read: rd || wr, Write: wr})
		}
		cfg.Databases = bindings
	}
	next.App = &cfg
	return nil
}

func (s *Service) handlePatchPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 4<<20)
	if err != nil {
		return err
	}
	dto, err := s.PatchDocumentPage(actor, r.PathValue("id"), raw)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, dto)
	return nil
}

func (s *Service) handleEnableAppPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID    string `json:"requestId"`
		BaseRevision string `json:"baseRevision"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || input.BaseRevision == "" {
		return badReq("缺少 requestId 或 baseRevision。")
	}
	pageID := r.PathValue("id")
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			return s.ActivePageQ(b.Tx, actor, pageID, true)
		},
		func(b *collab.Batch, target any) (Reply, error) {
			found := target.(*LoadedPage)
			page := found.Page
			if page.Kind != "app" {
				return Reply{}, badReq("只有应用页面可以启用源码。")
			}
			rev, err := s.PageRevisionQ(b.Tx, found.Scope, page.ID)
			if err != nil {
				return Reply{}, err
			}
			if rev != input.BaseRevision {
				return Reply{}, httpx.Fail(409, "页面已被修改。请重新读取。", "conflict")
			}
			if page.App == nil || page.App.Draft == nil || strings.TrimSpace(*page.App.Draft) == "" {
				return Reply{}, badReq("没有可启用的草稿。")
			}
			if _, err := s.CheckpointTx(b, actor, page.ID, "启用应用源码前", false, false); err != nil {
				return Reply{}, err
			}
			next := *page
			next.UpdatedAt = httpx.NowISO()
			next.UpdatedBy = actor.AsAuthor()
			appCfg := *page.App
			draft := *page.App.Draft
			appCfg.Enabled = &draft
			appCfg.Draft = nil
			next.App = &appCfg
			if err := s.SavePageTx(b, &actor, found.Scope, &next, "启用了应用源码"); err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(b.Tx, actor.TokenID, "edit", page.ID, next.Title, nil)
			dto, err := s.PageDTOQ(b.Tx, actor, page.ID)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 200, Body: dto, Scope: found.Scope, PageIDs: []string{page.ID}}, nil
		},
		nil,
	)
}

func (s *Service) handleListVersions(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	var list []*core.PageVersion
	err = s.deps.Store.WithLock(func() error {
		found, err := s.LoadPageQ(s.deps.Store.DB, actor, pageID, true)
		if err != nil {
			return err
		}
		list = make([]*core.PageVersion, 0, len(found.Projected.Versions[pageID]))
		for _, v := range found.Projected.Versions[pageID] {
			list = append(list, v)
		}
		sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt < list[j].CreatedAt })
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, list)
	return nil
}

func (s *Service) handleListEvents(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var events []core.PageEvent
	err = s.deps.Store.WithLock(func() error {
		var e error
		events, e = s.PageEventsQ(s.deps.Store.DB, actor, r.PathValue("id"))
		return e
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, events)
	return nil
}

func (s *Service) handleCheckpoint(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	raw, err := decodeRawMap(r, 64<<10)
	if err != nil {
		return err
	}
	summary := strings.TrimSpace(strVal(raw["summary"]))
	if runes := []rune(summary); len(runes) > 200 {
		summary = string(runes[:200])
	}
	if summary == "" {
		summary = "手动保存"
	}
	pinned, _ := raw["pinned"].(bool)
	pageID := r.PathValue("id")

	var ver *core.PageVersion
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		var e error
		ver, e = s.CheckpointTx(b, actor, pageID, summary, false, pinned)
		if e != nil {
			return e
		}
		vid := ver.ID
		recordTokenEventQ(b.Tx, actor.TokenID, "checkpoint", pageID, ver.Snapshot.Title, &vid)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, ver)
	return nil
}

func (s *Service) handleDeleteVersion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	versionID := r.PathValue("versionId")
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		_, title, e := s.DeleteVersionTx(b, actor, pageID, versionID)
		if e != nil {
			return e
		}
		vid := versionID
		recordTokenEventQ(b.Tx, actor.TokenID, "delete", pageID, title, &vid)
		return nil
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, map[string]any{"deleted": true, "id": versionID})
	return nil
}

func (s *Service) handleRestoreVersion(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		VersionID    string `json:"versionId"`
		BaseRevision string `json:"baseRevision,omitempty"`
	}
	if err := decodeBody(r, 64<<10, &input, false); err != nil {
		return err
	}
	if input.VersionID == "" {
		return badReq("缺少 versionId。")
	}
	pageID := r.PathValue("id")
	var dto *PageDTO
	err = s.deps.Store.Collab.Transaction("", func(b *collab.Batch) error {
		tx := b.Tx
		found, err := s.LoadPageQ(tx, actor, pageID, true)
		if err != nil {
			return err
		}
		if _, err := s.deps.Store.ScopeQ(tx, actor, externalScope(found.Scope), true); err != nil {
			return err
		}
		if input.BaseRevision != "" {
			rev, err := s.PageRevisionQ(tx, found.Scope, pageID)
			if err != nil {
				return err
			}
			if rev != input.BaseRevision {
				return httpx.Fail(409, "页面已有新修改。请重新检查后恢复。", "conflict")
			}
		}
		ver := found.Projected.Versions[pageID][input.VersionID]
		if ver == nil {
			return httpx.Fail(404, "版本不存在。", "not_found")
		}
		if _, err := s.CheckpointTx(b, actor, pageID, "恢复前", true, false); err != nil {
			return err
		}
		restored := core.RestoredPage(ver.Snapshot, *found.Page)
		restored.UpdatedAt = httpx.NowISO()
		restored.UpdatedBy = actor.AsAuthor()
		if err := s.SavePageTx(b, &actor, found.Scope, &restored, "恢复了历史版本"); err != nil {
			return err
		}
		vid := ver.ID
		recordTokenEventQ(tx, actor.TokenID, "restore", pageID, restored.Title, &vid)
		dto, err = s.PageDTOQ(tx, actor, pageID)
		return err
	})
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, dto)
	return nil
}
