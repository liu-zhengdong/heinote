package main

import (
	"path/filepath"
	"strings"
)

func cmdDB(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/databases/"+id, nil)
	emit(st, payload)
}

func cmdDBQuery(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{{name: "query"}})
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	var body any = map[string]any{}
	if a.str("query") != "" {
		body = readJSON(a.str("query"))
	}
	st, payload := c.request("POST", "/api/v1/databases/"+id+"/query", body)
	emit(st, payload)
}

func cmdDBCreate(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "data"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	data := readJSON(a.requireFlag("data"))
	body, ok := data.(map[string]any)
	if !ok {
		body = map[string]any{}
	}
	mutate(c, "POST", "/api/v1/databases", body, []any{"db-create", body}, a.str("request-id"), a.flag("force"))
}

func cmdDBFromPages(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "title"}, {name: "parent-id"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	ids := a.requirePosList("ids")
	body := map[string]any{"pageIds": ids}
	var titleSeed, parentSeed any
	if a.has("title") {
		body["title"] = a.str("title")
		titleSeed = a.str("title")
	}
	if a.has("parent-id") {
		p := a.str("parent-id")
		if p == "top" {
			body["parentId"] = nil
		} else {
			body["parentId"] = p
		}
		parentSeed = p
	}
	mutate(c, "POST", "/api/v1/databases/from-pages", body, []any{"db-from-pages", ids, titleSeed, parentSeed}, a.str("request-id"), a.flag("force"))
}

func cmdRowCreate(c *Client, rawArgs []string) {
	specs := append([]flagSpec{
		{name: "data"},
		{name: "markdown-file"},
		{name: "assets-dir"},
	}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	dbID := a.requirePos(0, "db")
	if !a.has("data") && !a.has("markdown-file") {
		die("row-create 需要 --data 或 --markdown-file。", 2)
	}
	db := dbState(c, dbID)
	data := map[string]any{}
	if a.has("data") {
		parsed, ok := readJSON(a.str("data")).(map[string]any)
		if !ok {
			die("--data 需要 JSON 对象（title / text / properties）。", 2)
		}
		data = parsed
	}
	if a.has("markdown-file") {
		if _, hasText := data["text"]; hasText {
			die("--markdown-file 不能与 --data 中的 text / markdown 同时使用。", 2)
		}
		if _, hasMD := data["markdown"]; hasMD {
			die("--markdown-file 不能与 --data 中的 text / markdown 同时使用。", 2)
		}
		scope, _ := db["spaceId"].(string)
		if scope == "" {
			scope = "personal"
		}
		data["markdown"] = prepareMarkdownFile(c, a.str("markdown-file"), scope, a.str("assets-dir"))
		if _, hasTitle := data["title"]; !hasTitle {
			base := filepath.Base(expandHome(a.str("markdown-file")))
			data["title"] = strings.TrimSuffix(base, filepath.Ext(base))
		}
	}
	body := map[string]any{"baseRevision": db["revision"]}
	for k, v := range data {
		body[k] = v
	}
	mutate(c, "POST", "/api/v1/databases/"+dbID+"/rows", body, []any{"row-create", dbID, data}, a.str("request-id"), a.flag("force"))
}

func cmdRowSet(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "data"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	dbID := a.requirePos(0, "db")
	rowID := a.requirePos(1, "row")
	db := dbState(c, dbID)
	row := pageState(c, rowID)
	data, ok := readJSON(a.requireFlag("data")).(map[string]any)
	if !ok {
		die("--data 需要 JSON 对象（title / properties / propertyFiles）。", 2)
	}
	body := map[string]any{
		"baseRevision":     row["revision"],
		"databaseRevision": db["revision"],
	}
	for k, v := range data {
		body[k] = v
	}
	mutate(c, "PATCH", "/api/v1/databases/"+dbID+"/rows/"+rowID, body, []any{"row-set", dbID, rowID, data}, a.str("request-id"), a.flag("force"))
}

func cmdRowDelete(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, ridSpecs(true))
	if err != nil {
		die(err.Error(), 2)
	}
	dbID := a.requirePos(0, "db")
	rowID := a.requirePos(1, "row")
	db := dbState(c, dbID)
	row := pageState(c, rowID)
	body := map[string]any{
		"baseRevision":     row["revision"],
		"databaseRevision": db["revision"],
	}
	mutate(c, "DELETE", "/api/v1/databases/"+dbID+"/rows/"+rowID, body, []any{"row-delete", dbID, rowID}, a.str("request-id"), a.flag("force"))
}

func cmdDBProp(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "data"}, {name: "property-id"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	dbID := a.requirePos(0, "db")
	db := dbState(c, dbID)
	data, ok := readJSON(a.requireFlag("data")).(map[string]any)
	if !ok {
		die("--data 需要 JSON 属性对象。", 2)
	}
	body := map[string]any{"baseRevision": db["revision"], "property": data}
	if propID := a.str("property-id"); propID != "" {
		mutate(c, "PATCH", "/api/v1/databases/"+dbID+"/properties/"+propID, body, []any{"db-prop", dbID, propID, data}, a.str("request-id"), a.flag("force"))
		return
	}
	mutate(c, "POST", "/api/v1/databases/"+dbID+"/properties", body, []any{"db-prop", dbID, data}, a.str("request-id"), a.flag("force"))
}

func cmdDBView(c *Client, rawArgs []string) {
	specs := append([]flagSpec{{name: "data"}, {name: "view-id"}}, ridSpecs(true)...)
	a, err := parseFlags(rawArgs, specs)
	if err != nil {
		die(err.Error(), 2)
	}
	dbID := a.requirePos(0, "db")
	db := dbState(c, dbID)
	data, ok := readJSON(a.requireFlag("data")).(map[string]any)
	if !ok {
		die("--data 需要 JSON 视图对象。", 2)
	}
	body := map[string]any{"baseRevision": db["revision"], "view": data}
	if viewID := a.str("view-id"); viewID != "" {
		mutate(c, "PATCH", "/api/v1/databases/"+dbID+"/views/"+viewID, body, []any{"db-view", dbID, viewID, data}, a.str("request-id"), a.flag("force"))
		return
	}
	mutate(c, "POST", "/api/v1/databases/"+dbID+"/views", body, []any{"db-view", dbID, data}, a.str("request-id"), a.flag("force"))
}
