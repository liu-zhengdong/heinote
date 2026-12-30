package main

import (
	"net"
	"net/http"
	"net/url"
	"os"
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
	bypass := strings.Split(os.Getenv("NO_PROXY")+","+os.Getenv("no_proxy"), ",")
	for i, rule := range bypass {
		bypass[i] = strings.TrimPrefix(strings.TrimSpace(rule), ".")
	}
	transport.Proxy = func(req *http.Request) (*url.URL, error) {
		if req == nil || req.URL == nil || isLoopbackTarget(req.URL) || matchesBypassRule(req.URL.Hostname(), bypass) {
			return nil, nil
		}
		if raw := strings.TrimSpace(explicitProxy); raw != "" {
			return normalizeProxyURL(raw, "http")
		}
		key := strings.ToUpper(req.URL.Scheme) + "_PROXY"
		if os.Getenv(key) != "" || os.Getenv(strings.ToLower(key)) != "" {
			return http.ProxyFromEnvironment(req)
		}
		return detectSystemProxy(req.URL)
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
	}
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
