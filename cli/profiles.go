package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

const (
	profilesConfigVersion = 1
	maxAuthAvatarBytes    = 64 * 1024
)

type InstanceEntry struct {
	URL   string `json:"url"`
	Token string `json:"token,omitempty"`
}

type AgentProfile struct {
	Name        string            `json:"name"`
	DisplayName string            `json:"displayName,omitempty"`
	Avatar      string            `json:"avatar,omitempty"`
	AvatarFile  string            `json:"avatarFile,omitempty"`
	Access      string            `json:"access,omitempty"`
	ProfileIDs  map[string]string `json:"profileIds,omitempty"`
}

type CredentialEntry struct {
	Token         string `json:"token"`
	WebhookSecret string `json:"webhookSecret,omitempty"`
}

type ProfilesConfig struct {
	Version         int                                   `json:"version"`
	DefaultInstance string                                `json:"defaultInstance,omitempty"`
	DefaultAgent    string                                `json:"defaultAgent,omitempty"`
	Instances       map[string]InstanceEntry              `json:"instances,omitempty"`
	Agents          map[string]AgentProfile               `json:"agents,omitempty"`
	Credentials     map[string]map[string]CredentialEntry `json:"credentials,omitempty"`
}

var validProfileKeyRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

func profilesConfigPath() string {
	return filepath.Join(configDirPath(), "config.json")
}

func newEmptyProfilesConfig() *ProfilesConfig {
	return &ProfilesConfig{
		Version:     profilesConfigVersion,
		Instances:   map[string]InstanceEntry{},
		Agents:      map[string]AgentProfile{},
		Credentials: map[string]map[string]CredentialEntry{},
	}
}

func ensureProfilesMaps(pc *ProfilesConfig) {
	if pc.Version == 0 {
		pc.Version = profilesConfigVersion
	}
	if pc.Instances == nil {
		pc.Instances = map[string]InstanceEntry{}
	}
	if pc.Agents == nil {
		pc.Agents = map[string]AgentProfile{}
	}
	if pc.Credentials == nil {
		pc.Credentials = map[string]map[string]CredentialEntry{}
	}
}

