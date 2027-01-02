package httpx

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRankLanAddressesPrefersOutboundPhysicalNIC(t *testing.T) {
	t.Parallel()
	ranked := RankLanAddresses([]LanAddress{
		{Address: "172.17.0.1", Iface: "docker0", Virtual: true},
		{Address: "100.64.0.8", Iface: "utun4", Virtual: true},
		{Address: "192.168.50.12", Iface: "en1", Virtual: false},
		{Address: "10.10.20.30", Iface: "en0", Virtual: false, Outbound: true},
	})
	if len(ranked) != 4 || ranked[0].Address != "10.10.20.30" || !ranked[0].Preferred {
		t.Fatalf("expected outbound physical NIC first, got %+v", ranked)
	}
	if ranked[1].Address != "192.168.50.12" || ranked[1].Preferred {
		t.Fatalf("expected second physical NIC next, got %+v", ranked)
	}
}

func TestIsAllowedRequestOrigin(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name        string
		host        string
		origin      string
		fwdProto    string
		publicURL   string
		secure      bool
		trustProxy  bool
		desktopMode bool
		want        bool
	}{
		{
			name: "desktop loopback allowed with pinned LAN PublicURL",
			host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
			publicURL: "http://192.168.3.53:3000", desktopMode: true, want: true,
		},
		{
			name: "desktop localhost allowed with HTTPS PublicURL",
			host: "localhost:3000", origin: "http://localhost:3000",
			publicURL: "https://notes.team.internal", secure: true, desktopMode: true, want: true,
		},
		{
			name: "desktop pinned PublicURL itself allowed",
			host: "192.168.3.53:3000", origin: "http://192.168.3.53:3000",
			publicURL: "http://192.168.3.53:3000", desktopMode: true, want: true,
		},
		{
			name: "desktop rejects cross-site origin",
			host: "127.0.0.1:3000", origin: "https://evil.example",
			publicURL: "http://192.168.3.53:3000", desktopMode: true, want: false,
		},
		{
			name: "desktop rejects different loopback port",
			host: "127.0.0.1:3000", origin: "http://127.0.0.1:9999",
			publicURL: "http://192.168.3.53:3000", desktopMode: true, want: false,
		},
		{
			name: "desktop rejects wildcard host 0.0.0.0",
			host: "0.0.0.0:3000", origin: "http://0.0.0.0:3000",
			publicURL: "http://192.168.3.53:3000", desktopMode: true, want: false,
		},
		{
			name: "desktop rejects loopback origin on non-loopback host",
			host: "notes.team.internal", origin: "http://127.0.0.1:3000",
			publicURL: "https://notes.team.internal", secure: true, desktopMode: true, want: false,
		},
		{
			name: "non-desktop rejects loopback when PublicURL is set",
			host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
			publicURL: "https://notes.team.internal", secure: true, desktopMode: false, want: false,
		},
		{
			name: "invalid PublicURL always rejected",
			host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000",
			publicURL: "not-a-url", desktopMode: true, want: false,
		},
		{
			name: "forwarded https proxy request does not use desktop loopback bypass",
			host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", fwdProto: "https",
			publicURL: "https://notes.team.internal", secure: true, trustProxy: true, desktopMode: true, want: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://"+tc.host+"/api/records", nil)
			req.Host = tc.host
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			if tc.fwdProto != "" {
				req.Header.Set("X-Forwarded-Proto", tc.fwdProto)
			}
			policy := RequestSecurityPolicy{
				PublicURL:   tc.publicURL,
				Secure:      tc.secure,
				TrustProxy:  tc.trustProxy,
				DesktopMode: tc.desktopMode,
			}
			if got := IsAllowedRequestOrigin(req, policy); got != tc.want {
				t.Fatalf("IsAllowedRequestOrigin = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestIsSecureRequest(t *testing.T) {
	t.Parallel()
	loopbackReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3000/api/session", nil)
	loopbackReq.Host = "127.0.0.1:3000"

	publicReq := httptest.NewRequest(http.MethodGet, "http://notes.team.internal/api/session", nil)
	publicReq.Host = "notes.team.internal"

	fwdReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3000/api/session", nil)
	fwdReq.Host = "127.0.0.1:3000"
	fwdReq.Header.Set("X-Forwarded-Proto", "https")

	if IsSecureRequest(loopbackReq, RequestSecurityPolicy{Secure: true, DesktopMode: true}) {
		t.Fatal("desktop loopback HTTP should not be treated as secure")
	}
	if !IsSecureRequest(publicReq, RequestSecurityPolicy{Secure: true, DesktopMode: true}) {
		t.Fatal("desktop external host with HTTPS PublicURL should stay secure")
	}
	if !IsSecureRequest(fwdReq, RequestSecurityPolicy{Secure: true, TrustProxy: true, DesktopMode: true}) {
		t.Fatal("desktop forwarded HTTPS request should stay secure")
	}
	if !IsSecureRequest(loopbackReq, RequestSecurityPolicy{Secure: true}) {
		t.Fatal("non-desktop HTTPS PublicURL should stay secure")
	}
	if IsSecureRequest(publicReq, RequestSecurityPolicy{DesktopMode: true}) {
		t.Fatal("non-HTTPS config should stay non-secure")
	}
}
