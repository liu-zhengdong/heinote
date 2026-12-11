package main

import (
	"net/url"
	"strings"
)

func cmdMountLinks(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "space"},
		{name: "page"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	q := url.Values{}
	if s := a.str("space"); s != "" {
		q.Set("space", s)
	}
	if p := a.str("page"); p != "" {
		q.Set("page", p)
	}
	path := "/api/v1/mount-links"
	if enc := q.Encode(); enc != "" {
		path += "?" + enc
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}

func cmdMountLinkSet(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "space"},
		{name: "page"},
		{name: "role", choices: []string{"editor", "viewer"}},
		{name: "approval", isBool: true},
		{name: "no-approval", isBool: true},
		{name: "allow-agent", isBool: true},
		{name: "no-allow-agent", isBool: true},
		{name: "enable", isBool: true},
		{name: "disable", isBool: true},
		{name: "rotate", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	body := map[string]any{}
	if s := strings.TrimSpace(a.str("space")); s != "" {
		body["spaceId"] = s
	}
	if p := strings.TrimSpace(a.str("page")); p != "" {
		body["pageId"] = p
	}
	if len(body) == 0 {
		die("必须指定 --space <space_id> 或 --page <page_id>", 2)
	}
	if r := a.str("role"); r != "" {
		body["defaultRole"] = r
	}
	if a.has("approval") {
		body["requireApproval"] = true
	} else if a.has("no-approval") {
		body["requireApproval"] = false
	}
	if a.has("allow-agent") {
		body["allowAgent"] = true
	} else if a.has("no-allow-agent") {
		body["allowAgent"] = false
	}
	if a.has("enable") {
		body["enabled"] = true
	} else if a.has("disable") {
		body["enabled"] = false
	}
	if a.has("rotate") {
		body["rotateToken"] = true
	}
	st, payload := c.request("POST", "/api/v1/mount-links", body)
	emit(st, payload)
}

func cmdMountLinkDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "revoke-grants", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	linkID := a.requirePos(0, "link_id")
	path := "/api/v1/mount-links/" + url.PathEscape(linkID)
	if a.has("revoke-grants") {
		path += "?revokeGrants=1"
	}
	st, payload := c.request("DELETE", path, nil)
	emit(st, payload)
}

func cmdMounts(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/remote-mounts", nil)
	emit(st, payload)
}

func cmdUnmount(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	mountID := a.requirePos(0, "mount_id")
	st, payload := c.request("DELETE", "/api/v1/remote-mounts/"+url.PathEscape(mountID), nil)
	emit(st, payload)
}
