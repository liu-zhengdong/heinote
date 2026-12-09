package main

import (
	"net/url"
	"strconv"
	"strings"
)

func cmdChatUnread(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/chat/unread", nil)
	emit(st, payload)
}

func cmdChatQuotes(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/chat/quotes", nil)
	emit(st, payload)
}

func cmdChatList(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "limit"},
		{name: "before"},
		{name: "after"},
		{name: "around"},
		{name: "q"},
		{name: "block"},
		{name: "pinned", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	q := url.Values{}
	if lim, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(lim))
	}
	if a.str("before") != "" {
		q.Set("before", a.str("before"))
	}
	if a.str("after") != "" {
		q.Set("after", a.str("after"))
	}
	if a.str("around") != "" {
		q.Set("around", a.str("around"))
	}
	if a.str("q") != "" {
		q.Set("q", a.str("q"))
	}
	if a.str("block") != "" {
		q.Set("blockId", a.str("block"))
	}
	if a.flag("pinned") {
		q.Set("pinned", "1")
	}
	qs := ""
	if len(q) > 0 {
		qs = "?" + q.Encode()
	}
	st, payload := c.request("GET", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages"+qs, nil)
	emit(st, payload)
}

func cmdChatSend(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "body"},
		{name: "reply-to"},
		{name: "quote-block"},
		{name: "quote-preview"},
		{name: "attachments"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	text := ""
	if a.has("body") {
		text = readValue(a.str("body"))
	} else if len(a.pos) > 1 {
		text = readValue(a.pos[1])
	}
	body := map[string]any{"body": text}
	if a.str("reply-to") != "" {
		body["replyToId"] = a.str("reply-to")
	}
	if a.str("quote-block") != "" {
		body["quoteBlockId"] = a.str("quote-block")
	}
	if a.str("quote-preview") != "" {
		body["quotePreview"] = a.str("quote-preview")
	}
	if a.str("attachments") != "" {
		body["attachments"] = readJSON(a.str("attachments"))
	}
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages", body)
	emit(st, payload)
}

func cmdChatPin(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "unpin", isBool: true}})
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	msgID := a.requirePos(1, "message_id")
	st, payload := c.request(
		"PATCH",
		"/api/v1/pages/"+url.PathEscape(pageID)+"/messages/"+url.PathEscape(msgID),
		map[string]any{"pinned": !a.flag("unpin")},
	)
	emit(st, payload)
}

func cmdChatDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	msgID := a.requirePos(1, "message_id")
	st, payload := c.request("DELETE", "/api/v1/pages/"+url.PathEscape(pageID)+"/messages/"+url.PathEscape(msgID), nil)
	emit(st, payload)
}

func cmdChatReact(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	msgID := a.requirePos(1, "message_id")
	emoji := a.requirePos(2, "emoji")
	st, payload := c.request(
		"POST",
		"/api/v1/pages/"+url.PathEscape(pageID)+"/messages/"+url.PathEscape(msgID)+"/reactions",
		map[string]any{"emoji": emoji},
	)
	emit(st, payload)
}

func cmdChatRead(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "message-id"}})
	if err != nil {
		die(err.Error(), 2)
	}
	pageID := a.requirePos(0, "page_id")
	body := map[string]any{}
	if a.str("message-id") != "" {
		body["messageId"] = a.str("message-id")
	}
	st, payload := c.request("POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/chat/read", body)
	emit(st, payload)
}

func cmdWebhook(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/webhook", nil)
	emit(st, payload)
}

func cmdWebhookSet(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "events"},
		{name: "enable", isBool: true},
		{name: "disable", isBool: true},
		{name: "shared-trigger", isBool: true},
		{name: "no-shared-trigger", isBool: true},
		{name: "rotate-secret", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	targetURL := a.requirePos(0, "url")
	body := map[string]any{"url": targetURL}
	if evRaw := a.str("events"); evRaw != "" {
		var events []string
		for _, part := range strings.Split(evRaw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				events = append(events, p)
			}
		}
		if len(events) > 0 {
			body["events"] = events
		}
	}
	if a.flag("disable") {
		body["enabled"] = false
	} else if a.flag("enable") {
		body["enabled"] = true
	}
	if a.flag("no-shared-trigger") {
		body["sharedTrigger"] = false
	} else if a.flag("shared-trigger") {
		body["sharedTrigger"] = true
	}
	if a.flag("rotate-secret") {
		body["rotateSecret"] = true
	}
	st, payload := c.request("PUT", "/api/v1/webhook", body)
	emit(st, payload)
}

func cmdWebhookDelete(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("DELETE", "/api/v1/webhook", nil)
	emit(st, payload)
}

func cmdWebhookTest(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("POST", "/api/v1/webhook/test", nil)
	emit(st, payload)
}

func cmdWebhookDeliveries(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "limit"}})
	if err != nil {
		die(err.Error(), 2)
	}
	qs := ""
	if lim, ok := a.intOpt("limit"); ok {
		qs = "?limit=" + strconv.Itoa(lim)
	}
	st, payload := c.request("GET", "/api/v1/webhook/deliveries"+qs, nil)
	emit(st, payload)
}
