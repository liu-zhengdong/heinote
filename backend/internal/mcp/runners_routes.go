package mcp

import (
	"net/http"
	"strings"

	"github.com/liu-zhengdong/heinote/backend/internal/httpx"
)

func (s *Service) registerRunnerRoutes(mux *http.ServeMux) {
	handle := func(pattern string, fn func(w http.ResponseWriter, r *http.Request) error) {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := fn(w, r); err != nil {
				httpx.WriteError(w, err)
			}
		})
	}

	// WebSocket endpoints (support both singular TS path and plural alias)
	mux.HandleFunc("GET /api/v1/runner/ws", func(w http.ResponseWriter, r *http.Request) {
		s.Runners.HandleUpgrade(w, r)
	})
	mux.HandleFunc("GET /api/v1/runners/ws", func(w http.ResponseWriter, r *http.Request) {
		s.Runners.HandleUpgrade(w, r)
	})

	handle("GET /api/v1/runners", func(w http.ResponseWriter, r *http.Request) error {
		who, err := s.actor(r)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, s.Runners.ListRunnersForUser(who.User.ID))
		return nil
	})

	handle("POST /api/v1/runners/profiles", s.handleUpsertRunnerProfile)

	handle("PATCH /api/v1/runners/agents/{agentId}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := s.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "仅登录用户可修改本机 Agent 设置。", "forbidden")
		}
		var in struct {
			DisplayName   *string `json:"displayName"`
			Avatar        *string `json:"avatar"`
			SharedTrigger *bool   `json:"sharedTrigger"`
		}
		if err := decodeStrictJSON(r, 16<<10, &in); err != nil {
			return err
		}
		out, err := s.Runners.UpdateRunnerAgent(who.User.ID, r.PathValue("agentId"), in.DisplayName, in.Avatar, in.SharedTrigger)
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, out)
		return nil
	})

	handle("DELETE /api/v1/runners/agents/{agentId}", func(w http.ResponseWriter, r *http.Request) error {
		who, err := s.actor(r)
		if err != nil {
			return err
		}
		if who.TokenID != "" {
			return httpx.Fail(403, "仅登录用户可删除本机 Agent 记录。", "forbidden")
		}
		if err := s.Runners.DeleteRunnerAgent(who.User.ID, r.PathValue("agentId")); err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
		return nil
	})

	handle("POST /api/v1/runners/runs/{runId}/cancel", func(w http.ResponseWriter, r *http.Request) error {
		who, err := s.actor(r)
		if err != nil {
			return err
		}
		out, err := s.Runners.CancelRun(who, r.PathValue("runId"))
		if err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, out)
		return nil
	})

	handle("POST /api/v1/runners/devices/{deviceId}/rescan", func(w http.ResponseWriter, r *http.Request) error {
		who, err := s.actor(r)
		if err != nil {
			return err
		}
		if err := s.Runners.RequestDeviceRescan(who.User.ID, r.PathValue("deviceId")); err != nil {
			return err
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "requested": true})
		return nil
	})
}

func (s *Service) handleUpsertRunnerProfile(w http.ResponseWriter, r *http.Request) error {
	who, err := s.actor(r)
	if err != nil {
		return err
	}
	if who.TokenAccess == "read" {
		return httpx.Fail(403, "只读令牌不能创建或修改 Agent Profile。", "forbidden")
	}
	if strings.HasPrefix(who.TokenID, "ra_") {
		return httpx.Fail(403, "临时委托令牌不能创建 Agent Profile。", "forbidden")
	}
	if who.TokenID != "" && who.TokenDeviceID == "" {
		return httpx.Fail(403, "仅已授权的设备令牌可管理本机 Agent Profile，普通 API 令牌不可调用。", "device_token_required")
	}
	var in struct {
		DeviceID    *string `json:"deviceId"`
		DeviceName  *string `json:"deviceName"`
		Key         string  `json:"key"`
		DisplayName *string `json:"displayName"`
		Avatar      *string `json:"avatar"`
		Adapter     *string `json:"adapter"`
		Update      bool    `json:"update"`
	}
	if err := decodeStrictJSON(r, 32<<10, &in); err != nil {
		return err
	}
	in.Key = strings.TrimSpace(in.Key)
	if in.Key == "" || len(in.Key) > 64 || !reRunnerKey.MatchString(in.Key) {
		return badReq("key 仅支持字母、数字、点、下划线和连字符。")
	}
	targetDev := who.TokenDeviceID
	if in.DeviceID != nil {
		d := strings.TrimSpace(*in.DeviceID)
		if d == "" || len(d) > 120 || !reRunnerKey.MatchString(d) {
			return badReq("deviceId 仅支持字母、数字、点、下划线和连字符。")
		}
		if who.TokenDeviceID != "" && d != who.TokenDeviceID {
			return httpx.Fail(403, "该设备授权令牌仅可管理本设备的 Agent Profile。", "device_mismatch")
		}
		targetDev = d
	}
	if targetDev == "" {
		return badReq("缺少 deviceId。")
	}
	devName := ""
	if in.DeviceName != nil {
		devName = strings.TrimSpace(*in.DeviceName)
	}
	adapter := ""
	if in.Adapter != nil {
		adapter = strings.TrimSpace(*in.Adapter)
	}
	created, profile, err := s.Runners.UpsertProfile(who.User.ID, upsertProfileInput{
		DeviceID: targetDev, DeviceName: devName, Key: in.Key,
		DisplayName: in.DisplayName, Avatar: in.Avatar, Adapter: adapter, Update: in.Update,
	})
	if err != nil {
		return err
	}
	status := http.StatusOK
	if created {
		status = http.StatusCreated
	}
	httpx.WriteJSON(w, status, map[string]any{"created": created, "profile": profile})
	return nil
}
