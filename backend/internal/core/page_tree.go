package core

import (
	"sort"
)

/* ── Page Tree (src/core/page-tree.ts) ───────────────────────────────────── */

// PageAncestry returns the chain from top-level ancestor down to pageId (cycle-safe).
func PageAncestry(pages map[string]*NotePage, pageID string) []*NotePage {
	if pageID == "" {
		return []*NotePage{}
	}
	var trail []*NotePage
	seen := make(map[string]struct{})
	cur := pages[pageID]
	for cur != nil && cur.ID != "" {
		if _, dup := seen[cur.ID]; dup {
			break
		}
		seen[cur.ID] = struct{}{}
		trail = append(trail, cur)
		if cur.ParentID != nil && *cur.ParentID != "" {
			cur = pages[*cur.ParentID]
		} else {
			cur = nil
		}
	}
	// Reverse to top-down order.
	for i, j := 0, len(trail)-1; i < j; i, j = i+1, j-1 {
		trail[i], trail[j] = trail[j], trail[i]
	}
	return trail
}

// IsRow reports whether page is a row inside a database page.
func IsRow(pages map[string]*NotePage, page *NotePage) bool {
	if page == nil || page.ParentID == nil || *page.ParentID == "" {
		return false
	}
	parent := pages[*page.ParentID]
	return parent != nil && parent.Kind == "database"
}

// BodyHolds matches src/core/page-tree.ts bodyHolds.
func BodyHolds(tree BlockTree) bool {
	for _, blk := range tree.ByID {
		if blk.Kind != "text" || InlinePlainText(blk.Content) != "" {
			return true
		}
	}
	return false
}

// PageHolders returns IDs of pages that hold at least one non-trashed child page.
func PageHolders(pages map[string]*NotePage) map[string]struct{} {
	trashed := TrashedPageIDs(pages)
	holders := make(map[string]struct{})
	for _, page := range pages {
		if page != nil && page.ParentID != nil && *page.ParentID != "" {
			if _, isTrashed := trashed[page.ID]; !isTrashed {
				holders[*page.ParentID] = struct{}{}
			}
		}
	}
	return holders
}

// IsBareRow matches src/core/page-tree.ts isBareRow.
func IsBareRow(pages map[string]*NotePage, page *NotePage) bool {
	if page == nil || !IsRow(pages, page) || page.Icon != "" || page.IconImage != nil || page.Cover != "" || page.CoverImage != nil {
		return false
	}
	if _, hasChildren := PageHolders(pages)[page.ID]; hasChildren {
		return false
	}
	if page.BlockTree == nil {
		return false
	}
	return !BodyHolds(*page.BlockTree)
}

// DescendantPageIDs returns every descendant page ID under rootId (BFS, cycle-safe).
func DescendantPageIDs(pages map[string]*NotePage, rootID string) []string {
	children := make(map[string][]string)
	ids := make([]string, 0, len(pages))
	for id := range pages {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		p := pages[id]
		if p == nil || p.ParentID == nil || *p.ParentID == "" {
			continue
		}
		children[*p.ParentID] = append(children[*p.ParentID], p.ID)
	}
	var result []string
	seen := map[string]struct{}{rootID: {}}
	queue := []string{rootID}
	for len(queue) > 0 {
		var next []string
		for _, id := range queue {
			for _, ch := range children[id] {
				if _, ok := seen[ch]; ok {
					continue
				}
				seen[ch] = struct{}{}
				result = append(result, ch)
				next = append(next, ch)
			}
		}
		queue = next
	}
	return result
}

// NormalizeMovedPageIDs matches src/core/page-tree.ts normalizeMovedPageIds.
func NormalizeMovedPageIDs(pages map[string]*NotePage, pageIDs []string) []string {
	var valid []string
	seen := make(map[string]struct{})
	for _, id := range pageIDs {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		if pages[id] == nil {
			continue
		}
		seen[id] = struct{}{}
		valid = append(valid, id)
	}
	if len(valid) <= 1 {
		return valid
	}
	selected := make(map[string]struct{}, len(valid))
	for _, id := range valid {
		selected[id] = struct{}{}
	}
	out := make([]string, 0, len(valid))
	for _, id := range valid {
		anc := PageAncestry(pages, id)
		covered := false
		for i := 0; i < len(anc)-1; i++ {
			if _, ok := selected[anc[i].ID]; ok {
				covered = true
				break
			}
		}
		if !covered {
			out = append(out, id)
		}
	}
	return out
}

