package v1

import (
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const sidebarOrderStep = 1000.0

type lifecycleTargets struct {
	uniqueIDs []string
	loaded    map[string]*LoadedPage
	allPages  map[string]*core.NotePage
}

func (s *Service) loadWritableLifecyclePageQ(q store.Querier, actor store.Actor, pageID string) (*LoadedPage, error) {
	entry, err := s.LoadPageQ(q, actor, pageID, false)
	if err != nil {
		return nil, err
	}
	_, purging := s.deps.Store.PageTrashStateQ(q, entry.Scope, entry.Page.ID)
	if entry.Page.Kind == "memo" || entry.Page.Kind == "todo" || purging {
		return nil, httpx.Fail(404, "页面不存在。", "not_found")
	}
	if _, err := s.deps.Store.ScopeQ(q, actor, externalScope(entry.Scope), true); err != nil {
		return nil, err
	}
	return entry, nil
}

func (s *Service) resolveLifecycleTargetsQ(q store.Querier, actor store.Actor, pageIDs []string) (*lifecycleTargets, error) {
	seen := map[string]bool{}
	var unique []string
	loaded := make(map[string]*LoadedPage)
	for _, pid := range pageIDs {
		entry, err := s.loadWritableLifecyclePageQ(q, actor, pid)
		if err != nil {
			return nil, err
		}
		cid := entry.Page.ID
		if seen[cid] {
			continue
		}
		seen[cid] = true
		unique = append(unique, cid)
		loaded[cid] = entry
	}
	allPages, err := s.ProjectPagesQ(q, actor, "")
	if err != nil {
		return nil, err
	}
	return &lifecycleTargets{uniqueIDs: unique, loaded: loaded, allPages: allPages}, nil
}

func (s *Service) verifyLifecycleReplayQ(b *collab.Batch, actor store.Actor, cached Reply) error {
	for _, pid := range cached.PageIDs {
		cur, err := s.LoadPageQ(b.Tx, actor, pid, false)
		if err != nil {
			return err
		}
		if _, err := s.deps.Store.ScopeQ(b.Tx, actor, externalScope(cur.Scope), true); err != nil {
			return err
		}
		if _, purging := s.deps.Store.PageTrashStateQ(b.Tx, cur.Scope, pid); purging {
			return httpx.Fail(404, "页面不存在。", "not_found")
		}
	}
	return nil
}

func (s *Service) assertLifecycleWritableQ(q store.Querier, actor store.Actor, entry *LoadedPage, allowKBHome bool) error {
	st := s.deps.Store
	kb := st.KnowledgeBaseQ(q, entry.Scope)
	if !allowKBHome && kb != nil && kb.HomePageID == entry.Page.ID {
		return badReq("团队知识库首页不能移入回收站或单独归档。")
	}
	if !strings.HasPrefix(entry.Scope, "user:") && kb == nil && entry.Page.ShareSpaceID == entry.Scope && !st.OwnsScopeQ(q, actor, entry.Scope) {
		return httpx.Fail(403, "只有所有者可以移入、归档或恢复共享根页面。", "owner_required")
	}
	return nil
}

func (s *Service) applyLifecyclePatchBatchTx(
	b *collab.Batch,
	actor store.Actor,
	eligible []string,
	loaded map[string]*LoadedPage,
	allPages map[string]*core.NotePage,
	action string,
	patchFields store.Row,
	now string,
) (int, error) {
	st := s.deps.Store
	author := actor.AsAuthor()
	var writes []store.Write
	affected := map[string]bool{}
	for _, pid := range eligible {
		entry := loaded[pid]
		base, err := st.RecordQ(b.Tx, entry.Scope, "pages", pid)
		if err != nil || base == nil {
			return 0, httpx.Fail(404, "页面不存在。", "not_found")
		}
		patch := make(store.Row, len(patchFields)+2)
		for k, v := range patchFields {
			patch[k] = v
		}
		patch["updated_at"] = now
		patch["updated_by"] = author
		writes = append(writes, store.Write{
			Scope:      externalScope(entry.Scope),
			Collection: "pages",
			ID:         pid,
			Action:     "patch",
			Base:       base,
			Patch:      patch,
		})
		affected[pid] = true
		for _, descID := range core.DescendantPageIDs(allPages, pid) {
			if !core.InTrash(allPages, descID) {
				affected[descID] = true
			}
		}
	}
	if len(writes) > 0 {
		if _, err := s.applyWritesTx(b, actor, writes); err != nil {
			return 0, err
		}
	}
	for _, pid := range eligible {
		recordTokenEventQ(b.Tx, actor.TokenID, action, pid, loaded[pid].Page.Title, nil)
	}
	return len(affected), nil
}

func (s *Service) handleTrashPages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID string   `json:"requestId"`
		PageIDs   []string `json:"pageIds"`
	}
	if err := decodeBody(r, 128<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || len(input.PageIDs) == 0 || len(input.PageIDs) > 200 {
		return badReq("请提供有效的 requestId 与 pageIds。")
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			return s.resolveLifecycleTargetsQ(b.Tx, actor, input.PageIDs)
		},
		func(b *collab.Batch, target any) (Reply, error) {
			t := target.(*lifecycleTargets)
			var allowedRaw, skippedRaw []string
			for _, pid := range t.uniqueIDs {
				if err := s.assertLifecycleWritableQ(b.Tx, actor, t.loaded[pid], false); err != nil {
					return Reply{}, err
				}
				if core.InTrash(t.allPages, pid) {
					skippedRaw = append(skippedRaw, pid)
				} else {
					allowedRaw = append(allowedRaw, pid)
				}
			}
			eligible := core.NormalizeMovedPageIDs(t.allPages, allowedRaw)
			if eligible == nil {
				eligible = []string{}
			}
			skipped := len(core.NormalizeMovedPageIDs(t.allPages, skippedRaw))
			now := httpx.NowISO()
			totalAffected, err := s.applyLifecyclePatchBatchTx(b, actor, eligible, t.loaded, t.allPages, "trash", store.Row{"archived": true, "archived_at": now}, now)
			if err != nil {
				return Reply{}, err
			}
			firstID := t.uniqueIDs[0]
			if len(eligible) > 0 {
				firstID = eligible[0]
			}
			return Reply{
				Status:  200,
				Body:    map[string]any{"ok": true, "trashedIds": eligible, "totalAffected": totalAffected, "skipped": skipped},
				Scope:   t.loaded[firstID].Scope,
				PageIDs: eligible,
			}, nil
		},
		func(b *collab.Batch, cached Reply) error { return s.verifyLifecycleReplayQ(b, actor, cached) },
	)
}

