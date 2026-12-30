package federation

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

type appFetchInput struct {
	Path       string            `json:"path"`
	Method     string            `json:"method"`
	Connection string            `json:"connection"`
	Headers    map[string]string `json:"headers"`
	Body       any               `json:"body"`
}

func validAppBody(body any, limit int) bool {
	switch v := body.(type) {
	case nil, row, []any:
		return true
	case string:
		return ot.UTF16Len(v) <= limit
	}
	return false
}
func parseAppFetch(r *http.Request, public bool) (appFetchInput, error) {
	var in appFetchInput
	obj, err := appInput(r)
	if err != nil {
		return in, err
	}
	in.Method = "GET"
	allowed := []string{"method", "path", "body", "headers"}
	if public {
		allowed = append(allowed, "connection")
	}
	if err = appDecode(obj, &in, allowed...); err != nil {
		return in, err
	}
	if public && (in.Connection == "" || ot.UTF16Len(in.Connection) > 256) || ot.UTF16Len(in.Path) > 2048 || !slices.Contains(appMethods, in.Method) || !appValidHeaders(obj["headers"]) || !validAppBody(in.Body, 1_000_000) {
		return in, badInput()
	}
	return in, nil
}

func appBlocked() error {
	return httpx.Fail(400, "安全限制：禁止访问该网络地址。", "webhook_ssrf_blocked")
}

func appAllowedHost(host string, private bool) bool {
	if private {
		return true
	}
	for _, entry := range strings.Split(os.Getenv("WEBHOOK_ALLOWED_HOSTS"), ",") {
		entry = strings.ToLower(strings.TrimSpace(entry))
		if entry != "" && (entry == host || strings.HasPrefix(entry, ".") && strings.HasSuffix(host, entry) && len(host) > len(entry)) {
			return true
		}
	}
	return false
}

var appBlockedRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("2001::/32"),
}
var appPrivateRanges = []netip.Prefix{
	netip.MustParsePrefix("100.64.0.0/10"), netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("fec0::/10"),
}

func appAllowedIP(ip netip.Addr, private bool) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if ip.IsUnspecified() || ip.IsLinkLocalUnicast() || ip.IsMulticast() || slices.ContainsFunc(appBlockedRanges, func(p netip.Prefix) bool { return p.Contains(ip) }) {
		return false
	}
	return private || !(ip.IsPrivate() || ip.IsLoopback() || slices.ContainsFunc(appPrivateRanges, func(p netip.Prefix) bool { return p.Contains(ip) }))
}
func appHost(u *url.URL) string { return strings.TrimSuffix(strings.ToLower(u.Hostname()), ".") }

func appValidateURL(raw string, private bool) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	invalid := httpx.Fail(400, "地址必须是有效的 http 或 https 地址，不能含用户名或密码。", "invalid_webhook_url")
	if err != nil || ot.UTF16Len(raw) > 2048 || u.Scheme != "http" && u.Scheme != "https" || u.User != nil || appHost(u) == "" || strings.Contains(u.Host, "%") {
		return nil, invalid
	}
	if p := u.Port(); p != "" {
		if _, err := strconv.ParseUint(p, 10, 16); err != nil {
			return nil, invalid
		}
	}
	host := appHost(u)
	switch host {
	case "metadata.google.internal", "metadata.goog", "metadata", "instance-data":
		return nil, appBlocked()
	}
	allow := appAllowedHost(host, private)
	if !allow && (host == "localhost" || strings.HasSuffix(host, ".localhost")) {
		return nil, appBlocked()
	}
	if ip, err := netip.ParseAddr(host); err == nil && !appAllowedIP(ip, allow) {
		return nil, appBlocked()
	}
	if u.Path == "" {
		u.Path = "/"
	}
	return u, nil
}

