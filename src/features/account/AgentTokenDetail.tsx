import { ImagePlus, Pencil, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AVATAR_PRESETS, AgentMark, TokenAvatar } from "../../components/AgentMark";
import { AgentTokenWebhookSection } from "./AgentTokenWebhookSection";
import { api, ApiError, errorMessage } from "./api";
import { formatDate } from "./useAccountList";
import {
  activityLabel,
  formatTokenTime,
  type AgentToken,
  type SpaceOption,
  type TokenEvent,
} from "./agent-tokens-model";

export interface AgentTokenDetailProps {
  item: AgentToken;
  isSiteAdmin: boolean;
  spaceOptions: SpaceOption[];
  pending: string;
  onPendingChange(key: string): void;
  onBusyChange(busy: boolean): void;
  onTokenUpdated(next: AgentToken): void;
  onTokenRevoked(id: string): void;
  onRefreshTokens(): Promise<void>;
  onRetryList(): void;
  onCopy(value: string, label: string): void;
  onError(message: string): void;
  onNotice(message: string): void;
  onOpenPage?(pageId: string): void;
}

export function AgentTokenDetail({
  item,
  isSiteAdmin,
  spaceOptions,
  pending,
  onPendingChange,
  onBusyChange,
  onTokenUpdated,
  onTokenRevoked,
  onRefreshTokens,
  onRetryList,
  onCopy,
  onError,
  onNotice,
  onOpenPage,
}: AgentTokenDetailProps) {
  const [confirming, setConfirming] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [activities, setActivities] = useState<TokenEvent[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const avatarInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    setActivityLoading(true);
    void api<TokenEvent[]>(`/api/tokens/${encodeURIComponent(item.id)}/activity`, { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) setActivities(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setActivityLoading(false);
      });
    return () => controller.abort();
  }, [item.id]);

  const patchToken = async (
    payload: Record<string, unknown>,
    successMsg: string,
  ) => {
    if (pending) return;
    onPendingChange(item.id);
    onBusyChange(true);
    onError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      onTokenUpdated(next);
      onNotice(successMsg);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const uploadAvatar = async (file: File) => {
    if (pending) return;
    onPendingChange(item.id);
    onBusyChange(true);
    onError("");
    try {
      const next = await api<AgentToken>(`/api/tokens/${encodeURIComponent(item.id)}/avatar`, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      onTokenUpdated(next);
      onNotice(`已更换「${item.name}」的头像`);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const revoke = async () => {
    if (pending) return;
    onPendingChange(item.id);
    onBusyChange(true);
    onError("");
    onNotice("");
    try {
      await api(`/api/tokens/${encodeURIComponent(item.id)}`, { method: "DELETE" });
      onTokenRevoked(item.id);
      setConfirming(false);
      onNotice(`已撤销「${item.name}」`);
    } catch (reason) {
      onError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) onRetryList();
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const wh = item.webhook;
  const isPaused = Boolean(wh && !wh.enabled && wh.pausedReason);
  const disabled = Boolean(pending);

  return (
    <div className="agent-wb-section">
      <div className="agent-wb-entity">
        <TokenAvatar tokenId={item.id} avatar={item.avatar} name={item.displayName || item.name} size={36} />
        <div className="agent-wb-entity__meta">
          <div className="agent-wb-entity__title-row">
            <h2 className="agent-wb-head__title">{item.displayName || item.name}</h2>
            <span className="tag">{item.access === "write" ? "读写" : "只读"}</span>
            {item.sseOnline ? <span className="tag token-row__wh-tag is-active">实时在线</span> : null}
            {wh ? (
              <span className={`tag token-row__wh-tag${isPaused ? " is-paused" : wh.enabled ? " is-active" : ""}`}>
                {isPaused ? "Webhook 已暂停" : wh.enabled ? "Webhook" : "Webhook 已关"}
              </span>
            ) : null}
          </div>
          <p className="agent-wb-head__sub">
            API 令牌 · {item.lastUsedAt ? `最近使用 ${formatTokenTime(item.lastUsedAt)}` : `创建于 ${formatDate(item.createdAt)}`}
          </p>
        </div>
        <div className="agent-wb-entity__actions">
          <button
            type="button"
            className="account-icon-btn"
            title={editing ? `完成编辑「${item.name}」` : `编辑身份「${item.name}」`}
            aria-label={editing ? `完成编辑「${item.name}」` : `编辑身份「${item.name}」`}
            disabled={disabled}
            onClick={() => {
              setEditing((prev) => !prev);
              setDraft(item.displayName || item.name);
            }}
          >
            <Pencil size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="account-icon-btn"
            title={`撤销令牌「${item.name}」`}
            aria-label={`撤销令牌「${item.name}」`}
            disabled={disabled}
            onClick={() => setConfirming(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {confirming ? (
        <div className="confirm-strip">
          <span>撤销「{item.name}」？该令牌及关联 Webhook 将立即失效，页面历史中的署名保留。</span>
          <button type="button" className="btn" disabled={disabled} onClick={() => setConfirming(false)}>取消</button>
          <button type="button" className="btn btn--danger" aria-label={`确认撤销令牌「${item.name}」`} disabled={disabled} onClick={() => void revoke()}>
            {pending === item.id ? "撤销中…" : "确认撤销"}
          </button>
        </div>
      ) : null}

      {editing ? (
        <div className="token-edit">
          <label className="account-field">显示名
            <input
              name="tokenDisplayName"
              value={draft}
              maxLength={100}
              disabled={disabled}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && draft.trim()) {
                  void patchToken({ displayName: draft.trim() }, `已更新「${item.name}」的身份`);
                }
              }}
              onBlur={() => {
                if (draft.trim() && draft !== (item.displayName || item.name)) {
                  void patchToken({ displayName: draft.trim() }, `已更新「${item.name}」的身份`);
                }
              }}
            />
          </label>
          <div className="account-field">
            <span className="account-field__label">头像</span>
            <div className="presets" role="radiogroup" aria-label="头像预设">
              {AVATAR_PRESETS.map((preset) => (
                <button
                  type="button"
                  key={preset.id}
                  className={`preset${item.avatar === `preset:${preset.id}` ? " is-on" : ""}`}
                  disabled={disabled}
                  title={preset.name}
                  onClick={() => void patchToken({ avatar: `preset:${preset.id}` }, `已更新「${item.name}」的身份`)}
                >
                  <AgentMark id={preset.id} name={preset.name} size={34} />
                  <span>{preset.name}</span>
                </button>
              ))}
              <button
                type="button"
                className="preset preset--custom"
                disabled={disabled}
                title="上传图片"
                onClick={() => avatarInput.current?.click()}
              >
                <span className="agent-mark agent-mark--upload"><ImagePlus size={16} aria-hidden="true" /></span>
                <span>上传</span>
              </button>
            </div>
          </div>
          <input
            ref={avatarInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) void uploadAvatar(file);
              event.target.value = "";
            }}
          />
        </div>
      ) : null}

      <div className="agent-wb-inset">
        <div className="agent-wb-inset__row">
          <label className="token-embed" style={{ margin: 0 }}>
            <input
              type="checkbox"
              aria-label={`嵌入工作台「${item.name}」`}
              checked={item.embed}
              disabled={disabled}
              onChange={(event) => void patchToken(
                { embed: event.target.checked },
                event.target.checked ? `「${item.name}」已允许嵌入工作台` : `「${item.name}」已关闭嵌入，已有嵌入会话随即失效`,
              )}
            />
            <span>允许嵌入工作台<span className="account-muted">（iframe 中打开小黑笔记；关闭后已有嵌入会话随即失效）</span></span>
          </label>
        </div>
        {isSiteAdmin ? (
          <div className="agent-wb-inset__row">
            <label className="token-embed" style={{ margin: 0 }}>
              <input
                type="checkbox"
                aria-label={`只读运维数据「${item.name}」`}
                checked={Boolean(item.adminRead)}
                disabled={disabled}
                onChange={(event) => void patchToken(
                  { adminRead: event.target.checked },
                  event.target.checked ? `「${item.name}」已开启只读运维数据权限` : `「${item.name}」已关闭只读运维数据权限`,
                )}
              />
              <span>允许只读访问站点运维数据<span className="account-muted">（供 Agent/CLI 读取概览、数据透视、用户画像与审计日志）</span></span>
            </label>
          </div>
        ) : null}
        <div className="agent-wb-inset__row agent-wb-inset__row--col">
          <label className="token-embed" style={{ margin: 0 }}>
            <input
              type="checkbox"
              aria-label={`限制可访问空间「${item.name}」`}
              checked={item.allowedScopes != null}
              disabled={disabled}
              onChange={(event) => {
                const nextScopes = event.target.checked ? ["personal"] : null;
                void patchToken(
                  { allowedScopes: nextScopes },
                  nextScopes == null
                    ? `「${item.name}」已恢复全部空间访问权限`
                    : `已更新「${item.name}」的空间白名单（${nextScopes.length} 个空间）`,
                );
              }}
            />
            <span>限制可访问空间（空间白名单）<span className="account-muted">（未勾选时可访问账号全部空间）</span></span>
          </label>
          {item.allowedScopes != null ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", paddingLeft: 24 }}>
              {[{ id: "personal", name: "个人空间" }, ...spaceOptions].map((sp) => {
                const checked = item.allowedScopes!.includes(sp.id);
                return (
                  <label key={sp.id} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled}
                      onChange={() => {
                        const nextScopes = checked
                          ? item.allowedScopes!.filter((id) => id !== sp.id)
                          : [...item.allowedScopes!, sp.id];
                        void patchToken(
                          { allowedScopes: nextScopes },
                          `已更新「${item.name}」的空间白名单（${nextScopes.length} 个空间）`,
                        );
                      }}
                    />
                    <span>{sp.name}</span>
                  </label>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>

      <AgentTokenWebhookSection
        item={item}
        pending={pending}
        onPendingChange={onPendingChange}
        onBusyChange={onBusyChange}
        onTokenUpdated={onTokenUpdated}
        onRefreshTokens={onRefreshTokens}
        onCopy={onCopy}
        onError={onError}
        onNotice={onNotice}
      />

      <div className="token-detail__feed">
        <div className="group-title">最近写操作与审计 <span className="account-muted">创建于 {formatDate(item.createdAt)}</span></div>
        {activityLoading ? <p className="feed__empty">读取中…</p>
          : (activities.length ? (
            <ul className="feed">
              {activities.slice(0, 8).map((event) => (
                <li className="feed__item" key={event.id}>
                  <span className={`feed__dot feed__dot--${event.action}`} aria-hidden="true" />
                  <span className="feed__act">{activityLabel(event)}</span>
                  {onOpenPage && event.pageId ? (
                    <button type="button" className="feed__page" onClick={() => onOpenPage(event.pageId)}>{event.pageTitle || "未命名"}</button>
                  ) : (
                    <span className="feed__page">{event.pageTitle || "未命名"}</span>
                  )}
                  <time className="feed__time" dateTime={event.createdAt}>{formatTokenTime(event.createdAt)}</time>
                </li>
              ))}
              {activities.length > 8 ? <li className="feed__more">共 {activities.length} 条，显示最近 8 条</li> : null}
            </ul>
          ) : <p className="feed__empty">还没有写操作。Agent 使用令牌写入后，这里记录时间、动作与页面。</p>)}
      </div>
    </div>
  );
}
