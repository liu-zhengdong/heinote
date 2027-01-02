package workspace

import (
	"strings"
	"testing"
)

func TestSubtreeUsesParentIndex(t *testing.T) {
	t.Parallel()
	f := setupWorkspace(t)
	rows, err := f.Store.DB.Query("EXPLAIN QUERY PLAN "+treeSQL+" SELECT id FROM tree", "user:a", "p")
	workspaceCheck(t, err)
	defer rows.Close()
	var plan []string
	for rows.Next() {
		var id, x, y int
		var step string
		workspaceCheck(t, rows.Scan(&id, &x, &y, &step))
		plan = append(plan, step)
		if strings.Contains(step, "records_parent") && strings.Contains(step, "<expr>=?") {
			return
		}
	}
	t.Fatalf("missing indexed parent lookup: %v", plan)
}
