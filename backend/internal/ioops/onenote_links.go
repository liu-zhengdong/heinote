package ioops

import (
	"net/url"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

var (
	oneGUID        = regexp.MustCompile(`(?i)page-id=\{?([0-9a-f-]{16,40})\}?`)
	oneSectionName = regexp.MustCompile(`(?i)(?:^|/)([^/#?]+)\.one#`)
)

type oneLinks struct {
	guids, titles, scoped map[string]string
	unresolved            []string
	resolved              int
}

func oneKey(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func (l *oneLinks) register(section string, p onePage, id string) {
	if l.guids == nil {
		l.guids = map[string]string{}
		l.titles = map[string]string{}
		l.scoped = map[string]string{}
	}
	guid := strings.Trim(oneKey(p.ID), "{}")
	if guid != "" && l.guids[guid] == "" {
		l.guids[guid] = id
	}
	if title := oneKey(p.Title); title != "" {
		if l.titles[title] == "" {
			l.titles[title] = id
		}
		key := oneKey(section) + "::" + title
		if l.scoped[key] == "" {
			l.scoped[key] = id
		}
	}
}

func oneLinkKey(raw string) string {
	if s, err := url.PathUnescape(raw); err == nil {
		return oneKey(s)
	}
	return oneKey(raw)
}

func (l *oneLinks) match(href string) string {
	if m := oneGUID.FindStringSubmatch(href); m != nil {
		if id := l.guids[oneKey(m[1])]; id != "" {
			return id
		}
	}
	_, body, _ := strings.Cut(href, ":")
	section := oneSectionName.FindStringSubmatch(body)
	if _, fragment, ok := strings.Cut(body, "#"); ok {
		body = fragment
	}
	title := oneLinkKey(strings.SplitN(body, "&", 2)[0])
	if section != nil {
		if id := l.scoped[oneLinkKey(section[1])+"::"+title]; id != "" {
			return id
		}
	}
	return l.titles[title]
}

func (l *oneLinks) rewrite(content core.InlineContent) core.InlineContent {
	changed := false
	for i, r := range content {
		if r.Marks == nil || !strings.HasPrefix(r.Marks.Link, oneLinkPrefix) {
			continue
		}
		changed = true
		href := strings.TrimPrefix(r.Marks.Link, oneLinkPrefix)
		if id := l.match(href); id != "" {
			content[i] = core.InlineRun{Text: core.MentionChar, Mention: &core.Mention{Kind: "page", PageID: id}}
			l.resolved++
		} else {
			if len(l.unresolved) < 50 {
				l.unresolved = append(l.unresolved, r.Text)
			}
			r.Marks.Link = ""
		}
	}
	if changed {
		return core.NormalizeInlineContent(content)
	}
	return content
}

func (l *oneLinks) resolve(b *core.Block) row {
	b.Content = l.rewrite(b.Content)
	if b.Table != nil {
		for _, r := range b.Table.Rows {
			for col, runs := range r.Cells {
				r.Cells[col] = l.rewrite(runs)
			}
		}
	}
	return core.StoredBlockRecord(*b)
}
