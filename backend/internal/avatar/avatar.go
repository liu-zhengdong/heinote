package avatar

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"image"
	"image/jpeg"
	"image/png"
	"net/url"
	"strings"

	xdraw "golang.org/x/image/draw"
	xwebp "golang.org/x/image/webp"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

const (
	MaxAvatarBytes = 5 * 1024 * 1024
	MaxInputPixels = 40_000_000
	TargetSize     = 512
)

// PreparedAvatar mirrors server/avatars.ts PreparedAvatar.
type PreparedAvatar struct {
	Bytes       []byte
	Ext         string // "webp"
	ContentType string // "image/webp"
}

var allowedFormats = map[string]string{
	"image/jpeg": "jpeg",
	"image/png":  "png",
	"image/webp": "webp",
}

// DetectFormat inspects magic bytes and container headers to identify JPEG, PNG, or WebP
// and detect animated APNG / animated WebP payloads.
func DetectFormat(raw []byte) (format string, animated bool, ok bool) {
	if len(raw) >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff {
		return "jpeg", false, true
	}
	if len(raw) >= 8 &&
		raw[0] == 0x89 && raw[1] == 0x50 && raw[2] == 0x4e && raw[3] == 0x47 &&
		raw[4] == 0x0d && raw[5] == 0x0a && raw[6] == 0x1a && raw[7] == 0x0a {
		return "png", detectAPNG(raw), true
	}
	if len(raw) >= 12 && string(raw[0:4]) == "RIFF" && string(raw[8:12]) == "WEBP" {
		return "webp", detectAnimatedWebP(raw), true
	}
	return "", false, false
}

// detectAPNG walks PNG chunks prior to IDAT looking for an acTL animation control chunk.
func detectAPNG(raw []byte) bool {
	pos := 8
	for pos+12 <= len(raw) {
		chunkLen := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		chunkType := string(raw[pos+4 : pos+8])
		if chunkType == "acTL" {
			return true
		}
		if chunkType == "IDAT" || chunkType == "IEND" {
			return false
		}
		next := pos + 12 + chunkLen
		if chunkLen < 0 || next > len(raw) {
			break
		}
		pos = next
	}
	return false
}

// detectAnimatedWebP checks the VP8X animation flag (byte 20 bit 1) and RIFF ANIM chunks.
func detectAnimatedWebP(raw []byte) bool {
	if len(raw) >= 21 && string(raw[12:16]) == "VP8X" && (raw[20]&0x02) != 0 {
		return true
	}
	pos := 12
	for pos+8 <= len(raw) {
		fourCC := string(raw[pos : pos+4])
		if fourCC == "ANIM" {
			return true
		}
		chunkSize := int(binary.LittleEndian.Uint32(raw[pos+4 : pos+8]))
		next := pos + 8 + chunkSize + (chunkSize & 1)
		if chunkSize < 0 || next > len(raw) {
			break
		}
		pos = next
	}
	return false
}

func decodeConfigForFormat(format string, raw []byte) (image.Config, error) {
	r := bytes.NewReader(raw)
	switch format {
	case "jpeg":
		return jpeg.DecodeConfig(r)
	case "png":
		return png.DecodeConfig(r)
	case "webp":
		return xwebp.DecodeConfig(r)
	default:
		return image.Config{}, image.ErrFormat
	}
}

func decodeImageForFormat(format string, raw []byte) (image.Image, error) {
	r := bytes.NewReader(raw)
	switch format {
	case "jpeg":
		return jpeg.Decode(r)
	case "png":
		return png.Decode(r)
	case "webp":
		return xwebp.Decode(r)
	default:
		return nil, image.ErrFormat
	}
}

// centerCoverResize crops the largest centered square and scales it to TargetSize x TargetSize.
func centerCoverResize(src *image.NRGBA, target int) *image.NRGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	side := w
	if h < side {
		side = h
	}
	x0 := b.Min.X + (w-side)/2
	y0 := b.Min.Y + (h-side)/2
	cropRect := image.Rect(x0, y0, x0+side, y0+side)

	dst := image.NewNRGBA(image.Rect(0, 0, target, target))
	if side == target {
		xdraw.Copy(dst, image.Point{}, src, cropRect, xdraw.Src, nil)
		return dst
	}
	xdraw.CatmullRom.Scale(dst, dst.Bounds(), src, cropRect, xdraw.Src, nil)
	return dst
}

