package main

import (
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

func isLoopbackTarget(u *url.URL) bool {
	if u == nil {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(u.Hostname()))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || host == "::1" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

// NewUpdateHTTPClient builds an HTTP client that honors:
//  1. Explicit proxyUrl configured in desktop.json
//  2. Standard HTTPS_PROXY / HTTP_PROXY / NO_PROXY environment variables
//  3. OS system proxy settings (Windows IE/WinHTTP manual + PAC, macOS scutil)
func NewUpdateHTTPClient(timeout time.Duration, explicitProxy string) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		if req == nil || req.URL == nil || isLoopbackTarget(req.URL) {
			return nil, nil
		}
		if raw := strings.TrimSpace(explicitProxy); raw != "" {
			return normalizeProxyURL(raw, "http")
		}
		if envProxy, err := http.ProxyFromEnvironment(req); err == nil && envProxy != nil {
			return envProxy, nil
		}
		return detectSystemProxy(req.URL)
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
	}
}

// ApplyServerProxyEnv configures proxy environment variables for the embedded
// Node 24 server so its native fetch() honors:
//  1. Explicit proxyUrl configured in desktop.json
//  2. Existing HTTPS_PROXY / HTTP_PROXY environment variables
//  3. OS system proxy settings (Windows IE/WinHTTP manual + PAC, macOS scutil)
// Loopback hosts are always included in NO_PROXY so local control/health calls
// never route through an external proxy.
func ApplyServerProxyEnv(env []string, explicitProxy string) []string {
	return applyServerProxyEnv(env, explicitProxy, detectSystemProxy)
}

func setCanonicalEnv(env []string, upperKey, value string) []string {
	env = unsetEnv(env, strings.ToLower(upperKey))
	return setEnv(env, upperKey, value)
}

func applyServerProxyEnv(
	env []string,
	explicitProxy string,
	detect func(*url.URL) (*url.URL, error),
) []string {
	env = setEnv(env, "NODE_USE_ENV_PROXY", "1")

	if raw := strings.TrimSpace(explicitProxy); raw != "" {
		if u, err := normalizeProxyURL(raw, "http"); err == nil && u != nil {
			proxyStr := u.String()
			env = setCanonicalEnv(env, "HTTPS_PROXY", proxyStr)
			env = setCanonicalEnv(env, "HTTP_PROXY", proxyStr)
		}
	} else {
		hasHTTPS := strings.TrimSpace(getEnv(env, "HTTPS_PROXY")) != "" || strings.TrimSpace(getEnv(env, "https_proxy")) != ""
		hasHTTP := strings.TrimSpace(getEnv(env, "HTTP_PROXY")) != "" || strings.TrimSpace(getEnv(env, "http_proxy")) != ""
		if !hasHTTPS && !hasHTTP && detect != nil {
			httpsProbe, _ := url.Parse(DefaultUpdateWebBase)
			httpProbe, _ := url.Parse(strings.Replace(DefaultUpdateWebBase, "https://", "http://", 1))
			if p, err := detect(httpsProbe); err == nil && p != nil {
				env = setCanonicalEnv(env, "HTTPS_PROXY", p.String())
			}
			if p, err := detect(httpProbe); err == nil && p != nil {
				env = setCanonicalEnv(env, "HTTP_PROXY", p.String())
			}
		}
	}

	existingNoProxy := strings.Join([]string{
		strings.TrimSpace(getEnv(env, "NO_PROXY")),
		strings.TrimSpace(getEnv(env, "no_proxy")),
	}, ",")
	env = setCanonicalEnv(env, "NO_PROXY", mergeNoProxyEntries(existingNoProxy, "localhost", "127.0.0.1", "::1"))
	return env
}

func mergeNoProxyEntries(existing string, required ...string) string {
	var out []string
	seen := make(map[string]struct{})
	add := func(raw string) {
		item := strings.TrimSpace(raw)
		if item == "" {
			return
		}
		key := strings.ToLower(item)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, item)
	}
	for _, part := range strings.Split(existing, ",") {
		add(part)
	}
	for _, req := range required {
		add(req)
	}
	return strings.Join(out, ",")
}

func normalizeProxyURL(raw, defaultScheme string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, nil
	}
	if !strings.Contains(s, "://") {
		s = defaultScheme + "://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return nil, err
	}
	return u, nil
}

func matchesBypassRule(host string, rules []string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	if h == "" {
		return true
	}
	for _, raw := range rules {
		rule := strings.ToLower(strings.TrimSpace(raw))
		if rule == "" {
			continue
		}
		if rule == "<local>" {
			// Windows/macOS "<local>" matches simple hostnames without dots and loopback.
			if !strings.Contains(h, ".") || h == "localhost" || strings.HasPrefix(h, "127.") {
				return true
			}
			continue
		}
		// Strip optional scheme or port from bypass rule.
		if idx := strings.Index(rule, "://"); idx >= 0 {
			rule = rule[idx+3:]
		}
		if colon := strings.LastIndex(rule, ":"); colon > 0 && !strings.Contains(rule, "]") {
			rule = rule[:colon]
		}
		if strings.Contains(rule, "*") {
			if wildcardMatch(rule, h) {
				return true
			}
			continue
		}
		if h == rule || strings.HasSuffix(h, "."+rule) {
			return true
		}
	}
	return false
}

