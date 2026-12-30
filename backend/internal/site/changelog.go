package site

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	defaultChangelogLimit = 40
	maxChangelogLimit     = 100
)

// ChangelogItem mirrors server/changelog-content.ts ChangelogItem.
type ChangelogItem struct {
	Category string `json:"category"` // "feature" | "improvement" | "fix"
	Text     string `json:"text"`
}

// ChangelogRelease mirrors server/changelog-content.ts ChangelogRelease.
type ChangelogRelease struct {
	Version string          `json:"version"`
	Date    string          `json:"date"`
	Items   []ChangelogItem `json:"items"`
}

// ChangelogResponse mirrors server/changelog.ts ChangelogResponse.
type ChangelogResponse struct {
	CurrentVersion    string             `json:"currentVersion"`
	FromVersion       *string            `json:"fromVersion"`
	ToVersion         string             `json:"toVersion"`
	TotalReleases     int                `json:"totalReleases"`
	DisplayedReleases int                `json:"displayedReleases"`
	RangeStart        *string            `json:"rangeStart"`
	RangeEnd          *string            `json:"rangeEnd"`
	Releases          []ChangelogRelease `json:"releases"`
}

var (
	reSemver             = regexp.MustCompile(`^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$`)
	validChangelogCategs = map[string]bool{"feature": true, "improvement": true, "fix": true}
)

// NormalizeVersion strips leading whitespace and optional leading "v"/"V".
func NormalizeVersion(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) > 0 && (s[0] == 'v' || s[0] == 'V') {
		return s[1:]
	}
	return s
}

type semverParts struct {
	major, minor, patch int
	pre                 string
	ok                  bool
}

func parseSemver(raw string) semverParts {
	m := reSemver.FindStringSubmatch(NormalizeVersion(raw))
	if len(m) != 5 {
		return semverParts{}
	}
	maj, _ := strconv.Atoi(m[1])
	min, _ := strconv.Atoi(m[2])
	pat, _ := strconv.Atoi(m[3])
	return semverParts{major: maj, minor: min, patch: pat, pre: m[4], ok: true}
}

// CompareSemver returns >0 when a > b, <0 when a < b, 0 when equal.
func CompareSemver(a, b string) int {
	pa, pb := parseSemver(a), parseSemver(b)
	if !pa.ok || !pb.ok {
		return strings.Compare(NormalizeVersion(a), NormalizeVersion(b))
	}
	if pa.major != pb.major {
		return pa.major - pb.major
	}
	if pa.minor != pb.minor {
		return pa.minor - pb.minor
	}
	if pa.patch != pb.patch {
		return pa.patch - pb.patch
	}
	if pa.pre == pb.pre {
		return 0
	}
	if pa.pre == "" {
		return 1
	}
	if pb.pre == "" {
		return -1
	}
	return strings.Compare(pa.pre, pb.pre)
}

// SelectChangelogReleases filters releases into (from, to] bounded by limit.
func SelectChangelogReleases(all []ChangelogRelease, currentVersion, fromRaw, toRaw string, limit int) ChangelogResponse {
	cur := NormalizeVersion(currentVersion)
	from := NormalizeVersion(fromRaw)
	to := NormalizeVersion(toRaw)
	if to == "" {
		to = cur
	}
	if limit <= 0 {
		limit = defaultChangelogLimit
	}
	if limit > maxChangelogLimit {
		limit = maxChangelogLimit
	}
	hasValidFrom := from != "" && parseSemver(from).ok
	hasValidTo := to != "" && parseSemver(to).ok

	matched := make([]ChangelogRelease, 0, len(all))
	for _, rel := range all {
		if hasValidTo && CompareSemver(rel.Version, to) > 0 {
			continue
		}
		if hasValidFrom && CompareSemver(rel.Version, from) <= 0 {
			continue
		}
		matched = append(matched, rel)
	}
	sliced := matched
	if len(sliced) > limit {
		sliced = matched[:limit]
	}
	var fromPtr, rangeStart, rangeEnd *string
	if from != "" {
		fromPtr = &from
	}
	if len(sliced) > 0 {
		e := sliced[0].Version
		s := sliced[len(sliced)-1].Version
		rangeEnd = &e
		rangeStart = &s
	}
	return ChangelogResponse{
		CurrentVersion:    cur,
		FromVersion:       fromPtr,
		ToVersion:         to,
		TotalReleases:     len(matched),
		DisplayedReleases: len(sliced),
		RangeStart:        rangeStart,
		RangeEnd:          rangeEnd,
		Releases:          sliced,
	}
}

