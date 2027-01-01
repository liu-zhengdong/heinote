package httpx

import (
	"fmt"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type LanAddress struct {
	Address   string `json:"address"`
	Iface     string `json:"iface"`
	Virtual   bool   `json:"virtual"`
	Outbound  bool   `json:"outbound,omitempty"`
	Preferred bool   `json:"preferred"`
}

type ShareOriginResolution struct {
	ShareOrigin       *string  `json:"shareOrigin"`
	ShareOriginSource string   `json:"shareOriginSource"`
	LanOrigins        []string `json:"lanOrigins"`
}

var (
	virtualIfacePattern = regexp.MustCompile(`(?i)^(?:lo|lo\d+|docker\d*|br-[0-9a-f]+|veth|virbr\d*|vmnet\d*|vboxnet\d*|utun\d*|tun\d*|tap\d*|wg\d*|zt|tailscale\d*|Meta|clash|flannel|cni\d*|podman|awdl\d*|llw\d*|anpi\d*|bridge\d*|ap\d*|vEthernet|WSL|Hyper-V|Loopback|Npcap|VirtualBox|VMware)`)
	primaryNicPattern   = regexp.MustCompile(`(?i)^(?:en0|eth0|wlan0|Wi-Fi|Ethernet|以太网|WLAN)$`)
	secondaryNicPattern = regexp.MustCompile(`(?i)^(?:en\d+|eth\d+|wlan\d+)$`)
	rfc172Pattern       = regexp.MustCompile(`^172\.(1[6-9]|2\d|3[0-1])\.`)
	cgnatPattern        = regexp.MustCompile(`^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.`)
	loopbackIPv4Pattern = regexp.MustCompile(`^127(?:\.\d{1,3}){3}$`)
)

func normalizeIP(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	if idx := strings.IndexByte(s, '%'); idx >= 0 {
		s = s[:idx]
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return ""
	}
	if v4 := ip.To4(); v4 != nil {
		return v4.String()
	}
	return ip.String()
}

// IsLocalMachineAddress checks whether remoteAddr belongs to this machine (loopback,
// local socket IP, or any active local interface IP), matching server/network.ts.
func IsLocalMachineAddress(remoteAddr, localAddr string) bool {
	peer := normalizeIP(remoteAddr)
	if peer == "" || peer == "::" || peer == "0.0.0.0" {
		return false
	}
	if peer == "::1" || strings.HasPrefix(peer, "127.") || (localAddr != "" && peer == normalizeIP(localAddr)) {
		return true
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	for _, iface := range ifaces {
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip != nil && normalizeIP(ip.String()) == peer {
				return true
			}
		}
	}
	return false
}

func ExtractHostname(hostHeader string) string {
	raw := strings.TrimSpace(hostHeader)
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "[") {
		if end := strings.IndexByte(raw, ']'); end > 0 {
			return strings.ToLower(raw[1:end])
		}
		return strings.ToLower(raw)
	}
	if colon := strings.LastIndexByte(raw, ':'); colon > 0 && strings.IndexByte(raw, ':') == colon {
		return strings.ToLower(raw[:colon])
	}
	return strings.ToLower(raw)
}

func ExtractPort(hostHeader string) int {
	raw := strings.TrimSpace(hostHeader)
	if raw == "" {
		return 0
	}
	var portPart string
	if strings.HasPrefix(raw, "[") {
		end := strings.IndexByte(raw, ']')
		if end > 0 && end+1 < len(raw) && raw[end+1] == ':' {
			portPart = raw[end+2:]
		}
	} else if colon := strings.LastIndexByte(raw, ':'); colon > 0 && strings.IndexByte(raw, ':') == colon {
		portPart = raw[colon+1:]
	}
	if portPart == "" {
		return 0
	}
	p, err := strconv.Atoi(portPart)
	if err != nil || p < 1 || p > 65535 {
		return 0
	}
	return p
}

