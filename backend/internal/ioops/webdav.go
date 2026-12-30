package ioops

import (
	"context"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type davConfig struct {
	URL      string `json:"url"`
	User     string `json:"user"`
	Password string `json:"password"`
}

func (cfg davConfig) endpoint() (*url.URL, error) {
	u, err := url.Parse(cfg.URL)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return nil, httpx.Fail(400, "WebDAV 地址格式无效。")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, httpx.Fail(400, "WebDAV 地址必须是 http(s) 地址。")
	}
	u.RawQuery, u.Fragment, u.ForceQuery = "", "", false
	return u, nil
}

type webDAV struct {
	config       davConfig
	origin, base string
	client       http.Client
}

func (s *Service) newDAV(cfg davConfig) (*webDAV, error) {
	u, err := cfg.endpoint()
	if err != nil {
		return nil, err
	}
	origin := u.Scheme + "://" + u.Host
	var base strings.Builder
	base.WriteString(origin)
	for segment := range strings.SplitSeq(u.EscapedPath(), "/") {
		if segment != "" {
			base.WriteByte('/')
			base.WriteString(segment)
		}
	}
	d := &webDAV{config: cfg, origin: origin, base: base.String()}
	if s.HTTPClient != nil {
		d.client = *s.HTTPClient
	}
	// Do not let net/http rewrite MKCOL or PROPFIND to GET on redirects.
	d.client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return d, nil
}

// Only replay bodyless requests, and only on the configured origin.
func (d *webDAV) call(ctx context.Context, method, endpoint, contentType string, body io.Reader, size int64, accepted ...int) ([]byte, error) {
	timeout := 30 * time.Second
	if method == "PUT" {
		timeout = 30 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	for redirect := 0; ; redirect++ {
		req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
		if err != nil {
			return nil, err
		}
		req.SetBasicAuth(d.config.User, d.config.Password)
		if method == "PROPFIND" {
			req.Header.Set("Depth", "1")
		}
		if body != nil {
			req.Header.Set("Content-Type", contentType)
			req.ContentLength = size
		}
		res, err := d.client.Do(req)
		if err != nil {
			return nil, httpx.Fail(502, fmt.Sprintf("WebDAV %s 连接失败: %v", method, err), "network")
		}
		status := res.StatusCode
		if method == "PROPFIND" && status >= 200 && status < 300 {
			const limit = 10 << 20
			raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
			res.Body.Close()
			if err != nil || len(raw) > limit {
				return nil, httpx.Fail(502, "WebDAV 文件列表过大或读取失败。", "network")
			}
			return raw, nil
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		res.Body.Close()
		if slices.Contains(accepted, status) {
			return nil, nil
		}
		if status == 401 || status == 403 {
			return nil, httpx.Fail(502, fmt.Sprintf("WebDAV %s 认证失败 (%d)。", method, status), "auth")
		}
		if status >= 300 && status < 400 {
			target, err := res.Location()
			if body == nil && redirect < 5 && err == nil && target.User == nil && strings.EqualFold(target.Scheme+"://"+target.Host, d.origin) {
				endpoint = target.String()
				continue
			}
			return nil, httpx.Fail(502, fmt.Sprintf("WebDAV %s 被重定向 (%d)，请检查目标地址。", method, status), "network")
		}
		return nil, httpx.Fail(502, fmt.Sprintf("WebDAV %s 返回 %d。", method, status), "network")
	}
}

func (d *webDAV) ensure(ctx context.Context) error {
	var prefix strings.Builder
	prefix.WriteString(d.origin)
	for part := range strings.SplitSeq(strings.TrimPrefix(d.base, d.origin), "/") {
		if part == "" {
			continue
		}
		prefix.WriteByte('/')
		prefix.WriteString(part)
		if _, err := d.call(ctx, "MKCOL", prefix.String()+"/", "", nil, 0, 200, 201, 204, 405); err != nil {
			return err
		}
	}
	return nil
}
func (d *webDAV) put(ctx context.Context, name, contentType string, body io.Reader, size int64) error {
	_, err := d.call(ctx, "PUT", d.base+"/"+url.PathEscape(name), contentType, body, size, 200, 201, 204)
	return err
}
func (d *webDAV) remove(ctx context.Context, name string) error {
	_, err := d.call(ctx, "DELETE", d.base+"/"+url.PathEscape(name), "", nil, 0, 200, 202, 204, 404)
	return err
}

type davEntry struct {
	size     int64
	modified time.Time
}

// Go's XML decoder matches local names even when servers use different DAV prefixes.
func (d *webDAV) list(ctx context.Context) (map[string]davEntry, error) {
	raw, err := d.call(ctx, "PROPFIND", d.base+"/", "", nil, 0, 404)
	if err != nil {
		return nil, err
	}
	var directory struct {
		Entries []struct {
			Href  string `xml:"href"`
			Props []struct {
				Length     string    `xml:"getcontentlength"`
				Modified   string    `xml:"getlastmodified"`
				Collection *struct{} `xml:"resourcetype>collection"`
			} `xml:"propstat>prop"`
		} `xml:"response"`
	}
	if len(raw) > 0 && xml.Unmarshal(raw, &directory) != nil {
		return nil, httpx.Fail(502, "WebDAV 文件列表格式无效。", "network")
	}
	base, _ := url.Parse(d.base + "/")
	out := make(map[string]davEntry, len(directory.Entries))
	for _, item := range directory.Entries {
		u, err := base.Parse(strings.TrimSpace(item.Href))
		if err != nil {
			continue
		}
		name, ok := strings.CutPrefix(u.Path, base.Path)
		if !ok || name == "" || strings.Contains(name, "/") {
			continue
		}
		entry := davEntry{size: -1}
		collection := false
		for _, prop := range item.Props {
			if prop.Collection != nil {
				collection = true
				break
			}
			if n, err := strconv.ParseInt(strings.TrimSpace(prop.Length), 10, 64); err == nil {
				entry.size = n
			}
			if dt, err := http.ParseTime(strings.TrimSpace(prop.Modified)); err == nil {
				entry.modified = dt
			}
		}
		if !collection {
			out[name] = entry
		}
	}
	return out, nil
}
