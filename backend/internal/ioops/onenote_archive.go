package ioops

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"slices"
	"strings"
	"unicode/utf16"

	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

// The directory tree only holds metadata. Entries refer to opaque temporary
// files and the TOC can only order known children of its own directory.
type oneDir struct {
	name     string
	dirs     map[string]*oneDir
	sections map[string]oneFile
	toc      oneFile
}

func oneContainer(src string) (string, error) {
	f, err := os.Open(src)
	if err != nil {
		return "", err
	}
	defer f.Close()
	var header [64]byte
	n, err := io.ReadFull(f, header[:])
	if n < 4 {
		return "", errors.New("无法识别的 OneNote 文件格式（文件为空或已损坏）。")
	}
	if err != nil && err != io.ErrUnexpectedEOF {
		return "", err
	}
	if string(header[:4]) == "MSCF" {
		return "onepkg", nil
	}
	if string(header[:2]) == "PK" && (header[2] == 3 || header[2] == 5) {
		return "zip", nil
	}
	switch string(header[:16]) {
	case "\xe4\x52\x5c\x7b\x8c\xd8\xa7\x4d\xae\xb1\x53\x78\xd0\x29\x96\xd3",
		"\x43\xff\xb5\x4b\xf2\x71\x83\x42\xbb\x3b\x05\x08\x05\x49\xbc\xc3":
		return "one", nil
	}
	switch string(header[48:]) {
	case "\x3f\xdd\x9a\x10\x1b\x91\xf5\x49\xa5\xd0\x17\x91\xed\xc8\xae\xd8",
		"\x2f\xe9\x8d\x63\xd4\xa6\xc1\x4b\x9a\x36\xb3\xfc\x25\x11\xa5\xb7":
		return "one", nil
	}
	return "", errors.New("无法识别的 OneNote 文件格式（仅支持 .onepkg、.one 或包含它们的 .zip）。")
}

func oneUnpackZip(ctx context.Context, src, dir string) ([]oneFile, error) {
	a, err := openArchive(src, true)
	if err != nil {
		return nil, err
	}
	defer a.Close()
	var files []oneFile
	for _, e := range a.entries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		switch strings.ToLower(path.Ext(e.Path)) {
		case ".one", ".onetoc2":
		default:
			continue
		}
		r, err := e.open()
		if err != nil {
			return nil, err
		}
		f, err := os.CreateTemp(dir, "zip-")
		if err != nil {
			r.Close()
			return nil, err
		}
		n, err := io.Copy(f, io.LimitReader(r, e.Size+1))
		err = errors.Join(err, r.Close(), f.Close())
		if err != nil {
			return nil, err
		}
		if n != e.Size {
			return nil, errors.New("OneNote 分区实际大小与归档记录不符。")
		}
		files = append(files, oneFile{name: e.Path, path: f.Name(), size: n})
	}
	return files, nil
}

func oneDirectory(files []oneFile) (*oneDir, int, error) {
	root := &oneDir{}
	total := 0
next:
	for _, f := range files {
		if !validPath(f.name) {
			return nil, 0, errors.New("OneNote 归档路径无效。")
		}
		parts := strings.Split(f.name, "/")
		if len(parts) > 256 {
			return nil, 0, errors.New("OneNote 归档路径层级过深。")
		}
		for _, p := range parts {
			if oneDevice.MatchString(p) || strings.HasSuffix(p, ".") || strings.HasSuffix(p, " ") || oneBadName.MatchString(p) {
				return nil, 0, fmt.Errorf("归档包含不安全的文件名：%.200s", f.name)
			}
			lower := strings.ToLower(p)
			if strings.HasPrefix(p, ".") || lower == "onenote_recyclebin" || lower == "__macosx" {
				continue next
			}
		}
		f.name = path.Base(f.name)
		ext := strings.ToLower(path.Ext(f.name))
		if ext != ".one" && ext != ".onetoc2" {
			continue
		}
		d := root
		for _, p := range parts[:len(parts)-1] {
			key := strings.ToLower(p)
			if d.sections[key].path != "" {
				return nil, 0, fmt.Errorf("归档文件与目录路径冲突：%s", p)
			}
			if d.dirs == nil {
				d.dirs = map[string]*oneDir{}
			}
			if d.dirs[key] == nil {
				d.dirs[key] = &oneDir{name: p}
			}
			d = d.dirs[key]
		}
		if ext == ".onetoc2" {
			a, b := len(utf16.Encode([]rune(f.name))), len(utf16.Encode([]rune(d.toc.name)))
			if d.toc.name == "" || a < b || a == b && f.name < d.toc.name {
				d.toc = f
			}
			continue
		}
		key := strings.ToLower(f.name)
		if d.dirs[key] != nil || d.sections[key].path != "" {
			return nil, 0, fmt.Errorf("归档包含重名路径冲突：%s", f.name)
		}
		if d.sections == nil {
			d.sections = map[string]oneFile{}
		}
		d.sections[key] = f
		total++
	}
	if total == 0 {
		return nil, 0, errors.New("未在压缩包内找到任何 .one 分区文件。")
	}
	for depth := 0; depth < 4 && root.toc.path == "" && len(root.sections) == 0 && len(root.dirs) == 1; depth++ {
		for _, d := range root.dirs {
			root = d
		}
	}
	return root, total, nil
}

func (n *oneNotebook) walk(d *oneDir, parent string) error {
	var queue []string
	if d.toc.path != "" {
		toc, err := n.host.run(n.ctx, d.toc.path, "parse_onetoc2", "", &oneOutput{})
		if n.ctx.Err() != nil {
			return n.ctx.Err()
		}
		switch {
		case err == nil && toc.OK:
			n.warnings = append(n.warnings, toc.Warnings...)
			queue = append(queue, toc.Entries...)
		case toc.Encrypted:
			n.warnings = append(n.warnings, "目录文件 "+d.toc.name+" 已加密，将按文件名顺序导入。")
		default:
			n.warnings = append(n.warnings, "目录文件 "+d.toc.name+" 读取失败，将按文件名顺序导入。")
		}
	}
	var remaining []string
	for _, sub := range d.dirs {
		remaining = append(remaining, sub.name)
	}
	for _, f := range d.sections {
		remaining = append(remaining, f.name)
	}
	if len(remaining) > 1 {
		zh := collate.New(language.SimplifiedChinese)
		slices.SortFunc(remaining, func(a, b string) int {
			return cmp.Or(zh.CompareString(a, b), cmp.Compare(a, b))
		})
	}
	for _, name := range append(queue, remaining...) {
		key := strings.ToLower(name)
		if sub := d.dirs[key]; sub != nil {
			delete(d.dirs, key)
			group := n.add(sub.name, parent)
			if err := n.walk(sub, group.ID); err != nil {
				return err
			}
		} else if f, ok := d.sections[key]; ok {
			delete(d.sections, key)
			if err := n.section(f, parent); err != nil {
				return err
			}
		}
	}
	return nil
}
