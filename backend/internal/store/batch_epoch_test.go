package store

import (
	"testing"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

func TestRawPageMetadataDoesNotResetCollabEpoch(t *testing.T) {
	t.Parallel()
	st, err := Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	now := httpx.NowISO()
	_, _ = st.DB.Exec(`INSERT INTO users(id,handle,display_name,password_hash,site_role,created_at) VALUES('u1','alice','Alice','x','admin',?)`, now)
	alice := Actor{User: User{ID: "u1", Handle: "alice", DisplayName: "Alice", SiteRole: "admin"}}

	pageID := "abcd1234"
	blockID := "b1"
	blockRecID := BlockRecordID(pageID, blockID)
	pageRow := Row{
		"id":            pageID,
		"kind":          "document",
		"title_content": []any{map[string]any{"text": "标题"}},
		"icon":          "",
		"created_at":    now,
		"updated_at":    now,
		"created_by":    "Alice",
		"updated_by":    "Alice",
	}
	blockRow := Row{
		"id":      blockID,
		"page":    pageID,
		"kind":    "text",
		"order":   1024,
		"content": []any{map[string]any{"text": "前半后半"}},
	}

	if _, err := st.ApplyBatch(alice, []Write{
		{Scope: "personal", Collection: "pages", ID: pageID, Action: "put", Value: pageRow},
		{Scope: "personal", Collection: "blocks", ID: blockRecID, Action: "put", Value: blockRow},
	}, "init-1"); err != nil {
		t.Fatalf("init batch: %v", err)
	}

	beforeMeta, err := st.Collab.PageMeta("user:u1", pageID)
	if err != nil {
		t.Fatalf("PageMeta before: %v", err)
	}

	// Non-body page metadata patch (full_width/icon/cover/font/sidebar_order/pinned/shelved/archived)
	// must NOT rotate epoch, so a concurrent structural pageOp on the same epoch succeeds.
	metaPatch := Row{
		"full_width":    true,
		"icon":          "✨",
		"cover":         "slate",
		"font":          "serif",
		"sidebar_order": 2048,
		"shelved":       true,
		"updated_at":    httpx.NowISO(),
	}
	if _, err := st.ApplyBatch(alice, []Write{
		{Scope: "personal", Collection: "pages", ID: pageID, Action: "patch", Patch: metaPatch, Base: pageRow},
	}, "meta-1"); err != nil {
		t.Fatalf("metadata patch: %v", err)
	}

	afterMeta, err := st.Collab.PageMeta("user:u1", pageID)
	if err != nil {
		t.Fatalf("PageMeta after meta: %v", err)
	}
	if afterMeta.Epoch != beforeMeta.Epoch {
		t.Fatalf("non-body metadata rotated epoch: before=%s after=%s", beforeMeta.Epoch, afterMeta.Epoch)
	}

	// Concurrent split_block submitted with beforeMeta.Epoch must commit cleanly without 409 epoch_conflict.
	res, err := st.ApplyBatch(alice, nil, "split-1", collab.PageOpSubmission{
		Scope:   "personal",
		PageID:  pageID,
		Epoch:   beforeMeta.Epoch,
		BaseSeq: beforeMeta.Seq,
		Ops: []ot.PageOp{{
			"type":       "split_block",
			"blockId":    blockID,
			"offset":     2,
			"newBlockId": "b2",
			"newKind":    "text",
		}},
	})
	if err != nil {
		t.Fatalf("concurrent split_block after metadata write failed: %v", err)
	}
	if len(res.PageResults) != 1 || res.PageResults[0].Epoch != beforeMeta.Epoch || res.PageResults[0].Seq != 1 {
		t.Fatalf("unexpected split result: %+v", res.PageResults)
	}

	// Raw title_content patch MUST still rotate epoch to protect OT coordinates.
	currentPage, err := st.RecordQ(st.DB, "user:u1", "pages", pageID)
	if err != nil {
		t.Fatalf("load page: %v", err)
	}
	if _, err := st.ApplyBatch(alice, []Write{
		{
			Scope: "personal", Collection: "pages", ID: pageID, Action: "patch",
			Patch: Row{"title_content": []any{map[string]any{"text": "新标题"}}},
			Base:  currentPage,
		},
	}, "title-raw-1"); err != nil {
		t.Fatalf("raw title_content patch: %v", err)
	}
	afterTitleMeta, err := st.Collab.PageMeta("user:u1", pageID)
	if err != nil {
		t.Fatalf("PageMeta after title: %v", err)
	}
	if afterTitleMeta.Epoch == beforeMeta.Epoch {
		t.Fatalf("raw title_content write failed to rotate epoch (still %s)", afterTitleMeta.Epoch)
	}

	// Raw block write MUST also rotate epoch.
	currentBlock, err := st.RecordQ(st.DB, "user:u1", "blocks", blockRecID)
	if err != nil {
		t.Fatalf("load block: %v", err)
	}
	if _, err := st.ApplyBatch(alice, []Write{
		{
			Scope: "personal", Collection: "blocks", ID: blockRecID, Action: "patch",
			Patch: Row{"content": []any{map[string]any{"text": "覆写"}}},
			Base:  currentBlock,
		},
	}, "block-raw-1"); err != nil {
		t.Fatalf("raw block patch: %v", err)
	}
	afterBlockMeta, err := st.Collab.PageMeta("user:u1", pageID)
	if err != nil {
		t.Fatalf("PageMeta after block: %v", err)
	}
	if afterBlockMeta.Epoch == afterTitleMeta.Epoch {
		t.Fatalf("raw block write failed to rotate epoch (still %s)", afterBlockMeta.Epoch)
	}
}