// SpaceOfPage returns the nearest ancestor (or self) share_space_id, or empty string if personal.
func SpaceOfPage(pages map[string]*NotePage, pageID string) string {
	anc := PageAncestry(pages, pageID)
	for i := len(anc) - 1; i >= 0; i-- {
		if anc[i].ShareSpaceID != "" {
			return anc[i].ShareSpaceID
		}
	}
	return ""
}

// IsHomed matches src/core/page-tree.ts isHomed.
func IsHomed(pages map[string]*NotePage, pageID string) bool {
	page := pages[pageID]
	if page == nil || page.ID == "" {
		return false
	}
	if page.ParentID == nil || *page.ParentID == "" || page.ShareSpaceID != "" {
		return true
	}
	parent := pages[*page.ParentID]
	if parent == nil || parent.ID == "" {
		return false
	}
	if parent.ParentID == nil || *parent.ParentID == "" || parent.ShareSpaceID != "" {
		return true
	}
	if parent.ID == page.ID {
		return false
	}
	seen := map[string]struct{}{page.ID: {}, parent.ID: {}}
	cur := pages[*parent.ParentID]
	for cur != nil && cur.ID != "" {
		if _, dup := seen[cur.ID]; dup {
			return false
		}
		if cur.ParentID == nil || *cur.ParentID == "" || cur.ShareSpaceID != "" {
			return true
		}
		seen[cur.ID] = struct{}{}
		cur = pages[*cur.ParentID]
	}
	return false
}

// WithoutUnhomed removes pages that have no reachable root or shared ancestor.
func WithoutUnhomed(state WorkspaceState) WorkspaceState {
	var lost []string
	for id := range state.Pages {
		if !IsHomed(state.Pages, id) {
			lost = append(lost, id)
		}
	}
	if len(lost) == 0 {
		return state
	}
	pages := make(map[string]*NotePage, len(state.Pages)-len(lost))
	lostSet := make(map[string]struct{}, len(lost))
	for _, id := range lost {
		lostSet[id] = struct{}{}
	}
	for id, p := range state.Pages {
		if _, rm := lostSet[id]; !rm {
			pages[id] = p
		}
	}
	state.Pages = pages
	return state
}

func ancestorMarkedSet(pages map[string]*NotePage, pred func(*NotePage) bool) map[string]struct{} {
	result := make(map[string]struct{})
	resolved := make(map[string]struct{})
	for _, page := range pages {
		if page == nil || page.ID == "" {
			continue
		}
		if _, ok := resolved[page.ID]; ok {
			continue
		}
		var chain []*NotePage
		visiting := make(map[string]struct{})
		cur := page
		hit := false
		for cur != nil && cur.ID != "" {
			if _, ok := visiting[cur.ID]; ok {
				break
			}
			if _, ok := resolved[cur.ID]; ok {
				_, hit = result[cur.ID]
				break
			}
			visiting[cur.ID] = struct{}{}
			chain = append(chain, cur)
			if pred(cur) {
				hit = true
				break
			}
			if cur.ParentID != nil && *cur.ParentID != "" {
				cur = pages[*cur.ParentID]
			} else {
				cur = nil
			}
		}
		for _, item := range chain {
			resolved[item.ID] = struct{}{}
			if hit {
				result[item.ID] = struct{}{}
			}
		}
	}
	return result
}

func PurgingPageIDs(pages map[string]*NotePage) map[string]struct{} {
	return ancestorMarkedSet(pages, func(p *NotePage) bool { return boolVal(p.Purging) })
}

func TrashedPageIDs(pages map[string]*NotePage) map[string]struct{} {
	return ancestorMarkedSet(pages, func(p *NotePage) bool { return boolVal(p.Archived) || boolVal(p.Purging) })
}

func ShelvedPageIDs(pages map[string]*NotePage) map[string]struct{} {
	return ancestorMarkedSet(pages, func(p *NotePage) bool { return boolVal(p.Shelved) })
}

