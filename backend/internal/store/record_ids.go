package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func pageScopedID(pageID, rest string) string {
	return fmt.Sprintf("%d_%s_%s", len(pageID), pageID, rest)
}

func parsePageScopedID(id string) (pageID, rest string, ok bool) {
	idx := strings.IndexByte(id, '_')
	if idx <= 0 {
		return "", "", false
	}
	n, err := strconv.Atoi(id[:idx])
	if err != nil || n < 0 {
		return "", "", false
	}
	start := idx + 1
	if start+n >= len(id) || id[start+n] != '_' {
		return "", "", false
	}
	pageID = id[start : start+n]
	rest = id[start+n+1:]
	if rest == "" {
		return "", "", false
	}
	return pageID, rest, true
}

func BlockRecordID(pageID, blockID string) string { return pageScopedID(pageID, blockID) }

func ParseBlockRecordID(id string) (pageID, blockID string, ok bool) {
	return parsePageScopedID(id)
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
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })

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
