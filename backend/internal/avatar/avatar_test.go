package avatar

import (
	"bytes"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math/rand"
	"strings"
	"testing"

	xwebp "golang.org/x/image/webp"

	"github.com/liu-zhengdong/heinote/backend/internal/db"
	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func makeSolidImage(w, h int, c color.NRGBA) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	return img
}

func encodePNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	return buf.Bytes()
}

func encodeJPEG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 98}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	return buf.Bytes()
}

// buildTIFFOrientation builds a minimal TIFF block with a single IFD0 Orientation tag (0x0112).
func buildTIFFOrientation(orient uint16, littleEndian bool) []byte {
	var order binary.ByteOrder = binary.BigEndian
	hdr := []byte{'M', 'M'}
	if littleEndian {
		order = binary.LittleEndian
		hdr = []byte{'I', 'I'}
	}
	buf := make([]byte, 8+2+12+4)
	copy(buf[0:2], hdr)
	order.PutUint16(buf[2:4], 0x002a)
	order.PutUint32(buf[4:8], 8) // IFD0 offset
	order.PutUint16(buf[8:10], 1)
	order.PutUint16(buf[10:12], 0x0112) // Orientation tag
	order.PutUint16(buf[12:14], 3)      // SHORT
	order.PutUint32(buf[14:18], 1)      // count = 1
	order.PutUint16(buf[18:20], orient)
	return buf
}

func injectJPEGExif(rawJPEG []byte, tiff []byte) []byte {
	payload := append([]byte("Exif\x00\x00"), tiff...)
	seg := make([]byte, 4+len(payload))
	seg[0] = 0xff
	seg[1] = 0xe1
	binary.BigEndian.PutUint16(seg[2:4], uint16(len(payload)+2))
	copy(seg[4:], payload)
	out := make([]byte, 0, len(rawJPEG)+len(seg))
	out = append(out, rawJPEG[:2]...)
	out = append(out, seg...)
	out = append(out, rawJPEG[2:]...)
	return out
}

func makePNGChunk(chunkType string, data []byte) []byte {
	out := make([]byte, 12+len(data))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(data)))
	copy(out[4:8], chunkType)
	copy(out[8:8+len(data)], data)
	crc := crc32.ChecksumIEEE(out[4 : 8+len(data)])
	binary.BigEndian.PutUint32(out[8+len(data):], crc)
	return out
}

func insertPNGChunkBeforeIDAT(rawPNG []byte, chunkType string, data []byte) []byte {
	idx := bytes.Index(rawPNG, []byte("IDAT"))
	if idx < 4 {
		return rawPNG
	}
	cut := idx - 4
	chunk := makePNGChunk(chunkType, data)
	out := make([]byte, 0, len(rawPNG)+len(chunk))
	out = append(out, rawPNG[:cut]...)
	out = append(out, chunk...)
	out = append(out, rawPNG[cut:]...)
	return out
}

