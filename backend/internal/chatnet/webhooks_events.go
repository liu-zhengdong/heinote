package chatnet

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

// All supported webhook / SSE event types (mirrors server/webhooks-types.ts).
var (
	WebhookEvents = []string{
		"chat.mention",
		"chat.message",
		"database.row.created",
		"database.row.updated",
		"memo.created",
		"todo.created",
		"todo.completed",
	}
	DefaultWebhookEvents = []string{"chat.mention"}
)

// WebhookConfigDTO mirrors server/webhooks-types.ts WebhookConfigDto.
type WebhookConfigDTO struct {
	URL           string   `json:"url"`
	Events        []string `json:"events"`
	Enabled       bool     `json:"enabled"`
	SharedTrigger bool     `json:"sharedTrigger"`
	FailCount     int      `json:"failCount"`
	PausedReason  *string  `json:"pausedReason"`
	LastStatus    *int     `json:"lastStatus"`
	LastAt        *string  `json:"lastAt"`
	HasSecret     bool     `json:"hasSecret"`
}

// WebhookDeliveryDTO mirrors server/webhooks-types.ts WebhookDeliveryDto.
type WebhookDeliveryDTO struct {
	ID              string  `json:"id"`
	TokenID         string  `json:"tokenId"`
	Event           string  `json:"event"`
	Scope           string  `json:"scope"`
	PageID          string  `json:"pageId"`
	MessageID       *string `json:"messageId"`
	TargetURL       string  `json:"targetUrl"`
	Status          string  `json:"status"`
	Attempts        int     `json:"attempts"`
	HTTPStatus      *int    `json:"httpStatus"`
	DurationMs      *int64  `json:"durationMs"`
	ErrorMessage    *string `json:"errorMessage"`
	ResponseExcerpt *string `json:"responseExcerpt"`
	CreatedAt       string  `json:"createdAt"`
	CompletedAt     *string `json:"completedAt"`
}

// WebhookPingResult mirrors server/webhooks-types.ts WebhookPingResult.
type WebhookPingResult struct {
	OK              bool    `json:"ok"`
	DeliveryID      string  `json:"deliveryId"`
	HTTPStatus      *int    `json:"httpStatus"`
	DurationMs      int64   `json:"durationMs"`
	Error           *string `json:"error"`
	ResponseExcerpt *string `json:"responseExcerpt"`
}

// EventStreamFilter narrows SSE events by space/database/property/value/tag.
type EventStreamFilter struct {
	Space    string  `json:"space,omitempty"`
	Database string  `json:"database,omitempty"`
	Property string  `json:"property,omitempty"`
	Value    *string `json:"value,omitempty"`
	Tag      string  `json:"tag,omitempty"`
}

// ChangedProperty describes one changed database row property.
type ChangedProperty struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Type        string `json:"type"`
	Before      string `json:"before"`
	After       string `json:"after"`
	BeforeLabel string `json:"beforeLabel,omitempty"`
	AfterLabel  string `json:"afterLabel,omitempty"`
}

// StoredEventPayload is stored inside agent_events.payload_json.
type StoredEventPayload struct {
	Event      string         `json:"event"`
	DeliveryID string         `json:"deliveryId,omitempty"`
	OccurredAt string         `json:"occurredAt"`
	SiteURL    string         `json:"siteUrl"`
	Data       map[string]any `json:"data"`
}

// ChatWebhookEventInput carries a newly posted workspace chat message into Webhooks/SSE.
type ChatWebhookEventInput struct {
	CanonicalScope         string
	PageID                 string
	PageTitle              string
	PageKind               string
	Message                ChatMessageDTO
	Source                 string
	SenderUserID           string
	SenderTokenID          string
	MentionedAgentTokenIDs []string
	ReplyToTokenID         string
	AgentHop               int
	SiteURLOverride        string
}

type tokenWebhookRow struct {
	id            string
	userID        string
	name          string
	displayName   sql.NullString
	allowedScopes sql.NullString
	url           sql.NullString
	secret        sql.NullString
	events        sql.NullString
	enabled       int
	sharedTrigger int
	failCount     int
	pausedReason  sql.NullString
	lastStatus    sql.NullInt64
	lastAt        sql.NullString
}

