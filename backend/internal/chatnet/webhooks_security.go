package chatnet

import (
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"os"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const maxWebhookURLLen = 2048

var metadataHosts = map[string]bool{
	"metadata.google.internal": true,
	"metadata.goog":            true,
	"metadata":                 true,
	"instance-data":            true,
}

// SecurityPolicy controls whether private/loopback webhook destinations are permitted.
type SecurityPolicy struct {
	AllowPrivateNet bool
	AllowedHosts    []string
}

// SecurityPolicyFromEnv resolves the effective SSRF policy from overrides + env vars.
func SecurityPolicyFromEnv(allowOverride *bool, allowedHostsOverride []string) SecurityPolicy {
	envAllow := false
	switch strings.ToLower(strings.TrimSpace(os.Getenv("WEBHOOK_ALLOW_PRIVATE_NET"))) {
	case "1", "true", "yes":
		envAllow = true
	}
	allow := envAllow
	if allowOverride != nil {
		allow = *allowOverride
	}
	var hosts []string
	if allowedHostsOverride != nil {
		for _, h := range allowedHostsOverride {
			if t := strings.ToLower(strings.TrimSpace(h)); t != "" {
				hosts = append(hosts, t)
			}
		}
	} else if raw := os.Getenv("WEBHOOK_ALLOWED_HOSTS"); raw != "" {
		for _, h := range strings.Split(raw, ",") {
			if t := strings.ToLower(strings.TrimSpace(h)); t != "" {
				hosts = append(hosts, t)
			}
		}
	}
	return SecurityPolicy{AllowPrivateNet: allow, AllowedHosts: hosts}
}

func stripHostBrackets(host string) string {
	if strings.HasPrefix(host, "[") && strings.HasSuffix(host, "]") {
		return host[1 : len(host)-1]
	}
	return host
}

func hostMatchesAllowlist(host string, allowed []string) bool {
	norm := strings.TrimSuffix(strings.ToLower(stripHostBrackets(host)), ".")
	for _, entry := range allowed {
		if entry == "" {
			continue
		}
		if strings.HasPrefix(entry, ".") {
			if strings.HasSuffix(norm, entry) && len(norm) > len(entry) {
				return true
			}
		} else if norm == entry {
			return true
		}
	}
	return false
}

// ClassifyIPAddress mirrors server/webhooks-security.ts classifyIpAddress.
// Returns "public", "private", or "forbidden".
func ClassifyIPAddress(rawIP string) string {
	clean := strings.ToLower(stripHostBrackets(strings.TrimSpace(rawIP)))
	if idx := strings.IndexByte(clean, '%'); idx >= 0 {
		clean = clean[:idx]
	}
	addr, err := netip.ParseAddr(clean)
	if err != nil {
		return "forbidden"
	}
	if addr.Is4In6() {
		addr = addr.Unmap()
	}
	if addr.Is4() {
		b := addr.As4()
		switch {
		case b[0] == 0:
			return "forbidden"
		case b[0] == 169 && b[1] == 254:
			return "forbidden"
		case b[0] >= 224:
			return "forbidden"
		case b[0] == 127:
			return "private"
		case b[0] == 10:
			return "private"
		case b[0] == 172 && b[1] >= 16 && b[1] <= 31:
			return "private"
		case b[0] == 192 && b[1] == 168:
			return "private"
		case b[0] == 100 && b[1] >= 64 && b[1] <= 127:
			return "private"
		case b[0] == 192 && b[1] == 0 && b[2] == 0:
			return "private"
		case b[0] == 198 && (b[1] == 18 || b[1] == 19):
			return "private"
		default:
			return "public"
		}
	}
	// IPv6
	b := addr.As16()
	g0 := uint16(b[0])<<8 | uint16(b[1])
	g1 := uint16(b[2])<<8 | uint16(b[3])
	if addr.IsUnspecified() {
		return "forbidden"
	}
	if addr.IsLoopback() {
		return "private"
	}
	if (g0 & 0xffc0) == 0xfe80 {
		return "forbidden" // link-local
	}
	if (g0 & 0xff00) == 0xff00 {
		return "forbidden" // multicast
	}
	if (g0 & 0xfe00) == 0xfc00 {
		return "private" // ULA
	}
	if (g0 & 0xffc0) == 0xfec0 {
		return "private" // site-local
	}
	if g0 == 0x0064 && g1 == 0xff9b && b[4] == 0 && b[5] == 0 && b[6] == 0 && b[7] == 0 && b[8] == 0 && b[9] == 0 && b[10] == 0 && b[11] == 0 {
		return "forbidden" // NAT64
	}
	if g0 == 0x2002 || (g0 == 0x2001 && g1 == 0x0000) {
		return "forbidden" // 6to4 / Teredo
	}
	return "public"
}

// ValidateWebhookURL checks URL syntax and static SSRF rules before saving or sending.
func ValidateWebhookURL(rawURL string, policy SecurityPolicy) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || len(trimmed) > maxWebhookURLLen {
		return "", httpx.Fail(400, "Webhook 地址不能为空且长度不能超过 2048 字符。", "invalid_webhook_url")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", httpx.Fail(400, "Webhook 地址格式无效，请提供完整的 http:// 或 https:// URL。", "invalid_webhook_url")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", httpx.Fail(400, "Webhook 地址仅支持 http:// 或 https:// 协议。", "invalid_webhook_url")
	}
	if parsed.User != nil {
		return "", httpx.Fail(400, "Webhook 地址不允许包含用户名或密码。", "invalid_webhook_url")
	}
	host := strings.TrimSuffix(strings.ToLower(stripHostBrackets(parsed.Hostname())), ".")
	if host == "" {
		return "", httpx.Fail(400, "Webhook 地址缺少有效主机名。", "invalid_webhook_url")
	}
	if metadataHosts[host] {
		return "", httpx.Fail(400, "安全限制：禁止将 Webhook 指向云元数据地址。", "webhook_ssrf_blocked")
	}

	hostAllowed := policy.AllowPrivateNet || hostMatchesAllowlist(host, policy.AllowedHosts)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		if !hostAllowed {
			return "", httpx.Fail(400, "安全限制：默认禁止访问本地回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked")
		}
	} else if _, err := netip.ParseAddr(host); err == nil {
		cls := ClassifyIPAddress(host)
		if cls == "forbidden" {
			return "", httpx.Fail(400, "安全限制：禁止将 Webhook 指向云元数据、链路本地或保留地址。", "webhook_ssrf_blocked")
		}
		if cls == "private" && !hostAllowed {
			return "", httpx.Fail(400, "安全限制：默认禁止访问私有网段或回环地址，可在管理后台「治理 → 站点访问控制」开启「允许本机与内网 Webhook」，或配置 WEBHOOK_ALLOW_PRIVATE_NET=true / WEBHOOK_ALLOWED_HOSTS。", "webhook_ssrf_blocked")
		}
	}
	return parsed.String(), nil
}

