package ot

import (
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"
)

func BlockRecordID(pageID, blockID string) string {
	return strconv.Itoa(UTF16Len(pageID)) + "_" + pageID + "_" + blockID
}

func ParseBlockRecordID(id string) (pageID, blockID string, ok bool) {
	raw, rest, found := strings.Cut(id, "_")
	n, err := strconv.Atoi(raw)
	if !found || err != nil || raw[0] < '0' || raw[0] > '9' {
		return "", "", false
	}
	i, units := boundary(rest, n)
	if units != n || i+1 >= len(rest) || rest[i] != '_' {
		return "", "", false
	}
	return rest[:i], rest[i+1:], true
}

// CompareIDs follows the JS localeCompare ordering for printable ASCII IDs,
// including mixed case and separators. Other characters use code-point order.
// This is an identifier comparator, not a general locale-aware text collator.
func CompareIDs(a, b string) int {
	const alphabet = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz"
	weight := func(c byte) int {
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if i := strings.IndexByte(alphabet, c); i >= 0 {
			return i
		}
		return 256 + int(c)
	}
	tie := 0
	for i := 0; i < min(len(a), len(b)); i++ {
		if a[i] == b[i] {
			continue
		}
		if d := weight(a[i]) - weight(b[i]); d != 0 {
			return d
		}
		if tie == 0 {
			tie = int(b[i]) - int(a[i])
		}
	}
	if len(a) != len(b) {
		return len(a) - len(b)
	}
	return tie
}

// encodeURIComponent differs from both QueryEscape and PathEscape.
func encode(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}

func TitleFieldKey(pageID string) string { return "pages/" + encode(pageID) + "/title_content" }
func BlockFieldKey(pageID, blockID string) string {
	return "blocks/" + encode(BlockRecordID(pageID, blockID)) + "/content"
}

func CellFieldKey(pageID, blockID, rowID, columnID string) string {
	return "blocks/" + encode(BlockRecordID(pageID, blockID)) + "/table/rows/" + encode(rowID) + "/cells/" + encode(columnID)
}

type ParsedField struct {
	Kind     string `json:"kind"`
	PageID   string `json:"pageId"`
	BlockID  string `json:"blockId,omitempty"`
	RecordID string `json:"recordId,omitempty"`
	RowID    string `json:"rowId,omitempty"`
	ColumnID string `json:"columnId,omitempty"`
}

func ParseFieldKey(key string) *ParsedField {
	parts := strings.Split(key, "/")
	if len(parts) != 3 && len(parts) != 7 {
		return nil
	}
	for i := 1; i < len(parts); i++ {
		s, err := url.PathUnescape(parts[i])
		if err != nil || !utf8.ValidString(s) || s == "" || (i > 1 && (s == "__proto__" || s == "prototype" || s == "constructor")) {
			return nil
		}
		parts[i] = s
	}
	if parts[0] == "pages" && len(parts) == 3 && parts[2] == "title_content" {
		return &ParsedField{Kind: "title", PageID: parts[1]}
	}
	pageID, blockID, ok := ParseBlockRecordID(parts[1])
	if parts[0] != "blocks" || !ok {
		return nil
	}
	f := &ParsedField{Kind: "block", PageID: pageID, BlockID: blockID, RecordID: parts[1]}
	if len(parts) == 3 && parts[2] == "content" {
		return f
	}
	if len(parts) == 7 && parts[2] == "table" && parts[3] == "rows" && parts[5] == "cells" {
		f.Kind, f.RowID, f.ColumnID = "cell", parts[4], parts[6]
		return f
	}
	return nil
}

// A missing cell in a live row is editable. A missing row or column is not.
func locate(state *PageState, key string, write bool) (container Record, name string, cell bool) {
	f := ParseFieldKey(key)
	if f == nil || f.PageID != state.PageID {
		return nil, "", false
	}
	if f.Kind == "title" {
		return state.Page, "title_content", false
	}
	block := state.Blocks[f.BlockID]
	if f.Kind == "block" {
		return block, "content", false
	}
	table := obj(block["table"])
	row := obj(obj(table["rows"])[f.RowID])
	if row != nil {
		for _, col := range objects(table["columns"]) {
			if col["id"] == f.ColumnID {
				cells := obj(row["cells"])
				if cells == nil {
					cells = Record{}
					if write {
						row["cells"] = cells
					}
				}
				return cells, f.ColumnID, true
			}
		}
	}
	return nil, "", false
}

// ReadField returns nil for an orphaned target, and a non-nil empty slice
// for a present field with no content.
func ReadField(state *PageState, key string) RichText {
	r, name, _ := locate(state, key, false)
	if r == nil {
		return nil
	}
	return Runs(r[name])
}

func WriteField(state *PageState, key string, next RichText) bool {
	r, name, cell := locate(state, key, true)
	if r == nil {
		return false
	}
	runs := NormalizeRichText(next)
	if cell && len(runs) == 0 {
		delete(r, name)
	} else {
		r[name] = runs
	}
	return true
}
