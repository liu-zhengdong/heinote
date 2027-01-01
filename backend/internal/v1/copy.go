package v1

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

var (
	reNonWordDots   = regexp.MustCompile(`[^\w.-]+`)
	reMultiHyphen   = regexp.MustCompile(`-{2,}`)
	reTrimEdgeHyphe = regexp.MustCompile(`^[-.]+|[-.]+$`)
)

func safeCopyFileName(name string) string {
	ext := filepath.Ext(name)
	if len(ext) > 11 || strings.Contains(ext, "/") {
		ext = ""
	}
	stem := name
	if ext != "" {
		stem = name[:len(name)-len(ext)]
	}
	stem = reNonWordDots.ReplaceAllString(stem, "-")
	stem = reMultiHyphen.ReplaceAllString(stem, "-")
	stem = reTrimEdgeHyphe.ReplaceAllString(stem, "")
	if stem == "" {
		stem = "file"
	}
	out := stem + ext
	if len(out) > 80 {
		out = out[len(out)-80:]
	}
	return out
}

func copiedFilePath(name string) string {
	return "files/agent/" + strings.ReplaceAll(httpx.NewUUID(), "-", "") + "/" + safeCopyFileName(name)
}

func remapFilesInAny(node any, rewrite func(*core.StoredFile) (*core.StoredFile, error)) (any, error) {
	switch cur := node.(type) {
	case []any:
		out := make([]any, len(cur))
		for i, item := range cur {
			v, err := remapFilesInAny(item, rewrite)
			if err != nil {
				return nil, err
			}
			out[i] = v
		}
		return out, nil
	case map[string]any:
		_, hasPath := cur["path"].(string)
		_, hasOwner := cur["owner"].(string)
		_, hasType := cur["type"].(string)
		_, hasSize := asFiniteFloat(cur["size"])
		if hasPath && hasOwner && hasType && hasSize {
			if sf := core.NormalizeStoredFile(cur); sf != nil {
				next, err := rewrite(sf)
				if err != nil {
					return nil, err
				}
				raw, _ := core.MarshalJSONNoEscape(next)
				var m map[string]any
				_ = json.Unmarshal(raw, &m)
				return m, nil
			}
		}
		out := make(map[string]any, len(cur))
		for k, v := range cur {
			nv, err := remapFilesInAny(v, rewrite)
			if err != nil {
				return nil, err
			}
			out[k] = nv
		}
		return out, nil
	default:
		return node, nil
	}
}

func relinkInlineContent(content core.InlineContent, idMap map[string]string) core.InlineContent {
	out := make(core.InlineContent, len(content))
	for i, run := range content {
		cp := run.Clone()
		if cp.Mention != nil && cp.Mention.Kind == "page" {
			if mapped, ok := idMap[cp.Mention.PageID]; ok {
				cp.Mention.PageID = mapped
			}
		}
		out[i] = cp
	}
	return out
}

type copyAuth struct {
	source      *LoadedPage
	pages       []*core.NotePage
	targetScope string
	destination *core.NotePage
}