func GenerateWebhookSecret() string {
	return "whsec_" + httpx.RandomSecret()
}

func SignWebhookPayload(webhookSecret string, timestampSec int64, rawBody string) string {
	mac := hmac.New(sha256.New, []byte(webhookSecret))
	fmt.Fprintf(mac, "%d.%s", timestampSec, rawBody)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func ParseWebhookEvents(raw string) []string {
	var parsed []string
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &parsed)
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(parsed))
	for _, ev := range parsed {
		if slices.Contains(WebhookEvents, ev) && !seen[ev] {
			seen[ev] = true
			out = append(out, ev)
		}
	}
	if len(out) == 0 {
		return append([]string(nil), DefaultWebhookEvents...)
	}
	return out
}

// ValidateWebhookEvents validates and deduplicates a user/agent webhook event list.
func ValidateWebhookEvents(list []string) ([]string, error) {
	return validateWebhookEventsInput(list)
}

func validateWebhookEventsInput(list []string) ([]string, error) {
	if len(list) == 0 || len(list) > 10 {
		return nil, badReq("events 必须包含 1-10 个有效事件类型。")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(list))
	for _, ev := range list {
		if !slices.Contains(WebhookEvents, ev) {
			return nil, badReq("不支持的事件类型：" + ev + "。可选：" + strings.Join(WebhookEvents, ", "))
		}
		if !seen[ev] {
			seen[ev] = true
			out = append(out, ev)
		}
	}
	return out, nil
}

func webhookConfigFromRow(r *tokenWebhookRow) *WebhookConfigDTO {
	if r == nil || !r.url.Valid || strings.TrimSpace(r.url.String) == "" {
		return nil
	}
	dto := &WebhookConfigDTO{
		URL:           strings.TrimSpace(r.url.String),
		Events:        ParseWebhookEvents(r.events.String),
		Enabled:       r.enabled == 1,
		SharedTrigger: r.sharedTrigger == 1,
		FailCount:     r.failCount,
		HasSecret:     r.secret.Valid && r.secret.String != "",
	}
	if r.pausedReason.Valid {
		s := r.pausedReason.String
		dto.PausedReason = &s
	}
	if r.lastStatus.Valid {
		n := int(r.lastStatus.Int64)
		dto.LastStatus = &n
	}
	if r.lastAt.Valid {
		s := r.lastAt.String
		dto.LastAt = &s
	}
	return dto
}

func materializeEventPayload(seq int64, base StoredEventPayload, tokenID, agentName, ownerUserID string) string {
	dlvID := base.DeliveryID
	if dlvID == "" {
		dlvID = fmt.Sprintf("evt_%d", seq)
	}
	b, _ := core.MarshalJSONNoEscape(map[string]any{
		"event":      base.Event,
		"eventId":    seq,
		"deliveryId": dlvID,
		"occurredAt": base.OccurredAt,
		"siteUrl":    base.SiteURL,
		"agent": map[string]any{
			"tokenId":     tokenID,
			"name":        agentName,
			"ownerUserId": ownerUserID,
		},
		"data": base.Data,
	})
	return string(b)
}

func hasScopeReadPermissionQ(q store.Querier, userID, canonicalScope string, allowedScopes []string) bool {
	if canonicalScope == "" {
		return true
	}
	if allowedScopes != nil {
		ext := externalScope(canonicalScope)
		if canonicalScope == "user:"+userID {
			ext = "personal"
		}
		if !slices.Contains(allowedScopes, ext) {
			return false
		}
	}
	if canonicalScope == "user:"+userID {
		return true
	}
	if strings.HasPrefix(canonicalScope, "user:") {
		return false
	}
	var one int
	return q.QueryRow("SELECT 1 FROM members WHERE space_id=? AND user_id=?", canonicalScope, userID).Scan(&one) == nil
}

