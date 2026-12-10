package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

func openBrowser(targetURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", targetURL).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", targetURL).Start()
	default:
		return exec.Command("xdg-open", targetURL).Start()
	}
}

func cmdConfig(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "url"},
		{name: "token"},
		{name: "instance"},
		{name: "agent"},
		{name: "show", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	if a.flag("show") {
		tokState := "未设置"
		if c.Token != "" {
			tokState = "已设置"
		}
		emit(200, map[string]any{
			"HEINOTE_URL":         c.URL,
			"urlSource":           c.URLSource,
			"instance":            c.InstanceName,
			"agent":               c.AgentName,
			"agentSource":         c.AgentSource,
			"HEINOTE_TOKEN":       tokState,
			"tokenSource":         c.TokenSource,
			"HEINOTE_AUTO_UPDATE": c.AutoUpdate,
			"configFile":          profilesConfigPath(),
			"envFile":             envFilePath(),
		})
		return
	}
	if !a.has("url") && !a.has("token") && !a.has("instance") && !a.has("agent") {
		die("config 需要 --url / --token / --instance / --agent，或 --show 查看当前生效值。", 2)
	}
	if a.has("instance") || a.has("agent") {
		instKey := strings.TrimSpace(a.str("instance"))
		if instKey != "" {
			instKey = validateProfileKey("实例", instKey)
		}
		agentKey := strings.TrimSpace(a.str("agent"))
		if agentKey != "" {
			agentKey = validateProfileKey("Agent", agentKey)
		}
		targetURL := strings.TrimSpace(a.str("url"))
		if targetURL == "" {
			targetURL = c.URL
		}
		tok := strings.TrimSpace(a.str("token"))
		savedInst, savedAgent, saveErr := saveProfileCredential(instKey, targetURL, agentKey, nil, tok, "")
		if saveErr != nil {
			die(saveErr.Error(), 2)
		}
		fmt.Fprintf(os.Stderr, "# 已写入 %s (instance=%s, agent=%s)\n", profilesConfigPath(), savedInst, savedAgent)
		emit(200, map[string]any{
			"savedTo":  profilesConfigPath(),
			"instance": savedInst,
			"agent":    savedAgent,
			"url":      normalizeOrigin(targetURL),
		})
		return
	}
	var urlPtr, tokenPtr *string
	var saved []string
	if a.has("url") && a.str("url") != "" {
		v := a.str("url")
		urlPtr = &v
		saved = append(saved, "HEINOTE_URL")
	}
	if a.has("token") && a.str("token") != "" {
		v := a.str("token")
		tokenPtr = &v
		saved = append(saved, "HEINOTE_TOKEN")
	}
	if len(saved) == 0 {
		die("config 需要非空的 --url / --token。", 2)
	}
	saveConfig(urlPtr, tokenPtr)
	fmt.Fprintf(os.Stderr, "# 已写入 %s\n", envFilePath())
	emit(200, map[string]any{"saved": saved})
}

