import { useState } from "react";
import { personName, ProfileAvatar } from "../../components/ProfileAvatar";
import { errorMessage } from "../account/api";
import type { OwnerJoinRequest } from "./useJoinRequests";
import "./join-requests.css";

export function JoinRequestList({
  requests,
  variant,
  onResolve,
  onOpenPage,
  onResolved,
}: {
  requests: readonly OwnerJoinRequest[];
  variant: "sidebar" | "dialog";
  onResolve(requestId: string, decision: "approve" | "reject", role: "editor" | "viewer"): Promise<unknown>;
  onOpenPage?(pageId: string): void;
  onResolved?(decision: "approve" | "reject", request: OwnerJoinRequest, role: "editor" | "viewer"): void;
}) {
  const [roles, setRoles] = useState<Record<string, "editor" | "viewer">>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  if (!requests.length) return null;

  const handle = async (req: OwnerJoinRequest, decision: "approve" | "reject") => {
    if (busyId) return;
    const role = roles[req.id] ?? "editor";
    setBusyId(req.id);
    setError("");
    try {
      await onResolve(req.id, decision, role);
      onResolved?.(decision, req, role);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className={`join-requests join-requests--${variant}`}>
      {error ? <p className="share__error join-requests__error" role="alert">{error}</p> : null}
      {requests.map((req) => {
        const name = personName(req.requester);
        const role = roles[req.id] ?? "editor";
        const busy = busyId === req.id;
        return (
          <div className="join-request" key={req.id} data-request-id={req.id}>
            <div className="join-request__top">
              <ProfileAvatar src={req.requester.avatarUrl} name={name} size={variant === "sidebar" ? 26 : 32} />
              <div className="join-request__who">
                <strong>{name}</strong>
                <small>@{req.requester.handle}</small>
              </div>
              {variant === "sidebar" ? (
                <button
                  type="button"
                  className="join-request__page"
                  title={req.pageTitle}
                  onClick={() => onOpenPage?.(req.pageId)}
                >
                  {req.pageTitle}
                </button>
              ) : null}
            </div>
            {req.note ? <p className="join-request__note">“{req.note}”</p> : null}
            <div className="join-request__actions">
              <select
                className="join-request__role"
                aria-label={`为 ${name} 选择权限`}
                value={role}
                disabled={Boolean(busyId)}
                onChange={(event) => {
                  const next = event.target.value === "viewer" ? "viewer" : "editor";
                  setRoles((current) => ({ ...current, [req.id]: next }));
                }}
              >
                <option value="editor">可编辑</option>
                <option value="viewer">仅查看</option>
              </select>
              <button
                type="button"
                className="btn join-request__reject"
                disabled={Boolean(busyId)}
                onClick={() => void handle(req, "reject")}
              >
                拒绝
              </button>
              <button
                type="button"
                className="btn btn--primary join-request__approve"
                disabled={Boolean(busyId)}
                onClick={() => void handle(req, "approve")}
              >
                {busy ? "处理中…" : "批准"}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