func TestEncodeWebPLosslessRoundTrip(t *testing.T) {
	t.Parallel()
	// 1) 1x1 solid (single-symbol simple codes).
	solid := makeSolidImage(1, 1, color.NRGBA{R: 12, G: 34, B: 56, A: 255})

	// 2) 16x16 2-color checkerboard (2-symbol simple codes).
	checker := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			if (x+y)%2 == 0 {
				checker.SetNRGBA(x, y, color.NRGBA{R: 255, G: 0, B: 0, A: 255})
			} else {
				checker.SetNRGBA(x, y, color.NRGBA{R: 0, G: 128, B: 255, A: 255})
			}
		}
	}

	// 3) 64x64 gradient with semi-transparent alpha.
	grad := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			grad.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 4), G: uint8(y * 4), B: uint8((x + y) * 2), A: uint8(100 + x*2)})
		}
	}

	// 4) 128x128 full-entropy random noise (exercises all 256 values per channel & 1-distinct-code-length tree).
	rng := rand.New(rand.NewSource(42))
	noise := image.NewNRGBA(image.Rect(0, 0, 128, 128))
	for i := 0; i < len(noise.Pix); i += 4 {
		noise.Pix[i] = uint8(rng.Intn(256))
		noise.Pix[i+1] = uint8(rng.Intn(256))
		noise.Pix[i+2] = uint8(rng.Intn(256))
		noise.Pix[i+3] = 255
	}

	// 5) Skewed Fibonacci-like symbol frequencies (naive Huffman would exceed depth 15; Package-Merge caps at 15).
	skewed := image.NewNRGBA(image.Rect(0, 0, 512, 128))
	pos := 0
	a, b := 1, 1
	for sym := 0; sym < 24 && pos < 512*128; sym++ {
		for k := 0; k < a && pos < 512*128; k++ {
			off := pos * 4
			skewed.Pix[off] = uint8(sym)
			skewed.Pix[off+1] = uint8(sym)
			skewed.Pix[off+2] = uint8(sym)
			skewed.Pix[off+3] = 255
			pos++
		}
		a, b = b, a+b
	}
	for ; pos < 512*128; pos++ {
		off := pos * 4
		skewed.Pix[off+3] = 255
	}

	cases := []struct {
		name string
		img  *image.NRGBA
	}{
		{"solid-1x1", solid},
		{"checker-16x16", checker},
		{"gradient-alpha-64x64", grad},
		{"noise-128x128", noise},
		{"skewed-fibonacci", skewed},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			encoded, err := EncodeWebPLossless(tc.img)
			if err != nil {
				t.Fatalf("EncodeWebPLossless: %v", err)
			}
			for _, forbidden := range []string{"EXIF", "ICCP", "XMP "} {
				if bytes.Contains(encoded, []byte(forbidden)) {
					t.Errorf("encoded WebP must not contain metadata chunk %q", forbidden)
				}
			}
			decoded, err := xwebp.Decode(bytes.NewReader(encoded))
			if err != nil {
				t.Fatalf("xwebp.Decode failed: %v", err)
			}
			got := toNRGBA(decoded)
			if got.Bounds() != tc.img.Bounds() {
				t.Fatalf("bounds = %v, want %v", got.Bounds(), tc.img.Bounds())
			}
			if !bytes.Equal(got.Pix, tc.img.Pix) {
				t.Fatalf("pixel mismatch after VP8L round-trip")
			}
		})
	}
}

