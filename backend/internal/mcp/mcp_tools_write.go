package mcp

import (
	"net/url"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func buildWriteTools() []mcpToolDef {
	return []mcpToolDef{
		{
			name:        "create_page",
			description: "在个人空间、指定父页面或团队知识库中创建文档页面（默认）、画布页面（kind: \"canvas\"）或 Typst 排版页面（kind: \"typst\"）。",
			readOnly:    false,
			annotations: rwAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"title":      map[string]any{"type": "string"},
					"kind":       map[string]any{"type": "string", "enum": []string{"document", "canvas", "typst", "slides"}},
					"deck":       map[string]any{"type": "array"},
					"markdown":   map[string]any{"type": "string"},
					"text":       map[string]any{"type": "string"},
					"icon":       map[string]any{"type": []string{"string", "null"}},
					"iconImage":  map[string]any{"type": []string{"object", "null"}},
					"cover":      map[string]any{"type": []string{"string", "null"}, "enum": coverIDList},
					"coverImage": map[string]any{"type": []string{"object", "null"}},
					"parentId":   map[string]any{"type": "string"},
					"spaceId":    map[string]any{"type": "string"},
				},
				"required": []string{"title"},
			},
			execute: execToolCreatePage,
		},
		{
			name:        "edit_page",
			description: "编辑已有页面：向末尾追加 Markdown、整页替换（自动保存历史检查点）、重命名标题或设置图标/封面。",
			readOnly:    false,
			annotations: rwDestructiveAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"pageId":       map[string]any{"type": "string"},
					"action":       map[string]any{"type": "string", "enum": []string{"append", "replace", "rename", "decorate", "slides"}},
					"operations":   map[string]any{"type": "array"},
					"markdown":     map[string]any{"type": "string"},
					"text":         map[string]any{"type": "string"},
					"title":        map[string]any{"type": "string"},
					"icon":         map[string]any{"type": []string{"string", "null"}},
					"iconImage":    map[string]any{"type": []string{"object", "null"}},
					"cover":        map[string]any{"type": []string{"string", "null"}, "enum": coverIDList},
					"coverImage":   map[string]any{"type": []string{"object", "null"}},
					"baseRevision": map[string]any{"type": "string"},
				},
				"required": []string{"pageId", "action"},
			},
			execute: execToolEditPage,
		},
		{
			name:        "save_memo",
			description: "保存个人空间闪念：创建新闪念、为已有闪念追加批注（传 parentId），或更新已有闪念（传 memoId）。支持 #标签。",
			readOnly:    false,
			annotations: rwAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"memoId":   map[string]any{"type": "string"},
					"parentId": map[string]any{"type": "string"},
					"markdown": map[string]any{"type": "string"},
					"pinned":   map[string]any{"type": "boolean"},
				},
			},
			execute: execToolSaveMemo,
		},
		{
			name:        "save_database_row",
			description: "在指定数据库中新增一条条目（省略 rowId）或更新已有条目的标题与属性值（传入 rowId）。",
			readOnly:    false,
			annotations: rwAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"databaseId":   map[string]any{"type": "string"},
					"rowId":        map[string]any{"type": "string"},
					"title":        map[string]any{"type": "string"},
					"properties":   map[string]any{"type": "object"},
					"markdown":     map[string]any{"type": "string"},
					"baseRevision": map[string]any{"type": "string"},
				},
				"required": []string{"databaseId"},
			},
			execute: execToolSaveDatabaseRow,
		},
		{
			name:        "save_todo",
			description: "新建个人空间极简待办（不传 todoId 时需提供 title、note 或 attachments），或更新已有待办（传 todoId）。",
			readOnly:    false,
			annotations: rwAnnotations,
			inputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"todoId":        map[string]any{"type": "string"},
					"title":         map[string]any{"type": "string"},
					"note":          map[string]any{"type": "string"},
					"attachments":   map[string]any{"type": "array"},
					"pinned":        map[string]any{"type": "boolean"},
					"order":         map[string]any{"type": "number"},
					"color":         map[string]any{"type": []string{"string", "null"}},
					"linkedPageIds": map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"completed":     map[string]any{"type": "boolean"},
					"completedAt":   map[string]any{"type": []string{"string", "null"}},
				},
			},
			execute: execToolSaveTodo,
		},
		{
			name:        "post_page_chat",
			description: "在页面聊天室发言（支持 [[page:<id>]] 提及页面、@[user:<id>] 提及成员、回复与引用段落），或删除、置顶、添加表情回应与标记已读。",
			readOnly:    false,
			annotations: rwAnnotations,
			inputSchema: map[string]any{
				"type":     "object",
				"required": []string{"pageId"},
				"properties": map[string]any{
					"pageId":       map[string]any{"type": "string"},
					"action":       map[string]any{"type": "string", "enum": []string{"send", "delete", "pin", "react", "read"}},
					"messageId":    map[string]any{"type": "string"},
					"body":         map[string]any{"type": "string"},
					"replyToId":    map[string]any{"type": "string"},
					"quoteBlockId": map[string]any{"type": "string"},
					"quotePreview": map[string]any{"type": "string"},
					"pinned":       map[string]any{"type": "boolean"},
					"emoji":        map[string]any{"type": "string"},
				},
			},
			execute: execToolPostPageChat,
		},
	}
}