func appRelative(base *url.URL, raw string) (*url.URL, error) {
	p := strings.TrimSpace(raw)
	target := *base
	if p == "" {
		return &target, nil
	}
	if strings.HasPrefix(p, "?") {
		q := base.Query()
		for k, vs := range (&url.URL{RawQuery: p[1:]}).Query() {
			q.Set(k, vs[len(vs)-1])
		}
		target.RawQuery = q.Encode()
		return &target, nil
	}
	rel, err := url.Parse(strings.TrimPrefix(p, "/"))
	if err != nil || rel.IsAbs() || rel.Host != "" || strings.HasPrefix(p, "//") || strings.ContainsAny(rel.Path, "\\\x00\r\n") {
		return nil, httpx.Fail(400, "请求路径必须是相对路径。", "invalid_path")
	}
	prefix := strings.TrimSuffix(base.Path, "/") + "/"
	target.Path = prefix
	target.RawPath = ""
	u := target.ResolveReference(rel)
	// net/url preserves escaped dots, while some origins normalize after decoding.
	clean := path.Clean(u.Path)
	if u.Host != base.Host || u.Scheme != base.Scheme || (clean != path.Clean(base.Path) && !strings.HasPrefix(clean, prefix)) {
		return nil, httpx.Fail(400, "请求路径超出了连接允许的基址范围。", "path_out_of_scope")
	}
	return u, nil
}

// Resolve once, reject the whole set if any member violates policy, then dial
// the checked IPs directly. HTTP Host and TLS verification still use the name.
func (s *Service) appTransport(ctx context.Context, u *url.URL, private bool) (*http.Transport, error) {
	host := appHost(u)
	allow := appAllowedHost(host, private)
	var ips []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		ips = []netip.Addr{ip}
	} else {
		var err error
		if lookup := s.AppConfig.LookupIP; lookup != nil {
			ips, err = lookup(ctx, host)
		} else {
			ips, err = net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		}
		if err != nil || len(ips) == 0 {
			return nil, httpx.Fail(502, "上游域名解析失败。", "upstream_error")
		}
	}
	for _, ip := range ips {
		if !appAllowedIP(ip, allow) {
			return nil, appBlocked()
		}
	}
	return &http.Transport{DisableKeepAlives: true, MaxResponseHeaderBytes: 1 << 20, DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		_, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		var d net.Dialer
		for _, ip := range ips {
			var conn net.Conn
			conn, err = d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			if err == nil {
				return conn, nil
			}
		}
		return nil, err
	}}, nil
}

type appCacheKey struct {
	id, url, version, viewer string
	public                   bool
}
type appCacheEntry struct {
	key     appCacheKey
	expires time.Time
	result  row
	size    int
}

func (s *Service) cachedAppFetch(key appCacheKey) row {
	s.appMu.Lock()
	defer s.appMu.Unlock()
	for _, e := range s.appCache {
		if e.key == key && s.Now().Before(e.expires) {
			out := maps.Clone(e.result)
			out["cached"] = true
			return out
		}
	}
	return nil
}

func (s *Service) evictAppCache(id string) {
	s.appMu.Lock()
	defer s.appMu.Unlock()
	s.appCache = slices.DeleteFunc(s.appCache, func(e appCacheEntry) bool {
		if e.key.id != id {
			return false
		}
		s.appCacheBytes -= e.size
		return true
	})
}

func (s *Service) cacheAppFetch(e appCacheEntry) {
	s.appMu.Lock()
	defer s.appMu.Unlock()
	for len(s.appCache) > 0 && (len(s.appCache) >= 200 || s.appCacheBytes+e.size > 8<<20) {
		s.appCacheBytes -= s.appCache[0].size
		s.appCache[0] = appCacheEntry{}
		s.appCache = s.appCache[1:]
	}
	s.appCache = append(s.appCache, e)
	s.appCacheBytes += e.size
}

