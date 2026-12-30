package v1

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/collab"
	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// TransferMoveResult mirrors server/tree-transfer.ts TransferResult for move actions.
type TransferMoveResult struct {
	OK          bool   `json:"ok"`
	PageID      string `json:"pageId"`
	SourceScope string `json:"sourceScope"`
	TargetScope string `json:"targetScope"`
	MovedPages  int    `json:"movedPages"`
}

// Deps supplies dependencies for registering all /api/v1/* content endpoints.
type Deps struct {
	Store *store.Store
	Actor func(r *http.Request) (store.Actor, error)
	Hub   *collab.CollabHub

	// Optional hook to delegate page-tree move (server/tree-transfer.ts action="move")
	// inside an active collab.Batch transaction. When nil, v1's built-in MovePageTreeTx is used.
	TransferMove func(b *collab.Batch, actor store.Actor, pageID string, targetParentID *string, sidebarOrder *float64) (*TransferMoveResult, error)

	// Optional post-commit hook for webhook/event listeners on whole-page saves.
	OnPageMutation func(actor store.Actor, scope, pageID string, previous, next store.Row)
}

// Service exposes reusable v1 business operations for HTTP routes, MCP, and Chat.
type Service struct {
	deps Deps
}

// NewService constructs a reusable v1 Service bound to deps.
func NewService(deps Deps) *Service {
	return &Service{deps: deps}
}

// Register attaches all /api/v1/* spaces, pages, operations, copy, organize, slides,
// databases, memos, and todos routes to mux and returns the reusable Service.
func Register(mux *http.ServeMux, deps Deps) *Service {
	svc := NewService(deps)

	handle := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := fn(w, r); err != nil {
				WriteError(w, err)
			}
		})
	}

	// Spaces & Pages
	handle("GET /api/v1/spaces", svc.handleListSpaces)
	handle("GET /api/v1/pages", svc.handleListPages)
	handle("POST /api/v1/pages", svc.handleCreatePage)

	// Organize lifecycle (static paths win over {id})
	handle("POST /api/v1/pages/trash", svc.handleTrashPages)
	handle("POST /api/v1/pages/untrash", svc.handleUntrashPages)
	handle("POST /api/v1/pages/archive", svc.handleArchivePages)

	// Single page read/write/export/versions/events/operations/copy/organize/slides
	handle("GET /api/v1/pages/{id}", svc.handleGetPage)
	handle("PATCH /api/v1/pages/{id}", svc.handlePatchPage)
	handle("GET /api/v1/pages/{id}/markdown", svc.handleExportMarkdown)
	handle("GET /api/v1/pages/{id}/raw", svc.handleExportRaw)
	handle("POST /api/v1/pages/{id}/enable", svc.handleEnableAppPage)
	handle("GET /api/v1/pages/{id}/versions", svc.handleListVersions)
	handle("DELETE /api/v1/pages/{id}/versions/{versionId}", svc.handleDeleteVersion)
	handle("GET /api/v1/pages/{id}/events", svc.handleListEvents)
	handle("POST /api/v1/pages/{id}/checkpoint", svc.handleCheckpoint)
	handle("POST /api/v1/pages/{id}/restore", svc.handleRestoreVersion)
	handle("POST /api/v1/pages/{id}/operations", svc.handleSubmitOperations)
	handle("POST /api/v1/pages/{id}/copy", svc.handleCopyPage)
	handle("POST /api/v1/pages/{id}/move", svc.handleMovePage)
	handle("POST /api/v1/pages/{id}/convert", svc.handleConvertPage)
	handle("GET /api/v1/pages/{id}/slides", svc.handleGetSlides)
	handle("POST /api/v1/pages/{id}/slides", svc.handleMutateSlides)
	handle("GET /api/v1/pages/{id}/slides/pptx", svc.handleGetSlidesPPTX)
	handle("GET /api/v1/pages/{id}/slides/{slideRef}/svg", svc.handleGetSlideSVG)

	// Databases
	handle("POST /api/v1/databases/from-pages", svc.handleCreateDatabaseFromPages)
	handle("POST /api/v1/databases", svc.handleCreateDatabase)
	handle("GET /api/v1/databases/{id}", svc.handleGetDatabase)
	handle("POST /api/v1/databases/{id}/properties", svc.handleAddDatabaseProperty)
	handle("PATCH /api/v1/databases/{id}/properties/{propertyId}", svc.handleUpdateDatabaseProperty)
	handle("POST /api/v1/databases/{id}/views", svc.handleAddDatabaseView)
	handle("PATCH /api/v1/databases/{id}/views/{viewId}", svc.handleUpdateDatabaseView)
	handle("POST /api/v1/databases/{id}/rows", svc.HandleCreateDatabaseRow)
	handle("PATCH /api/v1/databases/{id}/rows/{rowId}", svc.HandleUpdateDatabaseRow)
	handle("DELETE /api/v1/databases/{id}/rows/{rowId}", svc.HandleDeleteDatabaseRow)
	handle("POST /api/v1/databases/{id}/query", svc.handleQueryDatabase)

	// Memos
	handle("GET /api/v1/memos/tags", svc.handleGetMemoTags)
	handle("PUT /api/v1/memos/tags/pinned", svc.handlePutPinnedMemoTags)
	handle("POST /api/v1/memos/tags/rename", svc.handleRenameMemoTag)
	handle("POST /api/v1/memos/tags/delete", svc.handleDeleteMemoTag)
	handle("GET /api/v1/memos", svc.handleListMemos)
	handle("POST /api/v1/memos", svc.handleCreateMemo)
	handle("GET /api/v1/memos/{id}", svc.handleGetMemo)
	handle("PATCH /api/v1/memos/{id}", svc.handleUpdateMemo)
	handle("DELETE /api/v1/memos/{id}", svc.handleDeleteMemo)
	handle("POST /api/v1/memos/{id}/restore", svc.handleRestoreMemo)
	handle("POST /api/v1/memos/{id}/promote", svc.handlePromoteMemo)

	// Todos
	handle("GET /api/v1/todos", svc.handleListTodos)
	handle("PUT /api/v1/todos/colors", svc.handlePutTodoColorLabels)
	handle("POST /api/v1/todos", svc.handleCreateTodo)
	handle("GET /api/v1/todos/{id}", svc.handleGetTodo)
	handle("PATCH /api/v1/todos/{id}", svc.handleUpdateTodo)
	handle("DELETE /api/v1/todos/{id}", svc.handleDeleteTodo)
	handle("POST /api/v1/todos/{id}/restore", svc.handleRestoreTodo)

	return svc
}

