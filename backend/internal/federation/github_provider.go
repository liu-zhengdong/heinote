package federation

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/ot"
)

type GitHubConfig struct {
	ClientID     string `json:"clientId"`
	ClientSecret string `json:"clientSecret"`
	PublicURL    string `json:"publicUrl"`
	// Only explicit server configuration can replace the provider for tests.
	Endpoints *GitHubEndpoints `json:"endpoints,omitempty"`
}

type GitHubEndpoints struct {
	Authorize string `json:"authorize"`
	Token     string `json:"token"`
	User      string `json:"user"`
}

func (c *GitHubConfig) endpoints() GitHubEndpoints {
	if c.Endpoints != nil {
		return *c.Endpoints
	}
	return GitHubEndpoints{"https://github.com/login/oauth/authorize", "https://github.com/login/oauth/access_token", "https://api.github.com/user"}
}

func GitHubConfigFromEnvironment() (*GitHubConfig, error) {
	var missing []string
	value := func(key string) string {
		v := strings.TrimSpace(os.Getenv(key))
		if v == "" {
			missing = append(missing, key)
		}
		return v
	}
	c := &GitHubConfig{ClientID: value("GITHUB_CLIENT_ID"), ClientSecret: value("GITHUB_CLIENT_SECRET")}
	if c.ClientID == "" && c.ClientSecret == "" {
		return nil, nil
	}
	raw := value("PUBLIC_URL")
	if len(missing) > 0 {
		return nil, errors.New("GitHub 登录缺少配置：" + strings.Join(missing, "、"))
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" {
		return nil, errors.New("GitHub 登录的 PUBLIC_URL 必须是完整 HTTP 或 HTTPS 源。")
	}
	c.PublicURL = githubOrigin(raw)
	if c.PublicURL == "" || u.EscapedPath() != "" && u.EscapedPath() != "/" || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("GitHub 登录的 PUBLIC_URL 只能包含协议、主机与端口。")
	}
	return c, nil
}

// Compare origins without a referer's path, query or fragment.
func githubOrigin(raw string) string {
	origin, _ := ParseHTTPOrigin(raw, "GitHub")
	return origin
}

type githubProfile struct{ id, login, name string }

var githubClient = &http.Client{
	Timeout:       10 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func githubJSON(ctx context.Context, endpoint string, form url.Values, token string, out any) error {
	method := http.MethodGet
	var body io.Reader
	if form != nil {
		method = http.MethodPost
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil {
		return githubFailure("unavailable", 502)
	}
	if form != nil {
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	} else {
		req.Header.Set("Accept", "application/vnd.github+json")
		req.Header.Set("User-Agent", "HeiNote")
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := githubClient.Do(req)
	if err != nil {
		return githubFailure("unavailable", 502)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return githubFailure("unavailable", 502)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil || len(data) > 1<<20 || json.Unmarshal(data, out) != nil {
		return githubFailure("unavailable", 502)
	}
	return nil
}

func (c *GitHubConfig) profile(ctx context.Context, code string, flow githubFlow) (githubProfile, error) {
	urls := c.endpoints()
	form := url.Values{"client_id": {c.ClientID}, "client_secret": {c.ClientSecret}, "code": {code}, "redirect_uri": {flow.redirect}, "code_verifier": {flow.verifier}}
	var token struct {
		Access string `json:"access_token"`
	}
	if err := githubJSON(ctx, urls.Token, form, "", &token); err != nil || token.Access == "" {
		return githubProfile{}, githubFailure("unavailable", 502)
	}
	var user struct {
		ID    int64   `json:"id"`
		Login string  `json:"login"`
		Name  *string `json:"name"`
	}
	if err := githubJSON(ctx, urls.User, nil, token.Access, &user); err != nil || user.ID <= 0 || user.ID >= 1<<53 || user.Login == "" || ot.UTF16Len(user.Login) > 100 {
		return githubProfile{}, githubFailure("unavailable", 502)
	}
	name := user.Login
	if user.Name != nil && strings.TrimSpace(*user.Name) != "" {
		name = strings.TrimSpace(*user.Name)
		n := 0
		for i, r := range name {
			n += utf16.RuneLen(r)
			if n > 100 {
				name = name[:i]
				break
			}
		}
	}
	return githubProfile{strconv.FormatInt(user.ID, 10), user.Login, name}, nil
}

var githubMessages = map[string]string{
	"cancelled":           "已取消 GitHub 授权。你可以重新登录。",
	"invalid_request":     "GitHub 授权已失效，请重新发起。",
	"unavailable":         "暂时无法连接 GitHub，请重新登录。",
	"registration_closed": "注册已关闭。已有账号请先用密码登录，再绑定 GitHub。",
	"identity_in_use":     "此 GitHub 身份已绑定其他小黑笔记账号。",
	"already_linked":      "当前账号已绑定其他 GitHub 身份，请先解除原关联。",
	"session_changed":     "登录状态已变化，请重新进入目标账号后发起授权。",
	"account_disabled":    "此账号已被管理员停用，请联系站点管理员。",
	"disabled":            "GitHub 登录尚未启用。",
}

func githubFailure(code string, status int) error {
	return httpx.Fail(status, githubMessages[code], code)
}