func appHTTPRequest(ctx context.Context, c appConnection, u *url.URL, in appFetchInput) (*http.Request, error) {
	var body io.Reader
	contentType := ""
	if in.Body != nil && in.Method != "GET" && in.Method != "HEAD" {
		if v, ok := in.Body.(string); ok {
			body = strings.NewReader(v)
			contentType = "text/plain;charset=UTF-8"
		} else {
			raw, _ := json.Marshal(in.Body)
			body = bytes.NewReader(raw)
			contentType = "application/json"
		}
	}
	req, err := http.NewRequestWithContext(ctx, in.Method, u.String(), body)
	if err != nil {
		return nil, badInput()
	}
	for k, v := range in.Headers {
		switch strings.ToLower(k) {
		case "host", "cookie", "connection", "content-length", "transfer-encoding", "proxy-authorization", "proxy-connection", "keep-alive", "upgrade", "trailer", "te":
			continue
		}
		req.Header.Set(k, v)
	}
	for k, v := range c.Headers {
		req.Header.Set(k, v)
	}
	if contentType != "" && req.Header.Get("Content-Type") == "" {
		req.Header.Set("Content-Type", contentType)
	}
	return req, nil
}

func (s *Service) appFetch(ctx context.Context, c appConnection, in appFetchInput, public, bypass bool, viewer string) (row, error) {
	if public && !c.Public {
		return nil, httpx.Fail(403, "该连接未对公开分享开放。", "forbidden")
	}
	if !slices.Contains(c.Methods, in.Method) {
		return nil, httpx.Fail(403, "连接不允许使用该方法。", "forbidden")
	}
	private := s.appPrivateNet()
	base, err := appValidateURL(c.BaseURL, private)
	if err != nil {
		return nil, err
	}
	target, err := appRelative(base, in.Path)
	if err != nil {
		return nil, err
	}
	// Public visitors share no identity. A response to visitor-supplied
	// headers must not become a cached response to a different visitor.
	cache := !bypass && in.Method == "GET" && c.Cache > 0 && (!public || len(in.Headers) == 0)
	key := appCacheKey{c.id, target.String(), c.updated, viewer, public}
	if cache {
		if out := s.cachedAppFetch(key); out != nil {
			return out, nil
		}
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(c.Timeout)*time.Millisecond)
	defer cancel()
	tr, err := s.appTransport(ctx, target, private)
	if err != nil {
		return nil, err
	}
	req, err := appHTTPRequest(ctx, c, target, in)
	if err != nil {
		return nil, err
	}
	// RoundTrip never follows redirects and cannot inherit client cookies.
	resp, err := tr.RoundTrip(req)
	if err != nil {
		return nil, httpx.Fail(502, "上游请求失败。", "upstream_error")
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return nil, httpx.Fail(502, "上游返回重定向，已阻止跳转。", "upstream_redirect_blocked")
	}
	const maxResponse = 2 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		return nil, httpx.Fail(502, "上游响应读取失败。", "upstream_error")
	}
	if len(data) > maxResponse {
		return nil, httpx.Fail(502, "上游响应体超过 2 MB 上限。", "upstream_too_large")
	}
	headers := map[string]string{}
	retained := len(target.String()) + len(resp.Status)
	for k, values := range resp.Header {
		k = strings.ToLower(k)
		switch k {
		case "content-type", "etag", "last-modified", "cache-control", "x-total", "x-total-pages", "x-next-page", "x-page", "x-per-page", "x-ratelimit-remaining", "x-ratelimit-reset":
			headers[k] = strings.Join(values, ", ")
			retained += len(headers[k])
		}
	}
	body := strings.ToValidUTF8(strings.TrimPrefix(string(data), "\uFEFF"), "\uFFFD")
	trimmed := strings.TrimSpace(body)
	var parsed any
	if strings.Contains(strings.ToLower(headers["content-type"]), "json") || strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") {
		if json.Valid([]byte(body)) {
			parsed = json.RawMessage(body)
		}
	}
	_, status, _ := strings.Cut(resp.Status, " ")
	ok := resp.StatusCode >= 200 && resp.StatusCode < 300
	now := s.Now()
	out := row{"ok": ok, "status": resp.StatusCode, "statusText": status, "headers": headers, "body": body, "json": parsed, "cached": false, "fetchedAt": httpx.FormatMillisISO(now.UnixMilli())}
	if cache && ok {
		s.cacheAppFetch(appCacheEntry{key, now.Add(time.Duration(c.Cache) * time.Second), out, retained + len(body)*2})
	}
	return out, nil
}