// MergeChangelogReleases overlays extra releases onto primary by normalized version, sorted newest-first.
func MergeChangelogReleases(primary, extra []ChangelogRelease) []ChangelogRelease {
	if len(extra) == 0 {
		return append([]ChangelogRelease(nil), primary...)
	}
	byVer := make(map[string]ChangelogRelease, len(primary)+len(extra))
	for _, r := range primary {
		byVer[NormalizeVersion(r.Version)] = r
	}
	for _, r := range extra {
		byVer[NormalizeVersion(r.Version)] = r
	}
	out := make([]ChangelogRelease, 0, len(byVer))
	for _, r := range byVer {
		out = append(out, r)
	}
	sort.Slice(out, func(i, j int) bool {
		return CompareSemver(out[i].Version, out[j].Version) > 0
	})
	return out
}

// SanitizeChangelogReleases parses raw JSON (either array or {releases: [...]}) into valid releases.
func SanitizeChangelogReleases(raw []byte) []ChangelogRelease {
	var arr []map[string]any
	if json.Unmarshal(raw, &arr) != nil {
		var wrap struct {
			Releases []map[string]any `json:"releases"`
		}
		if json.Unmarshal(raw, &wrap) != nil {
			return nil
		}
		arr = wrap.Releases
	}
	out := make([]ChangelogRelease, 0, len(arr))
	for _, obj := range arr {
		ver := NormalizeVersion(strOf(obj["version"]))
		rawItems, ok := obj["items"].([]any)
		if ver == "" || !ok {
			continue
		}
		items := make([]ChangelogItem, 0, len(rawItems))
		for _, it := range rawItems {
			im, _ := it.(map[string]any)
			if im == nil {
				continue
			}
			cat := strOf(im["category"])
			txt := strings.TrimSpace(strOf(im["text"]))
			if validChangelogCategs[cat] && txt != "" {
				items = append(items, ChangelogItem{Category: cat, Text: txt})
			}
		}
		out = append(out, ChangelogRelease{
			Version: ver,
			Date:    strings.TrimSpace(strOf(obj["date"])),
			Items:   items,
		})
	}
	return out
}

// LoadChangelogFromFile loads releases from changelog.json when present.
func LoadChangelogFromFile(path string) []ChangelogRelease {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return SanitizeChangelogReleases(b)
}

func (s *Service) baseChangelogReleases() []ChangelogRelease {
	if s.deps.ChangelogReleases != nil {
		return s.deps.ChangelogReleases
	}
	if s.deps.RepoRoot != "" {
		if rels := LoadChangelogFromFile(filepath.Join(s.deps.RepoRoot, "changelog.json")); rels != nil {
			return rels
		}
	}
	if len(embeddedChangelogJSON) > 0 {
		if rels := SanitizeChangelogReleases(embeddedChangelogJSON); rels != nil {
			return rels
		}
	}
	return []ChangelogRelease{}
}

func (s *Service) registerChangelog(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/changelog", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		q := r.URL.Query()
		limit, _ := strconv.Atoi(q.Get("limit"))
		base := s.baseChangelogReleases()
		releases := base
		if s.DesktopUpdate != nil && s.DesktopUpdate.Enabled() {
			if extra := s.DesktopUpdate.GetStagedChangelog(r.Context()); len(extra) > 0 {
				releases = MergeChangelogReleases(base, extra)
			}
		}
		httpx.WriteJSON(w, http.StatusOK, SelectChangelogReleases(releases, s.deps.AppVersion, q.Get("from"), q.Get("to"), limit))
	})
}

func strOf(v any) string {
	s, _ := v.(string)
	return s
}
