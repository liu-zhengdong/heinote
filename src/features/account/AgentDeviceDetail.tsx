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
    <section className="settings-card" aria-label={device.deviceName}>
      <div className="settings-row agent-card-head">
        <div className="settings-row__lead">
          <span className="settings-row__ico" aria-hidden="true"><Laptop size={16} /></span>
          <div className="settings-row__text">
            <div className="settings-row__title">
              <span>{device.deviceName}</span>
              <span className={`settings-pill${device.online ? " settings-pill--green" : ""}`}>
                <span className={`chat-agent-dot ${device.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
                {device.online ? "在线" : device.tokens.length > 0 ? "已授权" : "离线"}
              </span>
              {primaryTok ? <span className="settings-pill">{primaryTok.access === "write" ? "读写" : "只读"}</span> : null}
            </div>
            <div className="settings-row__sub">
              {[
                device.platform || null,
                device.cliVersion ? `v${device.cliVersion.replace(/^v/i, "")}` : null,
                lastUsed ? `最近活跃 ${formatTokenTime(lastUsed)}` : null,
              ].filter(Boolean).join(" · ") || `设备 ID：${device.deviceId}`}
            </div>
          </div>
        </div>
        <div className="settings-row__right">
          {liveDevice ? (
            <button
              type="button"
              className="btn btn--soft"
              disabled={runnerBusy === device.deviceId}
              onClick={() => void rescanRunnerDevice(liveDevice)}
            >
              <RefreshCw size={13} aria-hidden="true" />扫描
            </button>
          ) : (
            <button type="button" className="btn btn--soft" onClick={() => onCopy(buildComputerServeCommand(agentOrigin), "启动命令")}>
              <Copy size={13} aria-hidden="true" />启动命令
            </button>
          )}
          {device.tokens.length > 0 ? (
            confirming ? (
              <>
                <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => void handleRevoke()}>
                  {revokingThis ? "撤销中…" : "确认撤销"}
                </button>
                <button type="button" className="btn btn--soft" disabled={Boolean(pending)} onClick={() => setConfirming(false)}>取消</button>
              </>
            ) : (
              <button type="button" className="btn btn--danger" disabled={Boolean(pending)} onClick={() => setConfirming(true)}>
                撤销设备授权
              </button>
            )
          ) : null}
        </div>
      </div>

      {device.agents.length > 0 ? (
        <ul className="account-list" aria-label={`${device.deviceName} 的本机 Agent`}>
          {device.agents.map((ra) => (
            <li key={ra.id} className="settings-row agent-runner-row">
              <div className="settings-row__lead">
                <TokenAvatar tokenId={ra.id} avatar={ra.avatar} name={ra.displayName} size={24} />
                <span className={`chat-agent-dot ${ra.online ? "is-online" : "is-offline"}`} aria-hidden="true" />
                <span className="settings-row__title">
                  <span>{ra.displayName}</span>
                  <span className="settings-pill">{ra.protocol}</span>
                </span>
              </div>
              <div className="settings-row__right">
                <span className="settings-row__hint">同空间可 @</span>
                <button
                  type="button"
                  role="switch"
                  aria-label={`同空间可 @ ${ra.displayName}`}
                  aria-checked={ra.sharedTrigger}
                  className="settings-toggle"
                  disabled={runnerBusy === ra.id}
                  onClick={() => void toggleRunnerShared(ra, !ra.sharedTrigger)}
                />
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
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="settings-row">
          <p className="settings-row__sub" style={{ margin: 0 }}>
            暂未扫描到受支持的 CLI Agent，可运行 <code>heinote agent scan</code> 排查。
          </p>
        </div>
      )}
    </section>
  );
}
