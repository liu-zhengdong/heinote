package main

import (
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

func openBrowser(targetURL string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", targetURL).Start()
	case "windows":
		return exec.Command("cmd", "/c", "start", "", targetURL).Start()
	default:
		return exec.Command("xdg-open", targetURL).Start()
	}
}

func cmdConfig(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "url"},
		{name: "token"},
		{name: "show", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	if a.flag("show") {
		cfg := loadConfig()
		u := cfg["HEINOTE_URL"]
		if u == "" {
			u = defaultURL
		}
		tokState := "未设置"
		if cfg["HEINOTE_TOKEN"] != "" {
			tokState = "已设置"
		}
		emit(200, map[string]any{
			"HEINOTE_URL":         u,
			"HEINOTE_TOKEN":       tokState,
			"HEINOTE_AUTO_UPDATE": c.AutoUpdate,
			"envFile":             envFilePath(),
		})
		return
	}
	if !a.has("url") && !a.has("token") {
		die("config 需要 --url / --token，或 --show 查看当前生效值。", 2)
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
	name := a.requireFlag("name")
	access := a.strDefault("access", "write")
	a.checkChoice("access", "read", "write")
	timeoutSec := 540
	if tv, ok := a.intOpt("timeout"); ok {
		timeoutSec = tv
	}
	intervalSec := 3.0
	if iv, ok := a.floatOpt("interval"); ok && iv > 0 {
		intervalSec = iv
	}
	shouldOpen := true
	if a.flag("no-open") {
		shouldOpen = false
	} else if a.has("open") {
		shouldOpen = a.flag("open")
	}

	reqBody := map[string]any{"name": name, "access": access}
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

	st, createdPayload, hdr := anonRequest(c.URL, "POST", "/api/v1/auth/requests", reqBody)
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
	} else {
		fmt.Fprintln(os.Stderr, "# 请把上面的链接发给已登录用户打开并批准。")
	}

	deadline := time.Now().Add(time.Duration(timeoutSec) * time.Second)
	sleepDur := time.Duration(intervalSec * float64(time.Second))
	for time.Now().Before(deadline) {
		time.Sleep(sleepDur)
		pollSt, polledPayload, _ := anonRequest(c.URL, "GET", "/api/v1/auth/requests/"+requestID, nil)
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
			u := c.URL
			saveConfig(&u, &token)
			fmt.Fprintf(os.Stderr, "# 令牌已保存到 %s\n", envFilePath())
			out := map[string]any{"status": "approved", "savedTo": envFilePath()}
			if ws, _ := polled["webhookSecret"].(string); ws != "" {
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