func (s *Service) handleUntrashPages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID string   `json:"requestId"`
		PageIDs   []string `json:"pageIds"`
	}
	if err := decodeBody(r, 128<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || len(input.PageIDs) == 0 || len(input.PageIDs) > 200 {
		return badReq("请提供有效的 requestId 与 pageIds。")
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			return s.resolveLifecycleTargetsQ(b.Tx, actor, input.PageIDs)
		},
		func(b *collab.Batch, target any) (Reply, error) {
			t := target.(*lifecycleTargets)
			st := s.deps.Store
			selectedSet := map[string]bool{}
			for _, id := range t.uniqueIDs {
				selectedSet[id] = true
			}
			personalScope := "user:" + actor.User.ID
			now := httpx.NowISO()
			author := actor.AsAuthor()
			restoredIDs := []string{}
			var writes []store.Write
			var rootAdds []string

			for _, pid := range t.uniqueIDs {
				entry := t.loaded[pid]
				if err := s.assertLifecycleWritableQ(b.Tx, actor, entry, true); err != nil {
					return Reply{}, err
				}
				isDirectArch := entry.Page.Archived != nil && *entry.Page.Archived
				if !isDirectArch && !core.InTrash(t.allPages, pid) {
					return Reply{}, httpx.Fail(409, "页面不在回收站中。", "conflict")
				}
				if entry.Page.ParentID != nil && *entry.Page.ParentID != "" {
					for _, anc := range core.PageAncestry(t.allPages, *entry.Page.ParentID) {
						if core.InTrash(t.allPages, anc.ID) && !selectedSet[anc.ID] {
							return Reply{}, httpx.Fail(409, "父页面仍在回收站中，请先恢复父页面或一并恢复。", "conflict")
						}
					}
				}
				if !isDirectArch {
					continue
				}
				base, err := st.RecordQ(b.Tx, entry.Scope, "pages", pid)
				if err != nil || base == nil {
					return Reply{}, httpx.Fail(404, "页面不存在。", "not_found")
				}
				patch := store.Row{"archived": nil, "archived_at": nil, "updated_at": now, "updated_by": author}
				if entry.Page.ParentID != nil && *entry.Page.ParentID != "" {
					if par, _ := st.RecordQ(b.Tx, entry.Scope, "pages", *entry.Page.ParentID); par == nil {
						kb := st.KnowledgeBaseQ(b.Tx, entry.Scope)
						if kb != nil {
							patch["parent_id"] = kb.HomePageID
						} else {
							patch["parent_id"] = nil
							if entry.Scope == personalScope {
								rootAdds = append(rootAdds, pid)
							}
						}
					}
				}
				writes = append(writes, store.Write{
					Scope: externalScope(entry.Scope), Collection: "pages", ID: pid,
					Action: "patch", Base: base, Patch: patch,
				})
				restoredIDs = append(restoredIDs, pid)
			}

			if len(writes) > 0 {
				if _, err := s.applyWritesTx(b, actor, writes); err != nil {
					return Reply{}, err
				}
			}
			for _, rid := range rootAdds {
				_ = updatePersonalRootsQ(st, b.Tx, personalScope, "add", rid)
			}

			affected := map[string]bool{}
			for _, pid := range restoredIDs {
				affected[pid] = true
				for _, descID := range core.DescendantPageIDs(t.allPages, pid) {
					if dp := t.allPages[descID]; core.InTrash(t.allPages, descID) && (dp == nil || dp.Archived == nil || !*dp.Archived) {
						affected[descID] = true
					}
				}
				recordTokenEventQ(b.Tx, actor.TokenID, "untrash", pid, t.loaded[pid].Page.Title, nil)
			}
			firstID := t.uniqueIDs[0]
			if len(restoredIDs) > 0 {
				firstID = restoredIDs[0]
			}
			return Reply{
				Status:  200,
				Body:    map[string]any{"ok": true, "restoredIds": restoredIDs, "totalAffected": len(affected)},
				Scope:   t.loaded[firstID].Scope,
				PageIDs: restoredIDs,
			}, nil
		},
		func(b *collab.Batch, cached Reply) error { return s.verifyLifecycleReplayQ(b, actor, cached) },
	)
}