func wildcardMatch(pattern, s string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == s
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	rest := s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		idx := strings.Index(rest, parts[i])
		if idx < 0 {
			return false
		}
		rest = rest[idx+len(parts[i]):]
	}
	last := parts[len(parts)-1]
	return strings.HasSuffix(rest, last)
}

// ParseWindowsProxyString parses Windows ProxyServer & ProxyBypass strings
// (e.g. "127.0.0.1:7890", "http=127.0.0.1:7890;https=127.0.0.1:7891",
// "socks=127.0.0.1:10808", or WinHTTP PAC result "PROXY 127.0.0.1:7890; DIRECT").
func ParseWindowsProxyString(rawProxy, bypassList string, target *url.URL) (*url.URL, error) {
	rawProxy = strings.TrimSpace(rawProxy)
	if rawProxy == "" || target == nil {
		return nil, nil
	}
	if bypassList != "" {
		rules := strings.FieldsFunc(bypassList, func(r rune) bool {
			return r == ';' || r == ',' || r == ' ' || r == '\t'
		})
		if matchesBypassRule(target.Hostname(), rules) {
			return nil, nil
		}
	}

	// Handle PAC / WinHTTP style directives like "PROXY 127.0.0.1:7890; DIRECT"
	upper := strings.ToUpper(rawProxy)
	if strings.HasPrefix(upper, "DIRECT") || strings.HasPrefix(upper, "PROXY ") || strings.HasPrefix(upper, "HTTPS ") || strings.HasPrefix(upper, "SOCKS") {
		for _, part := range strings.Split(rawProxy, ";") {
			fields := strings.Fields(strings.TrimSpace(part))
			if len(fields) == 0 {
				continue
			}
			kind := strings.ToUpper(fields[0])
			if kind == "DIRECT" {
				return nil, nil
			}
			if len(fields) < 2 {
				continue
			}
			switch kind {
			case "PROXY", "HTTP":
				return normalizeProxyURL(fields[1], "http")
			case "HTTPS":
				return normalizeProxyURL(fields[1], "https")
			case "SOCKS", "SOCKS4", "SOCKS5":
				return normalizeProxyURL(fields[1], "socks5")
			}
		}
	}

	// Single global proxy without "scheme=" pairs (e.g. "127.0.0.1:7890" or "http://127.0.0.1:7890")
	if !strings.Contains(rawProxy, "=") {
		first := strings.TrimSpace(strings.Split(rawProxy, ";")[0])
		return normalizeProxyURL(first, "http")
	}

	// Per-scheme map: "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:10808"
	byScheme := make(map[string]string)
	for _, entry := range strings.Split(rawProxy, ";") {
		k, v, ok := strings.Cut(strings.TrimSpace(entry), "=")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if k != "" && v != "" {
			byScheme[k] = v
		}
	}

	want := strings.ToLower(target.Scheme)
	if want == "" {
		want = "https"
	}
	if v, ok := byScheme[want]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["http"]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["https"]; ok {
		return normalizeProxyURL(v, "http")
	}
	if v, ok := byScheme["socks"]; ok {
		return normalizeProxyURL(v, "socks5")
	}
	if v, ok := byScheme["socks5"]; ok {
		return normalizeProxyURL(v, "socks5")
	}
	return nil, nil
}

// ParseMacScutilProxy parses the output of `scutil --proxy` into a proxy URL for target.
func ParseMacScutilProxy(output string, target *url.URL) *url.URL {
	if target == nil || strings.TrimSpace(output) == "" {
		return nil
	}
	kv := make(map[string]string)
	var exceptions []string
	inExceptions := false
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "ExceptionsList") && strings.Contains(line, "{") {
			inExceptions = true
			continue
		}
		if inExceptions {
			if line == "}" {
				inExceptions = false
				continue
			}
			if _, val, ok := strings.Cut(line, ":"); ok {
				exceptions = append(exceptions, strings.TrimSpace(val))
			}
			continue
		}
		if k, v, ok := strings.Cut(line, ":"); ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}

	if matchesBypassRule(target.Hostname(), exceptions) {
		return nil
	}

	buildHostPort := func(scheme, host, port string) *url.URL {
		host = strings.TrimSpace(host)
		port = strings.TrimSpace(port)
		if host == "" {
			return nil
		}
		addr := host
		if port != "" && port != "0" {
			addr = net.JoinHostPort(host, port)
		}
		u, _ := normalizeProxyURL(addr, scheme)
		return u
	}

	scheme := strings.ToLower(target.Scheme)
	if scheme == "https" && kv["HTTPSEnable"] == "1" {
		if u := buildHostPort("http", kv["HTTPSProxy"], kv["HTTPSPort"]); u != nil {
			return u
		}
	}
	if kv["HTTPEnable"] == "1" {
		if u := buildHostPort("http", kv["HTTPProxy"], kv["HTTPPort"]); u != nil {
			return u
		}
	}
	if kv["SOCKSEnable"] == "1" {
		if u := buildHostPort("socks5", kv["SOCKSProxy"], kv["SOCKSPort"]); u != nil {
			return u
		}
	}
	return nil
}
