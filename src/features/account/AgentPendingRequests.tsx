import { Laptop } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { AgentMark, TokenAvatar } from "../../components/AgentMark";
import { subscribeAuthRequests } from "../../collaboration/client";
import { expiresIn, presetFor } from "./AgentAuthRequest";
import { api, errorMessage } from "./api";
import { formatRequesterIp, type PendingAgentRequest } from "./agent-tokens-model";

export interface AgentPendingRequestsProps {
  active?: boolean;
  busy: boolean;
  onBusyChange(busy: boolean): void;
  onApproved(): void;
  onError(message: string): void;
  onNotice(message: string): void;
}

export function AgentPendingRequests({
  active,
  busy,
  onBusyChange,
  onApproved,
  onError,
  onNotice,
}: AgentPendingRequestsProps) {
  const [pendingRequests, setPendingRequests] = useState<PendingAgentRequest[]>([]);
  const [resolvingReq, setResolvingReq] = useState("");

  const fetchPendingRequests = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await api<{ requests?: PendingAgentRequest[] }>("/api/auth/requests", { signal });
      if (!signal?.aborted && Array.isArray(res.requests)) {
        setPendingRequests(res.requests);
      }
    } catch {
      /* Keep current pending requests if refresh fails transiently. */
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void fetchPendingRequests(controller.signal);
    const stopSocket = subscribeAuthRequests((pending) => {
      if (Array.isArray(pending)) {
        setPendingRequests(pending as PendingAgentRequest[]);
      }
    });
    const onFocus = () => { void fetchPendingRequests(); };
    window.addEventListener("focus", onFocus);
    return () => {
      controller.abort();
      stopSocket();
      window.removeEventListener("focus", onFocus);
    };
  }, [active, fetchPendingRequests]);

  const resolvePendingRequest = async (req: PendingAgentRequest, approve: boolean) => {
    if (resolvingReq || busy) return;
    setResolvingReq(`${req.id}:${approve ? "approve" : "deny"}`);
    onBusyChange(true);
    onError("");
    onNotice("");
    try {
      await api(`/api/auth/requests/${encodeURIComponent(req.id)}/${approve ? "approve" : "deny"}`, {
        method: "POST",
        ...(approve && req.webhookUrl ? {
          body: JSON.stringify({
            webhookEnabled: true,
            webhookEvents: req.webhookEvents.length ? req.webhookEvents : ["chat.mention"],
            webhookSharedTrigger: true,
          }),
        } : {}),
      });
      setPendingRequests((current) => current.filter((item) => item.id !== req.id));
      if (approve) {
        onApproved();
        onNotice(`已批准「${req.name}」接入`);
      } else {
        onNotice(`已拒绝「${req.name}」的接入请求`);
      }
    } catch (reason) {
      onError(errorMessage(reason));
      void fetchPendingRequests();
    } finally {
      setResolvingReq("");
      onBusyChange(false);
    }
  };

  if (!pendingRequests.length) return null;

  return (
    <section className="agent-pending agent-wb-pending" aria-label="待批准的 Agent 请求">
      <div className="agent-pending__head">
        <strong>待批准的接入请求</strong>
        <span className="tag">{pendingRequests.length}</span>
      </div>
      <ul className="agent-pending__list">
        {pendingRequests.map((req) => {
          const isDeviceReq = Boolean(req.deviceId);
          const label = isDeviceReq ? (req.deviceName || req.displayName || req.name) : (req.displayName || req.name);
          const matchedPreset = isDeviceReq ? "" : presetFor(label);
          const busyThis = resolvingReq.startsWith(`${req.id}:`);
          return (
            <li key={req.id} className="agent-pending__item">
              {isDeviceReq
                ? <span className="agent-wb-entity__icon" aria-hidden="true"><Laptop size={15} /></span>
                : matchedPreset
                  ? <AgentMark id={matchedPreset} name={label} size={28} />
                  : <TokenAvatar tokenId={req.id} avatar="initial" name={label} size={28} />}
              <div className="agent-pending__meta">
                <div className="agent-pending__row">
                  <strong>{label}</strong>
                  {isDeviceReq ? <span className="tag">本机设备</span> : null}
                  <span className="tag">{req.access === "write" ? "读写" : "只读"}</span>
                </div>
                <small>
                  {isDeviceReq ? `${req.deviceId} · ` : ""}来源 {formatRequesterIp(req.ip)} · {expiresIn(req.expiresAt)}
                </small>
                {req.webhookUrl ? <small className="agent-pending__wh">Webhook：{req.webhookUrl}</small> : null}
              </div>
              <div className="agent-pending__actions">
                <button
                  type="button"
                  className="btn"
                  disabled={Boolean(resolvingReq) || busy}
                  onClick={() => void resolvePendingRequest(req, false)}
                >
                  {resolvingReq === `${req.id}:deny` ? "处理中…" : "拒绝"}
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={Boolean(resolvingReq) || busy}
                  onClick={() => void resolvePendingRequest(req, true)}
                >
                  {busyThis && resolvingReq.endsWith(":approve") ? "批准中…" : "批准"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
