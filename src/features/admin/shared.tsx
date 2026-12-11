import { AlertTriangle, Check, Copy } from "lucide-react";
import { useCallback, useState } from "react";
import { copyText } from "../../core/clipboard";
import { formatBytes, parseBytesInput } from "./types";

export type Tab = "overview" | "analytics" | "users" | "teams" | "quotas" | "governance" | "backups" | "about";

export type LimitEdit = { kind: "storage" | "teams"; input: string } | null;

export interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  run: () => Promise<void>;
}

export function useBusy() {
  const [busy, setBusy] = useState(0);
  const run = useCallback(async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    setBusy((n) => n + 1);
    try { return await work(); }
    finally { setBusy((n) => Math.max(0, n - 1)); }
  }, []);
  return { busy: busy > 0, run };
}

export function Meter({ used, limit }: { used: number; limit: number }) {
  const ratio = Math.min(1, limit > 0 ? used / limit : 0);
  const over = used > limit;
  return (
    <span className="ac-meter" title={`${formatBytes(used)} / ${formatBytes(limit)}`}>
      <span className="ac-meter__track">
        <span className={over ? "ac-meter__fill ac-meter__fill--over" : "ac-meter__fill"} style={{ width: `${Math.max(1.5, ratio * 100)}%` }} />
      </span>
      <span className="ac-meter__text">{formatBytes(used)} / {formatBytes(limit)}</span>
    </span>
  );
}

export function OverBadge({ bytes }: { bytes: number }) {
  if (bytes <= 0) return null;
  return <span className="ac-over"><AlertTriangle size={12} /> 超额 {formatBytes(bytes)}</span>;
}

export function LimitEditor({ edit, setEdit, used, source, unit, busy, onSave }: {
  edit: LimitEdit;
  setEdit(edit: LimitEdit): void;
  used: number;
  source: string;
  unit: "GB" | "个";
  busy: boolean;
  onSave(value: number | null): void;
}) {
  if (!edit) return null;
  const value = edit.kind === "storage"
    ? parseBytesInput(edit.input)
    : (() => { const n = Number(edit.input.trim()); return Number.isInteger(n) && n >= 0 ? n : null; })();
  const valid = value !== null;
  const lowered = valid && value < used;
  const restored = source === "custom";
  return (
    <div className="ac-edit">
      <div className="ac-edit__row">
        <input
          type="number"
          min={unit === "GB" ? "1" : "0"}
          step="1"
          value={edit.input}
          autoFocus
          aria-label={unit === "GB" ? "存储限额 GB" : "团队创建上限"}
          onChange={(event) => setEdit({ ...edit, input: event.target.value })}
        />
        <span className="ac-muted">{unit === "GB" ? "GB" : "个"}</span>
        <span className="ac-edit__gap" />
        {restored ? <button type="button" className="btn" disabled={busy} onClick={() => onSave(null)}>恢复默认</button> : null}
        <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>取消</button>
        <button type="button" className="btn btn--primary" disabled={busy || !valid} onClick={() => onSave(value)}>保存</button>
      </div>
      {edit.input.trim() !== "" && !valid ? <p className="ac-error">{unit === "GB" ? "限额必须是正数。" : "上限必须是非负整数。"}</p> : null}
      {lowered ? <p className="ac-warn"><AlertTriangle size={13} /> 新{unit === "GB" ? "限额" : "上限"}低于当前用量 {unit === "GB" ? formatBytes(used) : `${used} 个`}。已有内容保留，对象进入超额状态。</p> : null}
      {valid ? <p className="ac-edit__note">当前已用 {unit === "GB" ? formatBytes(used) : `${used} 个`}。</p> : null}
    </div>
  );
}

export function SecretRevealBox({ title, handle, secretValue, hint, onClose }: {
  title: string;
  handle: string;
  secretValue: string;
  hint: string;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await copyText(secretValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };
  return (
    <div className="ac-confirm-scrim" role="presentation" onClick={onClose}>
      <div className="ac-confirm" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <p>{hint}</p>
        <div className="ac-secret-box">
          <div className="ac-secret-box__meta">账号 @{handle}</div>
          <div className="ac-secret-box__row">
            <code className="ac-secret-box__code" data-testid="temp-password-value">{secretValue}</code>
            <button type="button" className="btn btn--outline" onClick={() => void copy()}>
              {copied ? <><Check size={14} /> 已复制</> : <><Copy size={14} /> 复制</>}
            </button>
          </div>
        </div>
        <div className="ac-confirm__actions">
          <button type="button" className="btn btn--primary" onClick={onClose}>我已保存</button>
        </div>
      </div>
    </div>
  );
}

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  "user.create": "创建用户",
  "user.role": "变更角色",
  "user.disable": "停用账号",
  "user.enable": "恢复账号",
  "user.revoke_sessions": "强制下线",
  "user.reset_password": "重置密码",
  "user.limits": "调整用户限额",
  "team.archive": "归档知识库",
  "team.unarchive": "恢复知识库",
  "team.transfer_owner": "转让知识库所有者",
  "team.limits": "调整知识库限额",
  "quota.default": "修改默认限额",
  "site.registration": "切换公开注册",
  "site.webhook_policy": "切换本机/内网 Webhook",
  "site.update": "触发版本更新",
  "site.storage": "迁移数据目录",
  "backup.settings": "修改备份配置",
  "backup.run": "手动触发备份",
};

export const LOGIN_METHOD_LABEL: Record<string, string> = {
  password: "密码登录",
  github: "GitHub",
  register: "注册登录",
  desktop: "桌面端",
  peer: "跨实例身份",
};

export const ROLE_LABEL: Record<string, string> = {
  owner: "所有者",
  admin: "管理员",
  editor: "编辑者",
  viewer: "查看者",
};
