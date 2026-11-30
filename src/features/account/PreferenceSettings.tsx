import { useState, useSyncExternalStore } from "react";
import { Select } from "../../components/Select";
import { useWorkspace } from "../../app/workspace-context";
import type { ThemePreference, WorkspacePreferences } from "../../core/types";
import { getPwaState, subscribePwaState, triggerPwaInstall } from "../../platform/pwa";
import type { AccountPanelProps } from "./account-panel";
import { api, errorMessage } from "./api";

export function PreferenceSettings({ onBusyChange }: AccountPanelProps) {
  const { preferences, setPreference, document } = useWorkspace();
  const pwa = useSyncExternalStore(subscribePwaState, getPwaState, getPwaState);
  const [pending, setPending] = useState(false);
  const [installingPwa, setInstallingPwa] = useState(false);
  const [installNotice, setInstallNotice] = useState("");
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

    <section className="settings-group" aria-label="安装应用" data-setting="pwa-install" tabIndex={-1}>
      <h2>安装应用</h2>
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
    </section>
  </>;
}
