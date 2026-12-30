package ioops

import (
	"bytes"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"path"
	"regexp"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/core"
	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"
)

var oneMIMEs = map[string]string{
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp",
	".tif": "image/tiff", ".tiff": "image/tiff", ".emf": "application/x-msmetafile", ".wmf": "application/x-msmetafile",
	".pdf": "application/pdf", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".wma": "audio/x-ms-wma",
	".mp4": "video/mp4", ".webm": "video/webm", ".zip": "application/zip", ".txt": "text/plain", ".csv": "text/csv",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
var (
	oneExtPattern = regexp.MustCompile(`^\.[a-z0-9]{1,12}$`)
	oneDevice     = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)`)
	oneBadName    = regexp.MustCompile(`[\x00-\x1f\x7f/\\:*?"<>|]+`)
	oneRasterExt  = regexp.MustCompile(`(?i)\.(bmp|tiff?)$`)
)

func (f oneFile) extension(head string) string {
	ext := "." + strings.TrimPrefix(strings.ToLower(strings.TrimSpace(f.ext)), ".")
	if oneMIMEs[ext] != "" {
		return ext
	}
	ext = strings.ToLower(path.Ext(f.name))
	if oneMIMEs[ext] != "" {
		return ext
	}
	head = strings.TrimSpace(head)
	switch {
	case strings.HasPrefix(head, "\x89PNG"):
		return ".png"
	case strings.HasPrefix(head, "\xff\xd8\xff"):
		return ".jpg"
	case strings.HasPrefix(head, "GIF87a") || strings.HasPrefix(head, "GIF89a"):
		return ".gif"
	case strings.HasPrefix(head, "RIFF") && len(head) >= 12 && head[8:12] == "WEBP":
		return ".webp"
	case strings.HasPrefix(head, "BM"):
		return ".bmp"
	case strings.HasPrefix(head, "II*\x00") || strings.HasPrefix(head, "MM\x00*"):
		return ".tiff"
	case strings.HasPrefix(head, "%PDF"):
		return ".pdf"
	case strings.HasPrefix(head, "<svg") || strings.HasPrefix(head, "<?xml") && strings.Contains(head, "<svg"):
		return ".svg"
	case f.kind == 0 || f.kind == 1 || f.kind == 3:
		return ".png"
	case oneExtPattern.MatchString(ext):
		return ext
	default:
		return ".bin"
	}
}

func (f oneFile) displayName(ext string) string {
	name := strings.TrimSpace(oneBadName.ReplaceAllString(path.Base(f.name), "-"))
	if strings.Trim(name, ". ") == "" || oneDevice.MatchString(name) {
		return fmt.Sprintf("attachment-%d%s", f.id, ext)
	}
	chars := []rune(name)
	return string(chars[:min(len(chars), 96)])
}

// Inputs can be tiny on disk but enormous when decoded. Probe dimensions
// before allocating pixels and retain the source if conversion is unavailable.
func oneRasterPNG(src io.ReadSeeker, mime string) ([]byte, error) {
	config, decode := bmp.DecodeConfig, bmp.Decode
	if mime == "image/tiff" {
		config, decode = tiff.DecodeConfig, tiff.Decode
	}
	cfg, err := config(src)
	if err != nil {
		return nil, err
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 40_000_000/cfg.Height {
		return nil, errors.New("图片尺寸超出转换上限。")
	}
	if _, err = src.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	img, err := decode(src)
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	if err = png.Encode(&out, img); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func (f oneFile) store(b *builder, seq int, limit int64) (*core.StoredFile, error) {
	fd, err := os.Open(f.path)
	if err != nil {
		return nil, err
	}
	defer fd.Close()
	var head [256]byte
	n, err := fd.ReadAt(head[:], 0)
	if err != nil && err != io.EOF {
		return nil, err
	}
	ext := f.extension(string(head[:n]))
	mime := oneMIMEs[ext]
	name := f.displayName(ext)
	var src io.Reader = fd
	switch mime {
	case "":
		mime = "application/octet-stream"
	case "image/jpeg":
		ext = ".jpg"
	case "image/bmp", "image/tiff":
		if mime == "image/tiff" {
			ext = ".tiff"
		}
		if f.size <= 32<<20 {
			if data, e := oneRasterPNG(fd, mime); e == nil && int64(len(data)) <= limit {
				src = bytes.NewReader(data)
				name, mime, ext = oneRasterExt.ReplaceAllString(name, ".png"), "image/png", ".png"
			} else if _, err = fd.Seek(0, io.SeekStart); err != nil {
				return nil, err
			}
		}
	}
	r, err := b.attachmentFrom(fmt.Sprintf("on-%d-%d%s", seq, f.id, ext), name, mime, src)
	if err != nil {
		return nil, err
	}
	stored := core.NormalizeStoredFile(r)
	if stored == nil {
		return nil, fmt.Errorf("附件 %s 的引用无效。", name)
	}
	return stored, nil
}