func resolveSpaceNameQ(q store.Querier, canonicalScope string) string {
	if strings.HasPrefix(canonicalScope, "user:") {
		return "个人空间"
	}
	var name string
	if q.QueryRow("SELECT name FROM spaces WHERE id=?", canonicalScope).Scan(&name) == nil && name != "" {
		return name
	}
	return canonicalScope
}

func matchesEventFilter(eventType, canonicalScope, ownerUserID string, data map[string]any, filter EventStreamFilter) bool {
	if filter.Space != "" {
		expected := filter.Space
		if expected == "personal" {
			expected = "user:" + ownerUserID
		}
		if canonicalScope != expected {
			return false
		}
	}
	if filter.Database != "" {
		if eventType != "database.row.created" && eventType != "database.row.updated" {
			return false
		}
		dbMap, _ := data["database"].(map[string]any)
		if dbMap == nil || strVal(dbMap["id"]) != filter.Database {
			return false
		}
	}
	if filter.Property != "" {
		if eventType != "database.row.created" && eventType != "database.row.updated" {
			return false
		}
		rawChanged, _ := data["changedProperties"].([]any)
		hit := false
		for _, item := range rawChanged {
			pm, _ := item.(map[string]any)
			if pm == nil {
				continue
			}
			if strVal(pm["id"]) != filter.Property && strVal(pm["name"]) != filter.Property {
				continue
			}
			if filter.Value == nil {
				hit = true
				break
			}
			if strVal(pm["after"]) == *filter.Value || (strVal(pm["afterLabel"]) != "" && strVal(pm["afterLabel"]) == *filter.Value) {
				hit = true
				break
			}
		}
		if !hit {
			return false
		}
	}
	if filter.Tag != "" {
		if eventType != "memo.created" {
			return false
		}
		memoMap, _ := data["memo"].(map[string]any)
		rawTags, _ := memoMap["tags"].([]any)
		var tags []string
		for _, t := range rawTags {
			if s, ok := t.(string); ok {
				tags = append(tags, s)
			}
		}
		if !memoTagListMatches(tags, filter.Tag) {
			return false
		}
	}
	return true
}

func normalizeMemoTag(raw string) string {
	trimmed := strings.TrimLeft(strings.TrimSpace(raw), "#")
	if trimmed == "" || len([]rune(trimmed)) > 40 {
		return ""
	}
	var clean []string
	for _, seg := range strings.Split(trimmed, "/") {
		s := strings.TrimSpace(seg)
		if s == "" || strings.ContainsAny(s, " \t\r\n#.,，。!?！？:：;；)）]】`'\"\\") {
			return ""
		}
		clean = append(clean, s)
	}
	if len(clean) == 0 {
		return ""
	}
	return strings.Join(clean, "/")
}

func memoTagListMatches(tags []string, filterTag string) bool {
	want := strings.ToLower(filterTag)
	for _, t := range tags {
		lt := strings.ToLower(t)
		if lt == want || strings.HasPrefix(lt, want+"/") {
			return true
		}
	}
	return false
}

func extractPageTitle(row store.Row) string {
	if row == nil {
		return ""
	}
	runs := core.ContentOfRuns(row["title_content"])
	if len(runs) > 0 {
		if joined := core.InlinePlainText(runs); joined != "" {
			return joined
		}
	}
	return strVal(row["title"])
}

