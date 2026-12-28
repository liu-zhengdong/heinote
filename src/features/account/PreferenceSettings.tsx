import { useState, useSyncExternalStore } from "react";
import { Select } from "../../components/Select";
import { useWorkspace } from "../../app/workspace-context";
import type { ThemePreference, WorkspacePreferences } from "../../core/types";
import {
  getDesktopAlertState,
  requestSystemNotificationPermission,
  setChatBadgeScope,
  setSystemNotificationsEnabled,
  showSystemNotification,
  subscribeDesktopAlertState,
  type ChatBadgeScope,
} from "../../platform/desktop-alerts";
import { getPwaState, subscribePwaState, triggerPwaInstall } from "../../platform/pwa";
import { getAndroidHostInfo, openAndroidServerSwitcher } from "../../platform/android-bridge";
import type { AccountPanelProps } from "./account-panel";
import { api, errorMessage } from "./api";

export function PreferenceSettings({ onBusyChange }: AccountPanelProps) {
  const { preferences, setPreference, document } = useWorkspace();
  const pwa = useSyncExternalStore(subscribePwaState, getPwaState, getPwaState);
  const alerts = useSyncExternalStore(
    subscribeDesktopAlertState,
    getDesktopAlertState,
    getDesktopAlertState,
  );
  const [pending, setPending] = useState(false);
  const [installingPwa, setInstallingPwa] = useState(false);
  const [installNotice, setInstallNotice] = useState("");
  const [requestingNotif, setRequestingNotif] = useState(false);
  const [notifNotice, setNotifNotice] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const savePreference = async <K extends "theme" | "default_full_width">(
    key: K,
    value: WorkspacePreferences[K],
    label: string,
  ) => {
    if (pending || !document) return;
    setPending(true);
    onBusyChange(true);
    setError("");
    setNotice("");
    setPreference(key, value);
    try {
      await document.flush();
      const rows = await api<{ id: string; value: Partial<WorkspacePreferences> }[]>("/api/records/personal/workspace_settings");
      const saved = rows.find((row) => row.id === "preferences");
      if (saved?.value[key] !== value) throw new Error(`${label}尚未保存，请重新选择`);
      setNotice("已保存");
    } catch (reason) { setError(`${label}未确认保存：${errorMessage(reason)}`); }
    finally { setPending(false); onBusyChange(false); }
  };

  const handleInstallPwa = async () => {
    if (installingPwa) return;
    setInstallingPwa(true);
    setInstallNotice("");
    try {
      const result = await triggerPwaInstall();
      if (result.outcome === "accepted") {
        setInstallNotice("已安装到你的设备。");
      } else if (result.outcome === "dismissed" || result.outcome === "aborted") {
        setInstallNotice("已取消安装，需要时可再次点击。");
      } else if (result.outcome === "error") {
        setInstallNotice(result.message || "暂时无法启动安装。");
      } else {
        setInstallNotice("当前浏览器暂不支持页面内直接安装。");
      }
    } finally {
      setInstallingPwa(false);
    }
  };

  const canDirectInstall = !pwa.standalone && !pwa.installed && (pwa.supportsWebInstall || pwa.canPromptInstall);

  const handleEnableNotifications = async () => {
    if (requestingNotif) return;
    setRequestingNotif(true);
    setNotifNotice("");
    try {
      const permission = await requestSystemNotificationPermission();
      if (permission === "granted") {
        setNotifNotice("已开启系统桌面通知。小黑在后台收到 @你 或回复时会弹出系统提醒。");
      } else if (permission === "denied") {
        setNotifNotice("浏览器未授予通知权限，可在地址栏站点设置中重新允许。");
      } else if (permission === "unsupported") {
        setNotifNotice("当前浏览器环境不支持系统通知。");
      } else {
        setNotifNotice("已取消授权，需要时可再次点击开启。");
      }
    } finally {
      setRequestingNotif(false);
    }
  };

  const handleTestNotification = () => {
    setNotifNotice("");
    const sent = showSystemNotification({
      title: "小黑笔记通知测试",
      body: "以后在后台收到 @你 或回复时，会像这样弹出系统提醒。",
      tag: "heinote-test-notification",
    });
    if (sent) {
      setNotifNotice("已发送测试通知，请查看系统通知中心。");
    } else {
      setNotifNotice("已请求发送测试通知；若未弹出，请检查系统免打扰或通知权限。");
    }
  };

  return <>
    <section className="settings-group" aria-label="外观设置">
      <h2>外观与排版</h2>
      <div className="settings-row">
        <div className="settings-row__text"><label htmlFor="settings-theme">外观</label><p>选择小黑笔记的显示主题。</p></div>
        <Select id="settings-theme" aria-label="外观" data-setting="theme" value={preferences.theme} disabled={pending}
          onValueChange={(theme: ThemePreference) => void savePreference("theme", theme, "外观")} options={[
            { value: "system", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" },
          ]} />
      </div>
      <div className="settings-row">
        <div className="settings-row__text"><label htmlFor="settings-page-width">默认页面宽度</label><p>控制新建与未单独设置的笔记和应用页面默认宽度。</p></div>
        <Select id="settings-page-width" aria-label="默认页面宽度" data-setting="default_full_width" value={preferences.default_full_width ? "full" : "standard"} disabled={pending}
          onValueChange={(width) => void savePreference("default_full_width", width === "full", "默认页面宽度")} options={[
            { value: "standard", label: "标准宽度" }, { value: "full", label: "全宽铺满" },
          ]} />
      </div>
      {pending ? <p className="account-muted" role="status">保存中…</p> : null}
      {notice ? <p className="settings-saved" role="status">{notice}</p> : null}
      {error ? <p className="account-error" role="alert">{error}</p> : null}
    </section>

    <section className="settings-group" aria-label="讨论与桌面提醒" data-setting="desktop-notifications" tabIndex={-1}>
      <h2>讨论与桌面提醒</h2>
      <div className="settings-row">
        <div className="settings-row__text">
          <label htmlFor="settings-chat-badge-scope">图标未读角标</label>
          <p>在已安装应用图标（Dock / 任务栏）与浏览器标签页显示红圈白字未读条数。</p>
        </div>
        <Select
          id="settings-chat-badge-scope"
          aria-label="图标未读角标"
          data-setting="chat-badge-scope"
          value={alerts.badgeScope}
          onValueChange={(scope: ChatBadgeScope) => setChatBadgeScope(scope)}
          options={[
            { value: "all", label: "全部未读讨论" },
            { value: "mentions", label: "仅提到我 (@)" },
            { value: "off", label: "关闭" },
          ]}
        />
      </div>
      <div className="settings-row">
        <div className="settings-row__text">
          <label>系统桌面通知</label>
          {alerts.notificationPermission === "unsupported" ? (
            <p>当前浏览器环境不支持系统桌面通知（需在 HTTPS 下的桌面浏览器，或已添加到主屏幕的 iOS 应用中使用）。</p>
          ) : alerts.notificationPermission === "denied" ? (
            <p>浏览器已拦截通知权限。请在地址栏站点设置或系统通知设置中重新允许小黑笔记。</p>
          ) : alerts.notificationPermission === "granted" && alerts.systemNotificationsEnabled ? (
            <p>已开启。窗口切到后台或失去焦点时，收到 @你、回复或公开留言会弹出系统通知，点击直达对应讨论。</p>
          ) : (
            <p>窗口在后台时，有人在讨论流中 @你 或回复你，直接弹出带头像的系统桌面提醒。</p>
          )}
        </div>
        {alerts.notificationPermission === "unsupported" ? (
          <span className="settings-row__hint">不支持</span>
        ) : alerts.notificationPermission === "denied" ? (
          <span className="settings-row__hint">已拦截</span>
        ) : alerts.notificationPermission === "granted" ? (
          <div className="settings-row__actions">
            {alerts.systemNotificationsEnabled ? (
              <>
                <button type="button" className="btn btn--outline" onClick={handleTestNotification}>
                  发送测试
                </button>
                <button
                  type="button"
                  className="btn btn--outline"
                  onClick={() => {
                    setSystemNotificationsEnabled(false);
                    setNotifNotice("已暂停系统桌面通知，图标未读角标不受影响。");
                  }}
                >
                  关闭
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => {
                  setSystemNotificationsEnabled(true);
                  setNotifNotice("已开启系统桌面通知。");
                }}
              >
                开启
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            className="btn btn--primary"
            aria-disabled={requestingNotif || undefined}
            onClick={() => void handleEnableNotifications()}
          >
            {requestingNotif ? "请求中…" : "开启桌面通知"}
          </button>
        )}
      </div>
      {notifNotice ? <p className="settings-saved" role="status">{notifNotice}</p> : null}
    </section>

    <section className="settings-group" aria-label="安装应用" data-setting="pwa-install" tabIndex={-1}>
      <h2>{getAndroidHostInfo() ? "Android 客户端" : "安装应用"}</h2>
      {(() => {
        const androidInfo = getAndroidHostInfo();
        if (androidInfo) {
          return (
            <div className="settings-row">
              <div className="settings-row__text">
                <label>小黑笔记 Android v{androidInfo.appVersion}</label>
                <p>当前连接：{androidInfo.serverUrl || window.location.origin}。支持多服务器切换、系统分享直通闪念与离线扫码。</p>
              </div>
              <button type="button" className="btn btn--secondary" onClick={() => openAndroidServerSwitcher()}>
                切换服务器
              </button>
            </div>
          );
        }
        return (
          <>
            <div className="settings-row">
              <div className="settings-row__text">
                <label>独立窗口与离线访问</label>
                {pwa.standalone || pwa.installed ? (
                  <p>已作为独立应用运行。支持独立窗口、快速启动与离线读取已缓存笔记。</p>
                ) : pwa.isIosSafari ? (
                  <p>在 Safari 底部点「分享」按钮，然后选择「添加到主屏幕」即可像原生应用一样打开小黑笔记。</p>
                ) : canDirectInstall ? (
                  <p>将小黑笔记安装到桌面或主屏幕，获得独立窗口、图标快捷方式与断网冷启动能力。</p>
                ) : (
                  <p>在 HTTPS 下的 Chrome、Edge 或 Safari 浏览器中可将小黑笔记安装为独立应用。</p>
                )}
              </div>
              {pwa.standalone || pwa.installed ? (
                <span className="settings-row__hint">已安装</span>
              ) : canDirectInstall ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  aria-disabled={installingPwa || undefined}
                  onClick={() => void handleInstallPwa()}
                >
                  {installingPwa ? "安装中…" : "安装小黑笔记"}
                </button>
              ) : null}
            </div>
            {installNotice ? <p className="settings-saved" role="status">{installNotice}</p> : null}
          </>
        );
      })()}
    </section>
  </>;
}
