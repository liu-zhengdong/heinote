import { Copy, Laptop, Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { TokenAvatar } from "../../components/AgentMark";
import { subscribeChatEvents } from "../../collaboration/client";
import { copyText } from "../../core/clipboard";
import { getShareOriginInfo } from "../../core/share-origin";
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
  resolveAgentOrigin,
  resolveEffectiveKey,
  type AgentToken,
  type DeviceGroup,
  type RunnerAgentItem,
  type RunnerDevice,
  type SpaceOption,
} from "./agent-tokens-model";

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
  const [selectedKey, setSelectedKey] = useState("");

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void api<SpaceOption[]>("/api/spaces", { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) setSpaceOptions(Array.isArray(list) ? list : []);
      })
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
    } catch {
      /* Ignore transient refresh failures. */
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchRunners(controller.signal);
    const stop = subscribeChatEvents((evt) => {
      if (evt.action === "agents_changed") void fetchRunners();
    });
    return () => {
      controller.abort();
      stop();
    };
  }, [active, fetchRunners]);

  const shareInfo = getShareOriginInfo();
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
    } catch {
      retry();
    }
  };

  const updateToken = (next: AgentToken) => {
    setItems((current) => current.map((token) => (token.id === next.id ? next : token)));
  };

  const removeToken = (id: string) => {
    setItems((current) => current.filter((token) => token.id !== id));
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
      for (const tok of dev.tokens) {
        await api(`/api/tokens/${encodeURIComponent(tok.id)}`, { method: "DELETE" });
      }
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

  const effectiveKey = resolveEffectiveKey(selectedKey, deviceGroups, regularTokens);
  const selectedDevice = effectiveKey.startsWith("device:")
    ? deviceGroups.find((g) => g.deviceId === effectiveKey.slice("device:".length)) ?? null
    : null;
  const selectedToken = effectiveKey.startsWith("token:")
    ? regularTokens.find((t) => t.id === effectiveKey.slice("token:".length)) ?? null
    : null;

  return (
    <div className={`agent-workbench${effectiveKey === "create" || secret ? " is-creating" : ""}`}>
      <aside className="agent-wb-index" aria-label="设备与 Agent 索引">
        <div className="agent-wb-index__head">
          <h2>Agent</h2>
          <button
            type="button"
            className="account-icon-btn"
            title="接入新设备或 Agent"
            aria-label="接入新设备或 Agent"
            onClick={() => setSelectedKey("connect")}
          >
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="agent-wb-index__body">
          <div className="agent-wb-group">
            <div className="agent-wb-group__title">
              <span>我的电脑</span>
              <span>{deviceGroups.length}</span>
            </div>
            {deviceGroups.length > 0 ? (
              deviceGroups.map((dev) => (
                <button
                  key={dev.deviceId}
                  type="button"
                  className={`agent-wb-item${effectiveKey === `device:${dev.deviceId}` ? " is-selected" : ""}`}
                  onClick={() => setSelectedKey(`device:${dev.deviceId}`)}
                >
                  <span className={`chat-agent-dot ${dev.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
                  <span className="agent-wb-item__name">{dev.deviceName}</span>
                  <span className="agent-wb-item__count">{dev.agents.length}</span>
                </button>
              ))
            ) : (
              <button
                type="button"
                className={`agent-wb-item${effectiveKey === "connect" ? " is-selected" : ""}`}
                onClick={() => setSelectedKey("connect")}
              >
                <Laptop size={14} aria-hidden="true" />
                <span className="agent-wb-item__name">连接电脑…</span>
              </button>
            )}
          </div>

          <div className="agent-wb-group">
            <div className="agent-wb-group__title">
              <span>API 令牌</span>
              <span>{regularTokens.length}</span>
            </div>
            {regularTokens.length > 0 ? (
              <ul className="agent-wb-tokens" aria-label="Agent 令牌" aria-busy={loading || Boolean(pending)}>
                {regularTokens.map((item) => {
                  const activeConn = Boolean(item.sseOnline) || Boolean(item.webhook?.enabled);
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`agent-wb-item${effectiveKey === `token:${item.id}` ? " is-selected" : ""}`}
                        aria-label={`令牌「${item.name}」`}
                        aria-current={effectiveKey === `token:${item.id}` ? "true" : undefined}
                        onClick={() => setSelectedKey(`token:${item.id}`)}
                      >
                        <TokenAvatar tokenId={item.id} avatar={item.avatar} name={item.displayName || item.name} size={20} />
                        <span className="agent-wb-item__name">{item.displayName || item.name}</span>
                        {activeConn ? <span className="chat-agent-dot is-online" aria-hidden="true" /> : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
            <button
              type="button"
              className={`agent-wb-item agent-wb-item--add${effectiveKey === "create" ? " is-selected" : ""}`}
              disabled={Boolean(pending) || Boolean(secret)}
              onClick={() => setSelectedKey("create")}
            >
              <Plus size={14} aria-hidden="true" />
              <span className="agent-wb-item__name">新建令牌</span>
            </button>
          </div>
        </div>
      </aside>

      <div className="agent-wb-detail">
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
          <section className="account-secret" aria-label="新令牌">
            <div className="account-secret__head">
              <strong>{secret.name}</strong>
              <span className="account-muted">新令牌</span>
            </div>
            <div className="account-secret__line">
              <input className="account-secret__value" aria-label="令牌" value={secret.value} readOnly spellCheck={false} onFocus={(event) => event.target.select()} />
              <button type="button" className="account-icon-btn" aria-label="复制令牌" onClick={() => void copyValue(secret.value, "令牌")}><Copy size={14} aria-hidden="true" /></button>
            </div>
            {secret.webhookSecret ? (
              <>
                <div className="account-secret__head" style={{ marginTop: 10 }}>
                  <strong>Webhook 签名密钥</strong>
                  <span className="account-muted">HMAC-SHA256</span>
                </div>
                <div className="account-secret__line">
                  <input className="account-secret__value" aria-label="Webhook 签名密钥" value={secret.webhookSecret} readOnly spellCheck={false} onFocus={(event) => event.target.select()} />
                  <button type="button" className="account-icon-btn" aria-label="复制 Webhook 密钥" onClick={() => void copyValue(secret.webhookSecret!, "Webhook 密钥")}><Copy size={14} aria-hidden="true" /></button>
                </div>
              </>
            ) : null}
            <div className="account-secret__foot">
              <span className="account-muted">密钥只显示这一次，请妥善保存。</span>
              <button type="button" className="btn" onClick={() => { setSecret(null); setNotice(""); }}>已保存</button>
            </div>
          </section>
        ) : (
          effectiveKey === "create" ? (
            <AgentTokenCreateForm
              isSiteAdmin={isSiteAdmin}
              pending={pending}
              hasSecret={Boolean(secret)}
              onPendingChange={setPending}
              onBusyChange={onBusyChange}
              onCreated={(metadata, createdSecret) => {
                setSecret(createdSecret);
                setItems((current) => [metadata, ...current]);
                setSelectedKey(`token:${metadata.id}`);
              }}
              onUncertainCreate={reloadAfterUncertainCreate}
              onCancel={() => setSelectedKey("")}
              onError={setError}
              onNotice={setNotice}
            />
          ) : selectedDevice ? (
            <AgentDeviceDetail
              key={selectedDevice.deviceId}
              device={selectedDevice}
              liveDevice={runnerDevices.find((d) => d.deviceId === selectedDevice.deviceId)}
              agentOrigin={agentOrigin}
              pending={pending}
              onCopy={(val, label) => void copyValue(val, label)}
              onRevokeDevice={revokeDeviceAuth}
              onRefreshRunners={fetchRunners}
              onError={setError}
              onNotice={setNotice}
            />
          ) : selectedToken ? (
            <AgentTokenDetail
              key={selectedToken.id}
              item={selectedToken}
              isSiteAdmin={isSiteAdmin}
              spaceOptions={spaceOptions}
              pending={pending}
              onPendingChange={setPending}
              onBusyChange={onBusyChange}
              onTokenUpdated={updateToken}
              onTokenRevoked={removeToken}
              onRefreshTokens={refreshTokens}
              onRetryList={retry}
              onCopy={(val, label) => void copyValue(val, label)}
              onError={setError}
              onNotice={setNotice}
              onOpenPage={onOpenPage}
            />
          ) : (
            <AgentConnectPanel
              agentOrigin={agentOrigin}
              primaryLocalOrigin={primaryLocalOrigin}
              canToggleOrigin={canToggleOrigin}
              addressScope={addressScope}
              onAddressScopeChange={setAddressScope}
              onCopy={(val, label) => void copyValue(val, label)}
            />
          )
        )}
        {notice ? <p className="account-muted agent-wb-notice" role="status">{notice}</p> : null}
      </div>
    </div>
  );
}