func buildRecentChatSnippetQ(q store.Querier, canonicalScope, pageID, excludeMsgID string) map[string]any {
	var total int
	_ = q.QueryRow("SELECT COUNT(*) FROM page_messages WHERE scope=? AND page_id=?", canonicalScope, pageID).Scan(&total)
	rows, err := q.Query(`
		SELECT id, author_name, author_token_id, body, created_at
		FROM page_messages
		WHERE scope=? AND page_id=? AND id!=?
		ORDER BY created_at DESC, id DESC
		LIMIT 10`, canonicalScope, pageID, excludeMsgID)
	if err != nil {
		return map[string]any{"totalMessages": total, "recentMessages": []map[string]any{}}
	}
	defer rows.Close()
	list := make([]map[string]any, 0, 10)
	used := 0
	for rows.Next() {
		var mid, authorName, body, createdAt string
		var tokID sql.NullString
		if rows.Scan(&mid, &authorName, &tokID, &body, &createdAt) != nil {
			continue
		}
		txt := FormatChatPlainText(body,
			func(string) string { return "" },
			func(_ string, fb string) string {
				if fb != "" {
					return fb
				}
				return "用户"
			},
			func(_ string, fb string) string {
				if fb != "" {
					return fb
				}
				return "Agent"
			},
		)
		if runes := []rune(txt); len(runes) > 500 {
			txt = string(runes[:500])
		}
		if len(list) > 0 && used+len(txt) > 4000 {
			break
		}
		used += len(txt)
		if authorName == "" {
			authorName = "用户"
		}
		list = append(list, map[string]any{
			"id": mid, "author": authorName, "isAgent": tokID.Valid && tokID.String != "", "text": txt, "createdAt": createdAt,
		})
	}
	slices.Reverse(list)
	return map[string]any{"totalMessages": total, "recentMessages": list}
}

func buildChatEventDataQ(q store.Querier, input ChatWebhookEventInput, trigger, extScope, spaceName, pageURL string) map[string]any {
	atts := make([]map[string]any, 0, len(input.Message.Attachments))
	for _, att := range input.Message.Attachments {
		atts = append(atts, map[string]any{
			"name": att.Name, "type": att.Type, "size": att.Size, "path": att.Path,
		})
	}
	var quote any
	if input.Message.QuoteBlockID != nil && *input.Message.QuoteBlockID != "" {
		quote = map[string]any{
			"blockId":  *input.Message.QuoteBlockID,
			"preview":  input.Message.QuotePreview,
			"snapshot": input.Message.QuoteSnapshot,
		}
	}
	title := input.PageTitle
	if title == "" {
		title = "Untitled"
	}
	data := map[string]any{
		"trigger":       trigger,
		"senderIsAgent": input.SenderTokenID != "",
		"agentHop":      input.AgentHop,
		"scope":         extScope,
		"spaceName":     spaceName,
		"page": map[string]any{
			"id": input.PageID, "title": title, "kind": input.PageKind, "url": pageURL,
		},
		"message": map[string]any{
			"id":        input.Message.ID,
			"body":      input.Message.Body,
			"plainText": input.Message.PlainText,
			"createdAt": input.Message.CreatedAt,
			"author": map[string]any{
				"userId":  input.Message.Author.UserID,
				"name":    input.Message.Author.Name,
				"isAgent": input.Message.Author.IsAgent,
				"tokenId": input.Message.Author.TokenID,
			},
			"replyTo":     input.Message.ReplyTo,
			"quote":       quote,
			"attachments": atts,
		},
		"contextHints": map[string]any{
			"messagesEndpoint": "/api/v1/pages/" + url.PathEscape(input.PageID) + "/messages?around=" + url.QueryEscape(input.Message.ID),
			"markdownEndpoint": "/api/v1/pages/" + url.PathEscape(input.PageID) + "/markdown",
			"replyEndpoint":    "/api/v1/pages/" + url.PathEscape(input.PageID) + "/messages",
		},
	}
	if trigger == "mention" || trigger == "reply" {
		data["chatContext"] = buildRecentChatSnippetQ(q, input.CanonicalScope, input.PageID, input.Message.ID)
	}
	return data
}

type resolvedPageMutation struct {
	eventType  string
	data       map[string]any
	occurredAt string
}

