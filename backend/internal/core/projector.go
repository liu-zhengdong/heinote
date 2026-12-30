package core

import (
	"math"
	"sort"
)

/* ── Projector (src/platform/records.ts Projector) ────────────────────────── */

// Projector builds a WorkspaceState from per-plane raw records.
type Projector struct {
	PagePlanes map[string]string
}

// NewProjector creates a Projector.
func NewProjector() *Projector {
	return &Projector{PagePlanes: map[string]string{}}
}

type chosenPage struct {
	plane  string
	fields *NotePage
}

type rawBlockItem struct {
	blockID string
	value   Row
}

type groupedPlaneRecords struct {
	blocks map[string]map[string][]rawBlockItem
	parts  map[string]map[string]map[string][]any
	events map[string]map[string][]Row
}

func chooseProjectedPages(planes map[string]PlaneRecords, personal PlaneRecords) map[string]chosenPage {
	chosen := make(map[string]chosenPage)
	for id, val := range personal.Pages {
		if fields := PageFieldsOfRecord(id, val); fields != nil {
			chosen[id] = chosenPage{plane: PersonalPlane, fields: fields}
		}
	}
	var otherPlanes []string
	for plane := range planes {
		if plane != PersonalPlane {
			otherPlanes = append(otherPlanes, plane)
		}
	}
	sort.Strings(otherPlanes)

	for _, plane := range otherPlanes {
		records := planes[plane]
		read := make(map[string]*NotePage, len(records.Pages))
		for id, val := range records.Pages {
			if fields := PageFieldsOfRecord(id, val); fields != nil {
				read[id] = fields
			}
		}
		claimed := func(id string) bool {
			own, exists := chosen[id]
			if !exists {
				return false
			}
			return !(own.plane == PersonalPlane && own.fields.ShareSpaceID == plane)
		}
		admitted := make(map[string]*NotePage)
		var frontier []string
		for id, fields := range read {
			if fields.ShareSpaceID == plane && !claimed(id) {
				admitted[id] = fields
				frontier = append(frontier, id)
			}
		}
		for len(frontier) > 0 {
			parents := make(map[string]struct{}, len(frontier))
			for _, id := range frontier {
				parents[id] = struct{}{}
			}
			frontier = nil
			for id, fields := range read {
				if _, already := admitted[id]; already || claimed(id) || fields.ShareSpaceID != "" || fields.ParentID == nil {
					continue
				}
				if _, under := parents[*fields.ParentID]; !under {
					continue
				}
				admitted[id] = fields
				frontier = append(frontier, id)
			}
		}
		for id, fields := range admitted {
			own, hasOwn := chosen[id]
			parentID := fields.ParentID
			if fields.ShareSpaceID == plane {
				if hasOwn {
					parentID = own.fields.ParentID
				} else {
					parentID = nil
				}
			}
			cp := *fields
			cp.ParentID = parentID
			chosen[id] = chosenPage{plane: plane, fields: &cp}
		}
	}
	return chosen
}

func groupPlaneRecords(planes map[string]PlaneRecords) groupedPlaneRecords {
	g := groupedPlaneRecords{
		blocks: make(map[string]map[string][]rawBlockItem),
		parts:  make(map[string]map[string]map[string][]any),
		events: make(map[string]map[string][]Row),
	}
	for plane, records := range planes {
		if len(records.Blocks) > 0 {
			bm := make(map[string][]rawBlockItem)
			for id, val := range records.Blocks {
				if pid, bid, valid := ParseBlockRecordID(id); valid {
					bm[pid] = append(bm[pid], rawBlockItem{blockID: bid, value: val})
				}
			}
			g.blocks[plane] = bm
		}
		if len(records.Versions) > 0 {
			pm := make(map[string]map[string][]any)
			for id, val := range records.Versions {
				if pid, vid, _, valid := ParseHistoryID(id); valid {
					if pm[pid] == nil {
						pm[pid] = make(map[string][]any)
					}
					pm[pid][vid] = append(pm[pid][vid], val)
				}
			}
			g.parts[plane] = pm
		}
		if len(records.PageEvents) > 0 {
			em := make(map[string][]Row)
			for id, val := range records.PageEvents {
				if pid, _, valid := ParseEventID(id); valid {
					em[pid] = append(em[pid], val)
				}
			}
			g.events[plane] = em
		}
	}
	return g
}