func TestPrepareAssetFormatsCropAndExifOrient(t *testing.T) {
	t.Parallel()
	// 1) Valid JPEG, PNG, WebP -> 512x512 WebP.
	src := makeSolidImage(200, 120, color.NRGBA{R: 30, G: 180, B: 90, A: 255})
	rawWebP, err := EncodeWebPLossless(src)
	if err != nil {
		t.Fatalf("EncodeWebPLossless: %v", err)
	}
	inputs := []struct {
		name string
		raw  []byte
		mime string
	}{
		{"jpeg", encodeJPEG(t, src), "image/jpeg; charset=binary"},
		{"png", encodePNG(t, src), "IMAGE/PNG"},
		{"webp", rawWebP, "image/webp"},
	}
	for _, tc := range inputs {
		asset, err := PrepareAsset(tc.raw, tc.mime)
		if err != nil {
			t.Fatalf("%s PrepareAsset: %v", tc.name, err)
		}
		if asset.Ext != "webp" || asset.ContentType != "image/webp" {
			t.Fatalf("%s metadata = %s / %s", tc.name, asset.Ext, asset.ContentType)
		}
		cfg, err := xwebp.DecodeConfig(bytes.NewReader(asset.Bytes))
		if err != nil || cfg.Width != TargetSize || cfg.Height != TargetSize {
			t.Fatalf("%s decoded size = %dx%d (err=%v)", tc.name, cfg.Width, cfg.Height, err)
		}
	}

	// 2) Center-cover crop: 800x400 with outer blue bands and centered 400x400 red square -> solid red 512x512.
	bands := makeSolidImage(800, 400, color.NRGBA{R: 0, G: 0, B: 255, A: 255})
	for y := 0; y < 400; y++ {
		for x := 200; x < 600; x++ {
			bands.SetNRGBA(x, y, color.NRGBA{R: 255, G: 0, B: 0, A: 255})
		}
	}
	cropped, err := PrepareAsset(encodePNG(t, bands), "image/png")
	if err != nil {
		t.Fatalf("center crop PrepareAsset: %v", err)
	}
	decCropped, err := xwebp.Decode(bytes.NewReader(cropped.Bytes))
	if err != nil {
		t.Fatalf("decode cropped: %v", err)
	}
	cNRGBA := toNRGBA(decCropped)
	for _, pt := range [][2]int{{16, 16}, {256, 256}, {495, 495}} {
		px := cNRGBA.NRGBAAt(pt[0], pt[1])
		if px.R < 240 || px.B > 15 {
			t.Fatalf("center crop pixel (%d,%d) = %+v, want red", pt[0], pt[1], px)
		}
	}

	// 3) EXIF Orientation 6 (90° CW): 120x240 JPEG with red top half + blue bottom half -> blue left, red right.
	portrait := makeSolidImage(120, 240, color.NRGBA{R: 0, G: 0, B: 255, A: 255})
	for y := 0; y < 120; y++ {
		for x := 0; x < 120; x++ {
			portrait.SetNRGBA(x, y, color.NRGBA{R: 255, G: 0, B: 0, A: 255})
		}
	}
	baseJPEG := encodeJPEG(t, portrait)
	for _, le := range []bool{false, true} {
		orientedJPEG := injectJPEGExif(baseJPEG, buildTIFFOrientation(6, le))
		if got := ReadOrientation("jpeg", orientedJPEG); got != 6 {
			t.Fatalf("ReadOrientation(le=%v) = %d, want 6", le, got)
		}
		asset, err := PrepareAsset(orientedJPEG, "image/jpeg")
		if err != nil {
			t.Fatalf("oriented JPEG PrepareAsset(le=%v): %v", le, err)
		}
		if bytes.Contains(asset.Bytes, []byte("EXIF")) || ReadOrientation("webp", asset.Bytes) != 1 {
			t.Fatalf("EXIF metadata must be stripped from output")
		}
		dec, err := xwebp.Decode(bytes.NewReader(asset.Bytes))
		if err != nil {
			t.Fatalf("decode oriented: %v", err)
		}
		out := toNRGBA(dec)
		left := out.NRGBAAt(64, 256)
		right := out.NRGBAAt(448, 256)
		if left.B < 200 || left.R > 40 {
			t.Fatalf("le=%v left pixel = %+v, want blue after 90° CW", le, left)
		}
		if right.R < 200 || right.B > 40 {
			t.Fatalf("le=%v right pixel = %+v, want red after 90° CW", le, right)
		}
	}
}

