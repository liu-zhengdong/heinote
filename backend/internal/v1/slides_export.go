package v1

import (
	"archive/zip"
	"bytes"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
)

func escXML(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r < 0x20 && r != '\t' && r != '\n' && r != '\r' {
			continue
		}
		switch r {
		case '&':
			b.WriteString("&amp;")
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '"':
			b.WriteString("&quot;")
		case '\'':
			b.WriteString("&apos;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

type slideThemePalette struct {
	bg, bgHex, card, cardHex, cardStroke, line, ink, inkHex, muted, mutedHex, acc, accHex, accSoft string
	rx                                                                                             int
	isBrief, isDark                                                                                bool
}

func paletteForSlideTheme(theme string) slideThemePalette {
	switch theme {
	case "ink":
		return slideThemePalette{bg: "#171716", bgHex: "171716", card: "#222220", cardHex: "222220", cardStroke: "#353431", line: "#353431", ink: "#f3f2ee", inkHex: "F3F2EE", muted: "#a6a39b", mutedHex: "A6A39B", acc: "#5aa9fa", accHex: "5AA9FA", accSoft: "rgba(90,169,250,0.16)", rx: 14, isDark: true}
	case "sand":
		return slideThemePalette{bg: "#fbf8f1", bgHex: "FBF8F1", card: "#f4eee2", cardHex: "F4EEE2", cardStroke: "#dfd4bf", line: "#dfd4bf", ink: "#26221c", inkHex: "26221C", muted: "#766e62", mutedHex: "766E62", acc: "#b86c22", accHex: "B86C22", accSoft: "rgba(184,108,34,0.14)", rx: 14}
	case "brief":
		return slideThemePalette{bg: "#ffffff", bgHex: "FFFFFF", card: "#f1f2f4", cardHex: "F1F2F4", cardStroke: "none", line: "rgba(24,26,31,0.10)", ink: "#1b1e23", inkHex: "1B1E23", muted: "#4d535e", mutedHex: "4D535E", acc: "#b81d24", accHex: "B81D24", accSoft: "rgba(184,29,36,0.08)", rx: 4, isBrief: true}
	default:
		return slideThemePalette{bg: "#ffffff", bgHex: "FFFFFF", card: "#fafaf8", cardHex: "FAFAF8", cardStroke: "#e6e5e1", line: "#e6e5e1", ink: "#1f1e1b", inkHex: "1F1E1B", muted: "#6f6d66", mutedHex: "6F6D66", acc: "#2383e2", accHex: "2383E2", accSoft: "rgba(35,131,226,0.11)", rx: 14}
	}
}

func resolveEdgeSVGPath(byID map[string]*core.Block, edge *core.CanvasEdge) (fromX, fromY, toX, toY float64, d string, ok bool) {
	fromEl := byID[edge.From]
	toEl := byID[edge.To]
	if fromEl == nil || fromEl.Frame == nil || toEl == nil || toEl.Frame == nil {
		return 0, 0, 0, 0, "", false
	}
	ff, tf := fromEl.Frame, toEl.Frame
	fcx, fcy := ff.X+ff.W/2, ff.Y+ff.H/2
	tcx, tcy := tf.X+tf.W/2, tf.Y+tf.H/2
	anchor := func(f *core.CanvasFrame, side string, pt []float64, ox, oy float64) (x, y, dx, dy float64) {
		if len(pt) >= 2 {
			x = f.X + f.W*math.Min(1, math.Max(0, pt[0]))
			y = f.Y + f.H*math.Min(1, math.Max(0, pt[1]))
			vx, vy := ox-x, oy-y
			mag := math.Hypot(vx, vy)
			if mag == 0 {
				mag = 1
			}
			return x, y, vx / mag, vy / mag
		}
		cx, cy := f.X+f.W/2, f.Y+f.H/2
		if side == "" || side == "auto" {
			if math.Abs(ox-cx) >= math.Abs(oy-cy) {
				if ox >= cx {
					side = "right"
				} else {
					side = "left"
				}
			} else if oy >= cy {
				side = "bottom"
			} else {
				side = "top"
			}
		}
		switch side {
		case "left":
			return f.X, cy, -1, 0
		case "right":
			return f.X + f.W, cy, 1, 0
		case "top":
			return cx, f.Y, 0, -1
		default:
			return cx, f.Y + f.H, 0, 1
		}
	}
	sx, sy, sdx, sdy := anchor(ff, edge.FromSide, edge.FromPoint, tcx, tcy)
	ex, ey, edx, edy := anchor(tf, edge.ToSide, edge.ToPoint, fcx, fcy)
	dist := math.Max(48, math.Min(260, math.Hypot(ex-sx, ey-sy)*0.42))
	c1x, c1y := sx+sdx*dist, sy+sdy*dist
	c2x, c2y := ex+edx*dist, ey+edy*dist
	d = fmt.Sprintf("M %d %d C %d %d, %d %d, %d %d",
		int(math.Round(sx)), int(math.Round(sy)), int(math.Round(c1x)), int(math.Round(c1y)),
		int(math.Round(c2x)), int(math.Round(c2y)), int(math.Round(ex)), int(math.Round(ey)))
	return sx, sy, ex, ey, d, true
}

func renderSlideSVG(page *core.NotePage, slideRef string, resolveDataURI func(*core.StoredFile) string) string {
	slides := orderedSlides(page.BlockTree)
	idx := -1
	if n, err := strconv.Atoi(slideRef); err == nil && n >= 1 && n <= len(slides) {
		idx = n - 1
	} else {
		for i, s := range slides {
			if s.ID == slideRef {
				idx = i
				break
			}
		}
	}
	if idx < 0 || idx >= len(slides) {
		return ""
	}
	slide := slides[idx]
	pal := paletteForSlideTheme(effectiveSlideTheme(page.Slides, slide.Slide))
	var parts []string
	parts = append(parts, fmt.Sprintf(`<rect width="1600" height="900" fill="%s"/>`, pal.bg))

	for _, el := range slideVisualElements(page.BlockTree, slide.ID) {
		f := el.Frame
		if f == nil {
			continue
		}
		switch el.Kind {
		case "canvas_card":
			if strings.HasSuffix(el.Color, "_background") {
				fill := pal.card
				if el.Color == "blue_background" {
					fill = pal.accSoft
				}
				stroke := ""
				if pal.cardStroke != "none" {
					stroke = fmt.Sprintf(` stroke="%s" stroke-width="2"`, pal.cardStroke)
				}
				parts = append(parts, fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="%.0f" height="%.0f" rx="%d" fill="%s"%s/>`, f.X, f.Y, f.W, f.H, pal.rx, fill, stroke))
			}
			y := f.Y + 34
			for _, line := range elementTextLines(page.BlockTree, el) {
				if y > f.Y+f.H-4 {
					break
				}
				r := []rune(line)
				if len(r) > 64 {
					line = string(r[:63]) + "…"
				}
				parts = append(parts, fmt.Sprintf(`<text x="%.0f" y="%.0f" font-size="22" fill="%s" font-family="Noto Sans SC, sans-serif">%s</text>`, f.X+22, y, pal.ink, escXML(line)))
				y += 34
			}
		case "file":
			cap := strings.TrimSpace(core.InlinePlainText(el.Content))
			dataURI := ""
			if el.File != nil && resolveDataURI != nil {
				dataURI = resolveDataURI(el.File)
			}
			if dataURI != "" {
				parts = append(parts, fmt.Sprintf(`<image href="%s" x="%.0f" y="%.0f" width="%.0f" height="%.0f" preserveAspectRatio="xMidYMid meet"/>`, escXML(dataURI), f.X, f.Y, f.W, f.H))
			} else {
				parts = append(parts, fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="%.0f" height="%.0f" rx="%d" fill="%s"/>`, f.X, f.Y, f.W, f.H, pal.rx, pal.accSoft))
			}
			if cap != "" {
				parts = append(parts, fmt.Sprintf(`<text x="%.0f" y="%.0f" font-size="18" fill="%s" font-family="Noto Sans SC, sans-serif">%s</text>`, f.X+20, f.Y+f.H-16, pal.muted, escXML(cap)))
			}
		case "table":
			parts = append(parts, fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="%.0f" height="%.0f" rx="%d" fill="%s" stroke="%s" stroke-width="2"/>`, f.X, f.Y, f.W, f.H, pal.rx, pal.card, pal.line))
			if cols, rows, ok := extractSlideTableMatrix(el); ok && len(cols) > 0 {
				rh := f.H / float64(max(1, len(rows)+1))
				cw := f.W / float64(len(cols))
				for ci, c := range cols {
					parts = append(parts, fmt.Sprintf(`<text x="%.0f" y="%.0f" font-size="20" font-weight="600" fill="%s">%s</text>`, f.X+float64(ci)*cw+16, f.Y+rh*0.62, pal.muted, escXML(c)))
				}
				for ri, row := range rows {
					ry := f.Y + float64(ri+1)*rh
					parts = append(parts, fmt.Sprintf(`<line x1="%.0f" y1="%.0f" x2="%.0f" y2="%.0f" stroke="%s" stroke-width="1.5"/>`, f.X, ry, f.X+f.W, ry, pal.line))
					for ci, cell := range row {
						parts = append(parts, fmt.Sprintf(`<text x="%.0f" y="%.0f" font-size="19" fill="%s">%s</text>`, f.X+float64(ci)*cw+16, ry+rh*0.62, pal.ink, escXML(cell)))
					}
				}
			}
		case "canvas_shape":
			if el.Shape != nil && el.Shape.Kind == "ellipse" {
				parts = append(parts, fmt.Sprintf(`<ellipse cx="%.0f" cy="%.0f" rx="%.0f" ry="%.0f" fill="%s" stroke="%s" stroke-width="2"/>`, f.X+f.W/2, f.Y+f.H/2, f.W/2, f.H/2, pal.accSoft, pal.acc))
			} else {
				parts = append(parts, fmt.Sprintf(`<rect x="%.0f" y="%.0f" width="%.0f" height="%.0f" rx="%d" fill="%s" stroke="%s" stroke-width="2"/>`, f.X, f.Y, f.W, f.H, pal.rx, pal.accSoft, pal.acc))
			}
			if txt := strings.TrimSpace(core.InlinePlainText(el.Content)); txt != "" {
				parts = append(parts, fmt.Sprintf(`<text x="%.0f" y="%.0f" text-anchor="middle" font-size="22" font-weight="600" fill="%s">%s</text>`, f.X+f.W/2, f.Y+f.H/2+8, pal.ink, escXML(txt)))
			}
		}
	}
	for _, eb := range slideEdges(page.BlockTree, slide.ID) {
		if _, _, tx, ty, d, ok := resolveEdgeSVGPath(page.BlockTree.ByID, eb.Edge); ok {
			parts = append(parts, fmt.Sprintf(`<path d="%s" fill="none" stroke="%s" stroke-width="4" stroke-linecap="round"/>`, d, pal.acc))
			parts = append(parts, fmt.Sprintf(`<circle cx="%.0f" cy="%.0f" r="9" fill="%s"/>`, tx, ty, pal.acc))
		}
	}
	if !pal.isBrief {
		parts = append(parts, fmt.Sprintf(`<text x="1560" y="874" text-anchor="end" font-size="18" fill="%s" opacity="0.7">%d / %d</text>`, pal.muted, idx+1, len(slides)))
	}
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 900" width="1600" height="900">` + strings.Join(parts, "") + `</svg>`
}

const (
	emuPerPx  = 7620.0
	slideCX   = 12192000
	slideCY   = 6858000
	xmlHeader = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
)

func pxToEMU(px float64) int64 { return int64(math.Round(px * emuPerPx)) }

func writePPTXSlide(
	page *core.NotePage, slide *core.Block, num int,
	addFile func(string, []byte) error, loadMedia func(*core.StoredFile) ([]byte, string),
	mediaExts map[string]string, mediaIdx *int,
) (hasNotes bool, err error) {
	pal := paletteForSlideTheme(effectiveSlideTheme(page.Slides, slide.Slide))
	rels := []string{`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`}
	nextRid, shapeID := 2, 2
	var shapes []string

	for _, el := range slideVisualElements(page.BlockTree, slide.ID) {
		f := el.Frame
		if f == nil {
			continue
		}
		switch el.Kind {
		case "canvas_card", "canvas_shape":
			var paras []string
			for _, line := range elementTextLines(page.BlockTree, el) {
				paras = append(paras, fmt.Sprintf(`<a:p><a:r><a:rPr lang="zh-CN" sz="1320" dirty="0"><a:solidFill><a:srgbClr val="%s"/></a:solidFill></a:rPr><a:t>%s</a:t></a:r></a:p>`, pal.inkHex, escXML(line)))
			}
			if len(paras) == 0 {
				paras = append(paras, `<a:p><a:endParaRPr lang="zh-CN" sz="1320"/></a:p>`)
			}
			geom := "rect"
			if el.Kind == "canvas_shape" && el.Shape != nil && el.Shape.Kind == "ellipse" {
				geom = "ellipse"
			}
			fill := `<a:noFill/>`
			if el.Kind == "canvas_shape" || strings.HasSuffix(el.Color, "_background") {
				fill = fmt.Sprintf(`<a:solidFill><a:srgbClr val="%s"/></a:solidFill>`, pal.cardHex)
			}
			shapes = append(shapes, fmt.Sprintf(
				`<p:sp><p:nvSpPr><p:cNvPr id="%d" name="Shape %d"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm><a:prstGeom prst="%s"><a:avLst/></a:prstGeom>%s<a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>%s</p:txBody></p:sp>`,
				shapeID, shapeID, pxToEMU(f.X), pxToEMU(f.Y), pxToEMU(f.W), pxToEMU(f.H), geom, fill, strings.Join(paras, ""),
			))
			shapeID++
		case "table":
			if cols, rows, ok := extractSlideTableMatrix(el); ok && len(cols) > 0 {
				colW, rowH := pxToEMU(f.W)/int64(len(cols)), pxToEMU(f.H)/int64(max(1, len(rows)+1))
				var gridCols, trs strings.Builder
				for range cols {
					fmt.Fprintf(&gridCols, `<a:gridCol w="%d"/>`, colW)
				}
				buildRow := func(vals []string, bold bool) string {
					var cells strings.Builder
					bAttr := "0"
					if bold {
						bAttr = "1"
					}
					for _, v := range vals {
						fmt.Fprintf(&cells, `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1140" b="%s"><a:solidFill><a:srgbClr val="%s"/></a:solidFill></a:rPr><a:t>%s</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`, bAttr, pal.inkHex, escXML(v))
					}
					return fmt.Sprintf(`<a:tr h="%d">%s</a:tr>`, rowH, cells.String())
				}
				trs.WriteString(buildRow(cols, true))
				for _, r := range rows {
					trs.WriteString(buildRow(r, false))
				}
				shapes = append(shapes, fmt.Sprintf(
					`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="%d" name="Table %d"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>%s</a:tblGrid>%s</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`,
					shapeID, shapeID, pxToEMU(f.X), pxToEMU(f.Y), pxToEMU(f.W), pxToEMU(f.H), gridCols.String(), trs.String(),
				))
				shapeID++
			}
		case "file":
			if el.File != nil && loadMedia != nil {
				if data, mime := loadMedia(el.File); len(data) > 0 {
					ext := "png"
					switch strings.ToLower(mime) {
					case "image/jpeg", "image/jpg":
						ext, mime = "jpg", "image/jpeg"
					case "image/webp":
						ext, mime = "webp", "image/webp"
					case "image/gif":
						ext, mime = "gif", "image/gif"
					case "image/svg+xml":
						ext, mime = "svg", "image/svg+xml"
					default:
						ext, mime = "png", "image/png"
					}
					*mediaIdx++
					if err := addFile(fmt.Sprintf("ppt/media/image%d.%s", *mediaIdx, ext), data); err != nil {
						return false, err
					}
					mediaExts[ext] = mime
					rid := fmt.Sprintf("rId%d", nextRid)
					nextRid++
					rels = append(rels, fmt.Sprintf(`<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image%d.%s"/>`, rid, *mediaIdx, ext))
					shapes = append(shapes, fmt.Sprintf(
						`<p:pic><p:nvPicPr><p:cNvPr id="%d" name="%s"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="%s"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="%d" y="%d"/><a:ext cx="%d" cy="%d"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`,
						shapeID, escXML(el.File.Name), rid, pxToEMU(f.X), pxToEMU(f.Y), pxToEMU(f.W), pxToEMU(f.H),
					))
					shapeID++
				}
			}
		}
	}

	if slide.Slide != nil && slide.Slide.Notes != nil && strings.TrimSpace(*slide.Slide.Notes) != "" {
		hasNotes = true
		nrid := fmt.Sprintf("rId%d", nextRid)
		rels = append(rels, fmt.Sprintf(`<Relationship Id="%s" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide%d.xml"/>`, nrid, num))
		noteXML := fmt.Sprintf(`%s<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1200"/><a:t>%s</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`, xmlHeader, escXML(*slide.Slide.Notes))
		if err := addFile(fmt.Sprintf("ppt/notesSlides/notesSlide%d.xml", num), []byte(noteXML)); err != nil {
			return false, err
		}
	}
	slideXML := fmt.Sprintf(`%s<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="%s"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>%s</p:spTree></p:cSld></p:sld>`, xmlHeader, pal.bgHex, strings.Join(shapes, ""))
	if err := addFile(fmt.Sprintf("ppt/slides/slide%d.xml", num), []byte(slideXML)); err != nil {
		return false, err
	}
	relsXML := fmt.Sprintf(`%s<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">%s</Relationships>`, xmlHeader, strings.Join(rels, ""))
	return hasNotes, addFile(fmt.Sprintf("ppt/slides/_rels/slide%d.xml.rels", num), []byte(relsXML))
}

func buildSlidesPPTX(page *core.NotePage, loadMedia func(*core.StoredFile) ([]byte, string)) ([]byte, error) {
	slides := orderedSlides(page.BlockTree)
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	addFile := func(name string, data []byte) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write(data)
		return err
	}
	mediaExts, mediaIdx := map[string]string{}, 0
	var noteSlides []int
	for idx, slide := range slides {
		hasNotes, err := writePPTXSlide(page, slide, idx+1, addFile, loadMedia, mediaExts, &mediaIdx)
		if err != nil {
			return nil, err
		}
		if hasNotes {
			noteSlides = append(noteSlides, idx+1)
		}
	}

	var defs, overrides, presRels, sldIDs strings.Builder
	defs.WriteString(`<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>`)
	for ext, mime := range mediaExts {
		fmt.Fprintf(&defs, `<Default Extension="%s" ContentType="%s"/>`, ext, mime)
	}
	overrides.WriteString(`<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`)
	presRels.WriteString(`<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`)
	for i := 1; i <= len(slides); i++ {
		fmt.Fprintf(&overrides, `<Override PartName="/ppt/slides/slide%d.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`, i)
		fmt.Fprintf(&presRels, `<Relationship Id="rId%d" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide%d.xml"/>`, i+2, i)
		fmt.Fprintf(&sldIDs, `<p:sldId id="%d" r:id="rId%d"/>`, 255+i, i+2)
	}
	for _, n := range noteSlides {
		fmt.Fprintf(&overrides, `<Override PartName="/ppt/notesSlides/notesSlide%d.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`, n)
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	staticFiles := map[string]string{
		"[Content_Types].xml":                          fmt.Sprintf(`%s<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">%s%s</Types>`, xmlHeader, defs.String(), overrides.String()),
		"_rels/.rels":                                  fmt.Sprintf(`%s<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`, xmlHeader),
		"docProps/core.xml":                            fmt.Sprintf(`%s<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>%s</dc:title><dc:creator>HeiNote</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified></cp:coreProperties>`, xmlHeader, escXML(core.PageName(page, nil)), nowISO, nowISO),
		"docProps/app.xml":                             fmt.Sprintf(`%s<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>HeiNote</Application><Slides>%d</Slides><PresentationFormat>Widescreen</PresentationFormat></Properties>`, xmlHeader, len(slides)),
		"ppt/presentation.xml":                         fmt.Sprintf(`%s<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>%s</p:sldIdLst><p:sldSz cx="%d" cy="%d"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`, xmlHeader, sldIDs.String(), slideCX, slideCY),
		"ppt/_rels/presentation.xml.rels":              fmt.Sprintf(`%s<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">%s</Relationships>`, xmlHeader, presRels.String()),
		"ppt/slideMasters/slideMaster1.xml":            xmlHeader + `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
		"ppt/slideMasters/_rels/slideMaster1.xml.rels": xmlHeader + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`,
		"ppt/slideLayouts/slideLayout1.xml":            xmlHeader + `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`,
		"ppt/slideLayouts/_rels/slideLayout1.xml.rels": xmlHeader + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
		"ppt/theme/theme1.xml":                         xmlHeader + `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="HeiNote"><a:themeElements><a:clrScheme name="HeiNote"><a:dk1><a:srgbClr val="1F1E1B"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="4D535E"/></a:dk2><a:lt2><a:srgbClr val="F1F2F4"/></a:lt2><a:accent1><a:srgbClr val="2383E2"/></a:accent1><a:accent2><a:srgbClr val="B81D24"/></a:accent2><a:accent3><a:srgbClr val="2F855A"/></a:accent3><a:accent4><a:srgbClr val="CB912F"/></a:accent4><a:accent5><a:srgbClr val="805AD5"/></a:accent5><a:accent6><a:srgbClr val="6F6D66"/></a:accent6><a:hlink><a:srgbClr val="2383E2"/></a:hlink><a:folHlink><a:srgbClr val="805AD5"/></a:folHlink></a:clrScheme><a:fontScheme name="HeiNote"><a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="HeiNote"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
	}
	for name, content := range staticFiles {
		if err := addFile(name, []byte(content)); err != nil {
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
