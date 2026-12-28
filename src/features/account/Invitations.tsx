import { Inbox, Users } from "lucide-react";
import { useState } from "react";
import type { SpaceRole } from "../../core/types";
import type { AccountPanelProps } from "./account-panel";
import { api, ApiError, errorMessage } from "./api";
import { ListStatus } from "./ListStatus";
import { formatDate, useAccountList } from "./useAccountList";

interface Invitation {
  id: string;
  spaceId: string;
  spaceName: string;
  role: Exclude<SpaceRole, "owner">;
  inviter: string;
  expiresAt: string;
}
const roles = { admin: "管理", editor: "编辑", viewer: "只读" };

export function Invitations({ onBusyChange, active }: AccountPanelProps) {
  const { items, setItems, loading, error, setError, retry } = useAccountList<Invitation>("/api/invitations", active);
  const [pending, setPending] = useState("");
  const [notice, setNotice] = useState("");

  const answer = async (invitation: Invitation, accept: boolean) => {
    if (pending) return;
    setPending(invitation.id);
    onBusyChange(true);
    setError("");
    setNotice("");
    try {
      await api(`/api/invitations/${encodeURIComponent(invitation.id)}`, { method: "POST", body: JSON.stringify({ accept }) });
      setItems((current) => current.filter((item) => item.id !== invitation.id));
      setNotice(accept ? `已加入「${invitation.spaceName}」` : "已拒绝邀请");
      if (accept) window.dispatchEvent(new Event("notes:spaces-changed"));
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) {
        retry();
        window.dispatchEvent(new Event("notes:spaces-changed"));
      }
    } finally {
      setPending("");
      onBusyChange(false);
    }
  };

  return (
    <section className="settings-sec" aria-label="空间邀请">
      <div className="settings-sec__head">
        <h2 className="settings-sec__title">待处理邀请</h2>
      </div>
      {loading || error ? (
        <div className="settings-card settings-card--pad">
          <ListStatus loading={loading} error={error} retry={retry} empty={false} emptyText="" />
        </div>
      ) : null}
      {!loading && !error && !items.length ? (
        <div className="settings-card agent-empty-card">
          <span className="settings-row__ico" aria-hidden="true"><Inbox size={16} /></span>
          <p className="agent-empty-card__title">暂无邀请</p>
          <p className="agent-empty-card__sub">其他人邀请你加入团队知识库时，会显示在这里。</p>
        </div>
      ) : null}
      {items.length ? (
        <div className="settings-card">
          <ul className="account-list" aria-label="空间邀请" aria-busy={loading || Boolean(pending)}>
            {items.map((item) => {
              const expired = Date.parse(item.expiresAt) <= Date.now();
              return (
                <li className="settings-row" key={item.id}>
                  <div className="settings-row__lead">
                    <span className="settings-row__ico" aria-hidden="true"><Users size={15} /></span>
                    <div className="settings-row__text">
                      <div className="settings-row__title">{item.spaceName}</div>
                      <div className="settings-row__sub">
                        <span>{item.inviter} · {roles[item.role] ?? item.role}</span>
                        {" · "}
                        <span>{expired ? "已过期" : `有效至 ${formatDate(item.expiresAt)}`}</span>
                      </div>
                    </div>
                  </div>
                  <div className="settings-row__right">
                    <button
                      type="button"
                      className="btn btn--soft"
                      aria-label={`拒绝「${item.spaceName}」的邀请`}
                      disabled={Boolean(pending)}
                      onClick={() => void answer(item, false)}
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      className="btn btn--primary"
                      aria-label={`接受「${item.spaceName}」的邀请`}
                      disabled={expired || Boolean(pending)}
                      onClick={() => void answer(item, true)}
                    >
                      {pending === item.id ? "处理中…" : "接受"}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {notice ? <p className="settings-saved" role="status">{notice}</p> : null}
    </section>
  );
}
