import { AlertTriangle, Bell, ChevronDown, Copy, RefreshCw, RotateCcw, Send } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api";
import {
  CHAT_WEBHOOK_EVENTS,
  DELIVERY_STATUS_LABEL,
  draftFromToken,
  formatTokenTime,
  toggleWebhookEvent,
  type AgentToken,
  type WebhookDelivery,
  type WebhookDraft,
  type WebhookEventType,
  type WebhookPingResult,
} from "./agent-tokens-model";

export interface AgentTokenWebhookSectionProps {
  item: AgentToken;
  pending: string;
  onPendingChange(key: string): void;
  onBusyChange(busy: boolean): void;
  onTokenUpdated(next: AgentToken): void;
  onRefreshTokens(): Promise<void>;
  onCopy(value: string, label: string): void;
  onError(message: string): void;
  onNotice(message: string): void;
}

export function AgentTokenWebhookSection({
  item,
  pending,
  onPendingChange,
  onBusyChange,
  onTokenUpdated,
  onRefreshTokens,
  onCopy,
  onError,
  onNotice,
}: AgentTokenWebhookSectionProps) {
  const [whDraft, setWhDraft] = useState<WebhookDraft>(() => draftFromToken(item));
  const [whSecret, setWhSecret] = useState("");
  const [ping, setPing] = useState<WebhookPingResult | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<WebhookDelivery[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const retryTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (retryTimer.current != null) window.clearTimeout(retryTimer.current);
  }, []);

  const wh = item.webhook;
  const isPaused = Boolean(wh && !wh.enabled && wh.pausedReason);
  const disabled = Boolean(pending);

  const loadDeliveries = async () => {
    setLogsLoading(true);
    try {
      const res = await api<{ deliveries: WebhookDelivery[] }>(`/api/tokens/${encodeURIComponent(item.id)}/webhook/deliveries?limit=20`);
      setLogs(res.deliveries);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      setLogsLoading(false);
    }
  };

  const saveWebhook = async (
    payload: {
      webhookUrl?: string | null;
      webhookEvents?: WebhookEventType[];
      webhookEnabled?: boolean;
      webhookSharedTrigger?: boolean;
      rotateWebhookSecret?: boolean;
    },
    successMsg: string,
  ) => {
    if (pending) return;
    onPendingChange(`wh:${item.id}`);
    onBusyChange(true);
    onError("");
    onNotice("");
    try {
      const next = await api<AgentToken & { webhookSecret?: string }>(`/api/tokens/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
      const { webhookSecret, ...metadata } = next;
      onTokenUpdated(metadata);
      setWhDraft(draftFromToken(metadata));
      if (webhookSecret) {
        setWhSecret(webhookSecret);
      } else if (payload.webhookUrl === null || payload.webhookUrl === "") {
        setWhSecret("");
      }
      onNotice(successMsg);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const sendWebhookPing = async () => {
    if (pending) return;
    onPendingChange(`ping:${item.id}`);
    onBusyChange(true);
    onError("");
    onNotice("");
    try {
      const result = await api<WebhookPingResult>(`/api/tokens/${encodeURIComponent(item.id)}/webhook/test`, {
        method: "POST",
      });
      setPing(result);
      onNotice(result.ok
        ? `测试通知已送达（HTTP ${result.httpStatus} · ${result.durationMs}ms）`
        : `测试通知失败：${result.error || `HTTP ${result.httpStatus}`}`);
      if (logsOpen) void loadDeliveries();
      await onRefreshTokens();
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      onPendingChange("");
      onBusyChange(false);
    }
  };

  const retryDelivery = async (deliveryId: string) => {
    if (pending) return;
    onPendingChange(`retry:${deliveryId}`);
    onError("");
    try {
      await api(`/api/tokens/${encodeURIComponent(item.id)}/webhook/deliveries/${encodeURIComponent(deliveryId)}/retry`, {
        method: "POST",
      });
      onNotice("已重新入队投递");
      if (retryTimer.current != null) window.clearTimeout(retryTimer.current);
      retryTimer.current = window.setTimeout(() => {
        retryTimer.current = null;
        void loadDeliveries();
      }, 400);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      onPendingChange("");
    }
  };

  return (
    <section className="token-webhook" aria-label={`Webhook 配置「${item.name}」`}>
      <div className="token-webhook__head">
        <span className="group-title">
          <Bell size={12} aria-hidden="true" /> Webhook 主动通知
        </span>
        {wh?.lastAt ? (
          <span className="account-muted">
            最近投递 {formatTokenTime(wh.lastAt)}{wh.lastStatus ? ` · HTTP ${wh.lastStatus}` : ""}
          </span>
        ) : (
          <span className="account-muted">可选 · 未配置也可直接被 @ 或用 heinote listen 接收</span>
        )}
      </div>

      {isPaused ? (
        <div className="token-webhook__alert" role="alert">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{wh?.pausedReason}</span>
          <button
            type="button"
            className="btn"
            disabled={disabled}
            onClick={() => void saveWebhook({ webhookEnabled: true }, `已重新启用「${item.name}」的 Webhook`)}
          >
            重新启用
          </button>
        </div>
      ) : null}

      <div className="token-webhook__form">
        <label className="account-field">
          回调地址（POST JSON）
          <input
            type="url"
            name={`webhookUrl-${item.id}`}
            placeholder="https://agent.example.com/heinote/webhook"
            value={whDraft.url}
            disabled={disabled}
            maxLength={2048}
            onChange={(event) => setWhDraft((prev) => ({ ...prev, url: event.target.value }))}
          />
        </label>

        <div className="token-webhook__checks">
          {CHAT_WEBHOOK_EVENTS.map((evt) => {
            const checked = whDraft.events.includes(evt.id);
            return (
              <label key={evt.id} className="token-webhook__check">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled || (whDraft.events.length === 1 && checked)}
                  onChange={() => setWhDraft((prev) => ({ ...prev, events: toggleWebhookEvent(prev.events, evt.id) }))}
                />
                <span>{evt.detailLabel}</span>
              </label>
            );
          })}
          <label className="token-webhook__check">
            <input
              type="checkbox"
              aria-label={`允许同空间成员触发「${item.name}」`}
              checked={whDraft.sharedTrigger}
              disabled={disabled}
              onChange={(event) => setWhDraft((prev) => ({ ...prev, sharedTrigger: event.target.checked }))}
            />
            <span>允许同空间成员在聊天室 @ 唤醒</span>
          </label>
          {wh ? (
            <label className="token-webhook__check">
              <input
                type="checkbox"
                aria-label={`启用 Webhook「${item.name}」`}
                checked={whDraft.enabled}
                disabled={disabled}
                onChange={(event) => setWhDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
              />
              <span>启用 Webhook 推送</span>
            </label>
          ) : null}
        </div>

        <div className="token-webhook__actions">
          <button
            type="button"
            className="btn btn--primary"
            disabled={disabled || !whDraft.url.trim()}
            onClick={() => void saveWebhook(
              {
                webhookUrl: whDraft.url.trim(),
                webhookEvents: whDraft.events,
                webhookEnabled: wh ? whDraft.enabled : true,
                webhookSharedTrigger: whDraft.sharedTrigger,
              },
              `已保存「${item.name}」的 Webhook 配置`,
            )}
          >
            {pending === `wh:${item.id}` ? "保存中…" : "保存 Webhook"}
          </button>
          {wh ? (
            <>
              <button type="button" className="btn" disabled={disabled} onClick={() => void sendWebhookPing()}>
                <Send size={12} aria-hidden="true" />
                {pending === `ping:${item.id}` ? "发送中…" : "发送测试通知"}
              </button>
              <button type="button" className="btn" disabled={disabled} onClick={() => void saveWebhook({ rotateWebhookSecret: true }, `已为「${item.name}」轮换签名密钥`)}>
                <RefreshCw size={12} aria-hidden="true" />
                轮换密钥
              </button>
              <button type="button" className="btn" disabled={disabled} onClick={() => void saveWebhook({ webhookUrl: null }, `已清空「${item.name}」的 Webhook 配置`)}>
                清空
              </button>
            </>
          ) : null}
        </div>
      </div>

      {whSecret ? (
        <div className="token-webhook__secret" role="region" aria-label="Webhook 签名密钥">
          <div className="account-secret__head">
            <strong>Webhook 签名密钥（HMAC-SHA256）</strong>
            <span className="account-muted">仅显示这一次</span>
          </div>
          <div className="account-secret__line">
            <input className="account-secret__value" aria-label="Webhook 签名密钥值" value={whSecret} readOnly spellCheck={false} onFocus={(e) => e.target.select()} />
            <button type="button" className="account-icon-btn" aria-label="复制 Webhook 密钥" onClick={() => onCopy(whSecret, "Webhook 密钥")}>
              <Copy size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : null}

      {ping ? (
        <div className={`token-webhook__ping ${ping.ok ? "is-ok" : "is-fail"}`} role="status">
          <span>
            {ping.ok
              ? `测试通过 · HTTP ${ping.httpStatus} · ${ping.durationMs}ms`
              : `测试失败 · ${ping.error || `HTTP ${ping.httpStatus}`} · ${ping.durationMs}ms`}
          </span>
        </div>
      ) : null}

      {wh ? (
        <div className="token-webhook__logs">
          <button
            type="button"
            className="token-webhook__logs-toggle"
            aria-expanded={logsOpen}
            onClick={() => {
              const next = !logsOpen;
              setLogsOpen(next);
              if (next) void loadDeliveries();
            }}
          >
            <span>最近投递记录</span>
            <ChevronDown size={13} className={logsOpen ? "is-open" : ""} aria-hidden="true" />
          </button>
          {logsOpen ? (
            logsLoading ? <p className="feed__empty">读取中…</p>
              : logs.length ? (
                <ul className="webhook-log-list" aria-label={`投递记录「${item.name}」`}>
                  {logs.map((dlv) => (
                    <li key={dlv.id} className={`webhook-log webhook-log--${dlv.status}`}>
                      <span className="webhook-log__status">{DELIVERY_STATUS_LABEL[dlv.status] ?? dlv.status}</span>
                      <span className="webhook-log__event">{dlv.event}</span>
                      <span className="webhook-log__meta">
                        {dlv.httpStatus ? `HTTP ${dlv.httpStatus}` : ""}
                        {dlv.durationMs != null ? ` · ${dlv.durationMs}ms` : ""}
                        {dlv.attempts > 1 ? ` · 第 ${dlv.attempts} 次` : ""}
                      </span>
                      <time className="feed__time" dateTime={dlv.createdAt}>{formatTokenTime(dlv.createdAt)}</time>
                      {(dlv.status === "failed" || dlv.status === "cancelled") ? (
                        <button
                          type="button"
                          className="webhook-log__retry"
                          disabled={disabled}
                          title="重试此投递"
                          onClick={() => void retryDelivery(dlv.id)}
                        >
                          <RotateCcw size={11} aria-hidden="true" />
                          重试
                        </button>
                      ) : null}
                      {dlv.errorMessage ? (
                        <div className="webhook-log__err">{dlv.errorMessage}</div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : <p className="feed__empty">还没有投递记录。</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