func cmdAuthRequest(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "name"},
		{name: "display-name"},
		{name: "avatar"},
		{name: "avatar-file"},
		{name: "scopes"},
		{name: "instance"},
		{name: "agent"},
		{name: "access"},
		{name: "webhook-url"},
		{name: "webhook-events"},
		{name: "timeout"},
		{name: "interval"},
		{name: "open", isBool: true},
		{name: "no-open", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}

	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}

	instanceKey := strings.TrimSpace(a.str("instance"))
	if instanceKey != "" {
		instanceKey = validateProfileKey("实例", instanceKey)
	} else {
		instanceKey = c.InstanceName
	}
	targetURL := c.URL
	if instanceKey != "" {
		if entry, ok := pc.Instances[instanceKey]; ok && strings.TrimSpace(entry.URL) != "" && globalURL == "" {
			targetURL = normalizeOrigin(entry.URL)
		}
	}

	agentKey := strings.TrimSpace(a.str("agent"))
	if agentKey != "" {
		agentKey = validateProfileKey("Agent", agentKey)
	} else if globalAgent != "" {
		agentKey = validateProfileKey("Agent", globalAgent)
	} else if c.AgentName != "" && c.AgentName != "default" {
		agentKey = c.AgentName
	}

	var savedProfile AgentProfile
	hasSavedProfile := false
	if agentKey != "" {
		if p, ok := pc.Agents[agentKey]; ok {
			savedProfile = p
			hasSavedProfile = true
		}
	}

	name := strings.TrimSpace(a.str("name"))
	if name == "" && hasSavedProfile {
		name = strings.TrimSpace(savedProfile.Name)
	}
	if name == "" && agentKey != "" {
		name = agentKey
	}
	if name == "" {
		die("auth-request 需要 --name <NAME>（或 --agent <已保存档案>）", 2)
	}

	displayName := strings.TrimSpace(a.str("display-name"))
	if displayName == "" && hasSavedProfile {
		displayName = strings.TrimSpace(savedProfile.DisplayName)
	}

	avatar := strings.TrimSpace(a.str("avatar"))
	if avatar == "" && hasSavedProfile {
		avatar = strings.TrimSpace(savedProfile.Avatar)
	}

	avatarFile := strings.TrimSpace(a.str("avatar-file"))
	if avatarFile == "" && hasSavedProfile {
		avatarFile = strings.TrimSpace(savedProfile.AvatarFile)
	}

	access := strings.TrimSpace(a.str("access"))
	if access == "" && hasSavedProfile && savedProfile.Access != "" {
		access = savedProfile.Access
	}
	if access == "" {
		access = "write"
	}
	if access != "read" && access != "write" {
		die("参数 --access 仅支持 read 或 write", 2)
	}

	timeoutSec := 540
	if tv, ok := a.intOpt("timeout"); ok {
		timeoutSec = tv
	}
	intervalSec := 3.0
	if iv, ok := a.floatOpt("interval"); ok && iv > 0 {
		intervalSec = iv
	}
	shouldOpen := c.URLSource != "desktop_runtime"
	if a.flag("no-open") {
		shouldOpen = false
	} else if a.has("open") {
		shouldOpen = a.flag("open")
	}

	reqBody := map[string]any{"name": name, "access": access}
	if displayName != "" {
		reqBody["displayName"] = displayName
	}
	if avatar != "" {
		reqBody["avatar"] = avatar
	}
	if avatarFile != "" {
		dataURL, encErr := encodeAvatarDataURL(avatarFile)
		if encErr != nil {
			die(encErr.Error(), 2)
		}
		reqBody["avatarData"] = dataURL
	}
	if scopesRaw := strings.TrimSpace(a.str("scopes")); scopesRaw != "" {
		var scopes []string
		for _, part := range strings.Split(scopesRaw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				scopes = append(scopes, p)
			}
		}
		if len(scopes) > 0 {
			reqBody["requestedScopes"] = scopes
		}
	}
	if a.str("webhook-url") != "" {
		reqBody["webhookUrl"] = a.str("webhook-url")
	}
	if evRaw := a.str("webhook-events"); evRaw != "" {
		var events []string
		for _, part := range strings.Split(evRaw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				events = append(events, p)
			}
		}
		if len(events) > 0 {
			reqBody["webhookEvents"] = events
		}
	}

	st, createdPayload, hdr := anonRequest(targetURL, "POST", "/api/v1/auth/requests", reqBody)
	c.observeServerVersion(hdr)
	created, ok := createdPayload.(map[string]any)
	if st != 201 || !ok {
		emit(st, createdPayload)
	}
	requestID, _ := created["id"].(string)
	verifyURL, _ := created["verificationUrl"].(string)
	fmt.Fprintf(os.Stderr, "# 授权页: %s\n", verifyURL)
	if shouldOpen {
		if err := openBrowser(verifyURL); err != nil {
			fmt.Fprintf(os.Stderr, "# 自动打开失败（请手动访问上面的链接）: %v\n", err)
		} else {
			fmt.Fprintln(os.Stderr, "# 已在浏览器打开授权页，等待用户批准…")
		}
	} else if c.URLSource == "desktop_runtime" {
		fmt.Fprintln(os.Stderr, "# 已发现本机小黑笔记桌面端：请在桌面窗口弹窗或「设置 → Agent 令牌」中点「批准」，等待批准中…")
	} else {
		fmt.Fprintln(os.Stderr, "# 请把上面的链接发给已登录用户打开并批准。")
	}

	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	sleepDur := time.Duration(intervalSec * float64(time.Second))
	for time.Now().Before(deadline) {
		time.Sleep(sleepDur)
		pollSt, polledPayload, _ := anonRequest(targetURL, "GET", "/api/v1/auth/requests/"+requestID, nil)
		polled, ok := polledPayload.(map[string]any)
		state := ""
		if ok {
			state, _ = polled["status"].(string)
		}
		if state == "pending" {
			continue
		}
		if state == "approved" {
			token, _ := polled["token"].(string)
			if token == "" {
				die("请求已批准但令牌未下发（token 只在首次轮询返回一次）。若你之前已拿过，直接用它；否则请用户在设置里重建。", 2)
			}
			ws, _ := polled["webhookSecret"].(string)
			profile := &AgentProfile{
				Name:        name,
				DisplayName: displayName,
				Avatar:      avatar,
				AvatarFile:  avatarFile,
				Access:      access,
			}
			savedInst, savedAgent, saveErr := saveProfileCredential(instanceKey, targetURL, agentKey, profile, token, ws)
			if saveErr != nil {
				die(saveErr.Error(), 2)
			}
			fmt.Fprintf(os.Stderr, "# 令牌已保存到 %s (instance=%s, agent=%s)\n", profilesConfigPath(), savedInst, savedAgent)
			out := map[string]any{
				"status":   "approved",
				"savedTo":  profilesConfigPath(),
				"instance": savedInst,
				"agent":    savedAgent,
				"url":      normalizeOrigin(targetURL),
			}
			if ws != "" {
				out["webhookSecret"] = ws
			}
			if wu, _ := polled["webhookUrl"].(string); wu != "" {
				out["webhookUrl"] = wu
			}
			if we, exists := polled["webhookEvents"]; exists && we != nil {
				out["webhookEvents"] = we
			}
			emit(pollSt, out)
			return
		}
		emit(pollSt, polledPayload)
		return
	}
	die(fmt.Sprintf("超时未获处理（%d 秒）。用户未及时打开链接，或请求已过期。", timeoutSec), 1)
}