func TestPrepareAssetRejectionsAndLimits(t *testing.T) {
	t.Parallel()
	smallPNG := encodePNG(t, makeSolidImage(16, 16, color.NRGBA{R: 10, G: 20, B: 30, A: 255}))
	smallJPEG := encodeJPEG(t, makeSolidImage(16, 16, color.NRGBA{R: 10, G: 20, B: 30, A: 255}))

	// APNG with acTL chunk before IDAT.
	apng := insertPNGChunkBeforeIDAT(smallPNG, "acTL", make([]byte, 8))

	// Animated WebP via VP8X animation flag (byte 20 bit 1).
	animWebPVP8X := make([]byte, 30)
	copy(animWebPVP8X[0:4], "RIFF")
	binary.LittleEndian.PutUint32(animWebPVP8X[4:8], 22)
	copy(animWebPVP8X[8:12], "WEBP")
	copy(animWebPVP8X[12:16], "VP8X")
	binary.LittleEndian.PutUint32(animWebPVP8X[16:20], 10)
	animWebPVP8X[20] = 0x02

	// Animated WebP via ANIM chunk.
	animWebPANIM := make([]byte, 26)
	copy(animWebPANIM[0:4], "RIFF")
	binary.LittleEndian.PutUint32(animWebPANIM[4:8], 18)
	copy(animWebPANIM[8:12], "WEBP")
	copy(animWebPANIM[12:16], "ANIM")
	binary.LittleEndian.PutUint32(animWebPANIM[16:20], 6)

	// Fake 100000x100000 PNG IHDR pixel bomb (rejected at DecodeConfig without allocating pixels).
	ihdr := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdr[0:4], 100000)
	binary.BigEndian.PutUint32(ihdr[4:8], 100000)
	ihdr[8] = 8 // bit depth
	ihdr[9] = 2 // RGB
	hugeBombPNG := append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, makePNGChunk("IHDR", ihdr)...)
	hugeBombPNG = append(hugeBombPNG, makePNGChunk("IEND", nil)...)

	// Exact boundary 6400x6251 = 40,006,400 pixels > 40,000,000.
	ihdrOver := make([]byte, 13)
	binary.BigEndian.PutUint32(ihdrOver[0:4], 6400)
	binary.BigEndian.PutUint32(ihdrOver[4:8], 6251)
	ihdrOver[8] = 8
	ihdrOver[9] = 2
	overLimitPNG := append([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}, makePNGChunk("IHDR", ihdrOver)...)
	overLimitPNG = append(overLimitPNG, makePNGChunk("IEND", nil)...)

	svg := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="red"/></svg>`)

	cases := []struct {
		name   string
		raw    []byte
		mime   string
		status int
	}{
		{"empty", nil, "image/png", 400},
		{"too-large", make([]byte, MaxAvatarBytes+1), "image/png", 413},
		{"svg-mime", svg, "image/svg+xml", 415},
		{"octet-stream", smallPNG, "application/octet-stream", 415},
		{"json-mime", smallPNG, "application/json", 415},
		{"empty-mime", smallPNG, "", 415},
		{"png-as-jpeg", smallPNG, "image/jpeg", 400},
		{"jpeg-as-webp", smallJPEG, "image/webp", 400},
		{"svg-as-png", svg, "image/png", 400},
		{"garbage-as-png", []byte("not an image"), "image/png", 400},
		{"truncated-png", smallPNG[:48], "image/png", 400},
		{"apng-rejected", apng, "image/png", 400},
		{"animated-webp-vp8x", animWebPVP8X, "image/webp", 400},
		{"animated-webp-anim", animWebPANIM, "image/webp", 400},
		{"pixel-bomb-10b", hugeBombPNG, "image/png", 400},
		{"pixel-bomb-6400x6251", overLimitPNG, "image/png", 400},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := PrepareAsset(tc.raw, tc.mime)
			var httpErr *httpx.APIError
			if !errors.As(err, &httpErr) || httpErr.Status != tc.status {
				t.Fatalf("PrepareAsset(%s) err = %v, want HTTP %d", tc.name, err, tc.status)
			}
		})
	}

	// Exact 5 MiB PNG with trailing zero padding must succeed (matches account-avatar.test.ts).
	exact5MiB := make([]byte, MaxAvatarBytes)
	copy(exact5MiB, smallPNG)
	if _, err := PrepareAsset(exact5MiB, "image/png"); err != nil {
		t.Fatalf("exact 5 MiB PNG must succeed: %v", err)
	}
}

func TestAllExifOrientations(t *testing.T) {
	t.Parallel()
	// 2x3 image with 6 distinct pixel colors:
	// (0,0)=R=10  (1,0)=R=20
	// (0,1)=R=30  (1,1)=R=40
	// (0,2)=R=50  (1,2)=R=60
	src := image.NewNRGBA(image.Rect(0, 0, 2, 3))
	vals := [3][2]uint8{{10, 20}, {30, 40}, {50, 60}}
	for y := 0; y < 3; y++ {
		for x := 0; x < 2; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: vals[y][x], G: 0, B: 0, A: 255})
		}
	}

	readGrid := func(im *image.NRGBA) [][]uint8 {
		b := im.Bounds()
		g := make([][]uint8, b.Dy())
		for y := 0; y < b.Dy(); y++ {
			g[y] = make([]uint8, b.Dx())
			for x := 0; x < b.Dx(); x++ {
				g[y][x] = im.NRGBAAt(x, y).R
			}
		}
		return g
	}

	want := map[int][][]uint8{
		1: {{10, 20}, {30, 40}, {50, 60}},
		2: {{20, 10}, {40, 30}, {60, 50}}, // flip H
		3: {{60, 50}, {40, 30}, {20, 10}}, // rot 180
		4: {{50, 60}, {30, 40}, {10, 20}}, // flip V
		5: {{10, 30, 50}, {20, 40, 60}},   // transpose
		6: {{50, 30, 10}, {60, 40, 20}},   // rot 90 CW
		7: {{60, 40, 20}, {50, 30, 10}},   // transverse
		8: {{20, 40, 60}, {10, 30, 50}},   // rot 90 CCW
	}
	for orient := 1; orient <= 8; orient++ {
		got := readGrid(ApplyOrientation(src, orient))
		exp := want[orient]
		if len(got) != len(exp) || len(got[0]) != len(exp[0]) {
			t.Fatalf("orient %d dims = %dx%d, want %dx%d", orient, len(got[0]), len(got), len(exp[0]), len(exp))
		}
		for y := range exp {
			for x := range exp[y] {
				if got[y][x] != exp[y][x] {
					t.Errorf("orient %d (%d,%d) = %d, want %d (full=%v)", orient, x, y, got[y][x], exp[y][x], got)
				}
			}
		}
	}

	// PNG eXIf chunk extraction parity.
	rawPNG := insertPNGChunkBeforeIDAT(encodePNG(t, src), "eXIf", buildTIFFOrientation(8, true))
	if got := ReadOrientation("png", rawPNG); got != 8 {
		t.Fatalf("PNG eXIf ReadOrientation = %d, want 8", got)
	}
}

func TestAvatarStoreLifecycle(t *testing.T) {
	t.Parallel()
	sqlDB, err := db.Open(t.TempDir())
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	if err := db.InitSchema(sqlDB); err != nil {
		sqlDB.Close()
		t.Fatalf("db.InitSchema: %v", err)
	}
	defer sqlDB.Close()

	if _, err := sqlDB.Exec("INSERT INTO users(id, handle, display_name, password, site_role) VALUES('u1','alice','Alice','x','member')"); err != nil {
		t.Fatalf("insert user: %v", err)
	}

	written := make(map[string][]byte)
	allowWrite := true
	store, err := NewStore(sqlDB, func(q Querier, scope, path, contentType string, data []byte) (bool, error) {
		if !allowWrite {
			return false, nil
		}
		written[scope+"/"+path] = append([]byte(nil), data...)
		return true, nil
	})
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	u, err := store.URL("u1")
	if err != nil || u != nil {
		t.Fatalf("initial URL = %v (err=%v), want nil", u, err)
	}

	asset1, err := PrepareAsset(encodePNG(t, makeSolidImage(32, 32, color.NRGBA{R: 255, A: 255})), "image/png")
	if err != nil {
		t.Fatalf("PrepareAsset: %v", err)
	}
	rev1, err := store.Put(nil, "u1", asset1)
	if err != nil || !strings.HasSuffix(rev1, ".webp") || len(rev1) != 69 {
		t.Fatalf("Put rev1 = %q (err=%v)", rev1, err)
	}
	u1, err := store.URL("u1")
	if err != nil || u1 == nil || *u1 != "/api/account/avatars/u1/"+rev1 {
		t.Fatalf("URL after Put = %v (err=%v)", u1, err)
	}
	scope, path, ok, err := store.Current("u1", rev1)
	if err != nil || !ok || scope != "avatar:u1" || path != rev1 {
		t.Fatalf("Current = (%q,%q,%v,%v)", scope, path, ok, err)
	}
	if _, _, ok, _ := store.Current("u1", "other.webp"); ok {
		t.Fatal("unknown revision must not match Current")
	}

	// Conflict returns HTTP 409.
	allowWrite = false
	_, err = store.Put(nil, "u1", asset1)
	var httpErr *httpx.APIError
	if !errors.As(err, &httpErr) || httpErr.Status != 409 {
		t.Fatalf("expected 409 conflict, got %v", err)
	}
	allowWrite = true

	// Remove is idempotent and clears URL/Current.
	if err := store.Remove(nil, "u1"); err != nil {
		t.Fatalf("Remove 1: %v", err)
	}
	if err := store.Remove(nil, "u1"); err != nil {
		t.Fatalf("Remove 2 (idempotent): %v", err)
	}
	if u, _ := store.URL("u1"); u != nil {
		t.Fatalf("URL after Remove = %v, want nil", *u)
	}
	if _, _, ok, _ := store.Current("u1", rev1); ok {
		t.Fatal("Current must return false after Remove")
	}
}