func (s *Service) actor(r *http.Request) (store.Actor, error) {
	if s.deps.Actor == nil {
		return store.Actor{}, httpx.Fail(401, "请先登录。", "unauthorized")
	}
	return s.deps.Actor(r)
}

func externalScope(scope string) string {
	if strings.HasPrefix(scope, "user:") {
		return "personal"
	}
	return scope
}

type fieldBadRequestError struct {
	Path    string
	Message string
}

func (e *fieldBadRequestError) Error() string {
	if e.Path != "" {
		return e.Path + ": " + e.Message
	}
	return e.Message
}

func fieldBadReq(path, msg string) error {
	return &fieldBadRequestError{Path: path, Message: msg}
}

// WriteError writes v1 errors including structured bad_request field details.
func WriteError(w http.ResponseWriter, err error) {
	var fe *fieldBadRequestError
	if errors.As(err, &fe) {
		httpx.WriteJSON(w, http.StatusBadRequest, map[string]any{
			"error": fe.Error(),
			"code":  "bad_request",
			"details": []map[string]any{{
				"path":    fe.Path,
				"message": fe.Message,
			}},
		})
		return
	}
	httpx.WriteError(w, err)
}

func badReq(msg string) error {
	return httpx.Fail(400, msg, "bad_request")
}

func decodeStrictValue(raw any, dst any) error {
	b, err := core.MarshalJSONNoEscape(raw)
	if err != nil {
		return badReq("参数格式无效。")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return badReq("请求参数无效：" + err.Error())
	}
	return nil
}

func isSafeKey(s string) bool {
	if s == "" || len(s) > 256 {
		return false
	}
	return s != "__proto__" && s != "prototype" && s != "constructor"
}

func decodeBody(r *http.Request, maxBytes int64, dst any, strict bool) error {
	if r.Body == nil {
		return badReq("请求体无效。")
	}
	limited := io.LimitReader(r.Body, maxBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		return badReq("请求体读取失败。")
	}
	if int64(len(raw)) > maxBytes {
		return httpx.Fail(413, "请求体过大。", "too_large")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		trimmed = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	if strict {
		dec.DisallowUnknownFields()
	}
	if err := dec.Decode(dst); err != nil {
		return badReq("请求参数无效：" + err.Error())
	}
	var extra any
	if err := dec.Decode(&extra); err != nil && !errors.Is(err, io.EOF) {
		return badReq("请求体包含多余数据。")
	}
	return nil
}

func decodeRawMap(r *http.Request, maxBytes int64) (map[string]any, error) {
	var m map[string]any
	if err := decodeBody(r, maxBytes, &m, false); err != nil {
		return nil, err
	}
	if m == nil {
		m = map[string]any{}
	}
	return m, nil
}

func checkAllowedKeys(m map[string]any, allowed map[string]bool) error {
	for k := range m {
		if !allowed[k] {
			return badReq("未知参数：" + k)
		}
	}
	return nil
}

func recordTokenEventQ(q store.Querier, tokenID, action, pageID, pageTitle string, versionID *string) {
	if tokenID == "" || strings.HasPrefix(tokenID, "ra_") {
		return
	}
	title := pageTitle
	if len(title) > 500 {
		title = string([]rune(title)[:min(500, len([]rune(title)))])
	}
	var ver any
	if versionID != nil && *versionID != "" {
		ver = *versionID
	}
	_, _ = q.Exec(
		"INSERT INTO token_events(id,token_id,action,page_id,page_title,version_id,created_at) VALUES(?,?,?,?,?,?,?)",
		httpx.NewUUID(), tokenID, action, pageID, title, ver, httpx.NowISO(),
	)
}

var coverIDSet = map[string]bool{
	"slate": true, "dawn": true, "moss": true, "tide": true,
	"orchid": true, "clay": true, "ink": true, "paper": true,
}

var blockKindSet = map[string]bool{
	"text": true, "heading1": true, "heading2": true, "heading3": true, "heading4": true, "heading5": true,
	"bullet": true, "numbered": true, "todo": true, "quote": true, "callout": true, "toggle": true,
	"code": true, "equation": true, "divider": true, "file": true, "table": true, "embed": true,
	"canvas_card": true, "canvas_group": true, "canvas_shape": true, "canvas_edge": true, "canvas_ink": true,
	"slide": true,
}
