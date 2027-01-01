package site

import (
	"bytes"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"golang.org/x/text/unicode/norm"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

const (
	desktopTicketTTL          = 60 * time.Second
	desktopSetupGrantTTL      = 15 * time.Minute
	desktopMaxPendingEntries  = 128
	desktopSetupCookie        = "notes_desktop_setup"
	desktopOwnerSettingKey    = "desktopOwnerUserId"
	maxDesktopMarkdownChars   = 2_000_000
	maxDesktopAttachments     = 32
	maxDesktopAttachmentBytes = 10 * 1024 * 1024
)

var (
	reWikiImageEmbed    = regexp.MustCompile(`!\[\[([^\]|\n]+?)(?:\|[^\]\n]*)?\]\]`)
	reHandleNonASCII    = regexp.MustCompile(`[^a-z0-9_.-]+`)
	reHandleLeadingBad  = regexp.MustCompile(`^[^a-z0-9]+`)
	reHandleTrailingBad = regexp.MustCompile(`[-_.]+$`)
	reValidHandle       = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{1,39}$`)
	reAttachClean       = regexp.MustCompile(`[^\w.\-\p{Han}]+`)
)

// DesktopMarkdownAttachment matches server/desktop-auth.ts attachment schema.
type DesktopMarkdownAttachment struct {
	Ref        string `json:"ref"`
	Name       string `json:"name"`
	Type       string `json:"type"`
	DataBase64 string `json:"dataBase64"`
}

// DesktopMarkdownImportInput matches server/desktop-auth.ts desktopMarkdownImportSchema.
type DesktopMarkdownImportInput struct {
	FileName    string                      `json:"fileName"`
	Markdown    string                      `json:"markdown"`
	Attachments []DesktopMarkdownAttachment `json:"attachments,omitempty"`
}

// DesktopMarkdownImportResult is returned by POST /api/auth/desktop/import-markdown
// and POST /api/desktop/local-files/{id}/import.
type DesktopMarkdownImportResult struct {
	PageID string `json:"pageId"`
	Title  string `json:"title"`
	Path   string `json:"path"`
}

type desktopPendingEntry struct {
	expires time.Time
	next    string
}

// DesktopAuthController implements desktop launcher launch-ticket auth,
// first-run passwordless setup, local navigation, and local Markdown import.
type DesktopAuthController struct {
	svc            *Service
	expectedSecret string
	enabled        bool
	mu             sync.Mutex
	launchTickets  map[string]desktopPendingEntry
	setupGrants    map[string]desktopPendingEntry
}

func newDesktopAuthController(svc *Service) *DesktopAuthController {
	sec := strings.TrimSpace(svc.deps.DesktopSecret)
	return &DesktopAuthController{
		svc:            svc,
		expectedSecret: sec,
		enabled:        len(sec) >= 16,
		launchTickets:  map[string]desktopPendingEntry{},
		setupGrants:    map[string]desktopPendingEntry{},
	}
}

func (c *DesktopAuthController) Enabled() bool { return c != nil && c.enabled }

// IsLoopbackAddress reports whether remoteAddr represents a loopback socket peer.
func IsLoopbackAddress(remoteAddr string) bool {
	trimmed := strings.TrimSpace(remoteAddr)
	if trimmed == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(trimmed); err == nil {
		trimmed = h
	}
	trimmed = strings.Trim(trimmed, "[]")
	lower := strings.ToLower(trimmed)
	if lower == "127.0.0.1" || lower == "::1" || lower == "::ffff:127.0.0.1" || strings.HasPrefix(lower, "127.") {
		return true
	}
	ip := net.ParseIP(trimmed)
	return ip != nil && ip.IsLoopback()
}

// DeriveDesktopHandle derives a valid ASCII handle from a user's display name.
func DeriveDesktopHandle(displayName string) string {
	s := strings.ToLower(norm.NFKD.String(displayName))
	s = reHandleNonASCII.ReplaceAllString(s, "-")
	s = reHandleLeadingBad.ReplaceAllString(s, "")
	s = reHandleTrailingBad.ReplaceAllString(s, "")
	if len(s) > 40 {
		s = s[:40]
	}
	if len(s) >= 2 && reValidHandle.MatchString(s) {
		return s
	}
	return "owner"
}

func safeDesktopNextPath(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 512 {
		return "", false
	}
	if !strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, `/\`) {
		return "", false
	}
	if strings.ContainsAny(trimmed, "\r\n") {
		return "", false
	}
	return trimmed, true
}

func secretsEqual(provided, expected string) bool {
	if len(provided) == 0 || len(provided) != len(expected) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func prunePendingMap(m map[string]desktopPendingEntry, now time.Time) {
	for k, v := range m {
		if !v.expires.After(now) {
			delete(m, k)
		}
	}
	for len(m) > desktopMaxPendingEntries {
		var oldestKey string
		var oldestExp time.Time
		first := true
		for k, v := range m {
			if first || v.expires.Before(oldestExp) {
				oldestKey, oldestExp, first = k, v.expires, false
			}
		}
		delete(m, oldestKey)
	}
}

func sanitizeAttachName(name string) string {
	if idx := strings.LastIndexAny(name, `/\`); idx >= 0 {
		name = name[idx+1:]
	}
	cleaned := strings.TrimLeft(reAttachClean.ReplaceAllString(name, "_"), "_")
	runes := []rune(cleaned)
	if len(runes) > 120 {
		cleaned = string(runes[:120])
	}
	if cleaned == "" {
		return "image.png"
	}
	return cleaned
}

func normalizeAttachRef(raw string) string {
	cleaned := strings.TrimSpace(raw)
	cleaned = strings.TrimPrefix(cleaned, "<")
	cleaned = strings.TrimSuffix(cleaned, ">")
	cleaned = strings.ReplaceAll(cleaned, `\`, "/")
	if dec, err := url.PathUnescape(cleaned); err == nil {
		cleaned = dec
	}
	return strings.TrimPrefix(cleaned, "./")
}

func isDesktopImageMIME(ct string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	return strings.HasPrefix(base, "image/") && base != "image/svg+xml"
}

// ImportDesktopMarkdownToPersonal imports a local Markdown file and inline images into owner's personal scope.
func ImportDesktopMarkdownToPersonal(st *store.Store, owner store.User, input DesktopMarkdownImportInput) (DesktopMarkdownImportResult, error) {
	fileName := strings.TrimSpace(input.FileName)
	if fileName == "" || len(fileName) > 255 {
		return DesktopMarkdownImportResult{}, badReq("文件名无效。")
	}
	if len(input.Markdown) > maxDesktopMarkdownChars {
		return DesktopMarkdownImportResult{}, badReq("Markdown 内容超出大小限制。")
	}
	if len(input.Attachments) > maxDesktopAttachments {
		return DesktopMarkdownImportResult{}, badReq("附件数量超出上限。")
	}
	scope := "user:" + owner.ID
	storedByRef := map[string]*core.StoredFile{}
	type indexedFile struct {
		path, ct, hash string
		size           int64
	}
	var toIndex []indexedFile
	for _, item := range input.Attachments {
		if !isDesktopImageMIME(item.Type) {
			continue
		}
		rawBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(item.DataBase64))
		if err != nil || len(rawBytes) == 0 || len(rawBytes) > maxDesktopAttachmentBytes {
			continue
		}
		safeName := sanitizeAttachName(item.Name)
		storedPath := "files/" + httpx.NewUUID() + "-" + safeName
		hash, size, err := st.Files.WriteBlob(bytes.NewReader(rawBytes), maxDesktopAttachmentBytes)
		if err != nil {
			continue
		}
		toIndex = append(toIndex, indexedFile{path: storedPath, ct: item.Type, hash: hash, size: size})
		nameClip := item.Name
		if len(nameClip) > 255 {
			nameClip = nameClip[:255]
		}
		sf := &core.StoredFile{
			Path: storedPath, Owner: owner.ID, Name: nameClip, Size: int(size), Type: item.Type,
		}
		storedByRef[strings.TrimSpace(item.Ref)] = sf
		storedByRef[normalizeAttachRef(item.Ref)] = sf
	}
	if len(toIndex) > 0 {
		if err := st.Transaction(func(tx *sql.Tx) error {
			for _, f := range toIndex {
				if err := st.Files.IndexFile(tx, scope, f.path, f.ct, f.size, f.hash); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return DesktopMarkdownImportResult{}, err
		}
	}

	normalizedMD := input.Markdown
	if len(storedByRef) > 0 {
		normalizedMD = reWikiImageEmbed.ReplaceAllStringFunc(input.Markdown, func(whole string) string {
			m := reWikiImageEmbed.FindStringSubmatch(whole)
			if len(m) < 2 {
				return whole
			}
			target := strings.TrimSpace(m[1])
			hit := storedByRef[target]
			if hit == nil {
				hit = storedByRef[normalizeAttachRef(target)]
			}
			if hit == nil {
				return whole
			}
			return "![" + hit.Name + "](" + target + ")"
		})
	}
	lookup := func(href string) *core.StoredFile {
		if sf := storedByRef[strings.TrimSpace(href)]; sf != nil {
			return sf
		}
		return storedByRef[normalizeAttachRef(href)]
	}
	inline := func(txt string) core.InlineContent {
		return core.MarkdownInlineToContent(txt, &core.MarkdownInlineOptions{
			ResolveImage: func(_alt, href, _raw string) core.InlineContent {
				f := lookup(href)
				if f == nil {
					return nil
				}
				return core.InlineContent{{Text: core.MentionChar, Mention: &core.Mention{Kind: "image", File: f}}}
			},
		})
	}
	title, tree := core.PrepareMarkdownPage(fileName, normalizedMD, httpx.NewUUID, inline, nil)
	nowISO := httpx.NowISO()
	pageID := httpx.NewPageID()
	page := core.NotePage{
		ID: pageID, Title: title, Kind: "document",
		CreatedAt: nowISO, UpdatedAt: nowISO, CreatedBy: owner.ID, UpdatedBy: owner.ID,
	}
	writes := []store.Write{{
		Scope: "personal", Collection: "pages", ID: pageID, Action: "put",
		Value: store.Row(core.PageRecordOf(page)),
	}}
	for _, blk := range core.BlocksInOrder(tree, nil) {
		blkRow := store.Row(core.StoredBlockRecord(*blk))
		blkRow["page"] = pageID
		writes = append(writes, store.Write{
			Scope: "personal", Collection: "blocks", ID: store.BlockRecordID(pageID, blk.ID),
			Action: "put", Value: blkRow,
		})
	}
	who := store.Actor{User: owner}
	if _, err := st.ApplyBatch(who, writes, ""); err != nil {
		return DesktopMarkdownImportResult{}, err
	}
	return DesktopMarkdownImportResult{
		PageID: pageID,
		Title:  title,
		Path:   "/?page=" + url.QueryEscape(pageID),
	}, nil
}

func (c *DesktopAuthController) ClearSetupCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name: desktopSetupCookie, Value: "", Path: "/", MaxAge: -1,
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Secure: httpx.IsSecureRequest(r, httpx.RequestSecurityPolicy{
			Secure:      c.svc.deps.Secure,
			TrustProxy:  c.svc.deps.TrustProxy,
			DesktopMode: c.svc.deps.DesktopMode,
		}),
	})
}

func (c *DesktopAuthController) resolveDesktopOwner() *store.User {
	st := c.svc.deps.Store
	if st == nil {
		return nil
	}
	var out *store.User
	_ = st.WithLock(func() error {
		var savedID string
		if st.DB.QueryRow("SELECT value FROM site_settings WHERE key=?", desktopOwnerSettingKey).Scan(&savedID) == nil && savedID != "" {
			var id string
			if st.DB.QueryRow("SELECT id FROM users WHERE id=? AND site_role='admin' AND COALESCE(disabled,0)=0", savedID).Scan(&id) == nil {
				out, _ = st.UserByIDQ(st.DB, id)
				return nil
			}
		}
		var id string
		if st.DB.QueryRow("SELECT id FROM users WHERE site_role='admin' AND COALESCE(disabled,0)=0 ORDER BY created_at ASC, rowid ASC LIMIT 1").Scan(&id) == nil {
			out, _ = st.UserByIDQ(st.DB, id)
		}
		return nil
	})
	return out
}

func (c *DesktopAuthController) OwnerUserID() string {
	if !c.Enabled() {
		return ""
	}
	if u := c.resolveDesktopOwner(); u != nil {
		return u.ID
	}
	return ""
}

func (c *DesktopAuthController) readValidSetupGrantKey(r *http.Request) string {
	if !c.Enabled() {
		return ""
	}
	ck, err := r.Cookie(desktopSetupCookie)
	if err != nil || strings.TrimSpace(ck.Value) == "" {
		return ""
	}
	key := httpx.SHA256Hex(strings.TrimSpace(ck.Value))
	now := c.svc.deps.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.setupGrants[key]
	if !ok {
		return ""
	}
	if !entry.expires.After(now) {
		delete(c.setupGrants, key)
		return ""
	}
	return key
}

func (c *DesktopAuthController) HasSetupGrant(r *http.Request) bool {
	if !c.Enabled() || (c.svc.deps.Store != nil && c.svc.deps.Store.HasAnyUsers()) {
		return false
	}
	return c.readValidSetupGrantKey(r) != ""
}

func (c *DesktopAuthController) IsFirstUserAllowed(r *http.Request) bool {
	if !c.Enabled() {
		return true
	}
	return c.readValidSetupGrantKey(r) != "" || IsLoopbackAddress(r.RemoteAddr)
}

func (c *DesktopAuthController) requireLauncherAuth(r *http.Request) error {
	if !IsLoopbackAddress(r.RemoteAddr) {
		return httpx.Fail(403, "仅限本机桌面启动器调用。", "forbidden")
	}
	provided := strings.TrimSpace(r.Header.Get("X-Desktop-Secret"))
	if !secretsEqual(provided, c.expectedSecret) {
		return httpx.Fail(403, "桌面启动凭证无效。", "forbidden")
	}
	return nil
}

func (c *DesktopAuthController) register(mux *http.ServeMux) {
	if !c.enabled {
		return
	}
	handleErr(mux, "POST /api/auth/desktop/ticket", c.handleTicket)
	handleErr(mux, "POST /api/auth/desktop/navigate", c.handleNavigate)
	handleErr(mux, "POST /api/auth/desktop/import-markdown", c.handleImportMarkdown)
	mux.HandleFunc("GET /api/auth/desktop/enter", c.handleEnter)
	handleErr(mux, "POST /api/auth/desktop/setup", c.handleSetup)
}

// MintLaunchTicket creates a short-lived single-use desktop launch ticket for nextPath.
func (c *DesktopAuthController) MintLaunchTicket(nextPath string) string {
	next, _ := safeDesktopNextPath(nextPath)
	now := c.svc.deps.Now()
	ticket := httpx.RandomSecret()
	c.mu.Lock()
	prunePendingMap(c.launchTickets, now)
	c.launchTickets[httpx.SHA256Hex(ticket)] = desktopPendingEntry{expires: now.Add(desktopTicketTTL), next: next}
	c.mu.Unlock()
	return ticket
}

func (c *DesktopAuthController) handleTicket(w http.ResponseWriter, r *http.Request) error {
	if err := c.requireLauncherAuth(r); err != nil {
		return err
	}
	var body struct {
		Next string `json:"next"`
	}
	_ = httpx.ReadJSONOptional(r, 16*1024, &body)
	ticket := c.MintLaunchTicket(body.Next)
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{
		"ticket": ticket, "expiresInMs": int(desktopTicketTTL / time.Millisecond),
	})
	return nil
}

func (c *DesktopAuthController) handleNavigate(w http.ResponseWriter, r *http.Request) error {
	if err := c.requireLauncherAuth(r); err != nil {
		return err
	}
	var raw any
	if r.Body != nil {
		dec := json.NewDecoder(r.Body)
		if err := dec.Decode(&raw); err != nil && err.Error() != "EOF" {
			return badReq("导航请求格式无效。")
		}
	}
	targetPath := ""
	if raw != nil {
		m, ok := raw.(map[string]any)
		if !ok {
			return badReq("导航请求格式无效。")
		}
		if v, exists := m["path"]; exists && v != nil && v != "" {
			s, ok := v.(string)
			if !ok {
				return badReq("导航路径无效。")
			}
			valid, ok := safeDesktopNextPath(s)
			if !ok {
				return badReq("导航路径无效。")
			}
			targetPath = valid
		}
	}
	owner := c.resolveDesktopOwner()
	if owner == nil {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"delivered": 0, "path": targetPath, "reason": "setup_required"})
		return nil
	}
	delivered := 0
	if c.svc.deps.NavigateLocalClients != nil {
		delivered = c.svc.deps.NavigateLocalClients(owner.ID, targetPath)
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"delivered": delivered, "path": targetPath})
	return nil
}

func (c *DesktopAuthController) handleImportMarkdown(w http.ResponseWriter, r *http.Request) error {
	if err := c.requireLauncherAuth(r); err != nil {
		return err
	}
	owner := c.resolveDesktopOwner()
	if owner == nil {
		return httpx.Fail(409, "请先完成小黑笔记首次初始化。", "desktop_setup_required")
	}
	var input DesktopMarkdownImportInput
	if err := decodeStrictJSON(r, 48*1024*1024, &input); err != nil {
		return err
	}
	created, err := ImportDesktopMarkdownToPersonal(c.svc.deps.Store, *owner, input)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusCreated, created)
	return nil
}

func (c *DesktopAuthController) handleEnter(w http.ResponseWriter, r *http.Request) {
	rawTicket := strings.TrimSpace(r.URL.Query().Get("ticket"))
	var entry desktopPendingEntry
	ok := false
	if rawTicket != "" {
		k := httpx.SHA256Hex(rawTicket)
		c.mu.Lock()
		entry, ok = c.launchTickets[k]
		delete(c.launchTickets, k)
		c.mu.Unlock()
	}
	now := c.svc.deps.Now()
	if !ok || !entry.expires.After(now) {
		http.Redirect(w, r, "/", http.StatusFound)
		return
	}
	if owner := c.resolveDesktopOwner(); owner != nil {
		c.ClearSetupCookie(w, r)
		if c.svc.deps.EstablishSession != nil {
			c.svc.deps.EstablishSession(w, r, owner.ID, "desktop")
		}
		http.Redirect(w, r, nonEmptyOr(entry.next, "/"), http.StatusFound)
		return
	}
	if c.svc.deps.Store != nil && !c.svc.deps.Store.HasAnyUsers() {
		grant := httpx.RandomSecret()
		c.mu.Lock()
		prunePendingMap(c.setupGrants, now)
		c.setupGrants[httpx.SHA256Hex(grant)] = desktopPendingEntry{expires: now.Add(desktopSetupGrantTTL)}
		c.mu.Unlock()
		http.SetCookie(w, &http.Cookie{
			Name: desktopSetupCookie, Value: grant, Path: "/",
			MaxAge: int(desktopSetupGrantTTL / time.Second), HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
			Secure: httpx.IsSecureRequest(r, httpx.RequestSecurityPolicy{
				Secure:      c.svc.deps.Secure,
				TrustProxy:  c.svc.deps.TrustProxy,
				DesktopMode: c.svc.deps.DesktopMode,
			}),
		})
	}
	http.Redirect(w, r, "/", http.StatusFound)
}

func (c *DesktopAuthController) handleSetup(w http.ResponseWriter, r *http.Request) error {
	grantKey := c.readValidSetupGrantKey(r)
	if grantKey == "" {
		c.ClearSetupCookie(w, r)
		return httpx.Fail(403, "本机首次初始化凭证已过期，请从桌面端重新打开小黑笔记。", "desktop_setup_required")
	}
	var body struct {
		DisplayName string `json:"displayName"`
	}
	if err := decodeStrictJSON(r, 16*1024, &body); err != nil {
		return err
	}
	displayName := strings.TrimSpace(body.DisplayName)
	if displayName == "" || len([]rune(displayName)) > 100 {
		return badReq("请输入有效的显示名称。")
	}
	userID := httpx.NewUUID()
	handle := DeriveDesktopHandle(displayName)
	nowISO := httpx.NowISO()
	if err := c.svc.deps.Store.Transaction(func(tx *sql.Tx) error {
		var existing string
		if tx.QueryRow("SELECT id FROM users LIMIT 1").Scan(&existing) == nil {
			return httpx.Fail(409, "账号已初始化，请直接登录。", "already_initialized")
		}
		if _, err := tx.Exec(
			"INSERT INTO users(id,handle,display_name,password,site_role,created_at) VALUES(?,?,?,?,?,?)",
			userID, handle, displayName, "", "admin", nowISO,
		); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT OR REPLACE INTO site_settings(key,value) VALUES(?,?)", desktopOwnerSettingKey, userID)
		return err
	}); err != nil {
		return err
	}
	c.mu.Lock()
	delete(c.setupGrants, grantKey)
	c.mu.Unlock()
	c.ClearSetupCookie(w, r)
	if c.svc.deps.EstablishSession != nil {
		c.svc.deps.EstablishSession(w, r, userID, "desktop")
	}
	user, _ := c.svc.deps.Store.UserByID(userID)
	httpx.WriteJSON(w, http.StatusCreated, map[string]any{"user": user, "hasPassword": false})
	return nil
}
