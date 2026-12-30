package ioops

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

type fontSource struct{ path, family string }
type fontCandidate struct {
	id       string
	system   []fontSource
	fallback fontSource
}

var typstFonts = []fontCandidate{
	{"cjk", []fontSource{
		{"/System/Library/Fonts/Hiragino Sans GB.ttc", "Hiragino Sans GB"},
		{"/System/Library/Fonts/STHeiti Light.ttc", "Heiti SC"},
		{"/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "Noto Sans CJK SC"},
		{"/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", "Noto Sans CJK SC"},
		{"/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc", "Noto Sans CJK SC"},
		{"/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", "WenQuanYi Zen Hei"},
		{`C:\Windows\Fonts\simhei.ttf`, "SimHei"},
		{`C:\Windows\Fonts\simsun.ttc`, "SimSun"},
	}, fontSource{"NotoSerifCJKsc-Regular.otf", "Noto Serif CJK SC"}},
	{"math", []fontSource{
		{"/System/Library/Fonts/Supplemental/STIXTwoMath.otf", "STIX Two Math"},
		{"/usr/share/fonts/opentype/stix/STIXTwoMath-Regular.otf", "STIX Two Math"},
		{"/usr/share/fonts/truetype/stix/STIXTwoMath-Regular.otf", "STIX Two Math"},
		{`C:\Windows\Fonts\cambria.ttc`, "Cambria Math"},
	}, fontSource{"NewCMMath-Regular.otf", "New Computer Modern Math"}},
	{"mono", []fontSource{
		{"/System/Library/Fonts/Supplemental/Courier New.ttf", "Courier New"},
		{"/System/Library/Fonts/Menlo.ttc", "Menlo"},
		{"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "DejaVu Sans Mono"},
		{"/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf", "Liberation Mono"},
		{`C:\Windows\Fonts\consola.ttf`, "Consolas"},
	}, fontSource{"DejaVuSansMono.ttf", "DejaVu Sans Mono"}},
}

func (c fontCandidate) resolve(dir string) (fontSource, string, int64) {
	for _, f := range c.system {
		if size, ok := typstSize(f.path); ok {
			return f, "system", size
		}
	}
	fallback := fontSource{filepath.Join(dir, c.fallback.path), c.fallback.family}
	if size, ok := typstSize(fallback.path); ok {
		return fallback, "cache", size
	}
	return fallback, "remote", 0
}

var customTypstFont = regexp.MustCompile(`(?i)^[a-z0-9._-]{1,116}\.(ttf|otf|ttc)$`)

func typstFontMime(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".ttc":
		return "font/collection"
	case ".otf":
		return "font/otf"
	default:
		return "font/ttf"
	}
}

func (s *Service) typstCatalog(w http.ResponseWriter, r *http.Request) error {
	dir := filepath.Join(s.typstState.root, "fonts")
	fonts := []row{}
	defaults := row{}
	reserved := map[string]bool{}
	for _, c := range typstFonts {
		reserved[c.fallback.path] = true
		f, source, size := c.resolve(dir)
		defaults[c.id+"Family"] = f.family
		entry := row{"id": c.id, "role": c.id, "family": f.family, "url": "/api/typst/fonts/" + c.id, "source": source}
		if source != "remote" {
			entry["size"] = size
		}
		fonts = append(fonts, entry)
	}
	entries, _ := os.ReadDir(dir)
	for _, item := range entries {
		name := item.Name()
		if reserved[name] || !customTypstFont.MatchString(name) {
			continue
		}
		stat, err := item.Info()
		if err != nil || !stat.Mode().IsRegular() {
			continue
		}
		fonts = append(fonts, row{"id": "custom:" + name, "role": "custom", "family": strings.TrimSuffix(name, filepath.Ext(name)), "source": "cache", "size": stat.Size(), "url": "/api/typst/fonts/custom%3A" + name})
	}
	w.Header().Set("Cache-Control", "no-cache")
	httpx.WriteJSON(w, 200, row{"version": typstVersion, "defaults": defaults, "fonts": fonts})
	return nil
}

func (s *Service) typstFont(w http.ResponseWriter, r *http.Request) error {
	dir := filepath.Join(s.typstState.root, "fonts")
	id := r.PathValue("id")
	if name, ok := strings.CutPrefix(id, "custom:"); ok && customTypstFont.MatchString(name) {
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			return httpx.Fail(404, "自定义字体不存在。", "not_found")
		}
		return serveTypst(w, r, path, typstFontMime(path))
	}
	for _, c := range typstFonts {
		if c.id != id {
			continue
		}
		f, source, _ := c.resolve(dir)
		if source != "remote" {
			return serveTypst(w, r, f.path, typstFontMime(f.path))
		}
		path := "/gh/Myriad-Dreamin/typst@assets-fonts/" + c.fallback.path
		return s.typstCached(w, r, f.path, typstFontMime(f.path), []string{"https://cdn.jsdelivr.net" + path, "https://fastly.jsdelivr.net" + path})
	}
	return httpx.Fail(404, "未找到对应字体。", "not_found")
}
