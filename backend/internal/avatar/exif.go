package avatar

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/draw"
)

// ReadOrientation returns the EXIF Orientation tag (1..8) from JPEG APP1, PNG eXIf,
// or WebP EXIF metadata, defaulting to 1 when absent or malformed.
func ReadOrientation(format string, raw []byte) int {
	var tiff []byte
	switch format {
	case "jpeg":
		tiff = extractJPEGExifTIFF(raw)
	case "png":
		tiff = extractPNGExifTIFF(raw)
	case "webp":
		tiff = extractWebPExifTIFF(raw)
	}
	if len(tiff) < 8 {
		return 1
	}
	if orient := parseTIFFOrientation(tiff); orient >= 1 && orient <= 8 {
		return orient
	}
	return 1
}

func extractJPEGExifTIFF(raw []byte) []byte {
	if len(raw) < 4 || raw[0] != 0xff || raw[1] != 0xd8 {
		return nil
	}
	pos := 2
	for pos+4 <= len(raw) {
		for pos < len(raw) && raw[pos] == 0xff {
			pos++
		}
		if pos >= len(raw) {
			break
		}
		marker := raw[pos]
		pos++
		if marker == 0xd9 || marker == 0xda { // EOI / SOS
			break
		}
		if marker == 0x01 || (marker >= 0xd0 && marker <= 0xd8) {
			continue
		}
		if pos+2 > len(raw) {
			break
		}
		segLen := int(binary.BigEndian.Uint16(raw[pos : pos+2]))
		if segLen < 2 || pos+segLen > len(raw) {
			break
		}
		payload := raw[pos+2 : pos+segLen]
		if marker == 0xe1 && len(payload) >= 6 && bytes.Equal(payload[:6], []byte("Exif\x00\x00")) {
			return payload[6:]
		}
		pos += segLen
	}
	return nil
}

func extractPNGExifTIFF(raw []byte) []byte {
	if len(raw) < 8 {
		return nil
	}
	pos := 8
	for pos+12 <= len(raw) {
		chunkLen := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		chunkType := string(raw[pos+4 : pos+8])
		dataStart := pos + 8
		dataEnd := dataStart + chunkLen
		if chunkLen < 0 || dataEnd+4 > len(raw) {
			break
		}
		if chunkType == "eXIf" {
			return raw[dataStart:dataEnd]
		}
		if chunkType == "IEND" {
			break
		}
		pos = dataEnd + 4
	}
	return nil
}

func extractWebPExifTIFF(raw []byte) []byte {
	if len(raw) < 12 {
		return nil
	}
	pos := 12
	for pos+8 <= len(raw) {
		fourCC := string(raw[pos : pos+4])
		chunkSize := int(binary.LittleEndian.Uint32(raw[pos+4 : pos+8]))
		dataStart := pos + 8
		dataEnd := dataStart + chunkSize
		if chunkSize < 0 || dataEnd > len(raw) {
			break
		}
		if fourCC == "EXIF" {
			payload := raw[dataStart:dataEnd]
			if len(payload) >= 6 && bytes.Equal(payload[:6], []byte("Exif\x00\x00")) {
				return payload[6:]
			}
			return payload
		}
		pos = dataEnd + (chunkSize & 1)
	}
	return nil
}

func parseTIFFOrientation(tiff []byte) int {
	if len(tiff) < 8 {
		return 1
	}
	var order binary.ByteOrder
	switch {
	case tiff[0] == 'I' && tiff[1] == 'I':
		order = binary.LittleEndian
	case tiff[0] == 'M' && tiff[1] == 'M':
		order = binary.BigEndian
	default:
		return 1
	}
	if order.Uint16(tiff[2:4]) != 0x002a {
		return 1
	}
	ifdOffset := int(order.Uint32(tiff[4:8]))
	if ifdOffset < 8 || ifdOffset+2 > len(tiff) {
		return 1
	}
	count := int(order.Uint16(tiff[ifdOffset : ifdOffset+2]))
	entryPos := ifdOffset + 2
	for i := 0; i < count; i++ {
		if entryPos+12 > len(tiff) {
			break
		}
		tag := order.Uint16(tiff[entryPos : entryPos+2])
		typ := order.Uint16(tiff[entryPos+2 : entryPos+4])
		num := order.Uint32(tiff[entryPos+4 : entryPos+8])
		if tag == 0x0112 && typ == 3 && num >= 1 {
			return int(order.Uint16(tiff[entryPos+8 : entryPos+10]))
		}
		entryPos += 12
	}
	return 1
}

