import { Bot, ChevronDown, Copy, Laptop, Plus } from "lucide-react";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { TokenAvatar } from "../../components/AgentMark";
import { subscribeChatEvents } from "../../collaboration/client";
import { copyText } from "../../core/clipboard";
import { getShareOriginInfo, subscribeShareOriginInfo } from "../../core/share-origin";
import type { AccountPanelProps, TokenSecret } from "./account-panel";
import { AgentConnectPanel } from "./AgentConnectPanel";
import { AgentDeviceDetail } from "./AgentDeviceDetail";
import { AgentPendingRequests } from "./AgentPendingRequests";
import { AgentTokenCreateForm } from "./AgentTokenCreateForm";
import { AgentTokenDetail } from "./AgentTokenDetail";
import { api, ApiError, errorMessage } from "./api";
import { useSession } from "./AuthGate";
import { ListStatus } from "./ListStatus";
import { useAccountList } from "./useAccountList";
import {
  buildDeviceGroups,
  formatTokenTime,
  resolveAgentOrigin,
  type AgentToken,
  type DeviceGroup,
  type RunnerAgentItem,
  type RunnerDevice,
  type SpaceOption,
} from "./agent-tokens-model";

type AgentTab = "devices" | "tokens" | "connect";

function TokenSecretCard({
  secret,
  onCopy,
  onDismiss,
}: {
  secret: TokenSecret;
  onCopy(value: string, label: string): void;
  onDismiss(): void;
}) {
  return (
    <section className="settings-card settings-card--pad account-secret-card" aria-label="新令牌">
      <div className="account-secret__head">
        <strong>{secret.name}</strong>
        <span className="settings-pill settings-pill--blue">新令牌</span>
      </div>
      <div className="account-secret__line">
        <input
          className="account-secret__value"
          aria-label="令牌"
          value={secret.value}
          readOnly
          spellCheck={false}
          onFocus={(event) => event.target.select()}
        />
        <button type="button" className="account-icon-btn" aria-label="复制令牌" onClick={() => onCopy(secret.value, "令牌")}>
          <Copy size={14} aria-hidden="true" />
        </button>
      </div>
      {secret.webhookSecret ? (
        <>
          <div className="account-secret__head" style={{ marginTop: 12 }}>
            <strong>Webhook 签名密钥</strong>
            <span className="account-muted">HMAC-SHA256</span>
          </div>
          <div className="account-secret__line">
            <input
              className="account-secret__value"
              aria-label="Webhook 签名密钥"
              value={secret.webhookSecret}
              readOnly
              spellCheck={false}
              onFocus={(event) => event.target.select()}
            />
            <button type="button" className="account-icon-btn" aria-label="复制 Webhook 密钥" onClick={() => onCopy(secret.webhookSecret!, "Webhook 密钥")}>
              <Copy size={14} aria-hidden="true" />
            </button>
          </div>
        </>
      ) : null}
      <div className="account-secret__foot">
        <span className="account-muted">密钥只显示这一次，请妥善保存。</span>
        <button type="button" className="btn btn--soft" onClick={onDismiss}>已保存</button>
      </div>
    </section>
  );
}

