package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

func putRawChunk(endpoint, token string, data []byte) (int, any, error) {
	req, err := http.NewRequest("PUT", endpoint, bytes.NewReader(data))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("User-Agent", "heinote-cli/"+Version)
	httpClient := &http.Client{Timeout: 120 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	return res.StatusCode, decodePayload(raw), nil
}

func fileSHA256(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func packDirZip(directory string) (string, string) {
	rootAbs, err := filepath.Abs(directory)
	if err != nil {
		die(fmt.Sprintf("解析目录失败: %v", err), 2)
	}
	vaultName := filepath.Base(rootAbs)
	if vaultName == "" || vaultName == "." || vaultName == "/" {
		vaultName = "vault"
	}
	tmpFile, err := os.CreateTemp("", "heinote-import-*.zip")
	if err != nil {
		die(fmt.Sprintf("创建临时 zip 失败: %v", err), 2)
	}
	tmpZip := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpZip)
	}

	zw := zip.NewWriter(tmpFile)
	mdCount := 0
	var filesToZip []string
	walkErr := filepath.WalkDir(rootAbs, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == rootAbs {
			return nil
		}
		rel, err := filepath.Rel(rootAbs, path)
		if err != nil {
			return err
		}
		inObsidian := rel == ".obsidian" || strings.HasPrefix(rel, ".obsidian"+string(os.PathSeparator))
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") && d.Name() != ".obsidian" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") && !inObsidian {
			return nil
		}
		filesToZip = append(filesToZip, path)
		return nil
	})
	if walkErr != nil {
		cleanup()
		die(fmt.Sprintf("扫描目录失败: %v", walkErr), 2)
	}
	sort.Strings(filesToZip)

	for _, full := range filesToZip {
		rel, _ := filepath.Rel(rootAbs, full)
		relSlash := filepath.ToSlash(rel)
		inObsidian := relSlash == ".obsidian" || strings.HasPrefix(relSlash, ".obsidian/")
		if strings.HasSuffix(strings.ToLower(relSlash), ".md") && !inObsidian {
			mdCount++
		}
		w, err := zw.Create(vaultName + "/" + relSlash)
		if err != nil {
			cleanup()
			die(fmt.Sprintf("写入 zip 失败: %v", err), 2)
		}
		src, err := os.Open(full)
		if err != nil {
			cleanup()
			die(fmt.Sprintf("读取文件失败: %v", err), 2)
		}
		_, copyErr := io.Copy(w, src)
		_ = src.Close()
		if copyErr != nil {
			cleanup()
			die(fmt.Sprintf("压缩文件失败: %v", copyErr), 2)
		}
	}
	if err := zw.Close(); err != nil {
		cleanup()
		die(fmt.Sprintf("完成 zip 写入失败: %v", err), 2)
	}
	_ = tmpFile.Close()
	if mdCount == 0 {
		_ = os.Remove(tmpZip)
		die(fmt.Sprintf("目录 %s 中没有找到 Markdown (.md) 笔记。", directory), 2)
	}
	return tmpZip, vaultName
}