func hasAncestorMark(pages map[string]*NotePage, pageID string, pred func(*NotePage) bool) bool {
	if pageID == "" {
		return false
	}
	cur := pages[pageID]
	var seen map[string]struct{}
	for hops := 0; cur != nil && cur.ID != ""; hops++ {
		if pred(cur) {
			return true
		}
		if hops >= 16 {
			if seen == nil {
				seen = make(map[string]struct{}, 8)
			}
			if _, dup := seen[cur.ID]; dup {
				return false
			}
			seen[cur.ID] = struct{}{}
		}
		if cur.ParentID == nil || *cur.ParentID == "" {
			return false
		}
		cur = pages[*cur.ParentID]
	}
	return false
}

func IsPurging(pages map[string]*NotePage, pageID string) bool {
	return hasAncestorMark(pages, pageID, func(p *NotePage) bool { return boolVal(p.Purging) })
}

func InTrash(pages map[string]*NotePage, pageID string) bool {
	return hasAncestorMark(pages, pageID, func(p *NotePage) bool { return boolVal(p.Archived) || boolVal(p.Purging) })
}

func IsShelved(pages map[string]*NotePage, pageID string) bool {
	return hasAncestorMark(pages, pageID, func(p *NotePage) bool { return boolVal(p.Shelved) })
}

// ShelvedRoot returns the outermost shelved ancestor of pageID (or nil).
func ShelvedRoot(pages map[string]*NotePage, pageID string) *NotePage {
	if pageID == "" || InTrash(pages, pageID) {
		return nil
	}
	for _, p := range PageAncestry(pages, pageID) {
		if boolVal(p.Shelved) {
			return p
		}
	}
	return nil
}

// SubtreeDescendantCounts computes non-purging descendant counts for all pages in O(N).
func SubtreeDescendantCounts(pages map[string]*NotePage) map[string]int {
	purging := PurgingPageIDs(pages)
	children := make(map[string][]string)
	var allIDs []string
	for _, p := range pages {
		if p == nil || p.ID == "" {
			continue
		}
		if _, ok := purging[p.ID]; ok {
			continue
		}
		allIDs = append(allIDs, p.ID)
		if p.ParentID != nil && *p.ParentID != "" && pages[*p.ParentID] != nil {
			if _, ok := purging[*p.ParentID]; !ok {
				children[*p.ParentID] = append(children[*p.ParentID], p.ID)
			}
		}
	}
	counts := make(map[string]int, len(allIDs))
	type frame struct {
		id      string
		visited bool
	}
	var stack []frame
	for _, id := range allIDs {
		pid := pages[id].ParentID
		if pid == nil || *pid == "" || pages[*pid] == nil {
			stack = append(stack, frame{id: id})
		} else if _, ok := purging[*pid]; ok {
			stack = append(stack, frame{id: id})
		}
	}
	for len(stack) > 0 {
		f := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if f.visited {
			total := 0
			for _, cid := range children[f.id] {
				total += 1 + counts[cid]
			}
			counts[f.id] = total
		} else if _, done := counts[f.id]; !done {
			stack = append(stack, frame{id: f.id, visited: true})
			for _, cid := range children[f.id] {
				if _, done := counts[cid]; !done {
					stack = append(stack, frame{id: cid})
				}
			}
		}
	}
	for _, id := range allIDs {
		if _, done := counts[id]; done {
			continue
		}
		seen := map[string]struct{}{id: {}}
		queue := []string{id}
		total := 0
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			for _, cid := range children[cur] {
				if _, ok := seen[cid]; ok {
					continue
				}
				seen[cid] = struct{}{}
				total++
				queue = append(queue, cid)
			}
		}
		counts[id] = total
	}
	return counts
}

// DescendantCount returns the number of non-purging descendants under pageID.
func DescendantCount(pages map[string]*NotePage, pageID string) int {
	return SubtreeDescendantCounts(pages)[pageID]
}

