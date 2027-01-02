package workspace

import (
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

func TestMaintenancePreservesReferences(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	now := time.Now()
	// Cross-plane preview, historical payload split in the middle of a
	// non-ASCII path, live avatar, chat, and two paths backed by one blob.
	paths := map[string]string{}
	for _, name := range []string{"keep", "alias", "history", "preview", "chat", "avatar", "stale", "grace"} {
		scope := "user:a"
		if name == "avatar" {
			scope = "avatar:a"
		}
		data := name
		if name == "alias" {
			data = "keep"
		}
		h, n, err := f.Store.Files.WriteBlob(strings.NewReader(data), 64)
		workspaceCheck(t, err)
		paths[name] = f.Store.Files.BlobPath(h)
		workspaceCheck(t, f.Store.Files.IndexFile(f.Store.DB, scope, "files/猫-"+name, "text/plain", n, h))
	}
	f.exec(t, `UPDATE files SET created_at='2020' WHERE path!='files/猫-grace';
 INSERT INTO avatars VALUES('a','files/猫-avatar');
 INSERT INTO records VALUES
 ('user:c','pages','p','{"id":"p","cover_image":{"path":"files/猫-keep","preview":"files/猫-preview"}}'),
 ('user:a','versions','1_p_v.part.1','{"page":"p","version":"v","generation":"g","part":1,"payload":"-history\"}"}'),
 ('user:a','versions','1_p_v','{"page":"p","version":"v","generation":"g","part":0,"payload":"{\"path\":\"files/猫"}');
 INSERT INTO page_messages(id,scope,page_id,author_user_id,author_name,created_at,attachments_json)
 VALUES('m','user:a','p','a','A','now','[{"path":"files/猫-chat"}]');
 INSERT INTO requests VALUES('a','past','digest','{}','2020')`)
	first, err := f.RunMaintenance()
	workspaceCheck(t, err)
	if first.RemovedRows != 2 || first.RemovedBlobs != 1 || first.PrunedRequests != 1 {
		t.Fatal(first)
	}
	for name, p := range paths {
		_, err := os.Stat(p)
		if name == "stale" {
			if !errors.Is(err, os.ErrNotExist) {
				t.Fatal("orphaned blob survived")
			}
		} else if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if n, _, err := f.sweepFiles(now.Add(time.Minute)); err != nil || n != 1 {
		t.Fatal(n, err)
	}
	f.exec(t, `DELETE FROM records WHERE scope='user:a'`)
	n, err := f.compactTombstones(1)
	workspaceCheck(t, err)
	if n != 1 || f.count(t, "SELECT count(*) FROM record_seq WHERE scope='user:a' AND collection='versions' AND pruned_before>0") != 1 {
		t.Fatal("missing reset watermark", n)
	}
}
