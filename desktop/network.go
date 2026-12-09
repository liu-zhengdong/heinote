package main

import (
	"fmt"
	"net"
	"regexp"
	"sort"
	"strings"
)

type LANAddress struct {
	Address   string
	Interface string
	Virtual   bool
	Outbound  bool
	Preferred bool
}

type ActiveURLs struct {
	LocalURL string
	ShareURL string
	OpenURL  string
}

var virtualIfaceRE = regexp.MustCompile(`(?i)^(lo|lo\d+|docker\d*|br-[0-9a-f]+|veth|virbr\d*|vmnet\d*|vboxnet\d*|utun\d*|tun\d*|tap\d*|wg\d*|zt|tailscale\d*|meta|clash|flannel|cni\d*|podman|awdl\d*|llw\d*|anpi\d*|bridge\d*|ap\d*|vethernet|wsl|hyper-v|loopback|npcap|virtualbox|vmware)`)

func IsVirtualInterface(name string) bool {
	return virtualIfaceRE.MatchString(strings.TrimSpace(name))
}

// DetectOutboundIP asks the OS routing table which local IPv4 address would be
// used for default outbound traffic without actually transmitting any packets.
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

func DetectLANAddresses() []LANAddress {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	outboundIP := DetectOutboundIP()
	var raw []LANAddress
	seen := make(map[string]bool)
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		virtual := IsVirtualInterface(iface.Name)
		for _, a := range addrs {
			var ip net.IP
			switch v := a.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			ip4 := ip.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() || ip4.IsUnspecified() {
				continue
			}
			addrStr := ip4.String()
			if seen[addrStr] {
				continue
			}
			seen[addrStr] = true
			raw = append(raw, LANAddress{
				Address:   addrStr,
				Interface: iface.Name,
				Virtual:   virtual,
				Outbound:  addrStr == outboundIP,
			})
		}
	}
	return RankLANAddresses(raw)
}

func lanScore(a LANAddress) int {
	score := 0
	if !a.Virtual {
		score += 100
	}
	if a.Outbound {
		score += 60
	}
	switch {
	case strings.HasPrefix(a.Address, "192.168."):
		score += 30
	case strings.HasPrefix(a.Address, "10."):
		score += 28
	case isRFC1918172(a.Address):
		score += 24
	case isCGNAT(a.Address):
		score += 10
	default:
		score += 15
	}
	lower := strings.ToLower(strings.TrimSpace(a.Interface))
	switch lower {
	case "en0", "eth0", "wlan0", "wi-fi", "ethernet", "以太网", "wlan":
		score += 8
	}
	return score
}

func isRFC1918172(ip string) bool {
	parts := strings.Split(ip, ".")
	if len(parts) != 4 || parts[0] != "172" {
		return false
	}
	var second int
	if _, err := fmt.Sscanf(parts[1], "%d", &second); err != nil {
		return false
	}
	return second >= 16 && second <= 31
}

func isCGNAT(ip string) bool {
	parts := strings.Split(ip, ".")
	if len(parts) != 4 || parts[0] != "100" {
		return false
	}
	var second int
	if _, err := fmt.Sscanf(parts[1], "%d", &second); err != nil {
		return false
	}
	return second >= 64 && second <= 127
}

func RankLANAddresses(input []LANAddress) []LANAddress {
	out := make([]LANAddress, len(input))
	copy(out, input)
	sort.Slice(out, func(i, j int) bool {
		si, sj := lanScore(out[i]), lanScore(out[j])
		if si != sj {
			return si > sj
		}
		if out[i].Interface != out[j].Interface {
			return out[i].Interface < out[j].Interface
		}
		return out[i].Address < out[j].Address
	})
	for i := range out {
		out[i].Preferred = i == 0
	}
	return out
}

func FormatHTTPOrigin(host string, port int) string {
	if port == 80 {
		return fmt.Sprintf("http://%s", host)
	}
	return fmt.Sprintf("http://%s:%d", host, port)
}

// ResolveActiveURLs computes local, shareable LAN, and default open URLs.
// OpenURL prefers the shareable intranet URL so copying directly from the
// address bar or app UI always produces a reachable intranet link.
func ResolveActiveURLs(cfg Config, actualPort int, addrs []LANAddress) ActiveURLs {
	localURL := FormatHTTPOrigin("127.0.0.1", actualPort)
	shareURL := ""
	if cfg.PublicURL != "" {
		shareURL = strings.TrimRight(cfg.PublicURL, "/")
	} else if cfg.PreferredIP != "" {
		shareURL = FormatHTTPOrigin(cfg.PreferredIP, actualPort)
	} else if len(addrs) > 0 {
		shareURL = FormatHTTPOrigin(addrs[0].Address, actualPort)
	}
	openURL := shareURL
	if openURL == "" {
		openURL = localURL
	}
	return ActiveURLs{
		LocalURL: localURL,
		ShareURL: shareURL,
		OpenURL:  openURL,
	}
}