func copyKeys(src map[string]any, keys ...string) map[string]any {
	dst := map[string]any{}
	for _, k := range keys {
		if v, exists := src[k]; exists {
			dst[k] = v
		}
	}
	return dst
}

func execToolCreatePage(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "title", "kind", "markdown", "text", "deck", "icon", "iconImage", "cover", "coverImage", "parentId", "spaceId"); err != nil {
		return nil, err
	}
	if _, ok := args["title"].(string); !ok {
		return nil, badReq("缺少 title。")
	}
	body := copyKeys(args, "title", "kind", "markdown", "text", "deck", "icon", "iconImage", "cover", "coverImage", "parentId", "spaceId")
	dto, err := s.callInternal(who, "POST", "/api/v1/pages", body)
	if err != nil {
		return nil, err
	}
	pageMap, _ := dto["page"].(map[string]any)
	collabMap, _ := dto["collaboration"].(map[string]any)
	scope := nonEmptyOr(strVal(collabMap["scope"]), "personal")
	return map[string]any{
		"id": dto["id"], "title": dto["title"], "kind": pageMap["kind"],
		"scope": scope, "parentId": pageMap["parent_id"], "revision": dto["revision"],
	}, nil
}

func execToolEditPage(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "pageId", "action", "markdown", "text", "title", "operations", "icon", "iconImage", "cover", "coverImage", "baseRevision"); err != nil {
		return nil, err
	}
	pageID := strings.TrimSpace(strVal(args["pageId"]))
	action := strVal(args["action"])
	if pageID == "" || action == "" {
		return nil, badReq("缺少 pageId 或 action。")
	}
	appearance := copyKeys(args, "icon", "iconImage", "cover", "coverImage")

	var pageKind, scope, currentRev string
	err := s.deps.Store.WithLock(func() error {
		lp, err := s.v1Svc.LoadPageQ(s.deps.Store.DB, who, pageID, true)
		if err != nil {
			return err
		}
		pageID = lp.Page.ID
		pageKind, scope = lp.Page.Kind, lp.Scope
		currentRev = pageRevisionQ(s.deps.Store, s.deps.Store.DB, lp.Scope, pageID)
		return nil
	})
	if err != nil {
		return nil, err
	}
	baseRev := nonEmptyOr(strVal(args["baseRevision"]), currentRev)

	switch action {
	case "append":
		md := strVal(args["markdown"])
		if strings.TrimSpace(md) == "" {
			return nil, badReq("append 操作必须提供非空 markdown。")
		}
		if pageKind != "document" {
			return nil, badReq("只有文档页面支持正文编辑。")
		}
		snap, err := s.deps.Store.Collab.Snapshot(who.ToCollab(), externalScope(scope), pageID)
		if err != nil {
			return nil, err
		}
		rev := nonEmptyOr(strVal(args["baseRevision"]), snap.Revision)
		body := map[string]any{
			"requestId": "mcp_" + httpx.NewUUID(), "epoch": snap.Epoch, "baseRevision": rev,
			"operations": []map[string]any{{"type": "insert_blocks", "markdown": md}},
		}
		res, err := s.callInternal(who, "POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/operations", body)
		if err != nil {
			return nil, err
		}
		cMap, _ := res["collaboration"].(map[string]any)
		outRev := nonEmptyOr(strVal(cMap["revision"]), strVal(res["revision"]))
		return map[string]any{"id": res["id"], "title": res["title"], "revision": outRev}, nil

	case "slides":
		ops, ok := args["operations"].([]any)
		if !ok || len(ops) == 0 {
			return nil, badReq("slides 操作必须提供非空 operations 数组。")
		}
		return s.callInternal(who, "POST", "/api/v1/pages/"+url.PathEscape(pageID)+"/slides", map[string]any{
			"baseRevision": baseRev, "operations": ops,
		})

	case "replace":
		patch := map[string]any{"baseRevision": baseRev}
		for k, v := range appearance {
			patch[k] = v
		}
		if t, ok := args["title"]; ok {
			patch["title"] = t
		}
		if pageKind == "typst" {
			src, hasText := args["text"]
			if !hasText {
				src, hasText = args["markdown"]
			}
			if !hasText {
				return nil, badReq("replace 操作必须提供 text（Typst 源码）。")
			}
			patch["text"] = src
		} else {
			if pageKind != "document" {
				return nil, badReq("只有文档或 Typst 页面支持整页替换。")
			}
			if _, ok := args["markdown"]; !ok {
				return nil, badReq("replace 操作必须提供 markdown。")
			}
			patch["markdown"] = args["markdown"]
		}
		dto, err := s.callInternal(who, "PATCH", "/api/v1/pages/"+url.PathEscape(pageID), patch)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": dto["id"], "title": dto["title"], "revision": dto["revision"]}, nil

	case "decorate":
		if _, hasTitle := args["title"]; !hasTitle && len(appearance) == 0 {
			return nil, badReq("decorate 操作至少需要提供 icon、iconImage、cover、coverImage 或 title 之一。")
		}
		patch := map[string]any{"baseRevision": baseRev}
		for k, v := range appearance {
			patch[k] = v
		}
		if t, ok := args["title"]; ok {
			patch["title"] = t
		}
		dto, err := s.callInternal(who, "PATCH", "/api/v1/pages/"+url.PathEscape(pageID), patch)
		if err != nil {
			return nil, err
		}
		pm, _ := dto["page"].(map[string]any)
		return map[string]any{
			"id": dto["id"], "title": dto["title"], "icon": strVal(pm["icon"]),
			"iconImage": pm["icon_image"], "cover": pm["cover"], "coverImage": pm["cover_image"],
			"revision": dto["revision"],
		}, nil

	case "rename":
		if _, ok := args["title"]; !ok {
			return nil, badReq("rename 操作必须提供 title。")
		}
		patch := map[string]any{"baseRevision": baseRev, "title": args["title"]}
		for k, v := range appearance {
			patch[k] = v
		}
		dto, err := s.callInternal(who, "PATCH", "/api/v1/pages/"+url.PathEscape(pageID), patch)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": dto["id"], "title": dto["title"], "revision": dto["revision"]}, nil
	default:
		return nil, badReq("不支持的 edit_page action：" + action)
	}
}

