package api

import (
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
	"github.com/liu-zhengdong/heinote/backend/internal/store"
)

func (rt *Router) registerFileRoutes() {
	rt.handle("GET /api/files/{scope}/list", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		var scope string
		err = rt.cfg.Store.WithLock(func() error {
			var e error
			scope, e = rt.cfg.Store.ScopeQ(rt.cfg.Store.DB, who, r.PathValue("scope"), false)
			return e
		})
		if err != nil {
			return err
		}
		files, err := rt.cfg.Store.Files.List(scope)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, files)
		return nil
	})

	rt.handle("PUT /api/files/{scope}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		var scope string
		err = rt.cfg.Store.WithLock(func() error {
			var e error
			scope, e = rt.cfg.Store.ScopeQ(rt.cfg.Store.DB, who, r.PathValue("scope"), true)
			return e
		})
		if err != nil {
			return err
		}
		filePath := strings.TrimSpace(r.URL.Query().Get("path"))
		if filePath == "" || strings.Contains(filePath, "..") {
			return httpx.Fail(400, "文件路径无效。", "bad_request")
		}
		ct := r.Header.Get("Content-Type")
		if ct == "" {
			ct = "application/octet-stream"
		}
		limits := store.CurrentFileUploadLimits()
		hash, size, err := rt.cfg.Store.Files.WriteBlob(r.Body, limits.MaxFileBytes)
		if err != nil {
			return err
		}
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			return rt.cfg.Store.Files.IndexFile(tx, scope, filePath, ct, size, hash)
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, map[string]any{
			"scope": r.PathValue("scope"),
			"path":  filePath,
			"type":  ct,
			"size":  size,
			"hash":  hash,
		})
		return nil
	})

	rt.handle("GET /api/files/{scope}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		var scope string
		err = rt.cfg.Store.WithLock(func() error {
			var e error
			scope, e = rt.cfg.Store.ScopeQ(rt.cfg.Store.DB, who, r.PathValue("scope"), false)
			return e
		})
		if err != nil {
			return err
		}
		filePath := strings.TrimSpace(r.URL.Query().Get("path"))
		if filePath == "" {
			return httpx.Fail(400, "缺少文件路径。", "bad_request")
		}
		meta, err := rt.cfg.Store.Files.Stat(scope, filePath)
		if err != nil {
			return err
		}
		if meta == nil {
			return httpx.Fail(404, "文件不存在。", "not_found")
		}
		f, err := os.Open(meta.Location)
		if err != nil {
			return httpx.Fail(404, "文件内容缺失。", "not_found")
		}
		defer f.Close()
		w.Header().Set("Content-Type", meta.Type)
		w.Header().Set("ETag", fmt.Sprintf(`"%s"`, meta.Hash))
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		w.Header().Set("Content-Disposition", "attachment")
		w.WriteHeader(200)
		_, _ = io.Copy(w, f)
		return nil
	})
}

func (rt *Router) registerTokenRoutes() {
	rt.handle("GET /api/tokens", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		out := make([]map[string]any, 0)
		err = rt.cfg.Store.WithLock(func() error {
			rows, err := rt.cfg.Store.DB.Query(`
				SELECT id, name, display_name, avatar, access, created_at, last_used_at, embed, admin_read
				FROM tokens WHERE user_id=? ORDER BY created_at DESC
			`, who.User.ID)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id, name, access, createdAt string
				var displayName, avatar, lastUsed sql.NullString
				var embed, adminRead int
				if rows.Scan(&id, &name, &displayName, &avatar, &access, &createdAt, &lastUsed, &embed, &adminRead) == nil {
					dn := name
					if displayName.Valid {
						dn = displayName.String
					}
					av := "initial"
					if avatar.Valid {
						av = avatar.String
					}
					var lu any
					if lastUsed.Valid {
						lu = lastUsed.String
					}
					out = append(out, map[string]any{
						"id":          id,
						"name":        name,
						"displayName": dn,
						"avatar":      av,
						"access":      access,
						"createdAt":   createdAt,
						"lastUsedAt":  lu,
						"embed":       embed == 1,
						"adminRead":   adminRead == 1,
					})
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, out)
		return nil
	})

	rt.handle("POST /api/tokens", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		var body struct {
			Name        string `json:"name"`
			DisplayName string `json:"displayName"`
			Access      string `json:"access"`
			Embed       bool   `json:"embed"`
			AdminRead   bool   `json:"adminRead"`
		}
		if err := httpx.ReadJSON(r, 1<<20, &body); err != nil {
			return err
		}
		name := strings.TrimSpace(body.Name)
		if name == "" || len(name) > 100 {
			return httpx.Fail(400, "令牌名称无效。", "bad_request")
		}
		if body.Access == "" {
			body.Access = "write"
		}
		if body.Access != "read" && body.Access != "write" {
			return httpx.Fail(400, "权限级别无效。", "bad_request")
		}
		rawToken := "hn_" + httpx.RandomSecret()
		tokenID := httpx.NewUUID()
		dn := strings.TrimSpace(body.DisplayName)
		if dn == "" {
			dn = name
		}
		nowISO := httpx.NowISO()
		embedFlag := 0
		if body.Embed {
			embedFlag = 1
		}
		adminReadFlag := 0
		if body.AdminRead && who.User.SiteRole == "admin" {
			adminReadFlag = 1
		}
		err = rt.cfg.Store.WithLock(func() error {
			_, err := rt.cfg.Store.DB.Exec(`
				INSERT INTO tokens(id,hash,user_id,name,display_name,avatar,access,created_at,embed,admin_read)
				VALUES(?,?,?,?,?,?,?,?,?,?)
			`, tokenID, httpx.SHA256Hex(rawToken), who.User.ID, name, dn, "initial", body.Access, nowISO, embedFlag, adminReadFlag)
			return err
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 201, map[string]any{
			"id":          tokenID,
			"token":       rawToken,
			"name":        name,
			"displayName": dn,
			"avatar":      "initial",
			"access":      body.Access,
			"createdAt":   nowISO,
			"embed":       embedFlag == 1,
			"adminRead":   adminReadFlag == 1,
		})
		return nil
	})

	rt.handle("DELETE /api/tokens/{id}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := rt.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "令牌管理使用浏览器会话。", "forbidden")
		}
		tid := r.PathValue("id")
		err = rt.cfg.Store.Transaction(func(tx *sql.Tx) error {
			_, _ = tx.Exec("DELETE FROM sessions WHERE token_id=?", tid)
			_, _ = tx.Exec("DELETE FROM oauth_grants WHERE token_id=?", tid)
			_, _ = tx.Exec("DELETE FROM token_events WHERE token_id=?", tid)
			res, err := tx.Exec("DELETE FROM tokens WHERE id=? AND user_id=?", tid, who.User.ID)
			if err != nil {
				return err
			}
			if n, _ := res.RowsAffected(); n == 0 {
				return httpx.Fail(404, "令牌不存在。", "not_found")
			}
			return nil
		})
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, 200, map[string]any{"ok": true})
		return nil
	})
}