func (s *Service) handleArchivePages(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	var input struct {
		RequestID string   `json:"requestId"`
		PageIDs   []string `json:"pageIds"`
		Shelved   *bool    `json:"shelved,omitempty"`
	}
	if err := decodeBody(r, 128<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" || len(input.PageIDs) == 0 || len(input.PageIDs) > 200 {
		return badReq("请提供有效的 requestId 与 pageIds。")
	}
	shelved := true
	if input.Shelved != nil {
		shelved = *input.Shelved
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			return s.resolveLifecycleTargetsQ(b.Tx, actor, input.PageIDs)
		},
		func(b *collab.Batch, target any) (Reply, error) {
			t := target.(*lifecycleTargets)
			for _, pid := range t.uniqueIDs {
				if core.InTrash(t.allPages, pid) {
					return Reply{}, httpx.Fail(409, "回收站中的页面无法调整归档状态。", "conflict")
				}
				if err := s.assertLifecycleWritableQ(b.Tx, actor, t.loaded[pid], false); err != nil {
					return Reply{}, err
				}
			}
			var rawCand []string
			if shelved {
				rawCand = t.uniqueIDs
			} else {
				seen := map[string]bool{}
				for _, pid := range t.uniqueIDs {
					id := pid
					if root := core.ShelvedRoot(t.allPages, pid); root != nil {
						id = root.ID
					}
					if !seen[id] {
						seen[id] = true
						rawCand = append(rawCand, id)
					}
				}
			}
			for _, pid := range rawCand {
				if t.loaded[pid] == nil {
					entry, err := s.loadWritableLifecyclePageQ(b.Tx, actor, pid)
					if err != nil {
						return Reply{}, err
					}
					if err := s.assertLifecycleWritableQ(b.Tx, actor, entry, false); err != nil {
						return Reply{}, err
					}
					t.loaded[pid] = entry
				}
			}
			normalized := rawCand
			if shelved {
				normalized = core.NormalizeMovedPageIDs(t.allPages, rawCand)
			}
			eligible := []string{}
			for _, pid := range normalized {
				curShelved := t.allPages[pid] != nil && t.allPages[pid].Shelved != nil && *t.allPages[pid].Shelved
				if curShelved != shelved {
					eligible = append(eligible, pid)
				}
			}
			skipped := len(normalized) - len(eligible)
			now := httpx.NowISO()
			action := "archive"
			patchFields := store.Row{"shelved": true, "shelved_at": now}
			if !shelved {
				action = "unarchive"
				patchFields = store.Row{"shelved": nil, "shelved_at": nil}
			}
			totalAffected, err := s.applyLifecyclePatchBatchTx(b, actor, eligible, t.loaded, t.allPages, action, patchFields, now)
			if err != nil {
				return Reply{}, err
			}
			firstID := t.uniqueIDs[0]
			if len(eligible) > 0 {
				firstID = eligible[0]
			}
			return Reply{
				Status:  200,
				Body:    map[string]any{"ok": true, "shelved": shelved, "pageIds": eligible, "totalAffected": totalAffected, "skipped": skipped},
				Scope:   t.loaded[firstID].Scope,
				PageIDs: eligible,
			}, nil
		},
		func(b *collab.Batch, cached Reply) error { return s.verifyLifecycleReplayQ(b, actor, cached) },
	)
}

