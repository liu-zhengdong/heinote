package main

import (
	"fmt"
	"net"
	"strings"

	"github.com/liu-zhengdong/heinote/backend"
)

type LANAddress = backend.LanAddress

type ActiveURLs struct {
	LocalURL string
	ShareURL string
	OpenURL  string
}

func DetectLANAddresses() []LANAddress {
	return backend.DetectLanAddresses()
}

func FormatHTTPOrigin(host string, port int) string {
	if port == 80 {
		return fmt.Sprintf("http://%s", host)
	}
	return fmt.Sprintf("http://%s:%d", host, port)
}

func openHostForConfig(cfg Config) string {
	host := strings.TrimSpace(cfg.Host)
	if host == "" || host == "0.0.0.0" || host == "::" || strings.EqualFold(host, "localhost") {
		return "127.0.0.1"
	}
	if ip := net.ParseIP(host); ip != nil && (ip.IsUnspecified() || ip.IsLoopback()) {
		return "127.0.0.1"
	}
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		return "[" + host + "]"
	}
	return host
}

// ResolveActiveURLs computes local, shareable LAN/public, and desktop window
// open URLs. OpenURL stays on 127.0.0.1 when listening on all interfaces or
// loopback so the embedded WebView runs in a secure context with a stable
// origin; when cfg.Host explicitly binds a single non-loopback address,
// OpenURL and LocalURL target that bound host so the window remains reachable.
func ResolveActiveURLs(cfg Config, actualPort int, addrs []LANAddress) ActiveURLs {
	localURL := FormatHTTPOrigin(openHostForConfig(cfg), actualPort)
	shareURL := ""
	if cfg.PublicURL != "" {
		shareURL = strings.TrimRight(cfg.PublicURL, "/")
	} else if cfg.PreferredIP != "" {
		shareURL = FormatHTTPOrigin(cfg.PreferredIP, actualPort)
	} else if len(addrs) > 0 {
		shareURL = FormatHTTPOrigin(addrs[0].Address, actualPort)
	}
	return ActiveURLs{
		LocalURL: localURL,
		ShareURL: shareURL,
		OpenURL:  localURL,
	}
}