func execToolSaveMemo(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "memoId", "parentId", "markdown", "pinned"); err != nil {
		return nil, err
	}
	if memoID := strings.TrimSpace(strVal(args["memoId"])); memoID != "" {
		body := copyKeys(args, "markdown", "pinned")
		return s.callInternal(who, "PATCH", "/api/v1/memos/"+url.PathEscape(memoID), body)
	}
	body := copyKeys(args, "parentId", "markdown", "pinned")
	return s.callInternal(who, "POST", "/api/v1/memos", body)
}

func execToolSaveDatabaseRow(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "databaseId", "rowId", "title", "properties", "markdown", "baseRevision"); err != nil {
		return nil, err
	}
	dbID := strings.TrimSpace(strVal(args["databaseId"]))
	if dbID == "" {
		return nil, badReq("缺少 databaseId。")
	}
	dbSum, err := s.callInternal(who, "GET", "/api/v1/databases/"+url.PathEscape(dbID), nil)
	if err != nil {
		return nil, err
	}
	dbRev := strVal(dbSum["revision"])
	rowID := strings.TrimSpace(strVal(args["rowId"]))
	if rowID == "" {
		body := copyKeys(args, "title", "properties", "markdown")
		body["requestId"] = "mcp_" + httpx.NewUUID()
		body["baseRevision"] = dbRev
		dto, err := s.callInternal(who, "POST", "/api/v1/databases/"+url.PathEscape(dbID)+"/rows", body)
		if err != nil {
			return nil, err
		}
		return map[string]any{"id": dto["id"], "title": dto["title"], "revision": dto["revision"], "values": dto["values"]}, nil
	}
	if _, hasMD := args["markdown"]; hasMD {
		return nil, badReq("更新已有数据库条目的正文请使用 edit_page；save_database_row 更新条目时仅支持 title 与 properties。")
	}
	rowRev := strVal(args["baseRevision"])
	if rowRev == "" {
		err = s.deps.Store.WithLock(func() error {
			lp, err := s.v1Svc.LoadPageQ(s.deps.Store.DB, who, rowID, true)
			if err != nil {
				return err
			}
			rowID = lp.Page.ID
			rowRev = pageRevisionQ(s.deps.Store, s.deps.Store.DB, lp.Scope, rowID)
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	body := copyKeys(args, "title", "properties")
	body["requestId"] = "mcp_" + httpx.NewUUID()
	body["databaseRevision"] = dbRev
	body["baseRevision"] = rowRev
	dto, err := s.callInternal(who, "PATCH", "/api/v1/databases/"+url.PathEscape(dbID)+"/rows/"+url.PathEscape(rowID), body)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": dto["id"], "title": dto["title"], "revision": dto["revision"], "values": dto["values"]}, nil
}

func execToolSaveTodo(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "todoId", "title", "note", "attachments", "pinned", "order", "color", "linkedPageIds", "completed", "completedAt"); err != nil {
		return nil, err
	}
	if todoID := strings.TrimSpace(strVal(args["todoId"])); todoID != "" {
		body := copyKeys(args, "title", "note", "attachments", "pinned", "order", "color", "linkedPageIds", "completed", "completedAt")
		return s.callInternal(who, "PATCH", "/api/v1/todos/"+url.PathEscape(todoID), body)
	}
	atts, _ := args["attachments"].([]any)
	if strings.TrimSpace(strVal(args["title"])) == "" && strings.TrimSpace(strVal(args["note"])) == "" && len(atts) == 0 {
		return nil, badReq("新建待办必须提供 title、note 或 attachments。")
	}
	body := copyKeys(args, "title", "note", "attachments", "pinned", "order", "color", "linkedPageIds", "completed", "completedAt")
	return s.callInternal(who, "POST", "/api/v1/todos", body)
}

func execToolPostPageChat(s *Service, who store.Actor, args map[string]any) (any, error) {
	if err := checkAllowedArgs(args, "pageId", "action", "messageId", "body", "replyToId", "quoteBlockId", "quotePreview", "pinned", "emoji"); err != nil {
		return nil, err
	}
	pageID := strings.TrimSpace(strVal(args["pageId"]))
	if pageID == "" {
		return nil, badReq("缺少 pageId。")
	}
	action := nonEmptyOr(strVal(args["action"]), "send")
	base := "/api/v1/pages/" + url.PathEscape(pageID)
	switch action {
	case "send":
		body := map[string]any{"body": strVal(args["body"])}
		for _, k := range []string{"replyToId", "quoteBlockId", "quotePreview"} {
			if v, ok := args[k]; ok && v != nil {
				body[k] = v
			}
		}
		return s.callInternal(who, "POST", base+"/messages", body)
	case "read":
		body := map[string]any{}
		if mid := strVal(args["messageId"]); mid != "" {
			body["messageId"] = mid
		}
		return s.callInternal(who, "POST", base+"/chat/read", body)
	case "pin":
		mid := strings.TrimSpace(strVal(args["messageId"]))
		if mid == "" {
			return nil, badReq("pin 操作必须提供 messageId。")
		}
		pinned, _ := args["pinned"].(bool)
		return s.callInternal(who, "PATCH", base+"/messages/"+url.PathEscape(mid), map[string]any{"pinned": pinned})
	case "delete":
		mid := strings.TrimSpace(strVal(args["messageId"]))
		if mid == "" {
			return nil, badReq("delete 操作必须提供 messageId。")
		}
		return s.callInternal(who, "DELETE", base+"/messages/"+url.PathEscape(mid), nil)
	case "react":
		mid := strings.TrimSpace(strVal(args["messageId"]))
		emoji := strings.TrimSpace(strVal(args["emoji"]))
		if mid == "" || emoji == "" {
			return nil, badReq("react 操作必须提供 messageId 与 emoji。")
		}
		return s.callInternal(who, "POST", base+"/messages/"+url.PathEscape(mid)+"/reactions", map[string]any{"emoji": emoji})
	default:
		return nil, badReq("不支持的 post_page_chat action：" + action)
	}
}