func (s *Service) handleMovePage(w http.ResponseWriter, r *http.Request) error {
	actor, err := s.actor(r)
	if err != nil {
		return err
	}
	pageID := r.PathValue("id")
	var input struct {
		RequestID    string   `json:"requestId"`
		ParentID     *string  `json:"parentId"`
		SidebarOrder *float64 `json:"sidebarOrder,omitempty"`
	}
	if err := decodeBody(r, 64<<10, &input, true); err != nil {
		return err
	}
	if input.RequestID == "" {
		return badReq("缺少 requestId。")
	}
	return s.RunMutation(w, r, actor, input.RequestID, input,
		func(b *collab.Batch) (any, error) {
			if _, err := s.ActivePageQ(b.Tx, actor, pageID, true); err != nil {
				return nil, err
			}
			var targetParent *string
			if input.ParentID != nil {
				if *input.ParentID != "" {
					p, err := s.ActivePageQ(b.Tx, actor, *input.ParentID, true)
					if err != nil {
						return nil, err
					}
					pid := p.Page.ID
					targetParent = &pid
				} else {
					empty := ""
					targetParent = &empty
				}
			}
			return targetParent, nil
		},
		func(b *collab.Batch, target any) (Reply, error) {
			res, err := s.MovePageTreeTx(b, actor, pageID, target.(*string), input.SidebarOrder)
			if err != nil {
				return Reply{}, err
			}
			moved, err := s.LoadPageQ(b.Tx, actor, pageID, false)
			if err != nil {
				return Reply{}, err
			}
			recordTokenEventQ(b.Tx, actor.TokenID, "move", pageID, moved.Page.Title, nil)
			dto, err := s.PageDTOQ(b.Tx, actor, pageID)
			if err != nil {
				return Reply{}, err
			}
			var pid any
			if moved.Page.ParentID != nil {
				pid = *moved.Page.ParentID
			}
			return Reply{
				Status: 200,
				Body: map[string]any{
					"ok":          true,
					"id":          pageID,
					"parentId":    pid,
					"sourceScope": res.SourceScope,
					"targetScope": res.TargetScope,
					"movedPages":  res.MovedPages,
					"page":        dto,
				},
				Scope:   moved.Scope,
				PageIDs: []string{pageID},
			}, nil
		},
		nil,
	)
}
