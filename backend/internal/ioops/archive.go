package ioops

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"io/fs"
	"os"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding/simplifiedchinese"
)

type archive struct {
	*os.File
	entries []entry
}

type entry struct {
	Path        string
	Size, MTime int64
	file        *zip.File
}

func (e entry) open() (io.ReadCloser, error) { return e.file.Open() }
func (e entry) read() ([]byte, error) {
	f, err := e.open()
	if err != nil {
		return nil, err
	}
	defer f.Close()
	// archive/zip also checks the actual expanded length and CRC on EOF.
	return io.ReadAll(io.LimitReader(f, e.Size+1))
}

func entryName(f *zip.File) string {
	name := f.Name
	if f.Flags&0x800 == 0 {
		for extra := f.Extra; len(extra) >= 4; {
			n := int(binary.LittleEndian.Uint16(extra[2:]))
			if len(extra) < 4+n {
				break
			}
			if binary.LittleEndian.Uint16(extra) == 0x7075 && n >= 5 && extra[4] == 1 && binary.LittleEndian.Uint32(extra[5:]) == crc32.ChecksumIEEE([]byte(name)) {
				name = string(extra[9 : 4+n])
				break
			}
			extra = extra[4+n:]
		}
		if !utf8.ValidString(name) {
			name, _ = simplifiedchinese.GB18030.NewDecoder().String(name)
		}
	}
	return strings.ReplaceAll(name, "\\", "/")
}

func validPath(p string) bool {
	return p != "." && fs.ValidPath(p) && !strings.ContainsAny(p, "\x00:\\")
}

// Inspect the directory before archive/zip allocates headers, including the
// ZIP64 record when the legacy tail contains sentinel sizes.
func checkDirectory(f *os.File, size int64, limit int) error {
	invalid := errors.New("不是有效的 zip 文件。")
	if size < 22 {
		return invalid
	}
	tail := make([]byte, min(size, 65557))
	offset := size - int64(len(tail))
	if _, err := f.ReadAt(tail, offset); err != nil {
		return invalid
	}
	i := bytes.LastIndex(tail[:len(tail)-18], []byte{'P', 'K', 5, 6})
	if i < 0 {
		return invalid
	}
	le := binary.LittleEndian
	count := uint64(le.Uint16(tail[i+10:]))
	length := uint64(le.Uint32(tail[i+12:]))
	start := uint64(le.Uint32(tail[i+16:]))
	var loc [20]byte
	if pos := offset + int64(i) - 20; pos >= 0 {
		if _, err := f.ReadAt(loc[:], pos); err != nil {
			return invalid
		}
		if le.Uint32(loc[:]) == 0x07064b50 {
			var hdr [56]byte
			if _, err := f.ReadAt(hdr[:], int64(le.Uint64(loc[8:]))); err != nil || le.Uint32(hdr[:]) != 0x06064b50 {
				return invalid
			}
			count, length, start = le.Uint64(hdr[32:]), le.Uint64(hdr[40:]), le.Uint64(hdr[48:])
		}
	}
	if count > uint64(limit) || length > 32<<20 {
		return errors.New("zip 条目过多或中央目录过大。")
	}
	if length > uint64(size) || start > uint64(size)-length {
		return invalid
	}
	return nil
}

func openArchive(path string, oneNote bool) (*archive, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	a := &archive{File: f}
	ok := false
	defer func() {
		if !ok {
			f.Close()
		}
	}()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	maxCount, maxSize := 50000, uint64(256<<20)
	if oneNote {
		maxCount, maxSize = 2000, 512<<20
	}
	if err := checkDirectory(f, st.Size(), maxCount); err != nil {
		return nil, err
	}
	z, err := zip.NewReader(f, st.Size())
	if err != nil && !errors.Is(err, zip.ErrInsecurePath) {
		return nil, errors.New("zip 中央目录损坏。")
	}
	if len(z.File) > maxCount {
		return nil, errors.New("zip 条目数量过多。")
	}
	var total uint64
	for _, item := range z.File {
		name := strings.TrimPrefix(entryName(item), "./")
		if !validPath(strings.TrimSuffix(name, "/")) || item.Mode()&fs.ModeSymlink != 0 {
			return nil, fmt.Errorf("zip 条目路径越界或无效：%.200s", name)
		}
		if strings.HasSuffix(name, "/") {
			continue
		}
		if item.Flags&1 != 0 || item.Method != zip.Deflate && item.Method != zip.Store {
			return nil, fmt.Errorf("zip 条目加密或压缩方式不支持：%.200s", name)
		}
		if item.UncompressedSize64 > maxSize || item.UncompressedSize64 > 2<<30-total {
			return nil, fmt.Errorf("zip 解压大小超出安全上限：%.200s", name)
		}
		total += item.UncompressedSize64
		a.entries = append(a.entries, entry{name, int64(item.UncompressedSize64), item.Modified.UnixMilli(), item})
	}
	ok = true
	return a, nil
}
