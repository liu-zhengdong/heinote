package main

import (
	"fmt"
	"net/url"
	"strings"
)

type linkTargetOpts struct {
	PageID string
	ChatID string
	Action string // "", "memo", "todo", "new"
}

type linkResult struct {
	PreferredURL   string `json:"preferredUrl"`
	WebURL         string `json:"webUrl"`
	DesktopURL     string `json:"desktopUrl"`
	PwaProtocolURL string `json:"pwaProtocolUrl"`
	IsLocalDesktop bool   `json:"isLocalDesktop"`
	Target         string `json:"target"`
}

func validateDeepLinkID(raw, label string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 256 {
		return "", fmt.Errorf("%s 不能为空且长度不能超过 256。", label)
	}
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if ch <= 0x20 || ch == 0x7f || ch == '/' || ch == '\\' || ch == '?' || ch == '#' {
			return "", fmt.Errorf("%s 包含非法字符: %q", label, trimmed)
		}
	}
	return trimmed, nil
}

func parseLinkTargetArgs(a *parsedArgs) (linkTargetOpts, error) {
	var opts linkTargetOpts
	actionCount := 0
	if a.flag("memos") {
		opts.Action = "memo"
		actionCount++
	}
	if a.flag("todos") {
		opts.Action = "todo"
		actionCount++
	}
	if a.flag("new") {
		opts.Action = "new"
		actionCount++
	}
	if actionCount > 1 {
		return opts, fmt.Errorf("--memos、--todos 与 --new 只能选择一个。")
	}

	if len(a.pos) > 1 {
		return opts, fmt.Errorf("最多只能提供一个 page_id。")
	}
	if len(a.pos) == 1 {
		if opts.Action != "" {
			return opts, fmt.Errorf("不能同时指定页面 ID 与 --memos/--todos/--new。")
		}
		id, err := validateDeepLinkID(a.pos[0], "page_id")
		if err != nil {
			return opts, err
		}
		opts.PageID = id
	}
	if a.has("chat") {
		if opts.PageID == "" {
			return opts, fmt.Errorf("--chat 需要同时指定 <page_id>。")
		}
		chatID, err := validateDeepLinkID(a.str("chat"), "chat")
		if err != nil {
			return opts, err
		}
		opts.ChatID = chatID
	}
	return opts, nil
}

func buildLinkResult(baseURL string, isLocalDesktop bool, opts linkTargetOpts) linkResult {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if base == "" {
		base = defaultURL
	}

	var webPath, desktopURL, pwaProtocolURL, target string
	switch {
	case opts.PageID != "":
		q := "page=" + url.QueryEscape(opts.PageID)
		if opts.ChatID != "" {
			q += "&chat=" + url.QueryEscape(opts.ChatID)
		}
		webPath = "/?" + q
		desktopURL = "heinote://open?" + q
		pwaProtocolURL = "web+heinote://open?" + q
		target = "page"
	case opts.Action == "memo":
		webPath = "/?action=memo"
		desktopURL = "heinote://memos"
		pwaProtocolURL = "web+heinote://memos"
		target = "memos"
	case opts.Action == "todo":
		webPath = "/?action=todo"
		desktopURL = "heinote://todos"
		pwaProtocolURL = "web+heinote://todos"
		target = "todos"
	case opts.Action == "new":
		webPath = "/?action=new"
		desktopURL = "heinote://new"
		pwaProtocolURL = "web+heinote://new"
		target = "new"
	default:
		webPath = "/"
		desktopURL = "heinote://open"
		pwaProtocolURL = "web+heinote://open"
		target = "home"
	}

	webURL := base + webPath
	preferred := webURL
	if isLocalDesktop {
		preferred = desktopURL
	}
	return linkResult{
		PreferredURL:   preferred,
		WebURL:         webURL,
		DesktopURL:     desktopURL,
		PwaProtocolURL: pwaProtocolURL,
		IsLocalDesktop: isLocalDesktop,
		Target:         target,
	}
}

func cmdLink(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "chat"},
		{name: "memos", isBool: true},
		{name: "todos", isBool: true},
		{name: "new", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	opts, err := parseLinkTargetArgs(a)
	if err != nil {
		die(err.Error(), 2)
	}
	isLocal := isLocalDesktopTarget(c.URL, c.URLSource)
	res := buildLinkResult(c.URL, isLocal, opts)
	emit(200, res)
}

func cmdOpen(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "chat"},
		{name: "memos", isBool: true},
		{name: "todos", isBool: true},
		{name: "new", isBool: true},
		{name: "desktop", isBool: true},
		{name: "web", isBool: true},
		{name: "pwa", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	modeCount := 0
	for _, flagName := range []string{"desktop", "web", "pwa"} {
		if a.flag(flagName) {
			modeCount++
		}
	}
	if modeCount > 1 {
		die("--desktop、--web 与 --pwa 只能选择一个。", 2)
	}
	opts, err := parseLinkTargetArgs(a)
	if err != nil {
		die(err.Error(), 2)
	}
	isLocal := isLocalDesktopTarget(c.URL, c.URLSource)
	res := buildLinkResult(c.URL, isLocal, opts)

	chosen := res.PreferredURL
	switch {
	case a.flag("desktop"):
		chosen = res.DesktopURL
	case a.flag("web"):
		chosen = res.WebURL
	case a.flag("pwa"):
		chosen = res.PwaProtocolURL
	}
	if err := openBrowser(chosen); err != nil {
		die(fmt.Sprintf("打开链接失败: %v", err), 1)
	}
	emit(200, map[string]any{
		"opened":         true,
		"url":            chosen,
		"target":         res.Target,
		"webUrl":         res.WebURL,
		"desktopUrl":     res.DesktopURL,
		"pwaProtocolUrl": res.PwaProtocolURL,
		"isLocalDesktop": res.IsLocalDesktop,
	})
}