func IsLoopbackHost(hostHeader string) bool {
	h := ExtractHostname(hostHeader)
	if h == "" {
		return true
	}
	if h == "localhost" || strings.HasSuffix(h, ".localhost") {
		return true
	}
	if h == "::1" || h == "0:0:0:0:0:0:0:1" || h == "0.0.0.0" || h == "::" {
		return true
	}
	return loopbackIPv4Pattern.MatchString(h)
}

// IsDirectLoopbackHost reports whether hostHeader explicitly names a local
// loopback endpoint (127.x.x.x, localhost, or ::1), excluding empty, wildcard
// (0.0.0.0 / ::), and subdomain (*.localhost) hosts.
func IsDirectLoopbackHost(hostHeader string) bool {
	h := ExtractHostname(hostHeader)
	if h == "" {
		return false
	}
	return h == "localhost" || h == "::1" || h == "0:0:0:0:0:0:0:1" || loopbackIPv4Pattern.MatchString(h)
}

// RequestSecurityPolicy describes the host TLS/proxy/desktop posture used to
// evaluate HTTPS cookie/HSTS enforcement and same-origin checks.
type RequestSecurityPolicy struct {
	PublicURL   string
	Secure      bool
	TrustProxy  bool
	DesktopMode bool
}

// IsSecureRequest reports whether cookies and HSTS for this request should be
// treated as HTTPS. In desktop mode, direct plain-HTTP loopback traffic stays
// non-secure even when PublicURL is HTTPS so WKWebView accepts session cookies.
func IsSecureRequest(r *http.Request, policy RequestSecurityPolicy) bool {
	if !policy.Secure {
		return false
	}
	if policy.DesktopMode && r != nil && r.TLS == nil &&
		IsDirectLoopbackHost(RequestHost(r, policy.TrustProxy)) &&
		RequestProto(r, false, policy.TrustProxy) != "https" {
		return false
	}
	return true
}

// IsAllowedRequestOrigin checks the browser Origin header for CSRF and collab
// WebSocket handshakes. In desktop mode, same-origin loopback requests remain
// allowed even when PublicURL is pinned to a LAN IP or external HTTPS URL.
func IsAllowedRequestOrigin(r *http.Request, policy RequestSecurityPolicy) bool {
	reqOrigin := r.Header.Get("Origin")
	if reqOrigin == "" {
		return true
	}
	if policy.PublicURL != "" {
		expectedPublic := NormalizeOrigin(policy.PublicURL)
		if expectedPublic == "" {
			return false
		}
		if reqOrigin == expectedPublic {
			return true
		}
		if policy.DesktopMode && r.TLS == nil && RequestProto(r, false, policy.TrustProxy) != "https" {
			reqHost := RequestHost(r, policy.TrustProxy)
			if IsDirectLoopbackHost(reqHost) {
				localOrigin := NormalizeOrigin("http://" + reqHost)
				return localOrigin != "" && reqOrigin == localOrigin
			}
		}
		return false
	}
	expected := RequestProto(r, policy.Secure, policy.TrustProxy) + "://" + RequestHost(r, policy.TrustProxy)
	return reqOrigin == expected
}

// DetectOutboundIP asks the OS routing table which local IPv4 address would be
// used for default outbound traffic without transmitting any packets.
func DetectOutboundIP() string {
	targets := []string{"10.255.255.255:80", "192.168.0.1:80", "114.114.114.114:80", "8.8.8.8:80"}
	for _, target := range targets {
		conn, err := net.Dial("udp4", target)
		if err != nil {
			continue
		}
		localAddr, ok := conn.LocalAddr().(*net.UDPAddr)
		_ = conn.Close()
		if !ok || localAddr.IP == nil {
			continue
		}
		ip := localAddr.IP.To4()
		if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() {
			continue
		}
		return ip.String()
	}
	return ""
}

func ipv4Rank(addr, iface string, virtual, outbound bool) int {
	score := 0
	if !virtual {
		score += 100
	}
	if outbound {
		score += 60
	}
	switch {
	case strings.HasPrefix(addr, "192.168."):
		score += 30
	case strings.HasPrefix(addr, "10."):
		score += 28
	case rfc172Pattern.MatchString(addr):
		score += 24
	case cgnatPattern.MatchString(addr):
		score += 10
	default:
		score += 15
	}
	if primaryNicPattern.MatchString(iface) {
		score += 8
	} else if secondaryNicPattern.MatchString(iface) {
		score += 4
	}
	return score
}

