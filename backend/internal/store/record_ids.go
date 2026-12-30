package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

func pageScopedID(pageID, rest string) string {
	return ot.BlockRecordID(pageID, rest)
}

func parsePageScopedID(id string) (pageID, rest string, ok bool) {
	return ot.ParseBlockRecordID(id)
}

func BlockRecordID(pageID, blockID string) string { return ot.BlockRecordID(pageID, blockID) }

func ParseBlockRecordID(id string) (pageID, blockID string, ok bool) {
	return ot.ParseBlockRecordID(id)
}

func PageScopedPrefix(pageID string) string {
	return fmt.Sprintf("%d_%s_", ot.UTF16Len(pageID), pageID)
}

func HistoryID(pageID, versionID string, part int) string {
	if part == 0 {
		return pageScopedID(pageID, versionID)
	}
	return pageScopedID(pageID, fmt.Sprintf("%s.part.%d", versionID, part))
}

func ParseHistoryID(id string) (pageID, versionID string, part int, ok bool) {
	pid, rest, valid := parsePageScopedID(id)
	if !valid {
		return "", "", 0, false
	}
	if idx := strings.LastIndex(rest, ".part."); idx > 0 {
		p, err := strconv.Atoi(rest[idx+6:])
		if err == nil && p >= 0 {
			return pid, rest[:idx], p, true
		}
	}
	return pid, rest, 0, true
}

func EventID(pageID, eventID string) string {
	return pageScopedID(pageID, "event."+eventID)
}

// MarshalCanonicalJSON encodes v identically to JS JSON.stringify with sorted object keys
// and without Go's default HTML escaping (<, >, &).
func MarshalCanonicalJSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	out := buf.Bytes()
	if len(out) > 0 && out[len(out)-1] == '\n' {
		out = out[:len(out)-1]
	}
	return out, nil
}

// PageRevision computes the exact SHA-256 content hash defined in src/collaboration/protocol.ts.
func PageRevision(page Row, blocks []RecordRow) string {
	content := make(Row, len(page))
	for k, v := range page {
		if k == "updated_at" || k == "updated_by" {
			continue
		}
		content[k] = v
	}

	type unsignedBlock struct {
		ID    string `json:"id"`
		Value Row    `json:"value"`
	}
	items := make([]unsignedBlock, len(blocks))
	for i, b := range blocks {
		val := make(Row, len(b.Value))
		for k, v := range b.Value {
			if k == "edited_at" || k == "edited_by" {
				continue
			}
			val[k] = v
		}
		items[i] = unsignedBlock{ID: b.ID, Value: val}
	}
	sort.Slice(items, func(i, j int) bool { return ot.CompareIDs(items[i].ID, items[j].ID) < 0 })

	raw, _ := MarshalCanonicalJSON([]any{content, items})
	return httpx.SHA256BytesHex(raw)
}

// JSONDeepEqual compares two JSON-decoded values with exact canonical equality.
func JSONDeepEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	ab, err1 := MarshalCanonicalJSON(a)
	bb, err2 := MarshalCanonicalJSON(b)
	if err1 != nil || err2 != nil {
		return false
	}
	return bytes.Equal(ab, bb)
}
