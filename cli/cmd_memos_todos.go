package main

import (
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
)

func uploadMemoAttachments(c *Client, files []string) []any {
	uploaded := make([]any, 0, len(files))
	for _, p := range files {
		st, payload := uploadFile(c, "personal", p, "", filepath.Base(expandHome(p)), "")
		stored, ok := payload.(map[string]any)
		if st >= 400 || !ok {
			emit(st, payload)
		}
		uploaded = append(uploaded, stored)
	}
	return uploaded
}

func cmdMemos(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "filter"},
		{name: "tag"},
		{name: "q"},
		{name: "limit"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	a.checkChoice("filter", "all", "pinned", "commented", "untagged", "trashed")
	q := url.Values{}
	if a.str("filter") != "" {
		q.Set("filter", a.str("filter"))
	}
	if a.str("tag") != "" {
		q.Set("tag", a.str("tag"))
	}
	if a.str("q") != "" {
		q.Set("q", a.str("q"))
	}
	if lim, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(lim))
	}
	qs := ""
	if len(q) > 0 {
		qs = "?" + q.Encode()
	}
	st, payload := c.request("GET", "/api/v1/memos"+qs, nil)
	emit(st, payload)
}

func cmdMemoAdd(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "text"},
		{name: "markdown"},
		{name: "markdown-file"},
		{name: "assets-dir"},
		{name: "attach", multi: true},
		{name: "parent-id"},
		{name: "pinned", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	cnt := 0
	for _, k := range []string{"text", "markdown", "markdown-file"} {
		if a.has(k) {
			cnt++
		}
	}
	if cnt > 1 {
		die("--text、--markdown 与 --markdown-file 只能提供一个。", 2)
	}
	body := map[string]any{}
	if a.has("markdown-file") {
		body["markdown"] = prepareMarkdownFile(c, a.str("markdown-file"), "personal", a.str("assets-dir"))
	} else if a.has("markdown") {
		body["markdown"] = readValue(a.str("markdown"))
	} else if a.has("text") {
		body["text"] = readValue(a.str("text"))
	} else if len(a.list("attach")) == 0 {
		die("memo-add 需要 --text、--markdown、--markdown-file 或 --attach。", 2)
	}
	if len(a.list("attach")) > 0 {
		body["attachments"] = uploadMemoAttachments(c, a.list("attach"))
	}
	if a.str("parent-id") != "" {
		body["parentId"] = a.str("parent-id")
	}
	if a.flag("pinned") {
		body["pinned"] = true
	}
	st, payload := c.request("POST", "/api/v1/memos", body)
	emit(st, payload)
}

func cmdMemoTags(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/memos/tags", nil)
	emit(st, payload)
}

func cmdMemoEdit(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "text"},
		{name: "markdown"},
		{name: "markdown-file"},
		{name: "assets-dir"},
		{name: "attach", multi: true},
		{name: "pin", isBool: true},
		{name: "unpin", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	cnt := 0
	for _, k := range []string{"text", "markdown", "markdown-file"} {
		if a.has(k) {
			cnt++
		}
	}
	if cnt > 1 {
		die("--text、--markdown 与 --markdown-file 只能提供一个。", 2)
	}
	if a.flag("pin") && a.flag("unpin") {
		die("--pin 与 --unpin 不能同时指定。", 2)
	}
	body := map[string]any{}
	if a.has("markdown-file") {
		body["markdown"] = prepareMarkdownFile(c, a.str("markdown-file"), "personal", a.str("assets-dir"))
	} else if a.has("markdown") {
		body["markdown"] = readValue(a.str("markdown"))
	} else if a.has("text") {
		body["text"] = readValue(a.str("text"))
	}
	if len(a.list("attach")) > 0 {
		body["attachments"] = uploadMemoAttachments(c, a.list("attach"))
	}
	if a.flag("pin") {
		body["pinned"] = true
	} else if a.flag("unpin") {
		body["pinned"] = false
	}
	if len(body) == 0 {
		die("memo-edit 至少需要 --text / --markdown / --markdown-file / --attach / --pin / --unpin 之一。", 2)
	}
	st, payload := c.request("PATCH", "/api/v1/memos/"+id, body)
	emit(st, payload)
}

func cmdMemoDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "permanent", isBool: true}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	qs := ""
	if a.flag("permanent") {
		qs = "?permanent=true"
	}
	st, payload := c.request("DELETE", "/api/v1/memos/"+id+qs, nil)
	emit(st, payload)
}

func cmdMemoRestore(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("POST", "/api/v1/memos/"+id+"/restore", map[string]any{})
	emit(st, payload)
}

func cmdMemoPromote(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "title"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	body := map[string]any{}
	if a.has("title") {
		body["title"] = a.str("title")
	}
	st, payload := c.request("POST", "/api/v1/memos/"+id+"/promote", body)
	emit(st, payload)
}

func cmdMemoTagPin(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "clear", isBool: true}})
	if err != nil {
		die(err.Error(), 2)
	}
	var tags []string
	if a.flag("clear") {
		if len(a.pos) > 0 {
			die("--clear 与标签参数不能同时使用。", 2)
		}
		tags = []string{}
	} else {
		if len(a.pos) == 0 {
			die("memo-tag-pin 需要至少一个标签名，或使用 --clear 清空。", 2)
		}
		tags = a.pos
	}
	st, payload := c.request("PUT", "/api/v1/memos/tags/pinned", map[string]any{"tags": tags})
	emit(st, payload)
}

func cmdMemoTagRename(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	fromTag := a.requirePos(0, "from_tag")
	toTag := a.requirePos(1, "to_tag")
	st, payload := c.request("POST", "/api/v1/memos/tags/rename", map[string]any{"from": fromTag, "to": toTag})
	emit(st, payload)
}

func cmdMemoTagDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	tag := a.requirePos(0, "tag")
	st, payload := c.request("POST", "/api/v1/memos/tags/delete", map[string]any{"tag": tag})
	emit(st, payload)
}

var todoColorChoices = []string{"gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"}
var todoColorFilterChoices = []string{"none", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red"}

func cmdTodos(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "status"},
		{name: "date"},
		{name: "from"},
		{name: "to"},
		{name: "page-id"},
		{name: "color"},
		{name: "q"},
		{name: "tz-offset"},
		{name: "limit"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	a.checkChoice("status", "active", "completed", "all", "trashed")
	a.checkChoice("color", todoColorFilterChoices...)
	q := url.Values{}
	if a.str("status") != "" {
		q.Set("status", a.str("status"))
	}
	if a.str("date") != "" {
		q.Set("date", a.str("date"))
	}
	if a.str("from") != "" {
		q.Set("from", a.str("from"))
	}
	if a.str("to") != "" {
		q.Set("to", a.str("to"))
	}
	if a.str("page-id") != "" {
		q.Set("pageId", a.str("page-id"))
	}
	if a.str("color") != "" {
		q.Set("color", a.str("color"))
	}
	if a.str("q") != "" {
		q.Set("q", a.str("q"))
	}
	if tz, ok := a.intOpt("tz-offset"); ok {
		q.Set("tzOffset", strconv.Itoa(tz))
	}
	if lim, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(lim))
	}
	qs := ""
	if len(q) > 0 {
		qs = "?" + q.Encode()
	}
	st, payload := c.request("GET", "/api/v1/todos"+qs, nil)
	emit(st, payload)
}

func cmdTodoAdd(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "title"},
		{name: "note"},
		{name: "attach", multi: true},
		{name: "link", multi: true},
		{name: "color"},
		{name: "pin", isBool: true},
		{name: "done", isBool: true},
		{name: "undone", isBool: true},
		{name: "completed-at"},
		{name: "order"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	a.checkChoice("color", todoColorChoices...)
	title := ""
	if a.has("title") {
		title = a.str("title")
	} else if len(a.pos) > 0 {
		title = a.pos[0]
	}
	if strings.TrimSpace(title) == "" && !a.has("note") && len(a.list("attach")) == 0 {
		die("请提供待办标题（位置参数或 --title）、--note 或 --attach。", 2)
	}
	if a.flag("done") && a.flag("undone") {
		die("--done 与 --undone 不能同时指定。", 2)
	}
	body := map[string]any{}
	if strings.TrimSpace(title) != "" {
		body["title"] = title
	}
	if a.has("note") {
		body["note"] = readValue(a.str("note"))
	}
	if len(a.list("attach")) > 0 {
		body["attachments"] = uploadMemoAttachments(c, a.list("attach"))
	}
	if len(a.list("link")) > 0 {
		body["linkedPageIds"] = a.list("link")
	}
	if a.str("color") != "" {
		body["color"] = a.str("color")
	}
	if a.flag("pin") {
		body["pinned"] = true
	}
	if a.flag("done") {
		body["completed"] = true
	} else if a.flag("undone") {
		body["completed"] = false
	}
	if a.has("completed-at") {
		body["completedAt"] = a.str("completed-at")
	}
	if ord, ok := a.floatOpt("order"); ok {
		body["order"] = ord
	}
	st, payload := c.request("POST", "/api/v1/todos", body)
	emit(st, payload)
}

