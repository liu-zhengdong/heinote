import { Copy, Laptop, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { TokenAvatar } from "../../components/AgentMark";
import { api, errorMessage } from "./api";
import {
  buildComputerServeCommand,
  formatTokenTime,
  latestTokenUseTime,
  type DeviceGroup,
  type RunnerAgentItem,
  type RunnerDevice,
} from "./agent-tokens-model";

export interface AgentDeviceDetailProps {
  device: DeviceGroup;
  liveDevice: RunnerDevice | undefined;
  agentOrigin: string;
  pending: string;
  onCopy(value: string, label: string): void;
  onRevokeDevice(dev: DeviceGroup): Promise<boolean>;
  onRefreshRunners(): Promise<void>;
  onError(message: string): void;
  onNotice(message: string): void;
}

export function AgentDeviceDetail({
  device,
  liveDevice,
  agentOrigin,
  pending,
  onCopy,
  onRevokeDevice,
  onRefreshRunners,
  onError,
  onNotice,
}: AgentDeviceDetailProps) {
  const [runnerBusy, setRunnerBusy] = useState("");
  const [confirming, setConfirming] = useState(false);

  const primaryTok = device.tokens[0] ?? null;
  const revokingThis = pending === `revoke-device:${device.deviceId}`;
  const lastUsed = latestTokenUseTime(device.tokens);

  const toggleRunnerShared = async (agent: RunnerAgentItem, sharedTrigger: boolean) => {
    setRunnerBusy(agent.id);
    try {
      await api(`/api/v1/runners/agents/${encodeURIComponent(agent.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ sharedTrigger }),
      });
      await onRefreshRunners();
      onNotice(sharedTrigger ? `已允许同空间成员 @「${agent.displayName}」` : `已恢复仅本人可 @「${agent.displayName}」`);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  const removeRunnerAgent = async (agent: RunnerAgentItem) => {
    setRunnerBusy(agent.id);
    try {
      await api(`/api/v1/runners/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
      await onRefreshRunners();
      onNotice(`已移除本机 Agent 记录「${agent.displayName}」`);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  const rescanRunnerDevice = async (dev: RunnerDevice) => {
    setRunnerBusy(dev.deviceId);
    try {
      await api(`/api/v1/runners/devices/${encodeURIComponent(dev.deviceId)}/rescan`, { method: "POST" });
      onNotice(`已通知 ${dev.deviceName} 重新扫描本机 CLI`);
    } catch (reason) {
      onError(errorMessage(reason));
    } finally {
      setRunnerBusy("");
    }
  };

  const handleRevoke = async () => {
    const revoked = await onRevokeDevice(device);
    if (revoked) setConfirming(false);
  };

  return (
    <div className="agent-wb-section">
      <div className="agent-wb-entity">
        <span className="agent-wb-entity__icon" aria-hidden="true"><Laptop size={18} /></span>
        <div className="agent-wb-entity__meta">
          <h2 className="agent-wb-head__title">{device.deviceName}</h2>
          <p className="agent-wb-head__sub">
            <span className={`chat-agent-dot ${device.online ? "is-online" : "is-offline"}`} style={{ display: "inline-block", marginRight: 6, verticalAlign: "1px" }} />
            {device.online ? "中转在线" : device.tokens.length > 0 ? "已授权设备" : "当前离线"}
            {primaryTok ? ` · ${primaryTok.access === "write" ? "读写" : "只读"}` : ""}
            {device.platform ? ` · ${device.platform}` : ""}
            {device.cliVersion ? ` · v${device.cliVersion.replace(/^v/i, "")}` : ""}
            {lastUsed ? ` · 最近活跃 ${formatTokenTime(lastUsed)}` : ""}
          </p>
        </div>
        <div className="agent-wb-entity__actions">
          {liveDevice ? (
            <button
              type="button"
              className="btn"
              disabled={runnerBusy === device.deviceId}
              onClick={() => void rescanRunnerDevice(liveDevice)}
            >
              <RefreshCw size={13} aria-hidden="true" />重新扫描
            </button>
          ) : (
            <button type="button" className="btn" onClick={() => onCopy(buildComputerServeCommand(agentOrigin), "启动命令")}>
              <Copy size={13} aria-hidden="true" />复制启动命令
            </button>
          )}
          {device.tokens.length > 0 ? (
            confirming ? (
              <>
                <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => void handleRevoke()}>
                  {revokingThis ? "撤销中…" : "确认撤销"}
                </button>
                <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setConfirming(false)}>取消</button>
              </>
            ) : (
              <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => setConfirming(true)}>
                撤销设备授权
              </button>
            )
          ) : null}
        </div>
      </div>

      <div className="agent-wb-inset">
        <div className="agent-wb-inset__row">
          <div className="agent-wb-inset__text">
            <strong>设备授权与安全边界</strong>
            <p>
              {device.tokens.length > 0
                ? `设备 ID：${device.deviceId}（已绑定 ${device.tokens.length} 条设备授权）。本机各 Agent 通过持久 Profile 共享此电脑的权限边界，其它设备或普通 API 令牌无法冒用；撤销设备授权将立即断开中转并使整机失效。`
                : "每次 @ 唤起仅签发单空间短时凭证（结束即吊销）；默认仅放行小黑笔记操作，拦截本机写盘与 Shell。"}
            </p>
          </div>
          <span className="tag">{device.tokens.length > 0 ? "已绑定设备" : (device.online ? "ACP / 原生双向" : "离线缓存")}</span>
        </div>
      </div>

      <div className="agent-wb-subhead">
        <span>本机 Agent 与持久 Profile</span>
        <span className="account-muted">{device.agents.length} 个 · {device.online ? "在线项可在聊天室直接 @" : "可通过 heinote profile 复用"}</span>
      </div>

      {device.agents.length > 0 ? (
        <ul className="agent-wb-list">
          {device.agents.map((ra) => (
            <li key={ra.id} className="agent-wb-row">
              <TokenAvatar tokenId={ra.id} avatar={ra.avatar} name={ra.displayName} size={26} />
              <span className={`chat-agent-dot ${ra.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
              <div className="agent-wb-row__main">
                <span className="agent-wb-row__name">{ra.displayName}</span>
                <span className="tag">{ra.protocol}</span>
              </div>
              <label className="agent-runners__share">
                <input
                  type="checkbox"
                  checked={ra.sharedTrigger}
                  disabled={runnerBusy === ra.id}
                  onChange={(e) => void toggleRunnerShared(ra, e.target.checked)}
                />
                <span>同空间可 @</span>
              </label>
              {!ra.online ? (
                <button
                  type="button"
                  className="account-icon-btn"
                  title="移除离线记录"
                  aria-label={`移除离线记录「${ra.displayName}」`}
                  disabled={runnerBusy === ra.id}
                  onClick={() => void removeRunnerAgent(ra)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="account-muted">该设备暂未扫描到受支持的 CLI Agent。可运行 <code>heinote agent scan</code> 排查，或在 <code>~/.config/heinote/agents.json</code> 中添加自定义 ACP 命令。</p>
      )}
    </div>
  );
}