func cmdReq(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "data"},
		{name: "request-id"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	method := strings.ToUpper(a.requirePos(0, "method"))
	rawPath := a.requirePos(1, "path")
	path := rawPath
	if !strings.HasPrefix(path, "/api/v1") {
		if strings.HasPrefix(path, "/") {
			path = "/api/v1" + path
		} else {
			path = "/api/v1/" + path
		}
	}
	var body any
	if a.has("data") {
		body = readJSON(a.str("data"))
	}
	if m, ok := body.(map[string]any); ok && a.str("request-id") != "" {
		if a.str("request-id") == "auto" {
			m["requestId"] = makeRequestID(method, path, m)
		} else {
			m["requestId"] = a.str("request-id")
		}
	}
	st, payload := c.request(method, path, body)
	emit(st, payload)
}

func cmdDoctor(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	exePath, _ := os.Executable()
	if resolved, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = resolved
	}
	hints := []string{}
	result := map[string]any{
		"ok":              false,
		"cliVersion":      Version,
		"platform":        runtime.GOOS + "/" + runtime.GOARCH,
		"binaryPath":      exePath,
		"configFile":      profilesConfigPath(),
		"envFile":         envFilePath(),
		"url":             c.URL,
		"urlSource":       c.URLSource,
		"instance":        c.InstanceName,
		"agent":           c.AgentName,
		"tokenSource":     c.TokenSource,
		"autoUpdate":      c.AutoUpdate,
		"tokenConfigured": c.Token != "",
		"serverReachable": false,
		"authValid":       false,
	}

	httpClient := &http.Client{Timeout: 8 * time.Second}
	if res, err := httpClient.Get(c.URL + "/api/version"); err != nil {
		result["serverError"] = err.Error()
		hints = append(hints, fmt.Sprintf("无法连接服务 %s：请确认小黑笔记服务已启动，或用 `heinote config --url <地址>` 修正。", c.URL))
	} else {
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode == 200 {
			result["serverReachable"] = true
			var ver map[string]any
			if json.Unmarshal(raw, &ver) == nil {
				if sv, ok := ver["version"].(string); ok {
					result["serverVersion"] = sv
					updateAvail := isNewerVersion(sv, Version)
					result["updateAvailable"] = updateAvail
					if updateAvail {
						hints = append(hints, fmt.Sprintf("发现新版本 %s（当前 %s），可运行 `heinote self-update` 立即更新。", sv, Version))
					}
				}
			}
		} else {
			result["serverError"] = fmt.Sprintf("HTTP %d", res.StatusCode)
			hints = append(hints, fmt.Sprintf("服务 %s/api/version 返回 HTTP %d，请检查地址是否正确。", c.URL, res.StatusCode))
		}
	}

	if c.Token == "" {
		hints = append(hints, "未配置 HEINOTE_TOKEN：运行 `heinote auth-request --name \"MyAgent\"` 一键申请访问令牌。")
	} else if result["serverReachable"] == true {
		req, _ := http.NewRequest("GET", c.URL+"/api/v1/spaces", nil)
		req.Header.Set("Authorization", "Bearer "+c.Token)
		req.Header.Set("User-Agent", "heinote-cli/"+Version)
		if res, err := httpClient.Do(req); err != nil {
			result["authError"] = err.Error()
		} else {
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode == 200 {
				result["authValid"] = true
				if arr, ok := decodePayload(raw).([]any); ok {
					result["spacesCount"] = len(arr)
				}
				// Also inspect current token's webhook status (non-fatal).
				wReq, _ := http.NewRequest("GET", c.URL+"/api/v1/webhook", nil)
				wReq.Header.Set("Authorization", "Bearer "+c.Token)
				wReq.Header.Set("User-Agent", "heinote-cli/"+Version)
				if wRes, wErr := httpClient.Do(wReq); wErr == nil {
					wRaw, _ := io.ReadAll(wRes.Body)
					_ = wRes.Body.Close()
					if wRes.StatusCode == 200 {
						result["webhook"] = decodePayload(wRaw)
					}
				}
			} else if res.StatusCode == 401 {
				result["authError"] = "HTTP 401"
				hints = append(hints, "令牌无效或已撤销（401）：请重新运行 `heinote auth-request --name \"MyAgent\"` 或在设置页重建令牌。")
			} else {
				result["authError"] = fmt.Sprintf("HTTP %d", res.StatusCode)
			}
		}
	}

	ok := result["serverReachable"] == true && result["authValid"] == true
	result["ok"] = ok
	if len(hints) > 0 {
		result["hints"] = hints
	}
	emit(200, result)
}
