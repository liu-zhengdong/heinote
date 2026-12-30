package workspace

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func uploadPartPath(dir string, n int64) string {
	return filepath.Join(dir, "part-"+strconv.FormatInt(n, 10))
}

func (s *Service) uploadPart(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	index, err := strconv.ParseUint(r.PathValue("index"), 10, 63)
	if err != nil {
		return httpx.Fail(400, "分片序号无效。", "bad_request")
	}
	part := int64(index)
	s.uploadMu.Lock()
	dir, m, err := s.ownedUpload(who, r.PathValue("id"), false)
	s.uploadMu.Unlock()
	if err != nil {
		return err
	}
	if part >= m.TotalParts {
		return httpx.Fail(400, "分片序号超出范围。", "bad_request")
	}
	expected := m.expected(part)
	temp, err := stageUpload(dir, func(out io.Writer) error {
		n, err := io.Copy(out, io.LimitReader(r.Body, expected+1))
		if err != nil {
			return err
		}
		if n > expected {
			return httpx.Fail(413, "分片超出预期大小。", "too_large")
		}
		if n != expected {
			return httpx.Fail(400, "分片大小不符。", "bad_request")
		}
		return nil
	})
	if err != nil {
		return err
	}
	defer os.Remove(temp)
	// A slow retry must not replace a part in an assembly already in progress.
	s.uploadMu.Lock()
	_, _, err = s.ownedUpload(who, m.ID, false)
	if err == nil {
		err = os.Rename(temp, uploadPartPath(dir, part))
	}
	var received []int64
	if err == nil {
		received, err = receivedParts(dir, m)
	}
	s.uploadMu.Unlock()
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, 200, row{"id": m.ID, "index": part, "size": expected, "receivedParts": received})
	return nil
}

// Validate the final, potentially shorter part too. Never open all parts at
// once: a maximum-size upload at 64 KiB per part has thousands of files.
func (m uploadMeta) assemble(dir string) (preparedFile, error) {
	var missing []string
	for i := int64(0); i < m.TotalParts; i++ {
		f, err := os.Stat(uploadPartPath(dir, i))
		if err != nil || !f.Mode().IsRegular() || f.Size() != m.expected(i) {
			if len(missing) == 10 {
				missing = append(missing, "…")
				break
			}
			missing = append(missing, strconv.FormatInt(i, 10))
		}
	}
	if len(missing) > 0 {
		return preparedFile{}, httpx.Fail(400, fmt.Sprintf("尚有分片未完成上传：%s。", strings.Join(missing, ", ")), "incomplete_upload")
	}
	return stageBlob(filepath.Dir(dir), func(out io.Writer) (int64, error) {
		for i := int64(0); i < m.TotalParts; i++ {
			f, err := os.Open(uploadPartPath(dir, i))
			if err != nil {
				return 0, err
			}
			n, err := io.Copy(out, f)
			f.Close()
			if err != nil {
				return 0, err
			}
			if n != m.expected(i) {
				return 0, httpx.Fail(400, "合并后文件大小与声明不符。", "bad_request")
			}
		}
		return m.Size, nil
	})
}

func (s *Service) completeUpload(w http.ResponseWriter, r *http.Request, who store.Actor) error {
	var body any
	if err := httpx.ReadJSONOptional(r, 64<<10, &body); err != nil {
		return err
	}
	s.uploadMu.Lock()
	dir, m, err := s.ownedUpload(who, r.PathValue("id"), false)
	if err == nil {
		if s.assembling == nil {
			s.assembling = make(map[string]bool)
		}
		s.assembling[m.ID] = true
	}
	s.uploadMu.Unlock()
	if err != nil {
		return err
	}
	defer func() { s.uploadMu.Lock(); delete(s.assembling, m.ID); s.uploadMu.Unlock() }()
	blob, err := m.assemble(dir)
	if err != nil {
		return err
	}
	defer os.Remove(blob.temp)
	stored, err := s.commitFile(r, m, blob)
	if err != nil {
		return err
	}
	// A rejected commit leaves all parts available for a retry.
	_ = os.RemoveAll(dir)
	httpx.WriteJSON(w, http.StatusCreated, stored)
	return nil
}
