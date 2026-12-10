package main

import (
	"fmt"
	"net/url"
	"strings"
)

const maxDeepLinkIDLen = 256

func sanitizeDeepLinkID(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxDeepLinkIDLen {
		return "", false
	}
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if ch <= 0x20 || ch == 0x7f {
			return "", false
		}
		switch ch {
		case '/', '\\', '?', '#':
			return "", false
		}
	}
	return trimmed, true
}

func buildDeepLinkPageRoute(pageID, chatID string) string {
	route := "/?page=" + url.QueryEscape(pageID)
	if chatID != "" {
		route += "&chat=" + url.QueryEscape(chatID)
	}
	return route
}

// ParseDeepLinkRoute parses a `heinote://` URL intended for the local desktop
// built-in server into an in-app route (or "" for bare focus/home), returning
// ok=false for unsupported schemes, commands, or unsafe identifiers.
func ParseDeepLinkRoute(raw string) (string, bool) {
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.Contains(trimmed, "#") {
		return "", false
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return "", false
	}
	if !strings.EqualFold(u.Scheme, "heinote") {
		return "", false
	}
	if u.User != nil || strings.Contains(u.Host, ":") || u.Fragment != "" {
		return "", false
	}

	rawSegments := strings.Split(u.Path, "/")
	segments := make([]string, 0, len(rawSegments))
	for _, seg := range rawSegments {
		if seg != "" {
			segments = append(segments, seg)
		}
	}

	host := strings.ToLower(u.Host)
	command := host
	rest := segments
	if command == "" && len(segments) > 0 {
		command = strings.ToLower(segments[0])
		rest = segments[1:]
	}

	q := u.Query()
	pageVals, hasPage := q["page"]
	chatVals, hasChat := q["chat"]
	actionVals, hasAction := q["action"]

	chatID := ""
	if hasChat {
		if len(chatVals) != 1 {
			return "", false
		}
		var ok bool
		chatID, ok = sanitizeDeepLinkID(chatVals[0])
		if !ok {
			return "", false
		}
	}

	if command == "page" {
		if len(rest) != 1 || hasPage || hasAction {
			return "", false
		}
		pageID, ok := sanitizeDeepLinkID(rest[0])
		if !ok {
			return "", false
		}
		return buildDeepLinkPageRoute(pageID, chatID), true
	}

	if len(rest) > 0 {
		return "", false
	}

	switch command {
	case "memos", "memo":
		if hasPage || hasChat || hasAction {
			return "", false
		}
		return "/?action=memo", true
	case "todos", "todo":
		if hasPage || hasChat || hasAction {
			return "", false
		}
		return "/?action=todo", true
	case "new":
		if hasPage || hasChat || hasAction {
			return "", false
		}
		return "/?action=new", true
	case "admin":
		if hasPage || hasChat || hasAction {
			return "", false
		}
		return "/admin", true
	case "", "open":
		if hasPage && hasAction {
			return "", false
		}
		if hasPage {
			if len(pageVals) != 1 {
				return "", false
			}
			pageID, ok := sanitizeDeepLinkID(pageVals[0])
			if !ok {
				return "", false
			}
			return buildDeepLinkPageRoute(pageID, chatID), true
		}
		if hasChat {
			return "", false
		}
		if hasAction {
			if len(actionVals) != 1 {
				return "", false
			}
			action := strings.ToLower(strings.TrimSpace(actionVals[0]))
			switch action {
			case "memo", "todo", "new":
				return "/?action=" + action, true
			default:
				return "", false
			}
		}
		return "", true
	default:
		return "", false
	}
}

func isDeepLinkArg(raw string) bool {
	_, ok := ParseDeepLinkRoute(raw)
	return ok
}

func collectDeepLinkArgs(args []string) []string {
	seen := make(map[string]struct{}, len(args))
	var out []string
	for _, raw := range args {
		trimmed := strings.TrimSpace(raw)
		if !isDeepLinkArg(trimmed) {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out
}

func buildWindowsProtocolCommand(exePath string) string {
	return fmt.Sprintf(`"%s" "%%1"`, strings.TrimSpace(exePath))
}