// PrepareAsset validates, EXIF auto-orients, center-cover crops, resizes to 512x512,
// strips all metadata, and encodes a pure-Go WebP avatar.
// Mirrors server/avatars.ts prepareAvatarAsset.
func PrepareAsset(raw []byte, contentType string) (*PreparedAvatar, error) {
	if len(raw) == 0 {
		return nil, httpx.Fail(400, "请选择照片。", "bad_request")
	}
	if len(raw) > MaxAvatarBytes {
		return nil, httpx.Fail(413, "照片不能超过 5 MiB。", "too_large")
	}
	mime := strings.TrimSpace(strings.ToLower(strings.SplitN(contentType, ";", 2)[0]))
	expectedFormat, ok := allowedFormats[mime]
	if !ok {
		return nil, httpx.Fail(415, "照片必须为 JPEG、PNG 或 WebP。", "unsupported_media_type")
	}

	detectedFormat, animated, known := DetectFormat(raw)
	if !known || detectedFormat != expectedFormat || animated {
		return nil, httpx.Fail(400, "照片格式不符或包含动画。", "bad_request")
	}

	// Enforce pixel-bomb limit before decoding full pixel buffers.
	cfg, err := decodeConfigForFormat(detectedFormat, raw)
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > MaxInputPixels {
		return nil, httpx.Fail(400, "照片无法读取，或像素超过 4000 万。", "bad_request")
	}

	img, err := decodeImageForFormat(detectedFormat, raw)
	if err != nil {
		return nil, httpx.Fail(400, "照片无法读取，或像素超过 4000 万。", "bad_request")
	}
	if detectedFormat == "webp" {
		img = webpStudioYCbCrToNRGBA(img)
	}

	orient := ReadOrientation(detectedFormat, raw)
	oriented := ApplyOrientation(img, orient)
	resized := centerCoverResize(oriented, TargetSize)

	webpBytes, err := EncodeWebPLossless(resized)
	if err != nil {
		return nil, httpx.Fail(400, "照片无法读取，或像素超过 4000 万。", "bad_request")
	}
	return &PreparedAvatar{
		Bytes:       webpBytes,
		Ext:         "webp",
		ContentType: "image/webp",
	}, nil
}

// Prepare returns the normalized WebP bytes directly (mirrors server/avatars.ts prepareAvatar).
func Prepare(raw []byte, contentType string) ([]byte, error) {
	asset, err := PrepareAsset(raw, contentType)
	if err != nil {
		return nil, err
	}
	return asset.Bytes, nil
}

// Querier is satisfied by both *sql.DB and *sql.Tx.
type Querier interface {
	Exec(query string, args ...any) (sql.Result, error)
	QueryRow(query string, args ...any) *sql.Row
}

// WriteFileFunc writes a content-addressed avatar file inside the caller's transaction.
// Returning ok == false reports a path/content conflict (HTTP 409).
type WriteFileFunc func(q Querier, scope, path, contentType string, data []byte) (ok bool, err error)

// Store owns the current avatar revision mapping and private avatar:<userId> namespace.
// Mirrors server/avatars.ts AvatarStore.
type Store struct {
	db        *sql.DB
	writeFile WriteFileFunc
}

// NewStore initializes the avatars table and returns a Store.
func NewStore(db *sql.DB, writeFile WriteFileFunc) (*Store, error) {
	if _, err := db.Exec("CREATE TABLE IF NOT EXISTS avatars(user_id TEXT PRIMARY KEY REFERENCES users(id), path TEXT NOT NULL)"); err != nil {
		return nil, err
	}
	return &Store{db: db, writeFile: writeFile}, nil
}

// URL returns the authenticated avatar URL for userID, or nil when unset.
func (s *Store) URL(userID string) (*string, error) {
	var path string
	err := s.db.QueryRow("SELECT path FROM avatars WHERE user_id=?", userID).Scan(&path)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	u := "/api/account/avatars/" + url.PathEscape(userID) + "/" + url.PathEscape(path)
	return &u, nil
}

// Put persists asset bytes via writeFile and updates the user's current avatar revision.
// Pass q == nil to use s.db directly, or pass an active *sql.Tx to share a Store transaction.
func (s *Store) Put(q Querier, userID string, asset *PreparedAvatar) (string, error) {
	if q == nil {
		q = s.db
	}
	ext := "webp"
	ct := "image/webp"
	if asset.Ext != "" {
		ext = asset.Ext
	}
	if asset.ContentType != "" {
		ct = asset.ContentType
	}
	sum := sha256.Sum256(asset.Bytes)
	path := hex.EncodeToString(sum[:]) + "." + ext
	if s.writeFile != nil {
		ok, err := s.writeFile(q, "avatar:"+userID, path, ct, asset.Bytes)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", httpx.Fail(409, "头像版本冲突，请重试。", "conflict")
		}
	}
	_, err := q.Exec(
		"INSERT INTO avatars(user_id, path) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET path=excluded.path",
		userID, path,
	)
	if err != nil {
		return "", err
	}
	return path, nil
}

// Remove deletes the user's current avatar mapping (idempotent).
func (s *Store) Remove(q Querier, userID string) error {
	if q == nil {
		q = s.db
	}
	_, err := q.Exec("DELETE FROM avatars WHERE user_id=?", userID)
	return err
}

// Current resolves the active private avatar scope/path when revision matches the user's current avatar.
func (s *Store) Current(userID, revision string) (scope, path string, ok bool, err error) {
	var stored string
	err = s.db.QueryRow("SELECT path FROM avatars WHERE user_id=? AND path=?", userID, revision).Scan(&stored)
	if err == sql.ErrNoRows {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	return "avatar:" + userID, stored, true, nil
}