func resolvePageMutationEventQ(st *store.Store, q store.Querier, change PageMutationEvent, siteURL, createdAt string) *resolvedPageMutation {
	if change.Next == nil || change.Next["archived"] == true || change.Next["purging"] == true {
		return nil
	}
	extScope := externalScope(change.Scope)
	spaceName := resolveSpaceNameQ(q, change.Scope)
	actorName := change.Actor.User.DisplayName
	if change.Actor.DisplayName != "" {
		actorName = change.Actor.DisplayName
	}
	var actorTok any
	if change.Actor.TokenID != "" {
		actorTok = change.Actor.TokenID
	}
	actorDTO := map[string]any{
		"userId": change.Actor.User.ID, "name": actorName, "isAgent": change.Actor.TokenID != "", "tokenId": actorTok,
	}
	pageURLOf := func(pid string) string {
		p := "/?page=" + url.QueryEscape(pid)
		if siteURL != "" {
			return siteURL + p
		}
		return p
	}
	kind := strVal(change.Next["kind"])
	switch kind {
	case "memo":
		if change.Previous != nil {
			return nil
		}
		blocks, _ := st.BlocksOfQ(q, change.Scope, change.PageID)
		byID := map[string]*core.Block{}
		for _, br := range blocks {
			if _, bid, ok := core.ParseBlockRecordID(br.ID); ok {
				if blk := core.BlockOfRecord(bid, br.Value); blk != nil {
					byID[blk.ID] = blk
				}
			}
		}
		tree := core.BlockTree{ByID: byID}
		var lines []string
		for _, blk := range core.BlocksInOrder(tree, nil) {
			lines = append(lines, core.InlinePlainText(blk.Content))
		}
		tags := []string{}
		if rawTags, ok := change.Next["tags"].([]any); ok {
			for _, t := range rawTags {
				if s, ok := t.(string); ok && strings.TrimSpace(s) != "" {
					tags = append(tags, s)
				}
			}
		}
		var pid any
		if p := strVal(change.Next["parent_id"]); p != "" {
			pid = p
		}
		occ := strVal(change.Next["created_at"])
		if occ == "" {
			occ = createdAt
		}
		return &resolvedPageMutation{
			eventType:  "memo.created",
			occurredAt: occ,
			data: map[string]any{
				"scope": extScope, "spaceName": spaceName,
				"memo": map[string]any{
					"id": change.PageID, "parentId": pid, "text": strings.TrimSpace(strings.Join(lines, "\n")),
					"tags": tags, "url": pageURLOf(change.PageID),
				},
				"actor":        actorDTO,
				"contextHints": map[string]any{"memoEndpoint": "/api/v1/memos/" + url.PathEscape(change.PageID)},
			},
		}
	case "todo":
		title := extractPageTitle(change.Next)
		if title == "" {
			title = "Untitled"
		}
		ca := strVal(change.Next["completed_at"])
		var completedAt any
		if ca != "" {
			completedAt = ca
		}
		var col any
		if c := strVal(change.Next["color"]); c != "" {
			col = c
		}
		linked := []string{}
		if arr, ok := change.Next["linked_page_ids"].([]any); ok {
			for _, v := range arr {
				if s, ok := v.(string); ok {
					linked = append(linked, s)
				}
			}
		}
		baseData := map[string]any{
			"scope": extScope, "spaceName": spaceName,
			"todo": map[string]any{
				"id": change.PageID, "title": title, "completed": ca != "", "completedAt": completedAt,
				"pinned": change.Next["pinned"] == true, "color": col, "linkedPageIds": linked, "url": pageURLOf(change.PageID),
			},
			"actor":        actorDTO,
			"contextHints": map[string]any{"todoEndpoint": "/api/v1/todos/" + url.PathEscape(change.PageID)},
		}
		if change.Previous == nil {
			occ := strVal(change.Next["created_at"])
			if occ == "" {
				occ = createdAt
			}
			return &resolvedPageMutation{eventType: "todo.created", occurredAt: occ, data: baseData}
		}
		if strVal(change.Previous["completed_at"]) == "" && ca != "" {
			return &resolvedPageMutation{eventType: "todo.completed", occurredAt: ca, data: baseData}
		}
		return nil
	default:
		return resolveDatabaseRowMutationQ(st, q, change, extScope, spaceName, actorDTO, pageURLOf, createdAt)
	}
}

