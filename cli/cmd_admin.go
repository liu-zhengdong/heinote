package main

import (
	"net/url"
	"strconv"
)

func cmdAdminOverview(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/admin/overview", nil)
	emit(st, payload)
}

func cmdAdminAnalytics(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "days", choices: []string{"7", "30", "90"}},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	path := "/api/v1/admin/analytics"
	if days := a.str("days"); days != "" {
		path += "?days=" + url.QueryEscape(days)
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}

func cmdAdminUsers(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/admin/users", nil)
	emit(st, payload)
}

func cmdAdminUser(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	userID := a.requirePos(0, "user_id")
	st, payload := c.request("GET", "/api/v1/admin/users/"+url.PathEscape(userID), nil)
	emit(st, payload)
}

func cmdAdminTeams(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/admin/teams", nil)
	emit(st, payload)
}

func cmdAdminTeam(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, nil)
	if err != nil {
		die(err.Error(), 2)
	}
	spaceID := a.requirePos(0, "space_id")
	st, payload := c.request("GET", "/api/v1/admin/teams/"+url.PathEscape(spaceID), nil)
	emit(st, payload)
}

func cmdAdminSettings(c *Client, rawArgs []string) {
	if _, err := parseFlags(rawArgs, nil); err != nil {
		die(err.Error(), 2)
	}
	st, payload := c.request("GET", "/api/v1/admin/settings", nil)
	emit(st, payload)
}

func cmdAdminAudit(c *Client, rawArgs []string) {
	a, err := parseFlags(rawArgs, []flagSpec{
		{name: "limit"},
		{name: "action"},
	})
	if err != nil {
		die(err.Error(), 2)
	}
	q := url.Values{}
	if lim, ok := a.intOpt("limit"); ok {
		q.Set("limit", strconv.Itoa(lim))
	}
	if action := a.str("action"); action != "" {
		q.Set("action", action)
	}
	path := "/api/v1/admin/audit-logs"
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	st, payload := c.request("GET", path, nil)
	emit(st, payload)
}