func loadProfilesConfig() (*ProfilesConfig, error) {
	p := profilesConfigPath()
	raw, err := os.ReadFile(p)
	if err != nil {
		if os.IsNotExist(err) {
			return newEmptyProfilesConfig(), nil
		}
		return nil, fmt.Errorf("无法读取 %s: %w", p, err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return newEmptyProfilesConfig(), nil
	}
	var pc ProfilesConfig
	if err := json.Unmarshal(raw, &pc); err != nil {
		return nil, fmt.Errorf("解析 %s 失败: %w", p, err)
	}
	ensureProfilesMaps(&pc)
	return &pc, nil
}

func saveProfilesConfig(pc *ProfilesConfig) error {
	ensureProfilesMaps(pc)
	p := profilesConfigPath()
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("无法创建配置目录: %w", err)
	}
	b, err := marshalJSONNoEscape(pc, true)
	if err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	b = append(b, '\n')
	tmp, err := os.CreateTemp(dir, ".config-*.json")
	if err != nil {
		return fmt.Errorf("无法创建临时配置文件: %w", err)
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("写入配置失败: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return fmt.Errorf("设置配置权限失败: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("关闭临时配置失败: %w", err)
	}
	if err := os.Rename(tmpName, p); err != nil {
		_ = os.Remove(tmpName)
		return fmt.Errorf("保存配置到 %s 失败: %w", p, err)
	}
	_ = os.Chmod(p, 0o600)
	return nil
}

func normalizeOrigin(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return strings.TrimRight(trimmed, "/")
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	if port != "" {
		return fmt.Sprintf("%s://%s:%s", scheme, host, port)
	}
	return fmt.Sprintf("%s://%s", scheme, host)
}

func findInstanceByURL(pc *ProfilesConfig, rawURL string) (string, bool) {
	if pc == nil {
		return "", false
	}
	target := normalizeOrigin(rawURL)
	if target == "" {
		return "", false
	}
	keys := make([]string, 0, len(pc.Instances))
	for k := range pc.Instances {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if normalizeOrigin(pc.Instances[k].URL) == target {
			return k, true
		}
	}
	return "", false
}

func deriveInstanceName(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Host == "" {
		return "default"
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		if p := u.Port(); p != "" && p != "3000" {
			return "local-" + p
		}
		return "local"
	}
	var b strings.Builder
	for _, r := range host {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '.' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	slug := strings.Trim(b.String(), "-._")
	if slug == "" {
		return "instance"
	}
	if len(slug) > 48 {
		slug = slug[:48]
	}
	return slug
}

func validateProfileKey(kind, key string) string {
	key = strings.TrimSpace(key)
	if !validProfileKeyRe.MatchString(key) {
		die(fmt.Sprintf("%s名称 %q 无效（仅支持字母、数字、点、下划线、连字符，1-64 字符）", kind, key), 2)
	}
	return key
}

func sanitizeSlug(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	out := strings.Trim(b.String(), "._")
	if out == "" {
		return "default"
	}
	if len(out) > 48 {
		out = out[:48]
	}
	return out
}

func defaultCursorFilePath(c *Client) string {
	instSlug := sanitizeSlug(c.InstanceName)
	if c.InstanceName == "" {
		sum := sha256.Sum256([]byte(normalizeOrigin(c.URL)))
		instSlug = "url-" + hex.EncodeToString(sum[:])[:12]
	}
	agentSlug := sanitizeSlug(c.AgentName)
	if c.AgentName == "" {
		agentSlug = "default"
	}
	return filepath.Join(configDirPath(), "cursors", fmt.Sprintf("%s__%s.cursor", instSlug, agentSlug))
}

type resolvedTarget struct {
	URL           string
	URLSource     string
	InstanceName  string
	AgentName     string
	AgentSource   string
	Token         string
	TokenSource   string
	ProfileID     string
	ProfileSource string
}

func sharedInstanceToken(pc *ProfilesConfig, instanceName string) (string, string) {
	if pc == nil || instanceName == "" {
		return "", ""
	}
	if tok := strings.TrimSpace(pc.Instances[instanceName].Token); tok != "" {
		return tok, "device"
	}
	creds := pc.Credentials[instanceName]
	if len(creds) == 0 {
		return "", ""
	}
	if pc.DefaultAgent != "" {
		if tok := strings.TrimSpace(creds[pc.DefaultAgent].Token); tok != "" {
			return tok, "instance_shared"
		}
	}
	var found string
	for _, entry := range creds {
		tok := strings.TrimSpace(entry.Token)
		if tok == "" {
			continue
		}
		if found != "" && found != tok {
			return "", ""
		}
		found = tok
	}
	if found != "" {
		return found, "instance_shared"
	}
	return "", ""
}

func resolveTargetURL(
	legacyCfg map[string]string,
	pc *ProfilesConfig,
	flagURL, flagInstance, envURL, envInstance string,
	discoverDesktop func() (string, string, bool),
) (targetURL, urlSource, instanceName string, explicit bool, err error) {
	matchInstance := func(u string) string {
		if matched, ok := findInstanceByURL(pc, u); ok {
			return matched
		}
		return ""
	}
	switch {
	case strings.TrimSpace(flagURL) != "":
		u := normalizeOrigin(flagURL)
		return u, "flag", matchInstance(u), true, nil
	case strings.TrimSpace(flagInstance) != "":
		name := strings.TrimSpace(flagInstance)
		entry, ok := pc.Instances[name]
		if !ok || strings.TrimSpace(entry.URL) == "" {
			return "", "", "", true, fmt.Errorf("未找到名为 %q 的实例配置。运行 `heinote instance list` 查看已保存实例。", name)
		}
		return normalizeOrigin(entry.URL), "instance_flag", name, true, nil
	case envURL != "":
		u := normalizeOrigin(envURL)
		return u, "env", matchInstance(u), true, nil
	case envInstance != "":
		entry, ok := pc.Instances[envInstance]
		if !ok || strings.TrimSpace(entry.URL) == "" {
			return "", "", "", true, fmt.Errorf("环境变量 HEINOTE_INSTANCE=%q 未在配置中找到。运行 `heinote instance list` 查看。", envInstance)
		}
		return normalizeOrigin(entry.URL), "instance_env", envInstance, true, nil
	case pc.DefaultInstance != "" && strings.TrimSpace(pc.Instances[pc.DefaultInstance].URL) != "":
		return normalizeOrigin(pc.Instances[pc.DefaultInstance].URL), "profile", pc.DefaultInstance, false, nil
	case strings.TrimSpace(legacyCfg["HEINOTE_URL"]) != "":
		u := normalizeOrigin(legacyCfg["HEINOTE_URL"])
		return u, "config", matchInstance(u), false, nil
	default:
		if discoverDesktop != nil {
			if u, _, ok := discoverDesktop(); ok {
				nu := normalizeOrigin(u)
				return nu, "desktop_runtime", matchInstance(nu), false, nil
			}
		}
		return defaultURL, "default", matchInstance(defaultURL), false, nil
	}
}

func resolveTargetAgent(pc *ProfilesConfig, instanceName, flagAgent, envAgent string) (agentName, source string, explicit bool) {
	switch {
	case strings.TrimSpace(flagAgent) != "":
		return strings.TrimSpace(flagAgent), "flag", true
	case envAgent != "":
		return envAgent, "env", true
	case pc.DefaultAgent != "":
		return pc.DefaultAgent, "profile", false
	default:
		if instanceName != "" {
			if creds := pc.Credentials[instanceName]; len(creds) == 1 {
				for agentKey := range creds {
					return agentKey, "instance_only", false
				}
			}
		}
		return "default", "default", false
	}
}

func resolveTargetToken(
	legacyCfg map[string]string,
	pc *ProfilesConfig,
	out *resolvedTarget,
	flagToken, envToken string,
	explicitInstanceOrURL, explicitAgent bool,
) {
	// Token resolution: explicit flag/env > dedicated (instance, agent) token > instance device token > shared instance token (when bound profileId exists) > legacy env.
	boundProfileID := ""
	if out.InstanceName != "" && out.AgentName != "" {
		if p, ok := pc.Agents[out.AgentName]; ok && p.ProfileIDs != nil {
			boundProfileID = strings.TrimSpace(p.ProfileIDs[out.InstanceName])
		}
	}

	switch {
	case strings.TrimSpace(flagToken) != "":
		out.Token = strings.TrimSpace(flagToken)
		out.TokenSource = "flag"
	case envToken != "":
		out.Token = envToken
		out.TokenSource = "env"
	case out.InstanceName != "" && pc.Credentials[out.InstanceName] != nil && strings.TrimSpace(pc.Credentials[out.InstanceName][out.AgentName].Token) != "":
		out.Token = strings.TrimSpace(pc.Credentials[out.InstanceName][out.AgentName].Token)
		out.TokenSource = "profile"
	case out.InstanceName != "" && strings.TrimSpace(pc.Instances[out.InstanceName].Token) != "":
		out.Token = strings.TrimSpace(pc.Instances[out.InstanceName].Token)
		out.TokenSource = "device"
	case boundProfileID != "":
		if tok, src := sharedInstanceToken(pc, out.InstanceName); tok != "" {
			out.Token = tok
			out.TokenSource = src
		}
	default:
		legacyToken := strings.TrimSpace(legacyCfg["HEINOTE_TOKEN"])
		legacyURL := normalizeOrigin(legacyCfg["HEINOTE_URL"])
		canUseLegacy := legacyToken != "" && !explicitAgent && (
			!explicitInstanceOrURL ||
				(legacyURL != "" && legacyURL == normalizeOrigin(out.URL)))
		if canUseLegacy {
			out.Token = legacyToken
			out.TokenSource = "config"
		}
	}

	if boundProfileID != "" && out.Token != "" && out.TokenSource != "profile" && out.TokenSource != "flag" {
		out.ProfileID = boundProfileID
		out.ProfileSource = "profile"
	}
}

func resolveClientTarget(
	legacyCfg map[string]string,
	pc *ProfilesConfig,
	flagURL, flagToken, flagInstance, flagAgent string,
	discoverDesktop func() (string, string, bool),
) (resolvedTarget, error) {
	ensureProfilesMaps(pc)
	out := resolvedTarget{}

	envURL := strings.TrimSpace(os.Getenv("HEINOTE_URL"))
	envToken := strings.TrimSpace(os.Getenv("HEINOTE_TOKEN"))
	envInstance := strings.TrimSpace(os.Getenv("HEINOTE_INSTANCE"))
	envAgent := strings.TrimSpace(os.Getenv("HEINOTE_AGENT"))

	targetURL, urlSource, instanceName, explicitInstanceOrURL, err := resolveTargetURL(
		legacyCfg, pc, flagURL, flagInstance, envURL, envInstance, discoverDesktop,
	)
	if err != nil {
		return out, err
	}
	out.URL = targetURL
	out.URLSource = urlSource
	out.InstanceName = instanceName

	agentName, agentSource, explicitAgent := resolveTargetAgent(pc, out.InstanceName, flagAgent, envAgent)
	out.AgentName = agentName
	out.AgentSource = agentSource

	resolveTargetToken(legacyCfg, pc, &out, flagToken, envToken, explicitInstanceOrURL, explicitAgent)
	return out, nil
}

func resolveOrCreateInstanceKey(pc *ProfilesConfig, instanceKey, normURL string) string {
	if instanceKey != "" {
		return instanceKey
	}
	if matched, ok := findInstanceByURL(pc, normURL); ok {
		return matched
	}
	base := deriveInstanceName(normURL)
	candidate := base
	for suffix := 2; ; suffix++ {
		existing, exists := pc.Instances[candidate]
		if !exists || normalizeOrigin(existing.URL) == normURL {
			return candidate
		}
		candidate = fmt.Sprintf("%s-%d", base, suffix)
	}
}

func saveInstanceDeviceToken(instanceKey, instanceURL, token string) (string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", err
	}
	normURL := normalizeOrigin(instanceURL)
	instanceKey = resolveOrCreateInstanceKey(pc, instanceKey, normURL)
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	if strings.TrimSpace(token) != "" {
		entry.Token = strings.TrimSpace(token)
	}
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	if err := saveProfilesConfig(pc); err != nil {
		return "", err
	}
	return instanceKey, nil
}

func mergeAgentProfile(dst *AgentProfile, src *AgentProfile) {
	if src == nil {
		return
	}
	if src.Name != "" {
		dst.Name = src.Name
	}
	if src.DisplayName != "" {
		dst.DisplayName = src.DisplayName
	}
	if src.Avatar != "" {
		dst.Avatar = src.Avatar
	}
	if src.AvatarFile != "" {
		dst.AvatarFile = src.AvatarFile
	}
	if src.Access != "" {
		dst.Access = src.Access
	}
}

func saveAgentProfileBinding(instanceKey, instanceURL, agentKey, profileID string, profile *AgentProfile, setDefault bool) (string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", err
	}
	normURL := normalizeOrigin(instanceURL)
	instanceKey = resolveOrCreateInstanceKey(pc, instanceKey, normURL)
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	prev := pc.Agents[agentKey]
	mergeAgentProfile(&prev, profile)
	if prev.Name == "" {
		prev.Name = agentKey
	}
	if prev.ProfileIDs == nil {
		prev.ProfileIDs = map[string]string{}
	}
	if strings.TrimSpace(profileID) != "" {
		prev.ProfileIDs[instanceKey] = strings.TrimSpace(profileID)
	}
	pc.Agents[agentKey] = prev
	if setDefault || pc.DefaultAgent == "" {
		pc.DefaultAgent = agentKey
	}
	if err := saveProfilesConfig(pc); err != nil {
		return "", err
	}
	return instanceKey, nil
}

