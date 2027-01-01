import { useCallback, useEffect, useState } from "react";
import { useUi } from "../../workspace/ui-context";
import { api, ApiError, errorMessage } from "../account/api";
import { useBusy, type ConfirmState } from "./shared";
import { formatBytes, parseBytesInput, type QuotaImpact, type QuotaSettings } from "./types";

export function QuotasPanel({ onConfirm }: { onConfirm(state: ConfirmState | null): void }) {
  const { toast } = useUi();
  const [settings, setSettings] = useState<QuotaSettings | null>(null);
  const [error, setError] = useState("");
  const [edit, setEdit] = useState<{ key: "personal" | "team" | "creation"; input: string } | null>(null);
  const { busy, run } = useBusy();

  const load = useCallback(async () => {
    setError("");
    try { setSettings(await api<QuotaSettings>("/api/admin/quota-settings")); }
    catch (reason) { setError(errorMessage(reason)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const rows = settings ? [
    { key: "personal" as const, label: "个人存储默认值", desc: "每位用户个人内容与名下分享空间的存储上限。", value: formatBytes(settings.personalStorageBytes), gb: settings.personalStorageBytes / 1e9, unit: "GB" },
    { key: "team" as const, label: "团队存储默认值", desc: "每个团队知识库的存储上限。", value: formatBytes(settings.teamStorageBytes), gb: settings.teamStorageBytes / 1e9, unit: "GB" },
    { key: "creation" as const, label: "每人团队创建上限", desc: "每位用户可拥有的团队知识库数量。归档库仍占名额。", value: `${settings.teamCreation} 个`, gb: settings.teamCreation, unit: "个" },
  ] : [];

  const save = (key: "personal" | "team" | "creation", value: number) => run(async () => {
    const base = settings!;
    const next = await api<QuotaSettings>("/api/admin/quota-settings", { method: "PUT", body: JSON.stringify({ key, value, base }) });
    setSettings(next);
    setEdit(null);
    toast("默认限额已保存。");
  }).catch((reason) => {
    if (reason instanceof ApiError && reason.status === 409) { toast("默认限额已被其他管理员修改，已刷新。", "error"); void load(); setEdit(null); }
    else toast(errorMessage(reason), "error");
  });

  const preview = (key: "personal" | "team" | "creation", value: number) => run(async () => {
    const impact = await api<QuotaImpact>("/api/admin/quota-settings/preview", { method: "POST", body: JSON.stringify({ key, value }) });
    const label = key === "personal" ? "个人存储默认值" : key === "team" ? "团队存储默认值" : "每人团队创建上限";
    const shown = key === "creation" ? `${value} 个` : formatBytes(value);
    onConfirm({
      title: `将${label}调整为 ${shown}？`,
      body: impact.newlyOver > 0
        ? `${impact.affected} 个继承对象将使用新默认值，其中 ${impact.newlyOver} 个保存后超额。已有内容与团队保留，进入超额状态。`
        : `${impact.affected} 个继承对象将使用新默认值，没有对象因此超额。`,
      confirmLabel: "确认保存",
      run: () => save(key, value) as Promise<void>,
    });
  }).catch((reason) => toast(errorMessage(reason), "error"));

  if (error) return <div className="ac-empty"><p>{error}</p><button type="button" className="btn" onClick={() => void load()}>重试</button></div>;
  if (!settings) return <div className="ac-empty"><p>载入中…</p></div>;

  return (
    <div className="ac-quotas">
      <h3>默认限额</h3>
      <p className="ac-muted">单独设置的限额不受默认值影响。降低默认值可能使继承对象超额。</p>
      <ul className="ac-qlist">
        {rows.map((row) => (
          <li className="ac-qrow" key={row.key}>
            <div className="ac-qrow__text">
              <strong>{row.label}</strong>
              <p className="ac-muted">{row.desc}</p>
              {edit?.key === row.key ? (
                <div className="ac-edit">
                  <label className="ac-edit__row">
                    <input
                      type="number"
                      min={row.unit === "GB" ? "1" : "0"}
                      step="1"
                      autoFocus
                      value={edit.input}
                      onChange={(event) => setEdit({ key: row.key, input: event.target.value })}
                    />
                    <span className="ac-muted">{row.unit}</span>
                  </label>
                  {(() => {
                    const value = row.unit === "GB" ? parseBytesInput(edit.input) : (() => { const n = Number(edit.input.trim()); return Number.isInteger(n) && n >= 0 ? n : null; })();
                    return edit.input.trim() !== "" && value === null ? <p className="ac-error">{row.unit === "GB" ? "限额必须是正数。" : "上限必须是非负整数。"}</p> : null;
                  })()}
                  <div className="ac-edit__actions">
                    <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>取消</button>
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={busy || (() => {
                        const value = row.unit === "GB" ? parseBytesInput(edit.input) : (() => { const n = Number(edit.input.trim()); return Number.isInteger(n) && n >= 0 ? n : null; })();
                        return value === null;
                      })()}
                      onClick={() => {
                        const value = row.unit === "GB" ? parseBytesInput(edit.input)! : Number(edit.input.trim());
                        void preview(row.key, value);
                      }}
                    >
                      预览并保存
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
            <div className="ac-qrow__side">
              <strong className="ac-qrow__value">{row.value}</strong>
              <button type="button" className="btn btn--outline" disabled={busy || Boolean(edit)} onClick={() => setEdit({ key: row.key, input: String(row.gb) })}>调整</button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
