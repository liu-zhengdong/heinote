package site

import (
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

// OnboardingDocs holds the three public agent self-onboarding markdown documents.
type OnboardingDocs struct {
	LLMsTxt    string
	SkillMd    string
	AgentAPIMd string
}

const defaultLLMsTxt = `# 小黑笔记 (HeiNote) — Agent 接入导览

本站点是小黑笔记（HeiNote）独立部署实例，面向 AI Agent 提供公开自举文档与 Bearer 令牌 HTTP/MCP 接口。

## 自助文档（免鉴权）
- 站点导览：GET /llms.txt
- Agent Skill：GET /api/v1/skill.md
- HTTP API 契约：GET /api/v1/agent-api.md
- CLI 安装脚本：GET /api/v1/cli/install.sh（macOS/Linux）、GET /api/v1/cli/install.ps1（Windows）

## 申请访问令牌
POST /api/v1/auth/requests {"name":"MyAgent","access":"write"}
引导用户打开返回的 verificationUrl 确认授权后，轮询 GET /api/v1/auth/requests/:id 领取一次性 Bearer 令牌。

## MCP 端点
- MCP JSON-RPC：POST /mcp
- OAuth 2.1 发现：GET /.well-known/oauth-protected-resource/mcp
`

var reQValue = regexp.MustCompile(`^(?:1(?:\.0{0,3})?|0(?:\.\d{0,3})?)$`)

// LoadOnboardingDocs loads onboarding docs from repoRoot when present, falling back to built-in defaults.
func LoadOnboardingDocs(repoRoot string) OnboardingDocs {
	docs := OnboardingDocs{LLMsTxt: defaultLLMsTxt}
	if repoRoot != "" {
		if s := readFileText(filepath.Join(repoRoot, "skills", "heinote", "SKILL.md")); s != "" {
			docs.SkillMd = s
		}
		if s := readFileText(filepath.Join(repoRoot, "docs", "agent-api.md")); s != "" {
			docs.AgentAPIMd = s
		}
		if s := readFileText(filepath.Join(repoRoot, "llms.txt")); s != "" {
			docs.LLMsTxt = s
		}
	}
	if docs.SkillMd == "" {
		docs.SkillMd = "# HeiNote Agent Skill\n\nSee GET /llms.txt and GET /api/v1/agent-api.md for full API usage.\n"
	}
	if docs.AgentAPIMd == "" {
		docs.AgentAPIMd = "# Agent HTTP API\n\nAll content APIs live under `/api/v1/*` with `Authorization: Bearer <token>`.\n"
	}
	return docs
}

type onboardingDoc struct {
	path string
	body string
	etag string
}

type onboardingHandler struct {
	docs []onboardingDoc
	llms onboardingDoc
}

func makeWeakETag(body string) string {
	return `W/"` + httpx.SHA256Hex(body)[:32] + `"`
}

func newOnboardingHandler(override *OnboardingDocs, repoRoot string) *onboardingHandler {
	docs := LoadOnboardingDocs(repoRoot)
	if override != nil {
		if override.LLMsTxt != "" {
			docs.LLMsTxt = override.LLMsTxt
		}
		if override.SkillMd != "" {
			docs.SkillMd = override.SkillMd
		}
		if override.AgentAPIMd != "" {
			docs.AgentAPIMd = override.AgentAPIMd
		}
	}
	llms := onboardingDoc{path: "/llms.txt", body: docs.LLMsTxt, etag: makeWeakETag(docs.LLMsTxt)}
	return &onboardingHandler{
		llms: llms,
		docs: []onboardingDoc{
			llms,
			{path: "/api/v1/skill.md", body: docs.SkillMd, etag: makeWeakETag(docs.SkillMd)},
			{path: "/api/v1/agent-api.md", body: docs.AgentAPIMd, etag: makeWeakETag(docs.AgentAPIMd)},
		},
	}
}

func (h *onboardingHandler) registerDocs(mux *http.ServeMux) {
	for _, d := range h.docs {
		doc := d
		mux.HandleFunc("GET "+doc.path, func(w http.ResponseWriter, r *http.Request) {
			sendOnboardingMarkdown(w, r, doc.body, doc.etag)
		})
	}
}

func sendOnboardingMarkdown(w http.ResponseWriter, r *http.Request, body, tag string) {
	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("ETag", tag)
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Link", `</llms.txt>; rel="describedby"`)
	if r.Header.Get("If-None-Match") == tag {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(body))
}

// PrefersHTML negotiates "/" between browsers (text/html) and AI/CLI clients (text/markdown or */*).
func PrefersHTML(accept string) bool {
	htmlQ, mdQ := -1.0, -1.0
	for _, part := range strings.Split(accept, ",") {
		segs := strings.Split(part, ";")
		mediaType := strings.ToLower(strings.TrimSpace(segs[0]))
		if mediaType != "text/html" && mediaType != "application/xhtml+xml" && mediaType != "text/markdown" {
			continue
		}
		q := 1.0
		valid := true
		for _, param := range segs[1:] {
			kv := strings.SplitN(param, "=", 2)
			if len(kv) != 2 || !strings.EqualFold(strings.TrimSpace(kv[0]), "q") {
				continue
			}
			rawQ := strings.TrimSpace(kv[1])
			if !reQValue.MatchString(rawQ) {
				valid = false
				break
			}
			v, err := strconv.ParseFloat(rawQ, 64)
			if err != nil {
				valid = false
				break
			}
			q = v
		}
		if !valid {
			continue
		}
		if mediaType == "text/markdown" {
			if q > mdQ {
				mdQ = q
			}
		} else if q > htmlQ {
			htmlQ = q
		}
	}
	return htmlQ > 0 && htmlQ > mdQ
}

func (h *onboardingHandler) maybeServeRoot(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Add("Vary", "Accept")
	w.Header().Set("Link", `</llms.txt>; rel="describedby"`)
	if PrefersHTML(r.Header.Get("Accept")) {
		return false
	}
	sendOnboardingMarkdown(w, r, h.llms.body, h.llms.etag)
	return true
}
