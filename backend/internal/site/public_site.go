package site

import (
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const maxInlinePublicBootstrapBytes = 512 * 1024

var workspaceRootQueryKeys = []string{
	"auth_request",
	"oauth_request",
	"peer_handoff",
	"peer_callback",
	"mount_callback",
	"mount_complete",
	"github",
	"github_signup",
	"action",
	"protocol",
}

func hasWorkspaceRootQuery(q url.Values) bool {
	for _, key := range workspaceRootQueryKeys {
		if q.Has(key) {
			return true
		}
	}
	return false
}

type publicSiteHandler struct {
	svc           *Service
	serveStatic   bool
	distDir       string
	publicDir     string
	htmlTemplate  *string
	mu            sync.Mutex
	cachedMtimeNs int64
	cachedHTML    string
}

func newPublicSiteHandler(svc *Service) *publicSiteHandler {
	serveStatic := true
	if svc.deps.ServeStatic != nil {
		serveStatic = *svc.deps.ServeStatic
	}
	return &publicSiteHandler{
		svc:          svc,
		serveStatic:  serveStatic,
		distDir:      svc.deps.DistDir,
		publicDir:    svc.deps.PublicDir,
		htmlTemplate: svc.deps.HTMLTemplate,
	}
}

func (h *publicSiteHandler) register(mux *http.ServeMux) {
	mux.HandleFunc("GET /share-target", h.handleShareTargetGet)
	mux.HandleFunc("POST /share-target", h.handleShareTargetPost)
	mux.HandleFunc("GET /sw.js", h.handleSW)
	mux.HandleFunc("GET /manifest.webmanifest", h.handleManifest)
	mux.HandleFunc("GET /robots.txt", h.handleRobots)
	mux.HandleFunc("GET /sitemap.xml", h.handleSitemap)
	mux.HandleFunc("GET /s/{key}", h.handleSharePage)
	mux.HandleFunc("GET /{$}", h.handleRoot)

	if h.serveStatic && h.distDir != "" {
		mux.HandleFunc("/assets/", h.handleAssets)
	}
	// Methodless "/" avoids Go 1.22 ServeMux conflict with methodless "/api/".
	mux.HandleFunc("/", h.handleFallback)
}

func redirectShareTarget(w http.ResponseWriter, r *http.Request, values url.Values) {
	params := url.Values{}
	params.Set("action", "share")
	limits := []struct {
		key string
		max int
	}{
		{"title", 300},
		{"text", 4000},
		{"url", 1500},
	}
	for _, lim := range limits {
		val := strings.TrimSpace(values.Get(lim.key))
		if val == "" {
			continue
		}
		runes := []rune(val)
		if len(runes) > lim.max {
			val = string(runes[:lim.max])
		}
		params.Set(lim.key, val)
	}
	http.Redirect(w, r, "/?"+params.Encode(), http.StatusSeeOther)
}

func (h *publicSiteHandler) handleShareTargetGet(w http.ResponseWriter, r *http.Request) {
	redirectShareTarget(w, r, r.URL.Query())
}

func (h *publicSiteHandler) handleShareTargetPost(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64*1024+1))
	if err != nil {
		httpx.WriteError(w, badReq("无法读取分享内容。"))
		return
	}
	if len(raw) > 64*1024 {
		httpx.WriteError(w, httpx.Fail(413, "分享内容过大。", "too_large"))
		return
	}
	vals, _ := url.ParseQuery(string(raw))
	redirectShareTarget(w, r, vals)
}

func (h *publicSiteHandler) resolveStaticFile(name string) string {
	for _, dir := range []string{h.distDir, h.publicDir} {
		if dir == "" {
			continue
		}
		p := filepath.Join(dir, name)
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p
		}
	}
	return ""
}

func (h *publicSiteHandler) handleSW(w http.ResponseWriter, r *http.Request) {
	p := h.resolveStaticFile("sw.js")
	if p == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Service-Worker-Allowed", "/")
	http.ServeFile(w, r, p)
}

func (h *publicSiteHandler) handleManifest(w http.ResponseWriter, r *http.Request) {
	p := h.resolveStaticFile("manifest.webmanifest")
	if p == "" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
	http.ServeFile(w, r, p)
}

func (h *publicSiteHandler) handleRobots(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=3600")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, BuildRobotsTxt(h.svc.requestOrigin(r)))
}

func (h *publicSiteHandler) handleSitemap(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, BuildSitemapXml(h.svc.deps.Store, h.svc.requestOrigin(r)))
}

func (h *publicSiteHandler) loadIndexTemplate() (string, bool) {
	if h.htmlTemplate != nil {
		return *h.htmlTemplate, true
	}
	if !h.serveStatic || h.distDir == "" {
		return "", false
	}
	indexPath := filepath.Join(h.distDir, "index.html")
	info, err := os.Stat(indexPath)
	if err != nil || info.IsDir() {
		return "", false
	}
	mtime := info.ModTime().UnixNano()
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.cachedHTML != "" && h.cachedMtimeNs == mtime {
		return h.cachedHTML, true
	}
	b, err := os.ReadFile(indexPath)
	if err != nil {
		return "", false
	}
	h.cachedMtimeNs = mtime
	h.cachedHTML = string(b)
	return h.cachedHTML, true
}