export function AgentTokens({ onBusyChange, active, secret, onSecretChange: setSecret, onOpenPage }: AccountPanelProps & {
  secret: TokenSecret | null;
  onSecretChange(secret: TokenSecret | null): void;
  onOpenPage?(pageId: string): void;
}) {
  const { user: sessionUser, desktopMode, localOrigin } = useSession();
  const isSiteAdmin = sessionUser?.siteRole === "admin";
  const { items, setItems, loading, error, setError, retry } = useAccountList<AgentToken>("/api/tokens", active);
  const [addressScope, setAddressScope] = useState<"local" | "lan">("local");
  const [spaceOptions, setSpaceOptions] = useState<SpaceOption[]>([]);
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");
  const [runnerDevices, setRunnerDevices] = useState<RunnerDevice[]>([]);
  const [runnerAgents, setRunnerAgents] = useState<RunnerAgentItem[]>([]);
  const [manualTab, setManualTab] = useState<AgentTab | null>(null);
  const [creating, setCreating] = useState(false);
  const [expandedTokenId, setExpandedTokenId] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void api<SpaceOption[]>("/api/spaces", { signal: controller.signal })
      .then((list) => { if (!controller.signal.aborted) setSpaceOptions(Array.isArray(list) ? list : []); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [active]);

  const fetchRunners = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api<{ devices?: RunnerDevice[]; agents?: RunnerAgentItem[] }>("/api/v1/runners", { signal });
      if (!signal?.aborted) {
        setRunnerDevices(Array.isArray(res.devices) ? res.devices : []);
        setRunnerAgents(Array.isArray(res.agents) ? res.agents : []);
      }
    } catch { /* Ignore transient refresh failures. */ }
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchRunners(controller.signal);
    const stop = subscribeChatEvents((evt) => {
      if (evt.action === "agents_changed") void fetchRunners();
    });
    return () => { controller.abort(); stop(); };
  }, [active, fetchRunners]);

  const shareInfo = useSyncExternalStore(subscribeShareOriginInfo, getShareOriginInfo, () => null);
  const browserOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const { agentOrigin, primaryLocalOrigin, canToggleOrigin } = resolveAgentOrigin({
    shareOrigin: shareInfo?.shareOrigin,
    browserOrigin,
    desktopMode,
    localOrigin,
    addressScope,
  });

  const copyValue = async (value: string, label: string) => {
    try {
      await copyText(value);
      setNotice(`已复制${label}`);
    } catch {
      setNotice(`复制失败，请选中${label}复制`);
    }
  };

  const refreshTokens = async () => {
    const refreshed = await api<AgentToken[]>("/api/tokens").catch(() => null);
    if (refreshed) setItems(refreshed);
  };

  const reloadAfterUncertainCreate = async () => {
    try {
      setItems(await api<AgentToken[]>("/api/tokens"));
      setCreating(false);
      setManualTab("tokens");
    } catch { retry(); }
  };

  const regularTokens = items.filter((item) => !item.deviceId);
  const deviceTokens = items.filter((item) => Boolean(item.deviceId));
  const deviceGroups = buildDeviceGroups(runnerDevices, deviceTokens, runnerAgents);

  const revokeDeviceAuth = async (dev: DeviceGroup): Promise<boolean> => {
    if (!dev.tokens.length) return false;
    setPending(`revoke-device:${dev.deviceId}`);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      for (const tok of dev.tokens) await api(`/api/tokens/${encodeURIComponent(tok.id)}`, { method: "DELETE" });
      const revokedIds = new Set(dev.tokens.map((t) => t.id));
      setItems((current) => current.filter((token) => !revokedIds.has(token.id)));
      await fetchRunners();
      setNotice(`已撤销电脑「${dev.deviceName}」的设备授权，旗下所有 Agent 与中转连接已立即失效`);
      return true;
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) retry();
      return false;
    } finally {
      setPending("");
      onBusyChange(false);
    }
  };

  const activeTab: AgentTab = manualTab ?? (deviceGroups.length > 0 ? "devices" : regularTokens.length > 0 ? "tokens" : "connect");

  return (
    <div className="settings-stack agent-single">
      <div className="agent-bar">
        <div className="settings-seg" role="tablist" aria-label="Agent 分类">
          <button
            type="button"
            role="tab"
            data-agent-tab="devices"
            aria-selected={!creating && !secret && activeTab === "devices"}
            className={!creating && !secret && activeTab === "devices" ? "is-on" : ""}
            onClick={() => { setCreating(false); setManualTab("devices"); }}
          >
            本机电脑 ({deviceGroups.length})
          </button>
          <button
            type="button"
            role="tab"
            data-agent-tab="tokens"
            aria-selected={!creating && !secret && activeTab === "tokens"}
            className={!creating && !secret && activeTab === "tokens" ? "is-on" : ""}
            onClick={() => { setCreating(false); setManualTab("tokens"); }}
          >
            API 令牌 ({regularTokens.length})
          </button>
          <button
            type="button"
            role="tab"
            data-agent-tab="connect"
            aria-selected={!creating && !secret && activeTab === "connect"}
            className={!creating && !secret && activeTab === "connect" ? "is-on" : ""}
            onClick={() => { setCreating(false); setManualTab("connect"); }}
          >
            接入指引
          </button>
        </div>
        <button
          type="button"
          className="btn btn--primary"
          disabled={Boolean(pending) || Boolean(secret)}
          onClick={() => setCreating(true)}
        >
          <Plus size={14} aria-hidden="true" />新建令牌
        </button>
      </div>

      <ListStatus loading={loading} error={error} retry={retry} empty={false} emptyText="" />

      <AgentPendingRequests
        active={active}
        busy={Boolean(pending)}
        onBusyChange={onBusyChange}
        onApproved={retry}
        onError={setError}
        onNotice={setNotice}
      />

      {secret ? (
        <TokenSecretCard
          secret={secret}
          onCopy={(val, label) => void copyValue(val, label)}
          onDismiss={() => { setSecret(null); setNotice(""); setManualTab("tokens"); }}
        />
      ) : creating ? (
        <AgentTokenCreateForm
          isSiteAdmin={isSiteAdmin}
          pending={pending}
          hasSecret={Boolean(secret)}
          onPendingChange={setPending}
          onBusyChange={onBusyChange}
          onCreated={(metadata, createdSecret) => {
            setSecret(createdSecret);
            setItems((current) => [metadata, ...current]);
            setCreating(false);
            setManualTab("tokens");
            setExpandedTokenId(metadata.id);
          }}
          onUncertainCreate={reloadAfterUncertainCreate}
          onCancel={() => setCreating(false)}
          onError={setError}
          onNotice={setNotice}
        />
      ) : activeTab === "devices" ? (
        deviceGroups.length > 0 ? (
          deviceGroups.map((dev) => (
            <AgentDeviceDetail
              key={dev.deviceId}
              device={dev}
              liveDevice={runnerDevices.find((d) => d.deviceId === dev.deviceId)}
              agentOrigin={agentOrigin}
              pending={pending}
              onCopy={(val, label) => void copyValue(val, label)}
              onRevokeDevice={revokeDeviceAuth}
              onRefreshRunners={fetchRunners}
              onError={setError}
              onNotice={setNotice}
            />
          ))
        ) : (
          <div className="settings-card agent-empty-card">
            <span className="settings-row__ico" aria-hidden="true"><Laptop size={16} /></span>
            <p className="agent-empty-card__title">暂未连接本机电脑</p>
            <p className="agent-empty-card__sub">在装有 Claude Code、Codex 或 Gemini CLI 的电脑上启动中转，即可在聊天室直接 @ 唤醒。</p>
            <button type="button" className="btn btn--soft" onClick={() => setManualTab("connect")}>查看接入指引</button>
          </div>
        )
      ) : activeTab === "tokens" ? (
        regularTokens.length > 0 ? (
          <div className="settings-card">
            <ul className="account-list" aria-label="Agent 令牌" aria-busy={loading || Boolean(pending)}>
              {regularTokens.map((item) => {
                const open = expandedTokenId === item.id;
                const wh = item.webhook;
                const whPaused = Boolean(wh && !wh.enabled && wh.pausedReason);
                return (
                  <li key={item.id} className="agent-token-acc">
                    <button
                      type="button"
                      className={`settings-row settings-row--nav agent-token-acc__trigger${open ? " is-open" : ""}`}
                      aria-label={`令牌「${item.name}」`}
                      aria-expanded={open}
                      onClick={() => setExpandedTokenId(open ? null : item.id)}
                    >
                      <div className="settings-row__lead">
                        <TokenAvatar tokenId={item.id} avatar={item.avatar} name={item.displayName || item.name} size={28} />
                        <div className="settings-row__text">
                          <div className="settings-row__title">
                            <span>{item.displayName || item.name}</span>
                            <span className="settings-pill">{item.access === "write" ? "读写" : "只读"}</span>
                            {item.sseOnline ? <span className="settings-pill settings-pill--blue">实时在线</span> : null}
                            {wh ? (
                              <span className={`settings-pill${whPaused ? " settings-pill--danger" : wh.enabled ? " settings-pill--blue" : ""}`}>
                                {whPaused ? "Webhook 已暂停" : wh.enabled ? "Webhook" : "Webhook 已关"}
                              </span>
                            ) : null}
                          </div>
                          <div className="settings-row__sub">
                            {item.lastUsedAt ? `最近使用 ${formatTokenTime(item.lastUsedAt)}` : "尚未使用"}
                          </div>
                        </div>
                      </div>
                      <ChevronDown size={15} className={`agent-token-acc__chev${open ? " is-open" : ""}`} aria-hidden="true" />
                    </button>
                    {open ? (
                      <div className="agent-token-acc__body">
                        <AgentTokenDetail
                          key={item.id}
                          item={item}
                          isSiteAdmin={isSiteAdmin}
                          spaceOptions={spaceOptions}
                          pending={pending}
                          onPendingChange={setPending}
                          onBusyChange={onBusyChange}
                          onTokenUpdated={(next) => setItems((current) => current.map((tok) => (tok.id === next.id ? next : tok)))}
                          onTokenRevoked={(id) => {
                            setItems((current) => current.filter((tok) => tok.id !== id));
                            if (expandedTokenId === id) setExpandedTokenId(null);
                          }}
                          onRefreshTokens={refreshTokens}
                          onRetryList={retry}
                          onCopy={(val, label) => void copyValue(val, label)}
                          onError={setError}
                          onNotice={setNotice}
                          onOpenPage={onOpenPage}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : (
          <div className="settings-card agent-empty-card">
            <span className="settings-row__ico" aria-hidden="true"><Bot size={16} /></span>
            <p className="agent-empty-card__title">暂无 API 令牌</p>
            <p className="agent-empty-card__sub">创建长期 API 令牌供脚本、外部 Agent 或 Webhook 机器人读写笔记。</p>
            <button type="button" className="btn btn--soft" onClick={() => setCreating(true)}>新建第一个令牌</button>
          </div>
        )
      ) : (
        <AgentConnectPanel
          agentOrigin={agentOrigin}
          primaryLocalOrigin={primaryLocalOrigin}
          canToggleOrigin={canToggleOrigin}
          addressScope={addressScope}
          onAddressScopeChange={setAddressScope}
          onCopy={(val, label) => void copyValue(val, label)}
        />
      )}

      {notice ? <p className="settings-saved" role="status">{notice}</p> : null}
    </div>
  );
}
