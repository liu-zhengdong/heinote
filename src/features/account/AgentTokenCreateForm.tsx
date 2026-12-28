import { ImagePlus } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { AVATAR_PRESETS, AgentMark } from "../../components/AgentMark";
import type { TokenSecret } from "./account-panel";
import { api, ApiError, errorMessage } from "./api";
import {
  CHAT_WEBHOOK_EVENTS,
  toggleWebhookEvent,
  type AgentToken,
  type WebhookEventType,
} from "./agent-tokens-model";

interface CreateFormState {
  name: string;
  displayName: string;
  access: AgentToken["access"];
  embed: boolean;
  adminRead: boolean;
  webhookUrl: string;
  webhookEvents: WebhookEventType[];
  webhookShared: boolean;
  preset: string;
}

const INITIAL_FORM: CreateFormState = {
  name: "",
  displayName: "",
  access: "write",
  embed: false,
  adminRead: false,
  webhookUrl: "",
  webhookEvents: ["chat.mention"],
  webhookShared: true,
  preset: "",
};

export interface AgentTokenCreateFormProps {
  isSiteAdmin: boolean;
  pending: string;
  hasSecret: boolean;
  onPendingChange(key: string): void;
  onBusyChange(busy: boolean): void;
  onCreated(metadata: AgentToken, secret: TokenSecret): void;
  onUncertainCreate(): Promise<void>;
  onCancel(): void;
  onError(message: string): void;
  onNotice(message: string): void;
}