func saveProfileCredential(instanceKey, instanceURL, agentKey string, profile *AgentProfile, token, webhookSecret string) (string, string, error) {
	pc, err := loadProfilesConfig()
	if err != nil {
		return "", "", err
	}
	normURL := normalizeOrigin(instanceURL)
	instanceKey = resolveOrCreateInstanceKey(pc, instanceKey, normURL)
	if agentKey == "" {
		if pc.DefaultAgent != "" {
			agentKey = pc.DefaultAgent
		} else {
			agentKey = "default"
		}
	}
	entry := pc.Instances[instanceKey]
	entry.URL = normURL
	pc.Instances[instanceKey] = entry
	if pc.DefaultInstance == "" {
		pc.DefaultInstance = instanceKey
	}
	if profile != nil {
		prev := pc.Agents[agentKey]
		mergeAgentProfile(&prev, profile)
		pc.Agents[agentKey] = prev
	}
	if pc.DefaultAgent == "" {
		pc.DefaultAgent = agentKey
	}
	if pc.Credentials[instanceKey] == nil {
		pc.Credentials[instanceKey] = map[string]CredentialEntry{}
	}
	cred := pc.Credentials[instanceKey][agentKey]
	if token != "" {
		cred.Token = token
	}
	if webhookSecret != "" {
		cred.WebhookSecret = webhookSecret
	}
	pc.Credentials[instanceKey][agentKey] = cred
	if err := saveProfilesConfig(pc); err != nil {
		return "", "", err
	}
	return instanceKey, agentKey, nil
}

func encodeAvatarDataURL(rawPath string) (string, error) {
	p := expandHome(strings.TrimSpace(rawPath))
	bytes, err := os.ReadFile(p)
	if err != nil {
		return "", fmt.Errorf("无法读取头像文件 %s: %w", p, err)
	}
	if len(bytes) == 0 || len(bytes) > maxAuthAvatarBytes {
		return "", fmt.Errorf("头像文件大小必须在 1 字节到 %d KiB 之间（当前 %d 字节）", maxAuthAvatarBytes/1024, len(bytes))
	}
	var contentType string
	switch {
	case len(bytes) >= 8 && bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4e && bytes[3] == 0x47:
		contentType = "image/png"
	case len(bytes) >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff:
		contentType = "image/jpeg"
	case len(bytes) >= 12 && string(bytes[0:4]) == "RIFF" && string(bytes[8:12]) == "WEBP":
		contentType = "image/webp"
	default:
		return "", fmt.Errorf("头像文件必须为 PNG、JPEG 或 WebP 图片")
	}
	return "data:" + contentType + ";base64," + base64.StdEncoding.EncodeToString(bytes), nil
}