// IsOwnedOrdinarySharedRoot matches src/core/page-tree.ts isOwnedOrdinarySharedRoot.
func IsOwnedOrdinarySharedRoot(pages map[string]*NotePage, spaces map[string]PermissionSpace, pageID string) bool {
	p := pages[pageID]
	if p == nil || p.ShareSpaceID == "" {
		return false
	}
	sp, ok := spaces[p.ShareSpaceID]
	return ok && sp.KnowledgeBase == nil && sp.Role == "owner"
}

// HasSharedDescendant matches src/core/page-tree.ts hasSharedDescendant.
func HasSharedDescendant(pages map[string]*NotePage, pageID, excludeSpaceID string) bool {
	for _, did := range DescendantPageIDs(pages, pageID) {
		if p := pages[did]; p != nil && p.ShareSpaceID != "" && p.ShareSpaceID != excludeSpaceID {
			return true
		}
	}
	return false
}

// CanMovePage matches src/core/page-tree.ts canMovePage.
// Pass targetSet=false when targetId is omitted (checking if page can move anywhere).
func CanMovePage(pages map[string]*NotePage, spaces map[string]PermissionSpace, pageID string, targetID *string, targetSet bool) bool {
	editable := func(id string) bool {
		spID := SpaceOfPage(pages, id)
		if spID == "" {
			return true
		}
		sp, ok := spaces[spID]
		return ok && sp.Role != "viewer" && (sp.KnowledgeBase == nil || !sp.KnowledgeBase.Archived)
	}
	page := pages[pageID]
	if page == nil || InTrash(pages, pageID) || !editable(pageID) {
		return false
	}
	sameParent := func(a, b *string) bool {
		if a == nil && b == nil {
			return true
		}
		if a == nil || b == nil {
			return false
		}
		return *a == *b
	}
	if page.ShareSpaceID != "" {
		if !IsOwnedOrdinarySharedRoot(pages, spaces, pageID) {
			return false
		}
		if !targetSet {
			return true
		}
		if sameParent(page.ParentID, targetID) {
			return false
		}
		if targetID != nil && *targetID != "" {
			target := pages[*targetID]
			if target == nil || target.Kind != "document" || InTrash(pages, *targetID) || !editable(*targetID) {
				return false
			}
			if SpaceOfPage(pages, *targetID) != "" {
				return false
			}
			for _, anc := range PageAncestry(pages, *targetID) {
				if anc.ID == pageID {
					return false
				}
			}
		}
		return true
	}
	if !targetSet {
		return true
	}
	if sameParent(page.ParentID, targetID) {
		return false
	}
	if targetID != nil && *targetID != "" {
		target := pages[*targetID]
		if target == nil || target.Kind == "app" || target.Kind == "canvas" || target.Kind == "typst" || target.Kind == "slides" || !editable(*targetID) {
			return false
		}
		if target.Kind == "database" && page.Kind != "document" {
			return false
		}
		if InTrash(pages, *targetID) {
			return false
		}
		for _, anc := range PageAncestry(pages, *targetID) {
			if anc.ID == pageID {
				return false
			}
		}
	}
	from := SpaceOfPage(pages, pageID)
	to := ""
	if targetID != nil && *targetID != "" {
		to = SpaceOfPage(pages, *targetID)
	}
	if from != to {
		if from != "" && spaces[from].KnowledgeBase != nil {
			return false
		}
		if to != "" && spaces[to].KnowledgeBase != nil {
			return false
		}
		if from != "" && spaces[from].Role != "owner" {
			return false
		}
		if to != "" && spaces[to].Role != "owner" {
			return false
		}
		if to != "" && HasSharedDescendant(pages, pageID, to) {
			return false
		}
	}
	return true
}

// CanTrashPage matches src/core/page-tree.ts canTrashPage.
func CanTrashPage(pages map[string]*NotePage, spaces map[string]PermissionSpace, pageID string) bool {
	page := pages[pageID]
	if page == nil || InTrash(pages, pageID) {
		return false
	}
	spID := SpaceOfPage(pages, pageID)
	role := "owner"
	var kb *PermissionKB
	if spID != "" {
		sp := spaces[spID]
		role = sp.Role
		kb = sp.KnowledgeBase
	}
	if role == "viewer" || (kb != nil && (kb.Archived || kb.HomePageID == pageID)) {
		return false
	}
	return page.ShareSpaceID == "" || role == "owner"
}