func jsonInt64(v any) int64 {
	switch n := v.(type) {
	case json.Number:
		i, _ := n.Int64()
		return i
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}

func cmdImport(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "parent-id"},
		{name: "space-id"},
		{name: "title"},
		{name: "concurrency"},
		{name: "part-size"},
		{name: "resume-id"},
		{name: "no-wait", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	source := a.requirePos(0, "source")
	if source != "obsidian" && source != "notion" {
		die("导入来源必须是 obsidian 或 notion。", 2)
	}
	sourcePath := expandHome(a.requirePos(1, "path"))
	info, err := os.Stat(sourcePath)
	if err != nil {
		die(fmt.Sprintf("路径不存在: %s", sourcePath), 2)
	}

	tempZip := ""
	zipPath := sourcePath
	defaultTitle := strings.TrimSuffix(filepath.Base(zipPath), filepath.Ext(zipPath))
	if info.IsDir() {
		fmt.Fprintf(os.Stderr, "# 正在打包目录 %s ...\n", sourcePath)
		tempZip, defaultTitle = packDirZip(sourcePath)
		zipPath = tempZip
	}
	defer func() {
		if tempZip != "" {
			_ = os.Remove(tempZip)
		}
	}()

	cacheDir := expandHome("~/.cache/heinote/imports")
	_ = os.MkdirAll(cacheDir, 0o700)

	zipStat, err := os.Stat(zipPath)
	if err != nil {
		die(fmt.Sprintf("无法读取 zip 大小: %v", err), 2)
	}
	totalBytes := zipStat.Size()
	partSize := int64(8 * 1024 * 1024)
	if ps, ok := a.intOpt("part-size"); ok {
		partSize = int64(ps)
	}
	digest, err := fileSHA256(zipPath)
	if err != nil {
		die(fmt.Sprintf("计算文件 SHA-256 失败: %v", err), 2)
	}
	absSource, _ := filepath.Abs(sourcePath)
	fpSeed, _ := marshalJSONNoEscape(map[string]any{
		"url":      c.URL,
		"source":   source,
		"path":     absSource,
		"parentId": a.str("parent-id"),
		"spaceId":  a.str("space-id"),
		"size":     totalBytes,
		"partSize": partSize,
		"sha256":   digest,
	}, false)
	fpSum := sha256.Sum256(fpSeed)
	cacheFile := filepath.Join(cacheDir, hex.EncodeToString(fpSum[:])[:24]+".json")

	var session map[string]any
	resumeID := a.str("resume-id")
	if resumeID == "" {
		if raw, err := os.ReadFile(cacheFile); err == nil {
			var cached map[string]any
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			if dec.Decode(&cached) == nil {
				if cached["sha256"] == digest && jsonInt64(cached["totalBytes"]) == totalBytes && jsonInt64(cached["partSize"]) == partSize {
					resumeID, _ = cached["id"].(string)
				}
			}
		}
	}

	if resumeID != "" {
		st, existing := c.request("GET", "/api/v1/imports/"+resumeID, nil)
		if m, ok := existing.(map[string]any); st == 200 && ok &&
			m["status"] == "uploading" &&
			jsonInt64(m["totalBytes"]) == totalBytes &&
			jsonInt64(m["partSize"]) == partSize {
			session = m
			recv, _ := m["receivedParts"].([]any)
			fmt.Fprintf(os.Stderr, "# 断点续传会话 %s（已收 %d/%d 分片）\n", resumeID, len(recv), jsonInt64(m["partCount"]))
		}
	}

	if session == nil {
		title := a.str("title")
		if title == "" {
			title = defaultTitle
		}
		body := map[string]any{
			"source":     source,
			"totalBytes": totalBytes,
			"partSize":   partSize,
			"sha256":     digest,
			"title":      title,
		}
		if a.str("parent-id") != "" {
			body["parentId"] = a.str("parent-id")
		}
		if a.str("space-id") != "" {
			body["spaceId"] = a.str("space-id")
		}
		st, created := c.request("POST", "/api/v1/imports", body)
		m, ok := created.(map[string]any)
		if st >= 400 || !ok {
			emit(st, created)
			return
		}
		session = m
		if cb, err := marshalJSONNoEscape(map[string]any{
			"id":         session["id"],
			"sha256":     digest,
			"totalBytes": totalBytes,
			"partSize":   partSize,
		}, false); err == nil {
			_ = os.WriteFile(cacheFile, cb, 0o600)
		}
	}

	jobID, _ := session["id"].(string)
	partCount := int(jsonInt64(session["partCount"]))
	actualPartSize := jsonInt64(session["partSize"])
	doneSet := map[int]bool{}
	if recv, ok := session["receivedParts"].([]any); ok {
		for _, item := range recv {
			doneSet[int(jsonInt64(item))] = true
		}
	}
	var missing []int
	for i := 0; i < partCount; i++ {
		if !doneSet[i] {
			missing = append(missing, i)
		}
	}

	if len(missing) > 0 {
		concurrency := 4
		if cv, ok := a.intOpt("concurrency"); ok && cv > 0 {
			concurrency = cv
		}
		if concurrency > len(missing) {
			concurrency = len(missing)
		}
		ch := make(chan int, len(missing))
		for _, idx := range missing {
			ch <- idx
		}
		close(ch)

		var wg sync.WaitGroup
		var errMu sync.Mutex
		var firstErr error
		for w := 0; w < concurrency; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for idx := range ch {
					errMu.Lock()
					failed := firstErr != nil
					errMu.Unlock()
					if failed {
						return
					}
					offset := int64(idx) * actualPartSize
					length := actualPartSize
					if offset+length > totalBytes {
						length = totalBytes - offset
					}
					f, err := os.Open(zipPath)
					if err != nil {
						errMu.Lock()
						if firstErr == nil {
							firstErr = err
						}
						errMu.Unlock()
						return
					}
					chunk := make([]byte, length)
					_, rerr := f.ReadAt(chunk, offset)
					_ = f.Close()
					if rerr != nil && rerr != io.EOF {
						errMu.Lock()
						if firstErr == nil {
							firstErr = rerr
						}
						errMu.Unlock()
						return
					}
					endpoint := fmt.Sprintf("%s/api/v1/imports/%s/parts/%d", c.URL, jobID, idx)
					var lastErr string
					okUpload := false
					for attempt := 0; attempt < 3; attempt++ {
						stCode, resp, uerr := putRawChunk(endpoint, c.Token, chunk)
						if uerr == nil && stCode < 400 {
							okUpload = true
							break
						}
						if uerr != nil {
							lastErr = uerr.Error()
						} else {
							lastErr = fmt.Sprintf("HTTP %d: %v", stCode, resp)
							if stCode >= 400 && stCode < 500 {
								break
							}
						}
						time.Sleep(time.Duration(300*(attempt+1)) * time.Millisecond)
					}
					if !okUpload {
						errMu.Lock()
						if firstErr == nil {
							firstErr = fmt.Errorf("分片 %d 上传失败: %s", idx, lastErr)
						}
						errMu.Unlock()
						return
					}
				}
			}()
		}
		wg.Wait()
		if firstErr != nil {
			die(firstErr.Error(), 1)
		}
	}

	st, jobPayload := c.request("POST", "/api/v1/imports/"+jobID+"/complete", nil)
	job, ok := jobPayload.(map[string]any)
	if st >= 400 || !ok {
		emit(st, jobPayload)
		return
	}
	_ = os.Remove(cacheFile)

	if a.flag("no-wait") {
		emit(st, job)
		return
	}

	lastPhase := ""
	for {
		statusStr, _ := job["status"].(string)
		if statusStr == "done" || statusStr == "failed" {
			break
		}
		phaseLine := fmt.Sprintf("%v: %v (%v/%v)", job["status"], job["phase"], job["done"], job["total"])
		if phaseLine != lastPhase {
			fmt.Fprintf(os.Stderr, "# %s\n", phaseLine)
			lastPhase = phaseLine
		}
		time.Sleep(500 * time.Millisecond)
		st, jobPayload = c.request("GET", "/api/v1/imports/"+jobID, nil)
		job, ok = jobPayload.(map[string]any)
		if st >= 400 || !ok {
			emit(st, jobPayload)
			return
		}
	}

	if job["status"] == "done" {
		emit(200, job)
	} else {
		emit(400, job)
	}
}

func cmdImports(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/imports", nil)
	emit(st, payload)
}

func cmdImportStatus(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("GET", "/api/v1/imports/"+id, nil)
	emit(st, payload)
}

func cmdImportCancel(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	id := a.requirePos(0, "id")
	st, payload := c.request("DELETE", "/api/v1/imports/"+id, nil)
	emit(st, payload)
}