func (s *Service) authorizeCopyPageQ(tx *sql.Tx, actor store.Actor, pageID, spaceID, parentID string) (*copyAuth, error) {
	st := s.deps.Store
	source, err := s.LoadPageQ(tx, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	arch, purging := st.PageTrashStateQ(tx, source.Scope, pageID)
	if purging {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	if arch {
		return nil, httpx.Fail(409, "页面在回收站中，先恢复再拷贝。", "conflict")
	}
	var parent *LoadedPage
	if parentID != "" {
		if parent, err = s.LoadPageQ(tx, actor, parentID, false); err != nil {
			return nil, err
		}
	}
	var explicitScope string
	if spaceID != "" {
		if explicitScope, err = st.ScopeQ(tx, actor, spaceID, true); err != nil {
			return nil, err
		}
	}
	if parent != nil && explicitScope != "" && parent.Scope != explicitScope {
		return nil, badReq("父页面不属于目标空间。")
	}
	targetScope := ""
	switch {
	case parent != nil:
		targetScope = parent.Scope
	case explicitScope != "":
		targetScope = explicitScope
	default:
		if targetScope, err = st.ScopeQ(tx, actor, "personal", true); err != nil {
			return nil, err
		}
	}
	if _, err := st.ScopeQ(tx, actor, externalScope(targetScope), true); err != nil {
		return nil, err
	}
	if parent != nil {
		if parent.Page.Kind != "document" {
			return nil, badReq("父页面必须是文档页面。")
		}
		pArch, pPurging := st.PageTrashStateQ(tx, parent.Scope, parent.Page.ID)
		if pPurging {
			return nil, httpx.Fail(404, "父页面不存在。", "not_found")
		}
		if pArch {
			return nil, httpx.Fail(409, "父页面已归档。", "conflict")
		}
	}
	kb := st.KnowledgeBaseQ(tx, targetScope)
	var dest *core.NotePage
	if parent != nil {
		dest = parent.Page
	} else if kb != nil {
		hp, err := s.LoadPageQ(tx, actor, kb.HomePageID, false)
		if err != nil {
			return nil, err
		}
		dest = hp.Page
	}
	if dest != nil && dest.Kind != "document" {
		return nil, badReq("父页面必须是文档页面。")
	}
	if dest == nil && !strings.HasPrefix(targetScope, "user:") && kb == nil && !st.OwnsScopeQ(tx, actor, targetScope) {
		return nil, httpx.Fail(403, "只有所有者可以在共享空间顶层创建页面。", "owner_required")
	}
	allPages, err := s.ProjectPagesQ(tx, actor, "")
	if err != nil {
		return nil, err
	}
	ids := append([]string{pageID}, core.DescendantPageIDs(allPages, pageID)...)
	var pages []*core.NotePage
	for _, idInTree := range ids {
		if core.InTrash(allPages, idInTree) {
			continue
		}
		if loaded, err := s.LoadPageQ(tx, actor, idInTree, false); err == nil && loaded.Scope == source.Scope {
			pages = append(pages, loaded.Page)
		}
	}
	return &copyAuth{source: source, pages: pages, targetScope: targetScope, destination: dest}, nil
}

func cloneCopiedPage(p *core.NotePage, isRoot, inPersonal bool, auth *copyAuth, idMap map[string]string, actorID, now string, copyFile func(*core.StoredFile) (*core.StoredFile, error)) (*core.NotePage, error) {
	rawPage, _ := core.MarshalJSONNoEscape(p)
	var rawObj any
	_ = json.Unmarshal(rawPage, &rawObj)
	remapped, err := remapFilesInAny(rawObj, copyFile)
	if err != nil {
		return nil, err
	}
	remappedBytes, _ := core.MarshalJSONNoEscape(remapped)
	var cp core.NotePage
	_ = json.Unmarshal(remappedBytes, &cp)

	cp.ID = idMap[p.ID]
	if isRoot {
		if auth.destination != nil {
			did := auth.destination.ID
			cp.ParentID = &did
		} else {
			cp.ParentID = nil
		}
		cp.Shelved = nil
		cp.ShelvedAt = ""
	} else if p.ParentID != nil {
		if mp, ok := idMap[*p.ParentID]; ok {
			cp.ParentID = &mp
		} else {
			cp.ParentID = nil
		}
	}
	if cp.BlockTree != nil {
		blkIDMap := make(map[string]string, len(cp.BlockTree.ByID))
		for oldID := range cp.BlockTree.ByID {
			blkIDMap[oldID] = httpx.NewUUID()
		}
		newByID := make(map[string]*core.Block, len(cp.BlockTree.ByID))
		for _, blk := range cp.BlockTree.ByID {
			nb := *blk
			nb.ID = blkIDMap[blk.ID]
			if blk.ParentID != nil {
				if mp, ok := blkIDMap[*blk.ParentID]; ok {
					nb.ParentID = &mp
				} else {
					nb.ParentID = nil
				}
			}
			if blk.Edge != nil {
				ed := *blk.Edge
				if mf, ok := blkIDMap[ed.From]; ok {
					ed.From = mf
				}
				if mt, ok := blkIDMap[ed.To]; ok {
					ed.To = mt
				}
				nb.Edge = &ed
			}
			nb.Content = relinkInlineContent(blk.Content, idMap)
			newByID[nb.ID] = &nb
		}
		cp.BlockTree = &core.BlockTree{ByID: newByID}
	}
	cp.CreatedAt, cp.UpdatedAt = now, now
	cp.CreatedBy, cp.UpdatedBy = actorID, actorID
	cp.ShareSpaceID = ""
	if cp.App != nil && auth.targetScope != auth.source.Scope {
		cp.App = &core.AppConfig{Draft: cp.App.Draft, Enabled: cp.App.Enabled}
	}
	if isRoot && auth.destination == nil && !inPersonal {
		cp.ShareSpaceID = auth.targetScope
	}
	return &cp, nil
}

func (s *Service) handleCopyPage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID string `json:"requestId"`
		SpaceID   string `json:"spaceId,omitempty"`
		ParentID  string `json:"parentId,omitempty"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || len(input.RequestID) > 256 {
		return badReq("缺少 requestId。")
	}
	pageID := r.PathValue("id")

	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			return s.authorizeCopyPageQ(b.Tx, actor, pageID, input.SpaceID, input.ParentID)
		},
		func(b *collab.Batch, target any) (Reply, error) {
			tx := b.Tx
			auth := target.(*copyAuth)
			inPersonal := strings.HasPrefix(auth.targetScope, "user:")
			idMap := make(map[string]string, len(auth.pages))
			usedIDs := make(map[string]bool, len(auth.pages))
			for _, p := range auth.pages {
				newID := s.deps.Store.NewUniquePageIDQ(tx, auth.targetScope)
				for usedIDs[newID] {
					newID = s.deps.Store.NewUniquePageIDQ(tx, auth.targetScope)
				}
				usedIDs[newID] = true
				idMap[p.ID] = newID
			}
			pathsBySrc := make(map[string]string)
			copyFile := func(f *core.StoredFile) (*core.StoredFile, error) {
				destPath, ok := pathsBySrc[f.Path]
				if !ok {
					destPath = copiedFilePath(f.Name)
					pathsBySrc[f.Path] = destPath
				}
				if err := CloneFileQ(tx, auth.source.Scope, f.Path, auth.targetScope, destPath); err != nil {
					return nil, err
				}
				cp := *f
				cp.Path, cp.Owner = destPath, actor.User.ID
				if inPersonal {
					cp.Space = ""
				} else {
					cp.Space = auth.targetScope
				}
				if f.Preview != "" {
					nextPrev := copiedFilePath(f.Name)
					if err := CloneFileQ(tx, auth.source.Scope, f.Preview, auth.targetScope, nextPrev); err != nil {
						return nil, err
					}
					cp.Preview = nextPrev
				}
				return &cp, nil
			}
			now, newRoot := httpx.NowISO(), idMap[pageID]
			for _, p := range auth.pages {
				cp, err := cloneCopiedPage(p, p.ID == pageID, inPersonal, auth, idMap, actor.User.ID, now, copyFile)
				if err != nil {
					return Reply{}, err
				}
				if err := s.SavePageTx(b, &actor, auth.targetScope, cp, "复制了页面"); err != nil {
					return Reply{}, err
				}
			}
			pageIDs := []string{newRoot}
			if auth.destination != nil {
				if _, err := b.AppendServerOps(actor.ToCollab(), externalScope(auth.targetScope), auth.destination.ID, []ot.PageOp{{
					"type": "create_block",
					"block": ot.Record{
						"id":      httpx.NewUUID(),
						"page":    auth.destination.ID,
						"kind":    "text",
						"content": []any{map[string]any{"embed": map[string]any{"mention": map[string]any{"kind": "page", "page_id": newRoot}}}},
					},
					"parentId": nil,
				}}); err != nil {
					return Reply{}, err
				}
				pageIDs = append(pageIDs, auth.destination.ID)
			}
			recordTokenEventQ(tx, actor.TokenID, "copy", newRoot, auth.source.Page.Title, nil)
			dto, err := s.PageDTOQ(tx, actor, newRoot)
			if err != nil {
				return Reply{}, err
			}
			return Reply{Status: 201, Body: dto, Scope: auth.targetScope, PageIDs: pageIDs}, nil
		},
		nil,
	)
}