// CanDeletePage matches src/core/page-tree.ts canDeletePage.
func CanDeletePage(pages map[string]*NotePage, spaces map[string]PermissionSpace, pageID string) bool {
	page := pages[pageID]
	if page == nil || IsPurging(pages, pageID) {
		return false
	}
	spID := SpaceOfPage(pages, pageID)
	if spID == "" {
		return true
	}
	sp, ok := spaces[spID]
	if !ok || sp.Role == "viewer" || (sp.KnowledgeBase != nil && sp.KnowledgeBase.Archived) {
		return false
	}
	if sp.KnowledgeBase == nil {
		return page.ShareSpaceID == "" || sp.Role == "owner"
	}
	return sp.KnowledgeBase.HomePageID != pageID && (sp.Role == "owner" || sp.Role == "admin")
}

/* ── Versions (src/core/versions.ts) ─────────────────────────────────────── */

// RestoredPage matches src/core/versions.ts restoredPage.
func RestoredPage(snapshot, current NotePage) NotePage {
	raw, _ := MarshalJSONNoEscape(snapshot)
	var out NotePage
	_ = unmarshalStruct(raw, &out)
	out.ParentID = current.ParentID
	out.RowOrder = current.RowOrder
	out.SidebarOrder = current.SidebarOrder
	out.Archived = current.Archived
	out.ArchivedAt = current.ArchivedAt
	out.Shelved = current.Shelved
	out.ShelvedAt = current.ShelvedAt
	out.ShareSpaceID = current.ShareSpaceID
	return out
}

func samePageContent(left, right NotePage) bool {
	l := left
	r := right
	l.UpdatedAt, l.UpdatedBy = "", ""
	r.UpdatedAt, r.UpdatedBy = "", ""
	lb, _ := MarshalJSONNoEscape(l)
	rb, _ := MarshalJSONNoEscape(r)
	return string(lb) == string(rb)
}

// IsCurrentVersion matches src/core/versions.ts isCurrent.
func IsCurrentVersion(version PageVersion, page NotePage) bool {
	return samePageContent(RestoredPage(version.Snapshot, page), page)
}

// VersionList returns a page's checkpoints ordered oldest first.
func VersionList(versions map[string]*PageVersion) []*PageVersion {
	out := make([]*PageVersion, 0, len(versions))
	for _, v := range versions {
		if v != nil {
			out = append(out, v)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// VersionWrite is a mutation produced by VersionWrites.
type VersionWrite struct {
	Type  string       `json:"type"`
	Path  []string     `json:"path"`
	Value *PageVersion `json:"value,omitempty"`
}

// VersionWrites matches src/core/versions.ts versionWrites.
// Returns (nil, false) when the checkpoint exceeds HistoryBudgetByte.
func VersionWrites(pageID string, versions map[string]*PageVersion, next PageVersion) ([]VersionWrite, bool) {
	if JSONBytes(next) > HistoryBudgetByte {
		return nil, false
	}
	nowT, nowOK := parseJSDate(next.CreatedAt)
	list := VersionList(versions)
	var latest *PageVersion
	if len(list) > 0 {
		latest = list[len(list)-1]
	}
	if !next.Pinned && latest != nil && samePageContent(latest.Snapshot, next.Snapshot) {
		return []VersionWrite{}, true
	}
	checkpoint := next
	if latest != nil && latest.AuthorID == next.AuthorID && !latest.Restored && !next.Restored && !latest.Pinned && !next.Pinned {
		if latT, latOK := parseJSDate(latest.CreatedAt); nowOK && latOK {
			diffMS := nowT.Sub(latT).Milliseconds()
			if diffMS >= 0 && diffMS < HistoryCoalesceMS {
				checkpoint.ID = latest.ID
				checkpoint.CreatedAt = latest.CreatedAt
			}
		}
	}
	return []VersionWrite{{
		Type:  "set",
		Path:  []string{"versions", pageID, checkpoint.ID},
		Value: &checkpoint,
	}}, true
}

func unmarshalStruct(raw []byte, dst any) error {
	return jsonUnmarshal(raw, dst)
}
