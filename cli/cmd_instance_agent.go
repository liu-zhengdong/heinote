package main

import (
	"fmt"
	"net/url"
	"sort"
	"strings"
)

func cmdInstance(_ *Client, rawArgs []string) {
	action := "list"
	rest := rawArgs
	if len(rawArgs) > 0 && !strings.HasPrefix(rawArgs[0], "-") {
		action = rawArgs[0]
		rest = rawArgs[1:]
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}
	switch action {
	case "list", "ls":
		keys := make([]string, 0, len(pc.Instances))
		for k := range pc.Instances {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		items := make([]map[string]any, 0, len(keys))
		for _, k := range keys {
			agentKeys := make([]string, 0, len(pc.Credentials[k]))
			for ak, cred := range pc.Credentials[k] {
				if strings.TrimSpace(cred.Token) != "" {
					agentKeys = append(agentKeys, ak)
				}
			}
			sort.Strings(agentKeys)
			items = append(items, map[string]any{
				"name":           k,
				"url":            pc.Instances[k].URL,
				"isDefault":      k == pc.DefaultInstance,
				"hasDeviceToken": strings.TrimSpace(pc.Instances[k].Token) != "",
				"agents":         agentKeys,
			})
		}
		emit(200, map[string]any{
			"defaultInstance": pc.DefaultInstance,
			"instances":       items,
			"configFile":      profilesConfigPath(),
		})
	case "add", "set":
		a, err := parseFlags(rest, []flagSpec{
			{name: "url", required: true},
			{name: "default", isBool: true},
		})
		if err != nil {
			die(err.Error(), 2)
		}
		name := validateProfileKey("实例", a.requirePos(0, "name"))
		normURL := normalizeOrigin(a.requireFlag("url"))
		if !strings.HasPrefix(normURL, "http://") && !strings.HasPrefix(normURL, "https://") {
			die("实例地址必须以 http:// 或 https:// 开头", 2)
		}
		entry := pc.Instances[name]
		entry.URL = normURL
		pc.Instances[name] = entry
		if a.flag("default") || pc.DefaultInstance == "" {
			pc.DefaultInstance = name
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{
			"saved":           name,
			"url":             normURL,
			"defaultInstance": pc.DefaultInstance,
			"configFile":      profilesConfigPath(),
		})
	case "use":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		name := a.requirePos(0, "name")
		if _, ok := pc.Instances[name]; !ok {
			die(fmt.Sprintf("实例 %q 不存在", name), 2)
		}
		pc.DefaultInstance = name
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"defaultInstance": name, "url": pc.Instances[name].URL})
	case "remove", "rm", "delete":
		a, err := parseFlags(rest, nil)
		if err != nil {
			die(err.Error(), 2)
		}
		name := a.requirePos(0, "name")
		if _, ok := pc.Instances[name]; !ok {
			die(fmt.Sprintf("实例 %q 不存在", name), 2)
		}
		delete(pc.Instances, name)
		delete(pc.Credentials, name)
		if pc.DefaultInstance == name {
			pc.DefaultInstance = ""
			for k := range pc.Instances {
				if pc.DefaultInstance == "" || k < pc.DefaultInstance {
					pc.DefaultInstance = k
				}
			}
		}
		if err := saveProfilesConfig(pc); err != nil {
			die(err.Error(), 2)
		}
		emit(200, map[string]any{"removed": name, "defaultInstance": pc.DefaultInstance})
	default:
		die(fmt.Sprintf("未知 instance 子操作: %s（支持 list / add / use / remove）", action), 2)
	}
}

func cmdAgent(_ *Client, rawArgs []string) {
	action := "list"
	rest := rawArgs
	if len(rawArgs) > 0 && !strings.HasPrefix(rawArgs[0], "-") {
		action = rawArgs[0]
		rest = rawArgs[1:]
	}
	pc, err := loadProfilesConfig()
	if err != nil {
		die(err.Error(), 2)
	}
	switch action {
	case "scan":
		cmdAgentScan(rest)
		return
	case "serve", "start", "run":
		cmdAgentServe(rest)
		return
	case "status":
		cmdAgentStatus(rest)
		return
	case "rescan":
		cmdAgentRescan(rest)
		return
	case "cancel":
		cmdAgentCancel(rest)
		return
	case "list", "ls":
		listAgentProfiles(pc)
	case "set", "add":
		setAgentProfile(pc, rest)
	case "use":
		useAgentProfile(pc, rest)
	case "remove", "rm", "delete":
		removeAgentProfile(pc, rest)
	default:
		die(fmt.Sprintf("未知 agent 子操作: %s（支持 list / set / use / remove）", action), 2)
	}
}