export function AgentTokenCreateForm({
  isSiteAdmin,
  pending,
  hasSecret,
  onPendingChange,
  onBusyChange,
  onCreated,
  onUncertainCreate,
  onCancel,
  onError,
  onNotice,
}: AgentTokenCreateFormProps) {
  const [form, setForm] = useState<CreateFormState>(INITIAL_FORM);
  const [customFile, setCustomFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const patchForm = (patch: Partial<CreateFormState>) => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || hasSecret || !form.name.trim()) return;
    onPendingChange("create");
    onBusyChange(true);
    onError("");
    onNotice("");
    try {
      const trimmedWebhook = form.webhookUrl.trim();
      const created = await api<AgentToken & { token: string; webhookSecret?: string }>("/api/tokens", {
        method: "POST",
        body: JSON.stringify({
          name: form.name.trim(),
          displayName: form.displayName.trim() || undefined,
          access: form.access,
          embed: form.embed,
          ...(isSiteAdmin && form.adminRead ? { adminRead: true } : {}),
          ...(form.preset ? { avatar: `preset:${form.preset}` } : {}),
          ...(trimmedWebhook ? {
            webhookUrl: trimmedWebhook,
            webhookEvents: form.webhookEvents,
            webhookSharedTrigger: form.webhookShared,
          } : {}),
        }),
      });
      let final = created;
      if (customFile) {
        final = await api<AgentToken & { token: string; webhookSecret?: string }>(`/api/tokens/${encodeURIComponent(created.id)}/avatar`, {
          method: "PUT",
          headers: { "Content-Type": customFile.type },
          body: customFile,
        });
      }
      const { token: _token, webhookSecret: _whs, ...metadata } = final;
      setForm(INITIAL_FORM);
      setCustomFile(null);
      onCreated(metadata, { value: created.token, name: created.name, webhookSecret: created.webhookSecret });
    } catch (reason) {
      onError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) {
        onError(`${errorMessage(reason)}。创建结果未确认，原文无法找回。`);
        onNotice("请核对令牌列表。撤销本次令牌后可重新创建。");
        await onUncertainCreate();
      }
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const disabled = Boolean(pending);

  return (
    <form className="settings-card settings-card--pad create-block agent-wb-form" onSubmit={(event) => void handleSubmit(event)}>
      <div className="agent-wb-head">
        <div>
          <h2 className="agent-wb-head__title">新建长期令牌</h2>
          <p className="agent-wb-head__sub">适合云端服务、脚本自动化或 Webhook 驻场 Bot；所有令牌均可在聊天室直接被 @。</p>
        </div>
      </div>
      <div className="account-field">
        <span className="account-field__label">Agent 头像</span>
        <div className="presets" role="radiogroup" aria-label="头像预设">
          {AVATAR_PRESETS.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`preset${form.preset === item.id && !customFile ? " is-on" : ""}`}
              disabled={disabled}
              title={item.name}
              onClick={() => {
                const nextPreset = form.preset === item.id ? "" : item.id;
                patchForm(nextPreset ? { preset: nextPreset, displayName: item.name } : { preset: "" });
                setCustomFile(null);
              }}
            >
              <AgentMark id={item.id} name={item.name} size={34} />
              <span>{item.name}</span>
            </button>
          ))}
          <button
            type="button"
            className={`preset preset--custom${customFile ? " is-on" : ""}`}
            disabled={disabled}
            title="上传图片"
            onClick={() => fileInput.current?.click()}
          >
            <span className="agent-mark agent-mark--upload"><ImagePlus size={16} aria-hidden="true" /></span>
            <span>{customFile ? customFile.name.slice(0, 12) : "上传"}</span>
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0] ?? null;
              setCustomFile(file);
              if (file) patchForm({ preset: "" });
              event.target.value = "";
            }}
          />
        </div>
      </div>
      <div className="create-block__row">
        <label className="account-field create-block__name">名称
          <input name="tokenName" placeholder="如：我的 Agent" value={form.name} onChange={(event) => patchForm({ name: event.target.value })} required disabled={disabled} maxLength={100} autoFocus />
        </label>
        <label className="account-field create-block__name">显示名
          <input name="tokenDisplayName" placeholder="署名显示的名字" value={form.displayName} onChange={(event) => patchForm({ displayName: event.target.value })} disabled={disabled} maxLength={100} />
        </label>
      </div>
      <div className="create-block__row">
        <div className="account-field">
          <span className="account-field__label">权限</span>
          <div className="seg" role="radiogroup" aria-label="权限">
            <button type="button" role="radio" aria-checked={form.access === "read"} className={form.access === "read" ? "is-on" : ""} disabled={disabled} onClick={() => patchForm({ access: "read" })}>只读</button>
            <button type="button" role="radio" aria-checked={form.access === "write"} className={form.access === "write" ? "is-on" : ""} disabled={disabled} onClick={() => patchForm({ access: "write" })}>读写</button>
          </div>
        </div>
        <label className="account-field create-block__embed">
          <input type="checkbox" name="tokenEmbed" checked={form.embed} disabled={disabled} onChange={(event) => patchForm({ embed: event.target.checked })} />
          <span>允许嵌入工作台<span className="account-muted">（可用此令牌在 iframe 中打开小黑笔记）</span></span>
        </label>
      </div>
      {isSiteAdmin ? (
        <div className="create-block__row">
          <label className="account-field create-block__embed">
            <input type="checkbox" name="tokenAdminRead" checked={form.adminRead} disabled={disabled} onChange={(event) => patchForm({ adminRead: event.target.checked })} />
            <span>允许只读访问站点运维数据<span className="account-muted">（仅管理员令牌可用：供 CLI/Agent 拉取概览、数据透视与审计日志，不可执行后台写操作）</span></span>
          </label>
        </div>
      ) : null}
      <div className="create-block__webhook">
        <label className="account-field">
          Webhook 地址（可选，适合云端固定地址回调）
          <input
            type="url"
            name="tokenWebhookUrl"
            placeholder="https://agent.example.com/heinote/webhook"
            value={form.webhookUrl}
            onChange={(event) => patchForm({ webhookUrl: event.target.value })}
            disabled={disabled}
            maxLength={2048}
          />
        </label>
        {form.webhookUrl.trim() ? (
          <div className="token-webhook__checks">
            {CHAT_WEBHOOK_EVENTS.map((evt) => {
              const checked = form.webhookEvents.includes(evt.id);
              return (
                <label key={evt.id} className="token-webhook__check">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || (form.webhookEvents.length === 1 && checked)}
                    onChange={() => setForm((current) => ({ ...current, webhookEvents: toggleWebhookEvent(current.webhookEvents, evt.id) }))}
                  />
                  <span>{evt.createLabel}</span>
                </label>
              );
            })}
            <label className="token-webhook__check">
              <input
                type="checkbox"
                checked={form.webhookShared}
                disabled={disabled}
                onChange={(event) => patchForm({ webhookShared: event.target.checked })}
              />
              <span>允许同空间成员在聊天室 @ 唤醒</span>
            </label>
          </div>
        ) : null}
      </div>
      <div className="create-block__foot">
        <button type="button" className="btn" disabled={disabled} onClick={onCancel}>取消</button>
        <button type="submit" className="btn btn--primary" disabled={disabled || !form.name.trim()}>{pending === "create" ? "创建中…" : "创建"}</button>
      </div>
    </form>
  );
}