func RankLanAddresses(input []LanAddress) []LanAddress {
	out := make([]LanAddress, len(input))
	copy(out, input)
	sort.Slice(out, func(i, j int) bool {
		si := ipv4Rank(out[i].Address, out[i].Iface, out[i].Virtual, out[i].Outbound)
		sj := ipv4Rank(out[j].Address, out[j].Iface, out[j].Virtual, out[j].Outbound)
		if si != sj {
			return si > sj
		}
		if out[i].Iface != out[j].Iface {
			return out[i].Iface < out[j].Iface
		}
		return out[i].Address < out[j].Address
	})
	for i := range out {
		out[i].Preferred = i == 0
	}
	return out
}

func DetectLanAddresses() []LanAddress {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	outboundIP := DetectOutboundIP()
	seen := make(map[string]struct{})
	var raw []LanAddress
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		virtual := virtualIfacePattern.MatchString(strings.TrimSpace(iface.Name))
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			v4 := ip.To4()
			if v4 == nil || v4.IsLoopback() || v4.IsLinkLocalUnicast() || v4.IsUnspecified() {
				continue
			}
			addr := v4.String()
			if _, dup := seen[addr]; dup {
				continue
			}
			seen[addr] = struct{}{}
			raw = append(raw, LanAddress{
				Address:  addr,
				Iface:    iface.Name,
				Virtual:  virtual,
				Outbound: addr == outboundIP,
			})
		}
	}
	return RankLanAddresses(raw)
}

func NormalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func formatOrigin(proto, host string, port int) string {
	defaultPort := 80
	if proto == "https" {
		defaultPort = 443
	}
	if port > 0 && port != defaultPort {
		return fmt.Sprintf("%s://%s:%d", proto, host, port)
	}
	return fmt.Sprintf("%s://%s", proto, host)
}

func ResolveShareOrigin(publicURL, requestHost, requestProto string, listenPort int, lanAddresses []LanAddress, useCustomLan bool) ShareOriginResolution {
	proto := "http"
	if strings.EqualFold(requestProto, "https") {
		proto = "https"
	}
	reqPort := ExtractPort(requestHost)
	effectivePort := reqPort
	if effectivePort == 0 && listenPort > 0 {
		effectivePort = listenPort
	}
	lans := lanAddresses
	if !useCustomLan {
		lans = DetectLanAddresses()
	}
	lanOrigins := make([]string, 0, len(lans))
	for _, entry := range lans {
		lanOrigins = append(lanOrigins, formatOrigin("http", entry.Address, effectivePort))
	}

	if explicit := NormalizeOrigin(publicURL); explicit != "" {
		return ShareOriginResolution{ShareOrigin: &explicit, ShareOriginSource: "public_url", LanOrigins: lanOrigins}
	}
	host := strings.TrimSpace(requestHost)
	if host != "" && !IsLoopbackHost(host) {
		if cand := NormalizeOrigin(proto + "://" + host); cand != "" {
			return ShareOriginResolution{ShareOrigin: &cand, ShareOriginSource: "request", LanOrigins: lanOrigins}
		}
	}
	if len(lanOrigins) > 0 {
		first := lanOrigins[0]
		return ShareOriginResolution{ShareOrigin: &first, ShareOriginSource: "lan", LanOrigins: lanOrigins}
	}
	return ShareOriginResolution{ShareOrigin: nil, ShareOriginSource: "loopback_only", LanOrigins: []string{}}
}

// ClientIPFromRequest extracts the normalized client IP, honoring X-Forwarded-For when trustProxy is set.
func ClientIPFromRequest(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			first := strings.TrimSpace(strings.SplitN(xff, ",", 2)[0])
			if ip := normalizeIP(first); ip != "" {
				return ip
			}
		}
	}
	if ip := normalizeIP(r.RemoteAddr); ip != "" {
		return ip
	}
	return "unknown"
}
