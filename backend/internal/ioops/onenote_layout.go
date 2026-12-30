package ioops

import (
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

type oneNode struct {
	*oneContent
	rect  core.CanvasFrame
	index int
}

func (c *oneContent) layout(fallbackY float64) (f core.CanvasFrame, visible, ink bool) {
	z := 10.0
	if c.Kind == "image" && c.Background {
		z = 0
	}
	f.X, f.Y, f.Z = oneOffset(c.X, 48), oneOffset(c.Y, fallbackY), &z
	switch c.Kind {
	case "image", "embedded_file":
		f.W, f.H = 280, 72
		if c.Kind == "image" {
			f.W, f.H = 320, 240
		}
		if c.Width != 0 {
			f.W = min(960, max(120, c.Width*48))
		}
		if c.Height != 0 {
			f.H = min(720, max(64, c.Height*48))
		}
		visible = true
	case "outline":
		f.W = min(760, max(260, oneOffset(c.MaxWidth, oneOffset(c.ReservedWidth, 336))))
		maxChars := max(22, int(math.Floor((f.W-44)/8.5)))
		h := 40.0
		walkOneItems(c.Items, func(x *oneContent) {
			switch x.Kind {
			case "rich_text":
				for _, inner := range x.Inks {
					if len(inner.Strokes) > 0 {
						ink, visible = true, true
					}
				}
				text := strings.TrimSpace(oneClean(x.Text, false))
				if text == "" {
					return
				}
				for line := range strings.SplitSeq(text, "\n") {
					units := 0
					for _, r := range line {
						units += utf16.RuneLen(r)
					}
					h += float64(max(1, (units+maxChars-1)/maxChars) * 24)
				}
				h += 8
			case "table":
				h += float64(max(72, len(x.Cells)*36+18))
			case "image":
				imgH := 220.0
				if x.Height != 0 {
					imgH = min(480, max(120, x.Height*48))
				}
				h += imgH + 14
			case "embedded_file":
				h += 64
			case "ink":
				ink = ink || len(x.Strokes) > 0
				h += 100
			default:
				return
			}
			visible = true
		})
		f.H = min(3200, max(120, math.Round(h)))
	case "ink":
		f.X = 0
		if c.Y != nil && *c.Y == 0 {
			f.Y = fallbackY
		}
		visible, ink = len(c.Strokes) > 0, len(c.Strokes) > 0
	}
	return
}

// Compare positioned media with outlines and outlines with each other. Two
// text columns or overlapping independent objects require a freeform canvas.
func oneCanvasNeeded(nodes []oneNode) bool {
	for i, a := range nodes {
		if a.Kind != "outline" {
			continue
		}
		for j, b := range nodes {
			if b.Kind == "ink" || b.Kind == "outline" && j <= i || b.Kind != "outline" && b.X == nil && b.Y == nil {
				continue
			}
			dx := math.Abs(a.rect.X - b.rect.X)
			overlap := a.rect.Y < b.rect.Y+b.rect.H && b.rect.Y < a.rect.Y+a.rect.H
			if dx >= 96 || overlap && (b.Kind != "outline" || dx >= 24) {
				return true
			}
		}
	}
	return false
}

func (a *oneBlocks) convert(p *onePage, mode string, warnings *[]string) bool {
	y := 48.0
	var nodes []oneNode
	hasInk := false
	for i := range p.Contents {
		c := &p.Contents[i]
		f, visible, ink := c.layout(y)
		if !visible {
			continue
		}
		hasInk = hasInk || ink
		if c.Kind != "ink" {
			y = max(y, f.Y+f.H+24)
		}
		nodes = append(nodes, oneNode{c, f, i})
	}
	if mode == "canvas" || mode != "document" && (hasInk || oneCanvasNeeded(nodes)) {
		a.canvas(nodes)
		return true
	}
	for i := range nodes {
		n := &nodes[i]
		if n.Y == nil || n.Kind == "ink" && *n.Y == 0 {
			n.rect.Y = float64(n.index * 48)
		}
	}
	slices.SortStableFunc(nodes, func(a, b oneNode) int {
		return cmp.Or(cmp.Compare(math.Floor(a.rect.Y/48), math.Floor(b.rect.Y/48)), cmp.Compare(a.rect.X, b.rect.X), cmp.Compare(a.rect.Y, b.rect.Y))
	})
	skipped := 0
	for _, n := range nodes {
		switch n.Kind {
		case "outline":
			a.outline("", n.Items)
		case "ink":
			skipped += len(n.Strokes)
		default:
			a.media("", n.oneContent, nil)
		}
	}
	for _, ink := range a.inks {
		skipped += len(ink.Strokes)
	}
	if skipped > 0 {
		for _, s := range p.Lines {
			a.add("", "quote", core.InlineFromText("手写识别："+s, nil))
		}
		*warnings = append(*warnings, fmt.Sprintf("页面「%s」包含 %d 笔手写墨迹，按文档模式导入已跳过矢量笔画（可使用自动或画布模式保留）。", p.Title, skipped))
	}
	return false
}

func (a *oneBlocks) canvas(nodes []oneNode) {
	var strokes []core.CanvasInkStroke
	x, y := math.Inf(1), math.Inf(1)
	for _, n := range nodes {
		if n.Kind == "ink" {
			strokes = append(strokes, n.world(0, 0)...)
			continue
		}
		x, y = min(x, n.rect.X), min(y, n.rect.Y)
	}
	for _, s := range strokes {
		for _, p := range s.Points {
			x, y = min(x, p[0]), min(y, p[1])
		}
	}
	for _, s := range strokes {
		for _, p := range s.Points {
			p[0] += 48 - x
			p[1] += 48 - y
		}
	}
	for _, n := range nodes {
		if n.Kind == "ink" {
			continue
		}
		frame := n.rect
		frame.X, frame.Y = oneRound(frame.X+(48-x), 100), oneRound(frame.Y+(48-y), 100)
		frame.W, frame.H = oneRound(frame.W, 100), oneRound(frame.H, 100)
		if n.Kind == "outline" {
			card := a.add("", "canvas_card", nil)
			card.Frame = &frame
			a.outline(card.ID, n.Items)
			for _, ink := range a.inks {
				strokes = append(strokes, ink.world(frame.X, frame.Y)...)
			}
			a.inks = nil
		} else {
			a.media("", n.oneContent, &frame)
		}
	}
	a.pack(strokes)
}
