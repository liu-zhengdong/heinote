package workspace

import (
	"testing"
	"time"
)

func TestLargeTree(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	f.exec(t, `INSERT INTO spaces VALUES('g','team','a'); INSERT INTO members VALUES('g','a','owner');
 WITH RECURSIVE page(i) AS(SELECT 0 UNION ALL SELECT i+1 FROM page WHERE i<1999)
 INSERT INTO records SELECT 'user:a','pages','p'||i,
  json_object('id','p'||i,'kind','document','parent_id',CASE WHEN i=0 THEN NULL ELSE 'p'||((i-1)/5) END)
  FROM page`)
	const url = "/api/pages/p0"
	for _, action := range []row{{"action": "share", "spaceId": "g"}, {"action": "stop-share"}} {
		start := time.Now()
		m := f.request(t, "a", "POST", url+"/transfer", action, 200)
		if m["movedPages"] != float64(2000) {
			t.Fatal(m)
		}
		t.Logf("%s: %s", action["action"], time.Since(start))
	}
	f.exec(t, `UPDATE records SET value=json_set(value,'$.archived',json('true')) WHERE id='p0'`)
	start := time.Now()
	f.request(t, "a", "POST", url+"/purge", nil, 202)
	t.Logf("202: %s", time.Since(start))
	for i := 0; i < 20; i++ {
		n, more, err := f.PurgeStep()
		if err != nil || n != 100 || more != (i != 19) {
			t.Fatal(i, n, more, err)
		}
	}
	if f.count(t, "SELECT count(*) FROM records") != 0 {
		t.Fatal("unfinished tree")
	}
	t.Logf("purge: %s", time.Since(start))
}
