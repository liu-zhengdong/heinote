package main

import (
	"encoding/binary"
	"errors"
	"path/filepath"
	"strings"
)

type icoEntry struct {
	Width    int
	Height   int
	BitCount uint16
	Data     []byte
}

// parseICOEntries parses a Windows .ico container and slices out each embedded
// image payload (BMP/DIB or PNG).
func parseICOEntries(data []byte) ([]icoEntry, error) {
	const (
		headerSize = 6
		entrySize  = 16
	)
	if len(data) < headerSize {
		return nil, errors.New("ico data too short")
	}
	reserved := binary.LittleEndian.Uint16(data[0:2])
	typ := binary.LittleEndian.Uint16(data[2:4])
	count := int(binary.LittleEndian.Uint16(data[4:6]))
	if reserved != 0 || typ != 1 || count <= 0 {
		return nil, errors.New("invalid ico header")
	}
	if len(data) < headerSize+count*entrySize {
		return nil, errors.New("ico directory truncated")
	}

	entries := make([]icoEntry, 0, count)
	for i := 0; i < count; i++ {
		off := headerSize + i*entrySize
		w := int(data[off])
		if w == 0 {
			w = 256
		}
		h := int(data[off+1])
		if h == 0 {
			h = 256
		}
		bitCount := binary.LittleEndian.Uint16(data[off+6 : off+8])
		size := int(binary.LittleEndian.Uint32(data[off+8 : off+12]))
		imgOff := int(binary.LittleEndian.Uint32(data[off+12 : off+16]))
		if size <= 0 || imgOff < headerSize+count*entrySize || imgOff > len(data) || size > len(data)-imgOff {
			continue
		}
		entries = append(entries, icoEntry{
			Width:    w,
			Height:   h,
			BitCount: bitCount,
			Data:     data[imgOff : imgOff+size],
		})
	}
	if len(entries) == 0 {
		return nil, errors.New("ico contains no valid image entries")
	}
	return entries, nil
}

// selectICOEntry picks the best icon entry for desired pixels: the smallest
// square width >= desired (preferring higher bit depth), or the largest
// available entry when none reaches desired.
func selectICOEntry(entries []icoEntry, desired int) (icoEntry, bool) {
	if len(entries) == 0 {
		return icoEntry{}, false
	}
	var bestAtLeast *icoEntry
	var bestLargest *icoEntry
	for i := range entries {
		e := &entries[i]
		if e.Width >= desired {
			if bestAtLeast == nil || e.Width < bestAtLeast.Width || (e.Width == bestAtLeast.Width && e.BitCount > bestAtLeast.BitCount) {
				bestAtLeast = e
			}
		}
		if bestLargest == nil || e.Width > bestLargest.Width || (e.Width == bestLargest.Width && e.BitCount > bestLargest.BitCount) {
			bestLargest = e
		}
	}
	if bestAtLeast != nil {
		return *bestAtLeast, true
	}
	return *bestLargest, true
}

func normalizeWindowsPath(p string) string {
	p = strings.TrimSpace(strings.Trim(p, `"`))
	if p == "" {
		return ""
	}
	p = strings.ReplaceAll(p, "/", `\`)
	// Clean without depending on host OS separator.
	for strings.Contains(p, `\\`) && !strings.HasPrefix(p, `\\`) {
		p = strings.ReplaceAll(p, `\\`, `\`)
	}
	if len(p) > 3 {
		p = strings.TrimRight(p, `\`)
	}
	return strings.ToLower(p)
}

// splitWindowsCommandLine tokenizes a Windows command line into arguments,
// stripping surrounding quotes while preserving quoted spaces.
func splitWindowsCommandLine(cmdLine string) []string {
	var args []string
	var cur strings.Builder
	inQuotes := false
	hasToken := false

	for i := 0; i < len(cmdLine); i++ {
		ch := cmdLine[i]
		switch ch {
		case '"':
			inQuotes = !inQuotes
			hasToken = true
		case ' ', '\t', '\r', '\n':
			if inQuotes {
				cur.WriteByte(ch)
			} else if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return args
}

// commandLineMatchesProfileDir returns true when cmdLine belongs to a Chromium
// main browser process (not a --type= child process) launched with
// --user-data-dir pointing to profileDir.
func commandLineMatchesProfileDir(cmdLine, profileDir string) bool {
	want := normalizeWindowsPath(filepath.Clean(profileDir))
	if want == "" || strings.TrimSpace(cmdLine) == "" {
		return false
	}

	args := splitWindowsCommandLine(cmdLine)
	matchedDir := false
	for i, arg := range args {
		lower := strings.ToLower(arg)
		if strings.HasPrefix(lower, "--type=") {
			return false
		}
		if strings.HasPrefix(lower, "--user-data-dir=") {
			val := arg[len("--user-data-dir="):]
			if normalizeWindowsPath(val) == want {
				matchedDir = true
			}
		} else if lower == "--user-data-dir" && i+1 < len(args) {
			if normalizeWindowsPath(args[i+1]) == want {
				matchedDir = true
			}
		}
	}
	return matchedDir
}