func listAgentProfiles(pc *ProfilesConfig) {
	keys := make([]string, 0, len(pc.Agents))
	for k := range pc.Agents {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	items := make([]map[string]any, 0, len(keys))
	for _, k := range keys {
		p := pc.Agents[k]
		var insts []string
		for instName, agentMap := range pc.Credentials {
			if strings.TrimSpace(agentMap[k].Token) != "" {
				insts = append(insts, instName)
			}
		}
		sort.Strings(insts)
		items = append(items, map[string]any{
			"key":         k,
			"name":        p.Name,
			"displayName": p.DisplayName,
			"avatar":      p.Avatar,
			"avatarFile":  p.AvatarFile,
			"access":      p.Access,
			"profileIds":  p.ProfileIDs,
			"isDefault":   k == pc.DefaultAgent,
			"instances":   insts,
		})
	}
	emit(200, map[string]any{
		"defaultAgent": pc.DefaultAgent,
		"agents":       items,
		"configFile":   profilesConfigPath(),
	})
}

func setAgentProfile(pc *ProfilesConfig, rest []string) {
	a, err := parseFlags(rest, []flagSpec{
		{name: "name"},
		{name: "display-name"},
		{name: "avatar"},
		{name: "avatar-file"},
		{name: "access", choices: []string{"read", "write"}},
		{name: "default", isBool: true},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	key := validateProfileKey("Agent", a.requirePos(0, "key"))
	a.checkChoice("access", "read", "write")
	p := pc.Agents[key]
	if a.has("name") {
		p.Name = strings.TrimSpace(a.str("name"))
	}
	if p.Name == "" {
		p.Name = key
	}
	if a.has("display-name") {
		p.DisplayName = strings.TrimSpace(a.str("display-name"))
	}
	if a.has("avatar") {
		p.Avatar = strings.TrimSpace(a.str("avatar"))
	}
	if a.has("avatar-file") {
		p.AvatarFile = strings.TrimSpace(a.str("avatar-file"))
		if p.AvatarFile != "" {
			if _, err := encodeAvatarDataURL(p.AvatarFile); err != nil {
				die(err.Error(), 2)
			}
		}
	}
	if a.has("access") {
		p.Access = strings.TrimSpace(a.str("access"))
	}
	pc.Agents[key] = p
	if a.flag("default") || pc.DefaultAgent == "" {
		pc.DefaultAgent = key
	}
	if err := saveProfilesConfig(pc); err != nil {
		die(err.Error(), 2)
	}
	emit(200, map[string]any{
		"saved":        key,
		"profile":      p,
		"defaultAgent": pc.DefaultAgent,
		"configFile":   profilesConfigPath(),
	})
}

func useAgentProfile(pc *ProfilesConfig, rest []string) {
	a, err := parseFlags(rest, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	key := a.requirePos(0, "key")
	if _, ok := pc.Agents[key]; !ok {
		die(fmt.Sprintf("Agent 档案 %q 不存在", key), 2)
	}
	pc.DefaultAgent = key
	if err := saveProfilesConfig(pc); err != nil {
		die(err.Error(), 2)
	}
	emit(200, map[string]any{"defaultAgent": key, "profile": pc.Agents[key]})
}

func removeAgentProfile(pc *ProfilesConfig, rest []string) {
	a, err := parseFlags(rest, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	key := a.requirePos(0, "key")
	delete(pc.Agents, key)
	for instKey, agentMap := range pc.Credentials {
		delete(agentMap, key)
		if len(agentMap) == 0 {
			delete(pc.Credentials, instKey)
		}
	}
	if pc.DefaultAgent == key {
		pc.DefaultAgent = ""
		for k := range pc.Agents {
			if pc.DefaultAgent == "" || k < pc.DefaultAgent {
				pc.DefaultAgent = k
			}
		}
	}
	if err := saveProfilesConfig(pc); err != nil {
		die(err.Error(), 2)
	}
	emit(200, map[string]any{"removed": key, "defaultAgent": pc.DefaultAgent})
}

func cmdAgents(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "space"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	path := "/api/v1/agents"
	if sp := strings.TrimSpace(a.str("space")); sp != "" {
		path += "?space=" + url.QueryEscape(sp)
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}