func decodePageEvent(pageID string, val Row) *PageEvent {
	evID, _ := val["event"].(string)
	if evID == "" {
		return nil
	}
	var avatarPtr *string
	if av, ok := val["author_avatar_url"].(string); ok && av != "" {
		avatarPtr = strPtr(av)
	}
	targets := []string{}
	if arr, ok := val["targets"].([]any); ok {
		targets = make([]string, 0, len(arr))
		for _, item := range arr {
			if s, ok := item.(string); ok {
				targets = append(targets, s)
			}
		}
	}
	merged := 1
	if m, ok := asFiniteFloat(val["merged"]); ok && !math.IsNaN(m) {
		merged = int(m)
	}
	authorID, _ := val["author_id"].(string)
	authorName, _ := val["author_name"].(string)
	label, _ := val["label"].(string)
	createdAt, _ := val["created_at"].(string)
	return &PageEvent{
		ID:              evID,
		PageID:          pageID,
		AuthorID:        authorID,
		AuthorName:      authorName,
		AuthorAvatarURL: avatarPtr,
		Label:           label,
		Targets:         targets,
		Merged:          merged,
		CreatedAt:       createdAt,
	}
}

// Project matches src/platform/records.ts Projector.project.
// Pass loaded == nil to load all page bodies eagerly; pass non-nil map[plane]map[pageID]bool for UC-48 lazy loading.
func (p *Projector) Project(planes map[string]PlaneRecords, loaded map[string]map[string]bool) WorkspaceState {
	personal, ok := planes[PersonalPlane]
	if !ok {
		personal = EmptyPlane()
	}
	chosen := chooseProjectedPages(planes, personal)
	grouped := groupPlaneRecords(planes)

	p.PagePlanes = make(map[string]string, len(chosen))
	pages := make(map[string]*NotePage, len(chosen))
	versions := make(map[string]map[string]*PageVersion)
	pageEvents := make(map[string]map[string]*PageEvent)

	for id, entry := range chosen {
		p.PagePlanes[id] = entry.plane
		var blocks []*Block
		for _, item := range grouped.blocks[entry.plane][id] {
			if blk := BlockOfRecord(item.blockID, item.value); blk != nil {
				blocks = append(blocks, blk)
			}
		}
		isLoaded := loaded == nil || loaded[entry.plane][id] || len(blocks) > 0
		page := *entry.fields
		if loaded != nil && !isLoaded {
			page.BlockTree = nil
		} else {
			if len(blocks) == 0 && page.Kind != "canvas" && page.Kind != "slides" {
				blkID := "block_" + id + "_root"
				if page.Kind == "typst" {
					blocks = append(blocks, CreateTypstSourceBlock(blkID, "", "main.typ", BlockOrderStep))
				} else {
					blocks = append(blocks, CreateBlock(blkID, "text", CreateBlockOptions{}))
				}
			}
			byID := make(map[string]*Block, len(blocks))
			for _, blk := range blocks {
				byID[blk.ID] = blk
			}
			page.BlockTree = &BlockTree{ByID: byID}
		}
		pages[id] = &page

		for _, parts := range grouped.parts[entry.plane][id] {
			if ver := VersionOfParts(parts); ver != nil {
				if versions[id] == nil {
					versions[id] = make(map[string]*PageVersion)
				}
				versions[id][ver.ID] = ver
			}
		}
		for _, val := range grouped.events[entry.plane][id] {
			if ev := decodePageEvent(id, val); ev != nil {
				if pageEvents[id] == nil {
					pageEvents[id] = make(map[string]*PageEvent)
				}
				pageEvents[id][ev.ID] = ev
			}
		}
	}

	preferences := ReadPreferences(personal.WorkspaceSettings["preferences"])
	roots := []string{}
	if rootsRec := personal.WorkspaceSettings["roots"]; rootsRec != nil {
		if arr, ok := rootsRec["roots"].([]any); ok {
			roots = make([]string, 0, len(arr))
			for _, item := range arr {
				if s, ok := item.(string); ok {
					roots = append(roots, s)
				}
			}
		}
	}

	return WithoutUnhomed(WorkspaceState{
		Pages:       pages,
		Roots:       roots,
		Versions:    versions,
		PageEvents:  pageEvents,
		Preferences: preferences,
	})
}
