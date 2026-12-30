package core

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
)

/* ── History Chunking & Reassembly (src/platform/history-record.ts) ───────── */

const historyChunkCharacters = 12 * 1024

// GenerationOf matches src/platform/history-record.ts generationOf byte-for-byte.
func GenerationOf(payload string) string {
	units := utf16.Encode([]rune(payload))
	var a uint32 = 0x811c9dc5
	var b uint32 = 0x01000193
	for _, code := range units {
		a = (a ^ uint32(code)) * 0x01000193
		b = (b ^ uint32(code)) * 0x5bd1e995
	}
	return strconv.FormatUint(uint64(a), 36) + strconv.FormatUint(uint64(b), 36) + strconv.FormatInt(int64(len(units)), 36)
}

// HistoryPartEntry pairs a history record id with its HistoryPart value.
type HistoryPartEntry struct {
	ID    string      `json:"id"`
	Value HistoryPart `json:"value"`
}

// HistoryParts splits a serialized PageVersion into surrogate-safe UTF-16 chunks.
func HistoryParts(version PageVersion) []HistoryPartEntry {
	raw, _ := MarshalJSONNoEscape(version)
	return HistoryPartsFromPayload(version.PageID, version.ID, version.CreatedAt, version.Pinned, string(raw))
}

// HistoryPartsFromPayload splits an already-serialized checkpoint JSON string into parts.
func HistoryPartsFromPayload(pageID, versionID, createdAt string, pinned bool, payload string) []HistoryPartEntry {
	units := utf16.Encode([]rune(payload))
	var pieces []string
	for start := 0; start < len(units); {
		end := start + historyChunkCharacters
		if end > len(units) {
			end = len(units)
		}
		if end < len(units) && units[end-1] >= 0xd800 && units[end-1] <= 0xdbff {
			end--
		}
		pieces = append(pieces, string(utf16.Decode(units[start:end])))
		start = end
	}
	gen := GenerationOf(payload)
	parts := make([]HistoryPartEntry, len(pieces))
	for idx, piece := range pieces {
		parts[idx] = HistoryPartEntry{
			ID: HistoryID(pageID, versionID, idx),
			Value: HistoryPart{
				Page:       pageID,
				Version:    versionID,
				Generation: gen,
				CreatedAt:  createdAt,
				Part:       idx,
				Parts:      len(pieces),
				Payload:    piece,
				Pinned:     pinned,
			},
		}
	}
	return parts
}

func decodeHistoryPart(raw any) (HistoryPart, bool) {
	switch v := raw.(type) {
	case HistoryPart:
		return v, true
	case *HistoryPart:
		if v == nil {
			return HistoryPart{}, false
		}
		return *v, true
	case map[string]any:
		b, err := MarshalJSONNoEscape(v)
		if err != nil {
			return HistoryPart{}, false
		}
		var hp HistoryPart
		if err := json.Unmarshal(b, &hp); err != nil {
			return HistoryPart{}, false
		}
		return hp, true
	default:
		return HistoryPart{}, false
	}
}

// VersionOfParts reassembles a PageVersion from its chunked records (matching versionOfParts).
func VersionOfParts(parts []any) *PageVersion {
	all := make([]HistoryPart, 0, len(parts))
	for _, raw := range parts {
		if hp, ok := decodeHistoryPart(raw); ok {
			all = append(all, hp)
		}
	}
	var header *HistoryPart
	for i := range all {
		if all[i].Part == 0 {
			header = &all[i]
			break
		}
	}
	if header == nil || header.Parts <= 0 {
		return nil
	}
	var matching []HistoryPart
	for _, p := range all {
		if p.Generation == header.Generation {
			matching = append(matching, p)
		}
	}
	sort.Slice(matching, func(i, j int) bool { return matching[i].Part < matching[j].Part })
	if len(matching) != header.Parts {
		return nil
	}
	for i, p := range matching {
		if p.Part != i {
			return nil
		}
	}
	var payload strings.Builder
	for _, p := range matching {
		payload.WriteString(p.Payload)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(payload.String()), &parsed); err != nil {
		return nil
	}
	version := NormalizeVersion(parsed)
	if version == nil {
		return nil
	}
	if version.ID != header.Version || version.PageID != header.Page || version.Snapshot.ID != header.Page {
		return nil
	}
	return version
}
