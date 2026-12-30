package httpx

import (
	"compress/gzip"
	"io"
	"net/http"
	"strings"
	"sync"
)

type SecurityConfig struct {
	Secure           bool
	PublicURL        string
	AppVersion       string
	TrustProxy       bool
	MountCORS        func(w http.ResponseWriter, r *http.Request) (handled, allowCrossSite bool)
	EmbedFrameOrigin func(r *http.Request) string
	EmbedDenied      func(r *http.Request) bool
	ImportCommitting func() bool
}

var gzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.DefaultCompression)
		return w
	},
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gz          *gzip.Writer
	wroteHeader bool
	compressed  bool
	status      int
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	g.status = code
	ct := g.Header().Get("Content-Type")
	ce := g.Header().Get("Content-Encoding")
	if code == http.StatusNoContent || code == http.StatusNotModified || ce != "" || strings.Contains(ct, "text/event-stream") || strings.HasPrefix(ct, "image/") || strings.HasPrefix(ct, "video/") || strings.HasPrefix(ct, "audio/") || strings.Contains(ct, "application/zip") || strings.Contains(ct, "application/gzip") {
		g.ResponseWriter.WriteHeader(code)
		return
	}
	g.Header().Del("Content-Length")
	g.Header().Set("Content-Encoding", "gzip")
	g.Header().Add("Vary", "Accept-Encoding")
	g.gz = gzipPool.Get().(*gzip.Writer)
	g.gz.Reset(g.ResponseWriter)
	g.compressed = true
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(p []byte) (int, error) {
	if !g.wroteHeader {
		if g.Header().Get("Content-Type") == "" {
			g.Header().Set("Content-Type", http.DetectContentType(p))
		}
		g.WriteHeader(http.StatusOK)
	}
	if g.compressed && g.gz != nil {
		return g.gz.Write(p)
	}
	return g.ResponseWriter.Write(p)
}

func (g *gzipResponseWriter) Flush() {
	if g.compressed && g.gz != nil {
		_ = g.gz.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipResponseWriter) Close() {
	if g.compressed && g.gz != nil {
		_ = g.gz.Close()
		g.gz.Reset(io.Discard)
		gzipPool.Put(g.gz)
		g.gz = nil
	}
}

// RequestProto determines the effective protocol for a request.
func RequestProto(r *http.Request, secure, trustProxy bool) string {
	if trustProxy {
		if fp := strings.ToLower(strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-Proto"), ",", 2)[0])); fp == "http" || fp == "https" {
			return fp
		}
	}
	if r.TLS != nil || secure {
		return "https"
	}
	return "http"
}

// RequestHost determines the effective host for a request.
func RequestHost(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if fh := strings.TrimSpace(strings.SplitN(r.Header.Get("X-Forwarded-Host"), ",", 2)[0]); fh != "" {
			return fh
		}
	}
	return r.Host
}

// WithSecurity wraps a handler with HeiNote's security headers, CSRF check, gzip, and /api/v1 headers.
func WithSecurity(cfg SecurityConfig, next http.Handler) http.Handler {
	expectedPublic := NormalizeOrigin(cfg.PublicURL)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		h.Set("Permissions-Policy", "camera=(), geolocation=()")
		if cfg.Secure {
			h.Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}

		var mountCrossSite bool
		if cfg.MountCORS != nil {
			handled, allowCross := cfg.MountCORS(w, r)
			if handled {
				return
			}
			mountCrossSite = allowCross
		}

		path := r.URL.Path
		frameOrigin := ""
		if cfg.EmbedFrameOrigin != nil && !strings.HasPrefix(path, "/api/") {
			frameOrigin = cfg.EmbedFrameOrigin(r)
		}
		if frameOrigin != "" {
			h.Set("Content-Security-Policy", "frame-ancestors 'self' "+frameOrigin)
		} else {
			h.Set("X-Frame-Options", "DENY")
		}

		if strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/oauth/") || path == "/mcp" {
			h.Set("Cache-Control", "no-store")
		}
		if strings.HasPrefix(path, "/api/v1/") || path == "/api/v1" {
			h.Set("Link", `</llms.txt>; rel="describedby"`)
			if cfg.AppVersion != "" {
				h.Set("X-HeiNote-Version", cfg.AppVersion)
			}
		}

		// CSRF check for mutating requests (matching server-middleware.ts).
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
			crossSiteAllowed := mountCrossSite ||
				path == "/api/v1/embed/tickets" ||
				path == "/mcp" ||
				path == "/oauth/register" ||
				path == "/oauth/token" ||
				path == "/oauth/revoke" ||
				path == "/share-target"
			if !crossSiteAllowed {
				reqOrigin := r.Header.Get("Origin")
				expected := expectedPublic
				if expected == "" {
					proto := RequestProto(r, cfg.Secure, cfg.TrustProxy)
					expected = proto + "://" + RequestHost(r, cfg.TrustProxy)
				}
				if (reqOrigin != "" && reqOrigin != expected) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
					WriteError(w, Fail(403, "请求来源无效。"))
					return
				}
			}
		}

		if strings.HasPrefix(path, "/api/") && cfg.EmbedDenied != nil && cfg.EmbedDenied(r) {
			WriteError(w, Fail(403, "嵌入会话不可访问账号管理。", "forbidden"))
			return
		}

		if strings.HasPrefix(path, "/api/") && cfg.ImportCommitting != nil &&
			r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
			apiSub := strings.TrimPrefix(path, "/api")
			exempt := strings.HasPrefix(apiSub, "/account/import") ||
				strings.HasPrefix(apiSub, "/v1/imports") ||
				strings.HasPrefix(apiSub, "/admin/update-apply") ||
				strings.HasPrefix(apiSub, "/admin/update-upload") ||
				strings.HasPrefix(apiSub, "/admin/desktop-update/") ||
				strings.HasPrefix(apiSub, "/admin/desktop-export/") ||
				strings.HasPrefix(apiSub, "/auth/") ||
				strings.HasPrefix(apiSub, "/v1/embed/")
			if !exempt && cfg.ImportCommitting() {
				WriteError(w, Fail(503, "导入提交中，请稍后再试。", "import_running"))
				return
			}
		}

		// Gzip non-SSE responses when client accepts gzip.
		isSSE := path == "/api/v1/events" || strings.HasSuffix(path, "/events") || strings.Contains(r.Header.Get("Accept"), "text/event-stream")
		isUpgrade := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
		if !isSSE && !isUpgrade && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			gw := &gzipResponseWriter{ResponseWriter: w}
			defer gw.Close()
			next.ServeHTTP(gw, r)
			return
		}

		next.ServeHTTP(w, r)
	})
}
