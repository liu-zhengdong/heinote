package main

import (
	"path/filepath"
	"regexp"
	"strings"
)

var chromiumChildTypeRE = regexp.MustCompile(`(?:^|\s)"?--type=`)

// matchesUnquotedProfileCommand matches a process command line (such as macOS
// `ps -axo pid=,command=` where paths containing spaces are unquoted) against
// an isolated Chromium `--user-data-dir` profile path without prefix collisions
// or false matches on `--type=` child processes.
func matchesUnquotedProfileCommand(cmdLine, profileDir string) bool {
	want := filepath.Clean(strings.TrimSpace(profileDir))
	if want == "" || strings.TrimSpace(cmdLine) == "" {
		return false
	}
	if chromiumChildTypeRE.MatchString(cmdLine) {
		return false
	}
	if commandLineMatchesProfileDir(cmdLine, want) {
		return true
	}

	markers := []string{"--user-data-dir=", "--user-data-dir "}
	for _, marker := range markers {
		searchFrom := 0
		for {
			idx := strings.Index(cmdLine[searchFrom:], marker)
			if idx < 0 {
				break
			}
			absIdx := searchFrom + idx
			searchFrom = absIdx + len(marker)
			if absIdx > 0 {
				prev := cmdLine[absIdx-1]
				if prev != ' ' && prev != '\t' && prev != '"' {
					continue
				}
			}

			rest := cmdLine[searchFrom:]
			quoted := false
			if strings.HasPrefix(rest, `"`) {
				quoted = true
				rest = rest[1:]
			}
			if !strings.HasPrefix(rest, want) {
				continue
			}
			after := rest[len(want):]
			if quoted {
				if strings.HasPrefix(after, `"`) {
					after = after[1:]
				} else if strings.HasPrefix(after, `/"`) || strings.HasPrefix(after, `\"`) {
					after = after[2:]
				} else {
					continue
				}
			} else if strings.HasPrefix(after, "/") || strings.HasPrefix(after, `\`) {
				after = after[1:]
			}
			if after == "" || after[0] == ' ' || after[0] == '\t' || after[0] == '\r' || after[0] == '\n' {
				return true
			}
		}
	}
	return false
}
