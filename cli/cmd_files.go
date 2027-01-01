package main

import (
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"time"
)

func cmdUpload(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "page"},
		{name: "path"},
		{name: "name"},
		{name: "type"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	file := a.requirePos(0, "file")
	if a.str("page") != "" && a.str("scope") != "" {
		die("--scope 与 --page 不能同时指定。", 2)
	}
	scope := "personal"
	if a.str("page") != "" {
		scope = scopeOfPage(c, a.str("page"))
	} else if a.str("scope") != "" {
		scope = a.str("scope")
	}
	st, payload := uploadFile(c, scope, file, a.str("path"), a.str("name"), a.str("type"))
	emit(st, payload)
}

func cmdDownload(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "path"},
		{name: "out"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	scope := a.strDefault("scope", "personal")
	remotePath := a.requireFlag("path")
	endpoint := fmt.Sprintf("%s/api/v1/files/%s?path=%s", c.URL, url.PathEscape(scope), url.QueryEscape(remotePath))
	req, err := http.NewRequest("GET", endpoint, nil)
	if err != nil {
		die(fmt.Sprintf("构造下载请求失败: %v", err), 2)
	}
	c.applyAuthHeaders(req.Header)
	req.Header.Set("User-Agent", "heinote-cli/"+Version)

	httpClient := &http.Client{Timeout: 600 * time.Second}
	res, err := httpClient.Do(req)
	if err != nil {
		die(fmt.Sprintf("无法连接 %s: %v", c.URL, err), 2)
	}
	defer res.Body.Close()
	c.observeServerVersion(res.Header)
	logStatus("# GET /api/v1/files/%s -> %d", scope, res.StatusCode)
	if res.StatusCode != 200 {
		data, _ := io.ReadAll(res.Body)
		emit(res.StatusCode, decodePayload(data))
		return
	}
	if outPath := a.str("out"); outPath != "" {
		target := expandHome(outPath)
		f, err := os.Create(target)
		if err != nil {
			die(fmt.Sprintf("创建文件失败: %v", err), 2)
		}
		written, copyErr := io.Copy(f, res.Body)
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(target)
			die(fmt.Sprintf("写入文件失败: %v", copyErr), 2)
		}
		emit(200, map[string]any{"saved": target, "bytes": written})
		return
	}
	_, _ = io.Copy(os.Stdout, res.Body)
}

func cmdFiles(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "scope"},
		{name: "sort"},
		{name: "category"},
		{name: "q"},
		{name: "limit"},
		{name: "offset"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	scope := a.strDefault("scope", "personal")
	q := url.Values{}
	if v := a.str("sort"); v != "" {
		q.Set("sort", v)
	}
	if v := a.str("category"); v != "" {
		q.Set("category", v)
	}
	if v := a.str("q"); v != "" {
		q.Set("q", v)
	}
	if v, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(v))
	}
	if v, ok := a.intOpt("offset"); ok {
		q.Set("offset", strconv.Itoa(v))
	}
	path := fmt.Sprintf("/api/v1/files/%s/list", url.PathEscape(scope))
	if encoded := q.Encode(); encoded != "" {
		path += "?" + encoded
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}
