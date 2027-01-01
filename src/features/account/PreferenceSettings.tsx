import { Check } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { useWorkspace } from "../../workspace/workspace-context";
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
import { getAndroidHostInfo, openAndroidServerSwitcher, type AndroidHostInfo } from "../../platform/android-bridge";
import { formatAndroidUpdateProgressLabel } from "../../platform/android-update";
import {
  checkAndroidAppUpdateManual,
  getAppUpdateState,
  subscribeAppUpdateState,
  triggerAndroidAppUpdate,
  type AndroidManualCheckResult,
} from "../../platform/app-update";
import type { AccountPanelProps } from "./account-panel";
import { api, errorMessage } from "./api";
import { MobileConnectCard } from "./MobileConnectCard";

const THEME_OPTIONS: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
  { value: "system", label: "跟随系统" },
];

const WIDTH_OPTIONS: ReadonlyArray<{ value: boolean; label: string; sub: string }> = [
  { value: false, label: "标准宽度", sub: "居中阅读栏，适合长文" },
  { value: true, label: "全宽铺满", sub: "展开数据表与宽版画布" },
];

const BADGE_OPTIONS: ReadonlyArray<{ value: ChatBadgeScope; label: string }> = [
  { value: "all", label: "全部" },
  { value: "mentions", label: "仅 @我" },
  { value: "off", label: "关闭" },
];

function ThemeThumb({ kind }: { kind: ThemePreference }) {
  if (kind === "system") {
    return (
      <div className="settings-vis-thumb settings-vis-thumb--sys" aria-hidden="true">
        <div className="settings-vis-side settings-vis-side--light">
          <span className="settings-vis-bar settings-vis-bar--l1" />
          <span className="settings-vis-bar settings-vis-bar--l2" />
        </div>
        <div className="settings-vis-body">
          <span className="settings-vis-bar settings-vis-bar--l1" style={{ width: "44%" }} />
          <span className="settings-vis-bar settings-vis-bar--d2" style={{ width: "70%", marginLeft: "auto" }} />
        </div>
      </div>
    );
  }
  const dark = kind === "dark";
  return (
    <div className={`settings-vis-thumb ${dark ? "settings-vis-thumb--dark" : "settings-vis-thumb--light"}`} aria-hidden="true">
      <div className={`settings-vis-side ${dark ? "settings-vis-side--dark" : "settings-vis-side--light"}`}>
        <span className={`settings-vis-bar ${dark ? "settings-vis-bar--d1" : "settings-vis-bar--l1"}`} />
        <span className={`settings-vis-bar ${dark ? "settings-vis-bar--d2" : "settings-vis-bar--l2"}`} />
      </div>
      <div className="settings-vis-body">
        <span className={`settings-vis-bar ${dark ? "settings-vis-bar--d1" : "settings-vis-bar--l1"}`} />
        <span className={`settings-vis-bar ${dark ? "settings-vis-bar--d2" : "settings-vis-bar--l2"}`} />
        <span className={`settings-vis-bar ${dark ? "settings-vis-bar--d2" : "settings-vis-bar--l2"}`} style={{ width: "56%" }} />
      </div>
    </div>
  );
}