func (h *publicSiteHandler) sendSPA(w http.ResponseWriter, r *http.Request) {
	if h.htmlTemplate == nil && h.serveStatic && h.distDir != "" {
		indexPath := filepath.Join(h.distDir, "index.html")
		if info, err := os.Stat(indexPath); err == nil && !info.IsDir() {
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			http.ServeFile(w, r, indexPath)
			return
		}
	}
	tpl, ok := h.loadIndexTemplate()
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, tpl)
	}
}

func (h *publicSiteHandler) sendPublicSharePage(w http.ResponseWriter, r *http.Request, shareKey, canonicalPath, bootShareKey string) bool {
	pageID := strings.TrimSpace(r.URL.Query().Get("page"))
	renderData := BuildPublicShareRenderData(h.svc.deps.Store, shareKey, pageID, h.svc.requestOrigin(r), canonicalPath, bootShareKey != "")
	if renderData == nil {
		return false
	}
	wantsMD := r.URL.Query().Get("format") == "md" ||
		(bootShareKey == "" && PrefersMarkdownExplicitly(r.Header.Get("Accept")))
	if wantsMD {
		w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Add("Vary", "Accept")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, renderData.Markdown)
		}
		return true
	}
	tpl, ok := h.loadIndexTemplate()
	if !ok {
		return false
	}
	bootstrapJSON := ""
	if h.svc.sessionUser(r) == nil && h.svc.deps.BuildPublicBootstrap != nil {
		if payload, err := h.svc.deps.BuildPublicBootstrap(shareKey); err == nil && payload != nil {
			serialized := EscapeJSONForHTMLScript(payload)
			if len(serialized) <= maxInlinePublicBootstrapBytes {
				bootstrapJSON = serialized
			}
		}
	}
	out := InjectPublicShareHead(
		tpl,
		renderData.Meta,
		bootShareKey,
		renderData.PreloadImageURL,
		renderData.AlternateMarkdownURL,
		renderData.JSONLD,
		renderData.SSRHTML,
		bootstrapJSON,
	)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Add("Vary", "Accept")
	w.Header().Add("Vary", "Cookie")
	if bootShareKey != "" {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-HeiNote-Public-Share", "1")
	} else {
		w.Header().Set("Cache-Control", "no-cache")
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, out)
	}
	return true
}

func (h *publicSiteHandler) handleSharePage(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	if sh := shareByKey(h.svc.deps.Store, key); sh != nil {
		effKey := nonEmptyOr(sh.slug.String, sh.token)
		pageID := strings.TrimSpace(r.URL.Query().Get("page"))
		canonical := "/s/" + url.PathEscape(effKey)
		if pageID != "" {
			canonical += "?page=" + url.QueryEscape(pageID)
		}
		if h.sendPublicSharePage(w, r, key, canonical, "") {
			return
		}
	}
	h.sendSPA(w, r)
}

func (h *publicSiteHandler) handleRoot(w http.ResponseWriter, r *http.Request) {
	if h.svc.onboarding.maybeServeRoot(w, r) {
		return
	}
	if !hasWorkspaceRootQuery(r.URL.Query()) &&
		(h.svc.deps.IsEmbed == nil || !h.svc.deps.IsEmbed(r)) &&
		h.svc.sessionUser(r) == nil {
		if home := siteHomeShare(h.svc.deps.Store); home != nil {
			homeKey := nonEmptyOr(home.slug.String, home.token)
			pageID := strings.TrimSpace(r.URL.Query().Get("page"))
			canonical := "/"
			if pageID != "" {
				canonical = "/?page=" + url.QueryEscape(pageID)
			}
			if h.sendPublicSharePage(w, r, homeKey, canonical, homeKey) {
				return
			}
		}
	}
	h.sendSPA(w, r)
}

func (h *publicSiteHandler) serveSafeStaticFile(w http.ResponseWriter, r *http.Request, rootDir, relURL, cacheControl string) bool {
	cleaned := path.Clean("/" + relURL)
	rel := strings.TrimPrefix(cleaned, "/")
	if rel == "" || strings.HasPrefix(rel, "..") {
		return false
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return false
	}
	full := filepath.Join(absRoot, filepath.FromSlash(rel))
	if full != absRoot && !strings.HasPrefix(full, absRoot+string(filepath.Separator)) {
		return false
	}
	info, err := os.Stat(full)
	if err != nil || info.IsDir() {
		return false
	}
	if cacheControl != "" {
		w.Header().Set("Cache-Control", cacheControl)
	}
	http.ServeFile(w, r, full)
	return true
}

func (h *publicSiteHandler) handleAssets(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/assets/")
	assetsDir := filepath.Join(h.distDir, "assets")
	if !h.serveSafeStaticFile(w, r, assetsDir, rel, "public, max-age=31536000, immutable") {
		http.NotFound(w, r)
	}
}

func (h *publicSiteHandler) handleFallback(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, "/api/") {
		httpx.WriteError(w, httpx.Fail(404, "接口不存在。", "not_found"))
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	if h.serveStatic && h.distDir != "" {
		if h.serveSafeStaticFile(w, r, h.distDir, r.URL.Path, "public, max-age=86400") {
			return
		}
		h.sendSPA(w, r)
		return
	}
	if h.htmlTemplate != nil {
		p := r.URL.Path
		if p == "/" || p == "/login" || strings.HasPrefix(p, "/s/") || strings.HasPrefix(p, "/m/") {
			h.sendSPA(w, r)
			return
		}
	}
	http.NotFound(w, r)
}