// VerifyTargetHostBeforeSend performs DNS resolution + SSRF verification right before POST.
func VerifyTargetHostBeforeSend(targetURL string, policy SecurityPolicy, lookup func(string) ([]string, error)) ([]string, error) {
	normalized, err := ValidateWebhookURL(targetURL, policy)
	if err != nil {
		return nil, err
	}
	parsed, _ := url.Parse(normalized)
	host := strings.TrimSuffix(strings.ToLower(stripHostBrackets(parsed.Hostname())), ".")
	hostAllowed := policy.AllowPrivateNet || hostMatchesAllowlist(host, policy.AllowedHosts)

	if _, parseErr := netip.ParseAddr(host); parseErr == nil {
		cls := ClassifyIPAddress(host)
		if cls == "forbidden" || (cls == "private" && !hostAllowed) {
			return nil, httpx.Fail(400, "安全限制：目标地址被 SSRF 防护拦截。", "webhook_ssrf_blocked")
		}
		return []string{host}, nil
	}

	var addrs []string
	if lookup != nil {
		addrs, err = lookup(host)
	} else {
		addrs, err = net.LookupHost(host)
	}
	if err != nil {
		return nil, fmt.Errorf("DNS 解析失败：%w", err)
	}
	if len(addrs) == 0 {
		return nil, fmt.Errorf("DNS 未返回任何有效地址。")
	}
	for _, a := range addrs {
		cls := ClassifyIPAddress(a)
		if cls == "forbidden" {
			return nil, httpx.Fail(400, fmt.Sprintf("安全限制：域名解析到禁止访问的地址（%s）。", a), "webhook_ssrf_blocked")
		}
		if cls == "private" && !hostAllowed {
			return nil, httpx.Fail(400, fmt.Sprintf("安全限制：域名解析到未放行的私有地址（%s）。", a), "webhook_ssrf_blocked")
		}
	}
	return addrs, nil
}
