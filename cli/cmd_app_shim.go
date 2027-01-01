package main

import (
	_ "embed"
	"regexp"
	"strings"
)

const (
	appCSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'unsafe-inline' data: blob:; font-src 'unsafe-inline' data:"

	appSourceBudgetBytes = 2 * 1024 * 1024
)

// appProductionShim is embedded from cli/assets/app-shim.txt, synced from
// src/core/artifact.ts APP_SHIM by `node scripts/gen-agent-onboarding.mjs`
// (and enforced byte-identical by tests/security-hardening.test.ts and cli/cmd_app_test.go).
//
//go:embed assets/app-shim.txt
var appProductionShim string

// appDebugProbe runs inside the sandboxed iframe ONLY during local app-check / app-dev.
// It uses postMessage exclusively so the strict default-src 'none' CSP stays untouched.
const appDebugProbe = `(() => {
  const send = (kind, payload) => {
    try {
      window.parent.postMessage({ t: "debug", kind, payload }, "*");
    } catch {}
  };
  const fmt = (val) => {
    if (val instanceof Error) return val.stack || val.message || String(val);
    if (typeof val === "string") return val;
    try { return JSON.stringify(val); } catch { return String(val); }
  };
  window.addEventListener("error", (event) => {
    send("error", {
      message: event.message || (event.error ? fmt(event.error) : "Script error"),
      line: event.lineno || 0,
      col: event.colno || 0,
      stack: event.error && event.error.stack ? String(event.error.stack) : "",
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const r = event.reason;
    send("unhandledrejection", {
      message: r instanceof Error ? (r.message || String(r)) : fmt(r),
      code: r && typeof r === "object" && r.code ? String(r.code) : "",
      stack: r instanceof Error && r.stack ? String(r.stack) : "",
    });
  });
  document.addEventListener("securitypolicyviolation", (event) => {
    send("csp", {
      directive: event.violatedDirective || event.effectiveDirective || "",
      blockedURI: event.blockedURI || "",
      line: event.lineNumber || 0,
      col: event.columnNumber || 0,
      sample: event.sample || "",
    });
  });
  for (const level of ["error", "warn"]) {
    const orig = console[level];
    console[level] = function (...args) {
      send(level === "error" ? "console_error" : "console_warn", {
        message: args.map(fmt).join(" "),
      });
      if (typeof orig === "function") return orig.apply(this, args);
    };
  }
  let readyFired = false;
  window.addEventListener("notes:ready", () => {
    readyFired = true;
    send("ready", { databases: (window.notes && window.notes.databases || []).length });
  });
  function emitSnapshot() {
    try {
      const root = document.documentElement;
      const body = document.body;
      const rawText = (body ? body.innerText : "") || "";
      const text = rawText.replace(/\s+/g, " ").trim();
      let elementCount = 0;
      if (body) {
        const all = body.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "TEMPLATE") continue;
          const st = getComputedStyle(el);
          if (st.display !== "none" && st.visibility !== "hidden") elementCount++;
        }
      }
      const rootStyle = root ? getComputedStyle(root) : null;
      const bodyStyle = body ? getComputedStyle(body) : null;
      const bg = bodyStyle && bodyStyle.backgroundColor && bodyStyle.backgroundColor !== "rgba(0, 0, 0, 0)"
        ? bodyStyle.backgroundColor
        : (rootStyle ? rootStyle.backgroundColor : "");
      const fg = bodyStyle ? bodyStyle.color : (rootStyle ? rootStyle.color : "");
      const sw = root ? root.scrollWidth : 0;
      const cw = root ? root.clientWidth : 0;
      const sh = root ? root.scrollHeight : 0;
      const ch = root ? root.clientHeight : 0;
      send("snapshot", {
        ready: readyFired,
        textLength: text.length,
        textPreview: text.length > 240 ? text.slice(0, 240) + "…" : text,
        elementCount,
        scrollWidth: sw,
        clientWidth: cw,
        scrollHeight: sh,
        clientHeight: ch,
        overflowX: cw > 0 && sw > cw + 2,
        themeAttr: root ? (root.getAttribute("data-theme") || "") : "",
        backgroundColor: bg,
        color: fg,
      });
    } catch (err) {
      send("error", { message: "snapshot failed: " + fmt(err) });
    }
  }
  window.addEventListener("load", () => {
    setTimeout(emitSnapshot, 80);
    setTimeout(emitSnapshot, 350);
  });
  window.addEventListener("message", (event) => {
    if (event.data && event.data.t === "request_snapshot") emitSnapshot();
  });
})();`

func singleLineScript(js string) string {
	lines := strings.Split(js, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "//") {
			continue
		}
		out = append(out, trimmed)
	}
	return strings.Join(out, " ")
}

// findSafeHTMLTag mirrors src/core/artifact.ts findSafeHtmlTag so CSP/shim injection
// matches production byte-for-byte.
func findSafeHTMLTag(source, tagName string) (start, end int, ok bool) {
	re := regexp.MustCompile(`(?is)<!--.*?(?:-->|$)|<\s*(script|style)(?:\s[^>]*)?>.*?(?:</\s*(?:script|style)\s*>|$)|<\s*` + tagName + `(?:\s[^>]*)?>`)
	locs := re.FindAllStringSubmatchIndex(source, -1)
	for _, loc := range locs {
		seg := source[loc[0]:loc[1]]
		if strings.HasPrefix(seg, "<!--") {
			continue
		}
		if loc[2] != -1 { // script or style group matched
			continue
		}
		return loc[0], loc[1], true
	}
	return 0, 0, false
}

var (
	reHasDataThemeOnTag = regexp.MustCompile(`(?i)data-theme\s*=`)
	reHTMLOpenPrefix    = regexp.MustCompile(`(?i)<\s*html`)
)

func buildAppDocument(source, theme string, includeDebugProbe bool) string {
	meta := `<meta http-equiv="Content-Security-Policy" content="` + strings.ReplaceAll(appCSP, `"`, `&quot;`) + `">`
	scheme := ""
	themeAttr := ""
	if theme == "light" || theme == "dark" {
		scheme = `<meta name="color-scheme" content="` + theme + `">`
		themeAttr = ` data-theme="` + theme + `"`
	}
	shim := `<script>` + singleLineScript(appProductionShim) + `</script>`
	if includeDebugProbe {
		shim += `<script>` + singleLineScript(appDebugProbe) + `</script>`
	}

	themed := source
	if s, e, ok := findSafeHTMLTag(source, "html"); ok && themeAttr != "" && !reHasDataThemeOnTag.MatchString(source[s:e]) {
		tag := source[s:e]
		replaced := reHTMLOpenPrefix.ReplaceAllString(tag, `<html`+themeAttr)
		themed = source[:s] + replaced + source[e:]
	}
	if _, e, ok := findSafeHTMLTag(themed, "head"); ok {
		return themed[:e] + meta + scheme + shim + themed[e:]
	}
	if _, e, ok := findSafeHTMLTag(themed, "html"); ok {
		return themed[:e] + `<head>` + meta + scheme + shim + `</head>` + themed[e:]
	}
	return meta + scheme + shim + themed
}