// toNRGBA converts any image.Image into a tight 0-based *image.NRGBA.
func toNRGBA(src image.Image) *image.NRGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	if n, ok := src.(*image.NRGBA); ok && b.Min.X == 0 && b.Min.Y == 0 {
		return n
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst
}

func clampByte(v int) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v)
}

// webpStudioYCbCrToNRGBA converts a VP8 lossy WebP YCbCr/NYCbCrA image decoded by
// golang.org/x/image/webp using RFC 6386 / libwebp BT.601 studio-range matrices
// (Y in [16..235], Cb/Cr in [16..240]) instead of Go stdlib's full-range JFIF formula.
func webpStudioYCbCrToNRGBA(src image.Image) image.Image {
	var ycc *image.YCbCr
	var alpha []uint8
	var aStride int
	switch v := src.(type) {
	case *image.YCbCr:
		ycc = v
	case *image.NYCbCrA:
		ycc = &v.YCbCr
		alpha = v.A
		aStride = v.AStride
	default:
		return src
	}
	b := ycc.Bounds()
	w, h := b.Dx(), b.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		sy := b.Min.Y + y
		di := y * dst.Stride
		for x := 0; x < w; x++ {
			sx := b.Min.X + x
			yi := ycc.YOffset(sx, sy)
			ci := ycc.COffset(sx, sy)
			c := int(ycc.Y[yi]) - 16
			d := int(ycc.Cb[ci]) - 128
			e := int(ycc.Cr[ci]) - 128
			dst.Pix[di+0] = clampByte((298*c + 409*e + 128) >> 8)
			dst.Pix[di+1] = clampByte((298*c - 100*d - 208*e + 128) >> 8)
			dst.Pix[di+2] = clampByte((298*c + 516*d + 128) >> 8)
			if alpha != nil {
				dst.Pix[di+3] = alpha[(sy-b.Min.Y)*aStride+(sx-b.Min.X)]
			} else {
				dst.Pix[di+3] = 255
			}
			di += 4
		}
	}
	return dst
}

// ApplyOrientation transforms src according to EXIF Orientation (1..8) into a 0-based *image.NRGBA.
func ApplyOrientation(src image.Image, orientation int) *image.NRGBA {
	n := toNRGBA(src)
	if orientation <= 1 || orientation > 8 {
		return n
	}
	w, h := n.Bounds().Dx(), n.Bounds().Dy()
	outW, outH := w, h
	if orientation >= 5 {
		outW, outH = h, w
	}
	dst := image.NewNRGBA(image.Rect(0, 0, outW, outH))
	for y := 0; y < h; y++ {
		srcRow := y * n.Stride
		for x := 0; x < w; x++ {
			var dx, dy int
			switch orientation {
			case 2: // flip horizontal
				dx, dy = w-1-x, y
			case 3: // rotate 180
				dx, dy = w-1-x, h-1-y
			case 4: // flip vertical
				dx, dy = x, h-1-y
			case 5: // transpose
				dx, dy = y, x
			case 6: // rotate 90 CW
				dx, dy = h-1-y, x
			case 7: // transverse
				dx, dy = h-1-y, w-1-x
			case 8: // rotate 90 CCW
				dx, dy = y, w-1-x
			}
			si := srcRow + x*4
			di := dy*dst.Stride + dx*4
			copy(dst.Pix[di:di+4], n.Pix[si:si+4])
		}
	}
	return dst
}
