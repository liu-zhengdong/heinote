package core

import (
	"fmt"
	"testing"
	"time"
)

func TestPageTreeMarkChecksLinearAndCycleSafe(t *testing.T) {
	t.Parallel()
	const n = 5000
	pages := make(map[string]*NotePage, n+4)
	tVal := true
	rootTrash := "root_trash"
	rootShelved := "root_shelved"
	rootPurge := "root_purge"
	pages[rootTrash] = &NotePage{ID: rootTrash, Kind: "document", Archived: &tVal}
	pages[rootShelved] = &NotePage{ID: rootShelved, Kind: "document", Shelved: &tVal}
	pages[rootPurge] = &NotePage{ID: rootPurge, Kind: "document", Purging: &tVal}

	for i := 0; i < n; i++ {
		id := fmt.Sprintf("p_%04d", i)
		var parent string
		switch i % 10 {
		case 0:
			parent = rootTrash
		case 1:
			parent = rootShelved
		case 2:
			parent = rootPurge
		default:
			if i >= 10 {
				parent = fmt.Sprintf("p_%04d", i/4)
			}
		}
		var pid *string
		if parent != "" {
			p := parent
			pid = &p
		}
		pages[id] = &NotePage{ID: id, Kind: "document", ParentID: pid}
	}

	// Cycle of length 20 must terminate cleanly without infinite loop.
	for i := 0; i < 20; i++ {
		id := fmt.Sprintf("cyc_%02d", i)
		next := fmt.Sprintf("cyc_%02d", (i+1)%20)
		pages[id] = &NotePage{ID: id, Kind: "document", ParentID: &next}
	}
	if InTrash(pages, "cyc_00") || IsPurging(pages, "cyc_00") || IsShelved(pages, "cyc_00") {
		t.Fatal("unmarked cycle must return false")
	}

	start := time.Now()
	trashedCnt, shelvedCnt, purgingCnt := 0, 0, 0
	for id := range pages {
		if InTrash(pages, id) {
			trashedCnt++
		}
		if IsShelved(pages, id) {
			shelvedCnt++
		}
		if IsPurging(pages, id) {
			purgingCnt++
		}
	}
	elapsed := time.Since(start)
	if trashedCnt != len(TrashedPageIDs(pages)) || shelvedCnt != len(ShelvedPageIDs(pages)) || purgingCnt != len(PurgingPageIDs(pages)) {
		t.Fatalf("mismatch vs batch sets: got (%d,%d,%d) want (%d,%d,%d)",
			trashedCnt, shelvedCnt, purgingCnt,
			len(TrashedPageIDs(pages)), len(ShelvedPageIDs(pages)), len(PurgingPageIDs(pages)))
	}
	if elapsed > 200*time.Millisecond {
		t.Fatalf("5000-page mark checks regressed to quadratic: took %v", elapsed)
	}
}