function AndroidClientSection({ androidInfo }: { androidInfo: AndroidHostInfo }) {
  const update = useSyncExternalStore(subscribeAppUpdateState, getAppUpdateState, getAppUpdateState);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [checkResult, setCheckResult] = useState<AndroidManualCheckResult | null>(null);
  const [installError, setInstallError] = useState("");

  const handleCheck = async () => {
    if (checking || installing) return;
    setChecking(true);
    setInstallError("");
    try {
      setCheckResult(await checkAndroidAppUpdateManual());
    } finally {
      setChecking(false);
    }
  };

  const handleUpdate = async () => {
    if (installing) return;
    if (checkResult && !checkResult.supportsSelfUpdate) {
      window.location.assign(checkResult.downloadUrl || "/api/android/download");
      return;
    }
    setInstalling(true);
    setInstallError("");
    try {
      await triggerAndroidAppUpdate();
    } catch (reason) {
      setInstallError(errorMessage(reason));
    } finally {
      setInstalling(false);
    }
  };

  const busyStage = update.androidStage;
  const installBusyLabel = formatAndroidUpdateProgressLabel(busyStage, update.androidProgress);
  const canTriggerUpdate = checkResult?.status === "update_available" || (update.available && update.source === "android");
  const effectiveError = installError || update.androidError;
  const statusText = effectiveError
    || (busyStage === "permission_required"
      ? "请在系统设置中开启「允许来自此来源的应用」，返回后将自动继续安装。"
      : busyStage === "installing"
        ? "已拉起系统安装器，请按系统提示完成覆盖安装。"
        : checkResult?.message || "");

  return (
    <section className="settings-sec" aria-label="Android 客户端" data-setting="pwa-install" tabIndex={-1}>
      <div className="settings-sec__head"><h2 className="settings-sec__title">Android 客户端</h2></div>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-row__text">
            <div className="settings-row__title">小黑笔记 Android v{androidInfo.appVersion}</div>
            <div className="settings-row__sub">当前连接：{androidInfo.serverUrl || window.location.origin}</div>
          </div>
          <div className="settings-row__right">
            {canTriggerUpdate ? (
              <button
                type="button"
                className="btn btn--primary"
                disabled={installing}
                onClick={() => void handleUpdate()}
              >
                {installing ? installBusyLabel : (checkResult && !checkResult.supportsSelfUpdate ? "下载新版 APK" : "下载并安装")}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--soft"
                disabled={checking || installing}
                onClick={() => void handleCheck()}
              >
                {checking ? "检查中…" : "检查更新"}
              </button>
            )}
            <button type="button" className="btn btn--soft" onClick={() => openAndroidServerSwitcher()}>切换服务器</button>
          </div>
        </div>
        {statusText ? (
          <div className="settings-row">
            <p className={effectiveError || checkResult?.status === "unavailable" ? "account-error" : "settings-saved"} role="status">
              {statusText}
            </p>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function AppInstallSection({
  installing,
  notice,
  onInstall,
}: {
  installing: boolean;
  notice: string;
  onInstall(): void;
}) {
  const pwa = useSyncExternalStore(subscribePwaState, getPwaState, getPwaState);
  const androidInfo = getAndroidHostInfo();
  const canDirectInstall = !pwa.standalone && !pwa.installed && (pwa.supportsWebInstall || pwa.canPromptInstall);

  if (androidInfo) {
    return <AndroidClientSection androidInfo={androidInfo} />;
  }

  return (
    <>
      <MobileConnectCard />
      <section className="settings-sec" aria-label="安装应用" data-setting="pwa-install" tabIndex={-1}>
        <div className="settings-sec__head"><h2 className="settings-sec__title">应用</h2></div>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row__text">
              <div className="settings-row__title">
                独立应用
                {pwa.standalone || pwa.installed ? <span className="settings-pill settings-pill--green">已安装</span> : null}
              </div>
              <div className="settings-row__sub">
                {pwa.standalone || pwa.installed
                  ? "独立窗口运行，支持断网离线读取已缓存笔记"
                  : pwa.isIosSafari
                    ? "在 Safari 底部点「分享」→「添加到主屏幕」即可作为独立应用打开"
                    : canDirectInstall
                      ? "安装到桌面或主屏幕，获得独立窗口与断网冷启动能力"
                      : "在 HTTPS 下的 Chrome、Edge 或 Safari 中可安装为独立应用"}
              </div>
            </div>
            {canDirectInstall ? (
              <div className="settings-row__right">
                <button type="button" className="btn btn--primary" aria-disabled={installing || undefined} onClick={onInstall}>
                  {installing ? "安装中…" : "安装小黑笔记"}
                </button>
              </div>
            ) : null}
          </div>
          {notice ? <div className="settings-row"><p className="settings-saved" role="status">{notice}</p></div> : null}
        </div>
      </section>
    </>
  );
}

export function PreferenceSettings({ onBusyChange }: AccountPanelProps) {
  const { preferences, setPreference, document } = useWorkspace();
  const alerts = useSyncExternalStore(subscribeDesktopAlertState, getDesktopAlertState, getDesktopAlertState);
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
    } catch (reason) {
      setError(`${label}未确认保存：${errorMessage(reason)}`);
    } finally {
      setPending(false);
      onBusyChange(false);
    }
  };

  const handleInstallPwa = async () => {
    if (installingPwa) return;
    setInstallingPwa(true);
    setInstallNotice("");
    try {
      const result = await triggerPwaInstall();
      if (result.outcome === "accepted") setInstallNotice("已安装到你的设备。");
      else if (result.outcome === "dismissed" || result.outcome === "aborted") setInstallNotice("已取消安装，需要时可再次点击。");
      else if (result.outcome === "error") setInstallNotice(result.message || "暂时无法启动安装。");
      else setInstallNotice("当前浏览器暂不支持页面内直接安装。");
    } finally {
      setInstallingPwa(false);
    }
  };

  const handleEnableNotifications = async () => {
    if (requestingNotif) return;
    setRequestingNotif(true);
    setNotifNotice("");
    try {
      const permission = await requestSystemNotificationPermission();
      if (permission === "granted") setNotifNotice("已开启系统桌面通知。");
      else if (permission === "denied") setNotifNotice("浏览器未授予通知权限，可在地址栏站点设置中重新允许。");
      else if (permission === "unsupported") setNotifNotice("当前浏览器环境不支持系统通知。");
      else setNotifNotice("已取消授权，需要时可再次点击开启。");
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
    setNotifNotice(sent ? "已发送测试通知，请查看系统通知中心。" : "已请求发送测试通知；若未弹出，请检查系统免打扰或通知权限。");
  };

  return (
    <>
      <section className="settings-sec" aria-label="外观设置">
        <div className="settings-sec__head">
          <h2 className="settings-sec__title">外观与排版</h2>
          <span className="settings-sec__hint">跨设备同步</span>
        </div>
        <div className="settings-card settings-card--pad">
          <div className="settings-vis-stack">
            <div>
              <div className="settings-vis-group__label">外观</div>
              <div className="settings-vis-grid-3" role="radiogroup" aria-label="外观" data-setting="theme">
                {THEME_OPTIONS.map((opt) => {
                  const selected = preferences.theme === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={pending}
                      className={`settings-vis-opt${selected ? " is-on" : ""}`}
                      onClick={() => void savePreference("theme", opt.value, "外观")}
                    >
                      <ThemeThumb kind={opt.value} />
                      <div className="settings-vis-foot">
                        <span className="settings-vis-name">{opt.label}</span>
                        {selected ? <span className="settings-vis-check" aria-hidden="true"><Check size={10} strokeWidth={3} /></span> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              <div className="settings-vis-group__label">默认页宽</div>
              <div className="settings-vis-grid-2" role="radiogroup" aria-label="默认页面宽度" data-setting="default_full_width">
                {WIDTH_OPTIONS.map((opt) => {
                  const selected = Boolean(preferences.default_full_width) === opt.value;
                  return (
                    <button
                      key={opt.label}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={pending}
                      className={`settings-vis-opt${selected ? " is-on" : ""}`}
                      onClick={() => void savePreference("default_full_width", opt.value, "默认页面宽度")}
                    >
                      <div className="settings-vis-width" aria-hidden="true">
                        <div className={`settings-vis-col ${opt.value ? "settings-vis-col--full" : "settings-vis-col--std"}`}>
                          <span className="settings-vis-bar settings-vis-bar--l1" style={{ width: "42%" }} />
                          <span className="settings-vis-bar settings-vis-bar--l2" />
                        </div>
                      </div>
                      <div className="settings-vis-foot">
                        <div>
                          <div className="settings-vis-name">{opt.label}</div>
                          <div className="settings-vis-sub">{opt.sub}</div>
                        </div>
                        {selected ? <span className="settings-vis-check" aria-hidden="true"><Check size={10} strokeWidth={3} /></span> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
            {pending ? <p className="account-muted" role="status">保存中…</p> : null}
            {notice ? <p className="settings-saved" role="status">{notice}</p> : null}
            {error ? <p className="account-error" role="alert">{error}</p> : null}
          </div>
        </div>
      </section>

      <section className="settings-sec" aria-label="讨论与桌面提醒" data-setting="desktop-notifications" tabIndex={-1}>
        <div className="settings-sec__head">
          <h2 className="settings-sec__title">讨论与提醒</h2>
          <span className="settings-sec__hint">仅当前设备生效</span>
        </div>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row__text">
              <div className="settings-row__title">未读角标</div>
              <div className="settings-row__sub">应用图标与浏览器标签页未读计数范围</div>
            </div>
            <div className="settings-seg" role="radiogroup" aria-label="图标未读角标" data-setting="chat-badge-scope">
              {BADGE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={alerts.badgeScope === opt.value}
                  className={alerts.badgeScope === opt.value ? "is-on" : ""}
                  onClick={() => setChatBadgeScope(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row__text">
              <div className="settings-row__title">桌面通知</div>
              <div className="settings-row__sub">
                {alerts.notificationPermission === "unsupported"
                  ? "当前浏览器环境不支持系统通知（需 HTTPS 桌面浏览器或主屏应用）"
                  : alerts.notificationPermission === "denied"
                    ? "浏览器已拦截通知权限，可在地址栏站点设置中重新允许"
                    : "窗口在后台收到 @你 或回复时弹出提醒"}
              </div>
            </div>
            {alerts.notificationPermission === "unsupported" ? (
              <span className="settings-row__hint">不支持</span>
            ) : alerts.notificationPermission === "denied" ? (
              <span className="settings-row__hint">已拦截</span>
            ) : alerts.notificationPermission === "granted" ? (
              <div className="settings-row__right">
                {alerts.systemNotificationsEnabled ? (
                  <button type="button" className="btn btn--soft" onClick={handleTestNotification}>发送测试</button>
                ) : null}
                <button
                  type="button"
                  role="switch"
                  aria-label="系统桌面通知"
                  aria-checked={alerts.systemNotificationsEnabled}
                  className="settings-toggle"
                  onClick={() => {
                    const next = !alerts.systemNotificationsEnabled;
                    setSystemNotificationsEnabled(next);
                    setNotifNotice(next ? "已开启系统桌面通知。" : "已暂停系统桌面通知，图标未读角标不受影响。");
                  }}
                />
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
          {notifNotice ? <div className="settings-row"><p className="settings-saved" role="status">{notifNotice}</p></div> : null}
        </div>
      </section>

      <AppInstallSection installing={installingPwa} notice={installNotice} onInstall={() => void handleInstallPwa()} />
    </>
  );
}