func resolveDatabaseRowMutationQ(st *store.Store, q store.Querier, change PageMutationEvent, extScope, spaceName string, actorDTO map[string]any, pageURLOf func(string) string, createdAt string) *resolvedPageMutation {
	parentID := strVal(change.Next["parent_id"])
	if parentID == "" {
		return nil
	}
	parent, _ := st.RecordQ(q, change.Scope, "pages", parentID)
	if parent == nil || strVal(parent["kind"]) != "database" {
		return nil
	}
	propByID := map[string]map[string]any{}
	if dbMap, ok := parent["database"].(map[string]any); ok {
		if defs, ok := dbMap["properties"].([]any); ok {
			for _, d := range defs {
				if dm, ok := d.(map[string]any); ok && strVal(dm["id"]) != "" {
					propByID[strVal(dm["id"])] = dm
				}
			}
		}
	}
	prevProps, _ := map[string]any{}, false
	if change.Previous != nil {
		if pm, ok := change.Previous["properties"].(map[string]any); ok {
			prevProps = pm
		}
	}
	nextProps := map[string]any{}
	if nm, ok := change.Next["properties"].(map[string]any); ok {
		nextProps = nm
	}
	keys := map[string]bool{}
	properties, namedProperties := map[string]string{}, map[string]string{}
	for k, v := range nextProps {
		keys[k] = true
		sv := anyToPropString(v)
		properties[k] = sv
		name := k
		if def := propByID[k]; def != nil && strings.TrimSpace(strVal(def["name"])) != "" {
			name = strVal(def["name"])
		}
		namedProperties[name] = sv
	}
	for k := range prevProps {
		keys[k] = true
	}
	changed := make([]ChangedProperty, 0)
	for k := range keys {
		before, after := anyToPropString(prevProps[k]), anyToPropString(nextProps[k])
		if change.Previous == nil {
			if after == "" {
				continue
			}
		} else if before == after {
			continue
		}
		def := propByID[k]
		name, ptype := k, "text"
		if def != nil {
			if n := strings.TrimSpace(strVal(def["name"])); n != "" {
				name = n
			}
			if t := strVal(def["type"]); t != "" {
				ptype = t
			}
		}
		cp := ChangedProperty{
			ID: k, Name: name, Type: ptype, After: after,
			BeforeLabel: statusOptionLabel(def, before),
			AfterLabel:  statusOptionLabel(def, after),
		}
		if change.Previous != nil {
			cp.Before = before
		}
		changed = append(changed, cp)
	}
	prevTitle, nextTitle := extractPageTitle(change.Previous), extractPageTitle(change.Next)
	titleChanged := change.Previous != nil && prevTitle != nextTitle
	if change.Previous != nil && !titleChanged && len(changed) == 0 {
		return nil
	}
	evType := "database.row.created"
	if change.Previous != nil {
		evType = "database.row.updated"
	}
	dbTitle := extractPageTitle(parent)
	if dbTitle == "" {
		dbTitle = "Untitled"
	}
	if nextTitle == "" {
		nextTitle = "Untitled"
	}
	occ := strVal(change.Next["updated_at"])
	if occ == "" {
		occ = createdAt
	}
	return &resolvedPageMutation{
		eventType:  evType,
		occurredAt: occ,
		data: map[string]any{
			"scope": extScope, "spaceName": spaceName,
			"database": map[string]any{"id": parentID, "title": dbTitle, "url": pageURLOf(parentID)},
			"row": map[string]any{
				"id": change.PageID, "title": nextTitle, "url": pageURLOf(change.PageID),
				"properties": properties, "namedProperties": namedProperties,
			},
			"changedProperties": changed,
			"titleChanged":      titleChanged,
			"actor":             actorDTO,
			"contextHints": map[string]any{
				"rowEndpoint":      "/api/v1/pages/" + url.PathEscape(change.PageID),
				"databaseEndpoint": "/api/v1/databases/" + url.PathEscape(parentID),
			},
		},
	}
}

func statusOptionLabel(propDef map[string]any, rawValue string) string {
	if propDef == nil || strVal(propDef["type"]) != "status" || rawValue == "" {
		return ""
	}
	opts, _ := propDef["status_options"].([]any)
	for _, o := range opts {
		om, _ := o.(map[string]any)
		if om != nil && (strVal(om["id"]) == rawValue || strVal(om["name"]) == rawValue) {
			return strVal(om["name"])
		}
	}
	return ""
}

func anyToPropString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

func strVal(v any) string {
	s, _ := v.(string)
	return s
}