func cmdTodoEdit(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "title"},
		{name: "note"},
		{name: "attach", multi: true},
		{name: "link", multi: true},
		{name: "clear-links", isBool: true},
		{name: "color"},
		{name: "clear-color", isBool: true},
		{name: "pin", isBool: true},
		{name: "unpin", isBool: true},
		{name: "done", isBool: true},
		{name: "undone", isBool: true},
		{name: "completed-at"},
		{name: "order"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	a.checkChoice("color", todoColorChoices...)
	id := a.requirePos(0, "id")
	if a.flag("pin") && a.flag("unpin") {
		die("--pin 与 --unpin 不能同时指定。", 2)
	}
	if a.flag("done") && a.flag("undone") {
		die("--done 与 --undone 不能同时指定。", 2)
	}
	if len(a.list("link")) > 0 && a.flag("clear-links") {
		die("--link 与 --clear-links 不能同时指定。", 2)
	}
	if a.has("color") && a.flag("clear-color") {
		die("--color 与 --clear-color 不能同时指定。", 2)
	}
	body := map[string]any{}
	if a.has("title") {
		body["title"] = a.str("title")
	}
	if a.has("note") {
		body["note"] = readValue(a.str("note"))
	}
	if len(a.list("attach")) > 0 {
		body["attachments"] = uploadMemoAttachments(c, a.list("attach"))
	}
	if a.flag("clear-links") {
		body["linkedPageIds"] = []string{}
	} else if len(a.list("link")) > 0 {
		body["linkedPageIds"] = a.list("link")
	}
	if a.flag("clear-color") {
		body["color"] = nil
	} else if a.has("color") {
		body["color"] = a.str("color")
	}
	if a.flag("pin") {
		body["pinned"] = true
	} else if a.flag("unpin") {
		body["pinned"] = false
	}
	if a.flag("done") {
		body["completed"] = true
	} else if a.flag("undone") {
		body["completed"] = false
		body["completedAt"] = nil
	}
	if a.has("completed-at") {
		if strings.EqualFold(a.str("completed-at"), "null") {
			body["completedAt"] = nil
		} else {
			body["completedAt"] = a.str("completed-at")
		}
	}
	if ord, ok := a.floatOpt("order"); ok {
		body["order"] = ord
	}
	if len(body) == 0 {
		die("至少需要一个待更新字段。", 2)
	}
	st, payload := c.request("PATCH", "/api/v1/todos/"+url.PathEscape(id), body)
	emit(st, payload)
}

func cmdTodoDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "permanent", isBool: true}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	qs := ""
	if a.flag("permanent") {
		qs = "?permanent=true"
	}
	st, payload := c.request("DELETE", "/api/v1/todos/"+url.PathEscape(id)+qs, nil)
	emit(st, payload)
}

func cmdTodoRestore(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("POST", "/api/v1/todos/"+url.PathEscape(id)+"/restore", nil)
	emit(st, payload)
}

func cmdTodoColorLabel(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "clear", isBool: true}})
	if err != nil {
		die(err.Error(), 2)
	}
	color := a.requirePos(0, "color")
	valid := false
	for _, cName := range todoColorChoices {
		if color == cName {
			valid = true
			break
		}
	}
	if !valid {
		die("color 必须为 gray|brown|orange|yellow|green|blue|purple|pink|red 之一。", 2)
	}
	var val any
	if a.flag("clear") {
		if len(a.pos) > 1 {
			die("--clear 与类型名称参数不能同时使用。", 2)
		}
		val = nil
	} else {
		val = a.requirePos(1, "label")
	}
	st, payload := c.request("PUT", "/api/v1/todos/colors", map[string]any{
		"labels": map[string]any{color: val},
	})
	emit(st, payload)
}
