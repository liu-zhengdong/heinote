import { CheckCircle2, Eye, EyeOff, LoaderCircle, MessagesSquare, UserPlus, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { Modal } from "../../components/Modal";
import { personName, ProfileAvatar } from "../../components/ProfileAvatar";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import type { ChatMode } from "../../core/page-chat";
import { api, errorMessage } from "../account/api";
import { GithubMark, GithubSignupChoice } from "../account/Github";
import { PeerLoginBox } from "../account/PeerIdentityHandoff";
import "../account/account.css";

export type SharePresentation = "share" | "site";

export interface PublicShareMeta {
  token?: string;
  slug?: string | null;
  pageId: string;
  allowJoin: boolean;
  chatMode?: ChatMode;
  presentation?: SharePresentation;
  isSiteHome?: boolean;
  chatCounts?: Record<string, number>;
  owner: {
    displayName: string;
    handle: string;
    avatarUrl: string | null;
  };
  registrationOpen: boolean;
  githubEnabled: boolean;
}

export interface PublicViewerState {
  user: {
    id: string;
    handle: string;
    displayName: string;
    avatarUrl: string | null;
  } | null;
  membership: "none" | "owner" | "admin" | "editor" | "viewer";
  joinRequest: {
    id: string;
    status: "pending" | "rejected";
    note: string;
    createdAt: string;
    expiresAt: string;
    resolvedAt: string | null;
  } | null;
}

const NOTE_STORAGE_PREFIX = "heinote:share-join-note:";

export function stashJoinNote(token: string, note: string): void {
  try {
    const trimmed = note.trim();
    if (trimmed) window.sessionStorage.setItem(`${NOTE_STORAGE_PREFIX}${token}`, trimmed);
    else window.sessionStorage.removeItem(`${NOTE_STORAGE_PREFIX}${token}`);
  } catch { /* ignore storage restrictions */ }
}

export function consumeStashedJoinNote(token: string): string {
  try {
    const key = `${NOTE_STORAGE_PREFIX}${token}`;
    const value = window.sessionStorage.getItem(key) ?? "";
    window.sessionStorage.removeItem(key);
    return value;
  } catch {
    return "";
  }
}

const ROLE_LABELS: Record<Exclude<PublicViewerState["membership"], "none">, string> = {
  owner: "页面拥有者",
  admin: "完全管理权限",
  editor: "可编辑",
  viewer: "仅查看",
};

export function PublicJoinModal({
  open,
  purpose = "join",
  token,
  pageTitle,
  activePageId,
  share,
  viewer,
  githubSignupTicket,
  githubNotice,
  initialError,
  onClearGithubSignup,
  onClearGithubNotice,
  onRefresh,
  onClose,
}: {
  open: boolean;
  purpose?: "join" | "chat";
  token: string;
  pageTitle: string;
  activePageId: string;
  share: PublicShareMeta;
  viewer: PublicViewerState;
  githubSignupTicket: string | null;
  githubNotice: GithubResult | null;
  initialError?: string;
  onClearGithubSignup(): void;
  onClearGithubNotice(): void;
  onRefresh(): Promise<void>;
  onClose(): void;
}) {
  const fieldId = useId();
  const [mode, setMode] = useState<"register" | "login">(share.registrationOpen ? "register" : "login");
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError(initialError ?? "");
    if (!share.registrationOpen) setMode("login");
  }, [initialError, open, share.registrationOpen]);

  const registering = mode === "register" && share.registrationOpen;
  const chatOnly = purpose === "chat";
  const ownerName = share.owner.displayName || share.owner.handle;

  const submitAuthAndJoin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    onClearGithubNotice();
    try {
      await api(`/api/auth/${registering ? "register" : "login"}`, {
        method: "POST",
        body: JSON.stringify({
          handle: handle.trim().replace(/^@/, ""),
          password,
          ...(registering ? { displayName: displayName.trim() } : {}),
        }),
      });
      setPassword("");
      setPasswordVisible(false);
      if (chatOnly) {
        await onRefresh();
        onClose();
        return;
      }
      let joinError: unknown = null;
      try {
        await api(`/api/public/${encodeURIComponent(token)}/join-requests`, {
          method: "POST",
          body: JSON.stringify({ note: note.trim() }),
        });
      } catch (reason) {
        joinError = reason;
      }
      await onRefresh();
      if (joinError) setError(errorMessage(joinError));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const submitAsUser = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !share.allowJoin) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/public/${encodeURIComponent(token)}/join-requests`, {
        method: "POST",
        body: JSON.stringify({ note: note.trim() }),
      });
      await onRefresh();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const cancelMine = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api(`/api/public/${encodeURIComponent(token)}/join-requests/mine`, { method: "DELETE" });
      await onRefresh();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const createWithGithubTicket = async (ticket: string) => {
    try {
      await api("/api/auth/github/signup", { method: "POST", body: JSON.stringify({ ticket }) });
      const stashed = consumeStashedJoinNote(token);
      let joinError: unknown = null;
      try {
        await api(`/api/public/${encodeURIComponent(token)}/join-requests`, {
          method: "POST",
          body: JSON.stringify({ note: stashed }),
        });
      } catch (reason) {
        joinError = reason;
      }
      await onRefresh();
      onClearGithubSignup();
      if (joinError) setError(errorMessage(joinError));
      return {};
    } catch (reason) {
      const status = (reason as { status?: number }).status;
      return { message: errorMessage(reason), bad: status === 400 || status === 404 || status === 410 };
    }
  };

  const isMember = viewer.membership !== "none";
  const isPending = !isMember && viewer.joinRequest?.status === "pending";
  const titleText = githubSignupTicket
    ? "完成 GitHub 注册"
    : chatOnly
      ? (registering ? "注册并参与讨论" : "登录并参与讨论")
      : isMember
        ? "你已加入此页面协作"
        : isPending
          ? "加入申请已发送"
          : !viewer.user
            ? (registering ? "注册并申请加入共建" : "登录并申请加入共建")
            : "申请加入共建";

  return (
    <Modal open={open} label={titleText} className="public-join-modal" onClose={() => { if (!busy) onClose(); }}>
      <header className="public-join-modal__head">
        <span className="public-join-modal__head-icon" aria-hidden="true">
          {chatOnly ? <MessagesSquare size={17} /> : (isPending || isMember ? <CheckCircle2 size={17} /> : <UserPlus size={17} />)}
        </span>
        <h2>{titleText}</h2>
        <button type="button" className="icon-btn" aria-label="关闭弹窗" disabled={busy} onClick={onClose}>
          <X size={17} />
        </button>
      </header>

      <div className="public-join-modal__body" aria-busy={busy}>
        {githubSignupTicket ? (
          <GithubSignupChoice
            ticket={githubSignupTicket}
            enabled={share.githubEnabled}
            onCreate={createWithGithubTicket}
            onDismissed={onClearGithubSignup}
          />
        ) : isMember ? (
          <div className="public-join-modal__state">
            <p className="public-join-modal__desc">
              你当前在《{pageTitle}》的权限为 <strong>{ROLE_LABELS[viewer.membership as Exclude<PublicViewerState["membership"], "none">]}</strong>，可以直接前往工作区参与编辑与协作。
            </p>
            <div className="public-join-modal__actions">
              <a className="btn btn--primary public-join-modal__submit" href={`/?page=${encodeURIComponent(activePageId)}`}>
                {viewer.membership === "viewer" ? "在工作区打开" : "前往工作区编辑"}
              </a>
              <button type="button" className="btn" onClick={onClose}>留在此页</button>
            </div>
          </div>
        ) : isPending && viewer.joinRequest ? (
          <div className="public-join-modal__state">
            <p className="public-join-modal__desc">
              已向页面拥有者 <strong>{ownerName}</strong>（@{share.owner.handle}）发送《{pageTitle}》的加入共建申请。对方批准后，页面会自动出现在你的工作区中。
            </p>
            {viewer.joinRequest.note ? (
              <p className="public-join-modal__quote">留言：“{viewer.joinRequest.note}”</p>
            ) : null}
            {error ? <p className="account-error" role="alert">{error}</p> : null}
            <div className="public-join-modal__actions">
              <a className="btn btn--primary public-join-modal__submit" href="/">前往我的工作区</a>
              <button type="button" className="btn" disabled={busy} onClick={onClose}>继续阅读</button>
            </div>
            <button
              type="button"
              className="public-join-modal__withdraw"
              disabled={busy}
              onClick={() => void cancelMine()}
            >
              {busy ? "撤回中…" : "撤回申请"}
            </button>
          </div>
        ) : !viewer.user ? (
          <>
            <p className="public-join-modal__desc">
              {chatOnly
                ? <>注册或登录小黑笔记账号，即可立即在《{pageTitle}》聊天室中发言交流。</>
                : <>注册或登录后将自动向 <strong>{ownerName}</strong> 发送《{pageTitle}》的加入共建申请。</>}
            </p>
            {githubNotice ? <p className="account-error" role="alert">{githubMessages[githubNotice]}</p> : null}
            <form className="account-form" onSubmit={(event) => void submitAuthAndJoin(event)}>
              <label className="account-field">
                账号
                <input
                  name="handle"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={handle}
                  onChange={(event) => setHandle(event.target.value.toLowerCase())}
                  required
                  minLength={2}
                  maxLength={40}
                  pattern="[a-z0-9][a-z0-9_.\-]{1,39}"
                  aria-describedby={registering ? `${fieldId}-handle` : undefined}
                  disabled={busy}
                  autoFocus
                />
                {registering ? <small id={`${fieldId}-handle`} className="account-hint">2–40 位小写字母、数字或 _ . -，首位须为字母或数字</small> : null}
              </label>
              {registering ? (
                <label className="account-field">
                  名字
                  <input
                    name="displayName"
                    autoComplete="name"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    required
                    maxLength={100}
                    disabled={busy}
                  />
                </label>
              ) : null}
              <div className="account-field">
                <label htmlFor={`${fieldId}-password`}>密码</label>
                <div className="account-password">
                  <input
                    id={`${fieldId}-password`}
                    name="password"
                    type={passwordVisible ? "text" : "password"}
                    autoComplete={registering ? "new-password" : "current-password"}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                    minLength={registering ? 10 : undefined}
                    maxLength={256}
                    aria-describedby={registering ? `${fieldId}-password-hint` : undefined}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="account-password__toggle"
                    aria-label={passwordVisible ? "隐藏密码" : "显示密码"}
                    aria-pressed={passwordVisible}
                    disabled={busy}
                    onClick={() => setPasswordVisible(!passwordVisible)}
                  >
                    {passwordVisible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
                  </button>
                </div>
                {registering ? <small id={`${fieldId}-password-hint`} className="account-hint">至少 10 位</small> : null}
              </div>
              {!chatOnly ? (
                <label className="account-field">
                  给拥有者留句话（可选）
                  <input
                    name="note"
                    value={note}
                    maxLength={200}
                    placeholder="例如：我是设计组小王，想一起补充这一节"
                    onChange={(event) => setNote(event.target.value)}
                    disabled={busy}
                  />
                </label>
              ) : null}
              {error ? <p className="account-error" role="alert">{error}</p> : null}
              <button type="submit" className="btn btn--primary public-join-modal__submit" disabled={busy || (!chatOnly && !share.allowJoin)}>
                {busy ? (
                  <><LoaderCircle size={15} className="account-gate__progress" aria-hidden="true" />提交中…</>
                ) : chatOnly ? (
                  registering ? "注册并参与讨论" : "登录并参与讨论"
                ) : (
                  registering ? "注册并发送申请" : "登录并发送申请"
                )}
              </button>
            </form>
            {share.githubEnabled ? (
              <a
                className="btn account-gate__github"
                href={`/api/auth/github?share_join=${encodeURIComponent(token)}`}
                aria-disabled={busy}
                onClick={(event) => {
                  if (busy) { event.preventDefault(); return; }
                  stashJoinNote(token, note);
                }}
              >
                <GithubMark />
                使用 GitHub 登录并申请
              </a>
            ) : null}
            <PeerLoginBox
              shareJoin={token}
              disabled={busy}
              label={chatOnly ? "使用我的小黑笔记实例登录并参与讨论" : "使用我的小黑笔记实例登录并申请"}
              onBeforeRedirect={() => stashJoinNote(token, note)}
            />
            <div className="public-join-modal__switch">
              {share.registrationOpen ? (
                <>
                  <span>{registering ? "已经有账号？" : "还没有账号？"}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setMode(registering ? "login" : "register");
                      setPasswordVisible(false);
                      setError("");
                    }}
                  >
                    {registering ? "直接登录" : "创建账号"}
                  </button>
                </>
              ) : (
                <span>站点暂未开放新账号注册，请使用已有账号登录后申请</span>
              )}
            </div>
          </>
        ) : (
          <form className="account-form" onSubmit={(event) => void submitAsUser(event)}>
            <div className="public-join-modal__identity">
              <ProfileAvatar src={viewer.user.avatarUrl} name={personName(viewer.user)} size={32} />
              <div>
                <strong>{personName(viewer.user)}</strong>
                <small>@{viewer.user.handle}</small>
              </div>
            </div>
            <p className="public-join-modal__desc">
              将向 <strong>{ownerName}</strong>（@{share.owner.handle}）申请加入《{pageTitle}》及子页面共建。
            </p>
            {viewer.joinRequest?.status === "rejected" ? (
              <p className="account-notice">你上次的加入申请未通过，可修改留言后再次申请。</p>
            ) : null}
            {!share.allowJoin ? (
              <p className="account-error" role="alert">页面拥有者已关闭该链接的加入申请。</p>
            ) : (
              <label className="account-field">
                给拥有者留句话（可选）
                <input
                  name="note"
                  value={note}
                  maxLength={200}
                  placeholder="例如：我是设计组小王，想一起补充这一节"
                  onChange={(event) => setNote(event.target.value)}
                  disabled={busy}
                  autoFocus
                />
              </label>
            )}
            {error ? <p className="account-error" role="alert">{error}</p> : null}
            <div className="public-join-modal__actions">
              <button type="submit" className="btn btn--primary public-join-modal__submit" disabled={busy || !share.allowJoin}>
                {busy ? "发送中…" : "发送加入申请"}
              </button>
              <button type="button" className="btn" disabled={busy} onClick={onClose}>取消</button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}
