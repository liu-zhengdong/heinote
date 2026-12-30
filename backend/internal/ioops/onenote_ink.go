package ioops

import (
	"encoding/json"
	"fmt"
	"math"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

// OneNote uses half-inches for layout and hundredths of a millimeter for ink.
const oneInkUnit = 96.0 / 2540

func oneRound(v, scale float64) float64 { return math.Floor(v*scale+0.5) / scale }

func oneOffset(v *float64, fallback float64) float64 {
	if v == nil {
		return fallback
	}
	return *v * 48
}

func (ink oneInk) world(fallbackX, fallbackY float64) []core.CanvasInkStroke {
	x, y := oneOffset(ink.X, fallbackX), oneOffset(ink.Y, fallbackY)
	strokes := make([]core.CanvasInkStroke, 0, len(ink.Strokes))
	for _, s := range ink.Strokes {
		if len(s.Points) == 0 {
			continue
		}
		st := core.CanvasInkStroke{ID: newID("stroke"), Width: 2, Color: "#111110", Points: make([][]float64, len(s.Points))}
		if s.Width > 0 {
			st.Width = min(24, max(1, oneRound(s.Width*oneInkUnit, 100)))
		}
		if s.Color != nil {
			c := *s.Color // MS-ONE COLORREF stores RGB least-significant byte first.
			st.Color = fmt.Sprintf("#%02x%02x%02x", byte(c), byte(c>>8), byte(c>>16))
		}
		if s.Transparency != nil && *s.Transparency < 250 {
			alpha := min(0.95, max(0.15, oneRound(float64(*s.Transparency)/255, 1000)))
			if *s.Transparency == 0 {
				alpha = 0.45
			}
			st.Opacity = &alpha
		}
		for i, p := range s.Points {
			s.Points[i] = [2]float64{p[0]*oneInkUnit + x, p[1]*oneInkUnit + y}
			st.Points[i] = s.Points[i][:]
		}
		strokes = append(strokes, st)
	}
	return strokes
}

// Ramer-Douglas-Peucker simplification in world coordinates. The limits
// below are the frontend's canvas block limits, not per-archive limits.
func oneSimplify(pts [][]float64) [][]float64 {
	n := len(pts)
	if n < 3 {
		return pts
	}
	keep := make([]bool, n)
	keep[0], keep[n-1] = true, true
	stack := [][2]int{{0, n - 1}}
	for len(stack) > 0 {
		seg := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		i, j := seg[0], seg[1]
		x, y := pts[i][0], pts[i][1]
		dx, dy := pts[j][0]-x, pts[j][1]-y
		sq := dx*dx + dy*dy
		farthest, best := i, 1.5*1.5
		for k := i + 1; k < j; k++ {
			px, py := pts[k][0]-x, pts[k][1]-y
			if sq > 1e-9 {
				t := min(1, max(0, (px*dx+py*dy)/sq))
				px, py = px-t*dx, py-t*dy
			}
			if d := px*px + py*py; d > best {
				best, farthest = d, k
			}
		}
		if farthest != i {
			keep[farthest] = true
			stack = append(stack, [2]int{i, farthest}, [2]int{farthest, j})
		}
	}
	out := pts[:0]
	for i, p := range pts {
		if keep[i] {
			out = append(out, p)
		}
	}
	if len(out) > 500 {
		for i := 0; i < 500; i++ {
			out[i] = out[i*(len(out)-1)/499]
		}
		out = out[:500]
	}
	return out
}

func oneInkFrame(strokes []core.CanvasInkStroke) core.CanvasFrame {
	x, y := math.Inf(1), math.Inf(1)
	r, b, pad := math.Inf(-1), math.Inf(-1), 4.0
	for _, s := range strokes {
		pad = max(pad, s.Width)
		for _, p := range s.Points {
			x, y = min(x, p[0]), min(y, p[1])
			r, b = max(r, p[0]), max(b, p[1])
		}
	}
	z := 20.0
	return core.CanvasFrame{X: oneRound(x-pad, 100), Y: oneRound(y-pad, 100), W: oneRound(r-x+2*pad, 100), H: oneRound(b-y+2*pad, 100), Z: &z}
}

// Keep a reusable normalized buffer for the group. Rebuilding all nested
// point slices for every appended stroke would allocate the same points
// up to 64 times on handwriting-heavy pages.
func oneNormalize(ink *core.CanvasInk, strokes []core.CanvasInkStroke, f core.CanvasFrame) {
	for i, s := range strokes {
		if i == len(ink.Strokes) {
			points := make([][]float64, len(s.Points))
			xy := make([][2]float64, len(points))
			for k := range points {
				points[k] = xy[k][:]
			}
			sCopy := s
			sCopy.Points = points
			ink.Strokes = append(ink.Strokes, sCopy)
		}
		pts := ink.Strokes[i].Points
		for k, p := range s.Points {
			pts[k][0] = oneRound(min(1, max(0, (p[0]-f.X)/f.W)), 10000)
			pts[k][1] = oneRound(min(1, max(0, (p[1]-f.Y)/f.H)), 10000)
		}
	}
}

func (a *oneBlocks) pack(strokes []core.CanvasInkStroke) {
	for i := range strokes {
		strokes[i].Points = oneSimplify(strokes[i].Points)
	}
	for len(strokes) > 0 {
		var frame core.CanvasFrame
		ink := &core.CanvasInk{}
		total := 0
		for i := 0; i < min(64, len(strokes)); i++ {
			// The editor reconstructs world points from rounded coordinates
			// whenever a new stroke grows the block.
			for j, st := range ink.Strokes {
				for k, p := range st.Points {
					strokes[j].Points[k][0] = frame.X + p[0]*frame.W
					strokes[j].Points[k][1] = frame.Y + p[1]*frame.H
				}
			}
			group := strokes[:i+1]
			f := oneInkFrame(group)
			oneNormalize(ink, group, f)
			total += len(strokes[i].Points)
			// Two coordinates rounded to four decimals take at most 17 bytes.
			if 18*total+160*len(group) > 64<<10 {
				encoded, _ := json.Marshal(ink)
				if len(encoded) > 64<<10 {
					ink.Strokes = ink.Strokes[:i]
					oneNormalize(ink, strokes[:i], frame)
					break
				}
			}
			frame = f
		}
		blk := a.add("", "canvas_ink", nil)
		blk.Frame, blk.Ink = &frame, ink
		strokes = strokes[len(ink.Strokes):]
	}
}
