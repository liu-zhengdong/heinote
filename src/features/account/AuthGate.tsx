import { Eye, EyeOff, LoaderCircle } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { clearRecentlyRecovered } from "../../collaboration/recovery";
import { setFileUploadLimits, type FileUploadLimits } from "../../core/files";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import { setShareOriginInfo, type ShareOriginInfo } from "../../core/share-origin";
import type { Person } from "../../core/types";
import { clearPrefetchedSpaces, prefetchSpaces, prefetchWorkspaceShell } from "../../platform/http";
import {
  clearCachedSpaces,
  clearOfflineSession,
  clearPendingShare,
  isNetworkError,
  readOfflineSession,
  writeOfflineSession,
} from "../../platform/pwa";
import { clearRemoteMounts } from "../../platform/remote-mounts";
import { AgentAuthRequest } from "./AgentAuthRequest";
import { api, errorMessage } from "./api";
import { GithubMark, GithubSignupChoice } from "./Github";
import { validateHandleInput } from "./handle";
import { OAuthAuthorize } from "./OAuthAuthorize";
import { PeerIdentityHandoff, PeerLoginBox } from "./PeerIdentityHandoff";
import { AndroidQrLoginActions } from "./qr-login";
import { useAuthCallbacks } from "./useAuthCallbacks";
import "./account.css";

export type SessionUser = Person & { siteRole: "admin" | "user" };
export interface SessionResponse extends Partial<ShareOriginInfo> {
  user: SessionUser | null;
  hasPassword?: boolean;
  desktopSetup?: boolean;
  desktopMode?: boolean;
  localOrigin?: string | null;
  registrationOpen: boolean;
  githubEnabled?: boolean;
  limits?: Partial<FileUploadLimits>;
}
interface SessionContextValue {
  user: SessionUser | null;
  hasPassword: boolean;
  desktopMode: boolean;
  localOrigin: string | null;
  offlineSession: boolean;
  githubOutcome: GithubResult | null;
  clearGithubOutcome(): void;
  refresh(): Promise<void>;
  logout(): Promise<void>;
}
const SessionContext = createContext<SessionContextValue | null>(null);

/* Fire /api/session as soon as the auth bundle evaluates (before React mounts)
   so network latency overlaps with boot; consumed once by the first refresh. */
let pendingInitialSession: Promise<SessionResponse> | null = (() => {
  if (
    typeof window === "undefined"
    || typeof fetch !== "function"
    || window.location.pathname.startsWith("/s/")
    || Boolean(typeof document !== "undefined" && document.querySelector('meta[name="heinote-public-share"]'))
  ) return null;
  const promise = api<SessionResponse>("/api/session");
  promise.then((data) => {
    setFileUploadLimits(data.limits);
    setShareOriginInfo(data);
    if (data.user) {
      prefetchSpaces(data.user.id);
      prefetchWorkspaceShell();
    }
  }).catch(() => undefined);
  return promise;
})();

export function useSession(): SessionContextValue {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession must be used inside AuthGate");
  return session;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [offlineSession, setOfflineSession] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<"login" | "register">("login");
  const [desktopSetupFallback, setDesktopSetupFallback] = useState(false);
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const requestId = useRef(0);
  const identity = useRef<string | null>(null);
  const fieldId = useId();
  const prefetchedShell = useRef(false);

  const warmWorkspace = useCallback(() => {
    if (prefetchedShell.current) return;
    prefetchedShell.current = true;
    prefetchWorkspaceShell();
  }, []);

  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    const initial = pendingInitialSession;
    pendingInitialSession = null;
    try {
      const next = await (initial ?? api<SessionResponse>("/api/session"));
      if (id !== requestId.current) return;
      setFileUploadLimits(next.limits);
      setShareOriginInfo(next);
      if (next.user) writeOfflineSession(next.user);
      else clearOfflineSession();
      if (identity.current && next.user?.id !== identity.current) {
        window.location.reload();
        return;
      }
      identity.current = next.user?.id ?? null;
      setOfflineSession(false);
      setSession(next);
    } catch (reason) {
      if (id !== requestId.current) return;
      if (isNetworkError(reason)) {
        const cached = readOfflineSession();
        if (cached) {
          if (identity.current && cached.id !== identity.current) {
            window.location.reload();
            return;
          }
          identity.current = cached.id;
          setOfflineSession(true);
          setSession({ user: cached, registrationOpen: false });
          return;
        }
      }
      throw reason;
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try { await refresh(); }
    catch (reason) {
      setError(isNetworkError(reason) ? "当前处于离线状态，请联网后登录" : errorMessage(reason));
    }
    finally { setLoading(false); }
  }, [refresh]);

  const cb = useAuthCallbacks({
    user: session?.user ?? null,
    requestId,
    identity,
    setOfflineSession,
    setLoading,
    setSession,
    refresh,
  });

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!offlineSession) return;
    const revalidate = () => { void refresh().catch(() => undefined); };
    window.addEventListener("online", revalidate);
    return () => window.removeEventListener("online", revalidate);
  }, [offlineSession, refresh]);
  useEffect(() => {
    if (session?.user && window.location.pathname === "/login") {
      window.history.replaceState(null, "", "/");
    }
  }, [session?.user]);
  useEffect(() => {
    if (loading || !session || session.user) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === "function") {
      const id = win.requestIdleCallback(() => warmWorkspace(), { timeout: 600 });
      return () => win.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warmWorkspace, 150);
    return () => window.clearTimeout(timer);
  }, [loading, session, warmWorkspace]);
  useEffect(() => {
    let checking = false;
    const expired = () => {
      if (checking || !identity.current) return;
      checking = true;
      void refresh().catch((reason) => setError(errorMessage(reason))).finally(() => { checking = false; });
    };
    window.addEventListener("notes:session-expired", expired);
    return () => window.removeEventListener("notes:session-expired", expired);
  }, [refresh]);

  const logout = useCallback(async () => {
    const userId = identity.current || undefined;
    clearPrefetchedSpaces();
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch (reason) {
      if (!isNetworkError(reason)) throw reason;
    }
    clearOfflineSession();
    clearCachedSpaces(userId);
    if (userId) clearRecentlyRecovered(userId);
    clearRemoteMounts();
    setOfflineSession(false);
    await clearPendingShare().catch(() => undefined);
    await import("../../platform/mirror").then((mirror) => mirror.clearUserMirror(userId)).catch(() => undefined);
    ++requestId.current;
    window.location.reload();
  }, []);

  const value = useMemo<SessionContextValue>(() => ({
    user: session?.user ?? null,
    hasPassword: session?.hasPassword ?? true,
    desktopMode: Boolean(session?.desktopMode),
    localOrigin: session?.localOrigin ?? null,
    offlineSession,
    githubOutcome: cb.githubOutcome,
    clearGithubOutcome: cb.clearGithubOutcome,
    refresh,
    logout,
  }), [session?.user, session?.hasPassword, session?.desktopMode, session?.localOrigin, offlineSession, cb.githubOutcome, cb.clearGithubOutcome, refresh, logout]);

  const registering = mode === "register" && Boolean(session?.registrationOpen);

  const submitDesktopSetup = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = displayName.trim();
    if (!trimmed) { setError("请输入你的姓名"); return; }
    setBusy(true);
    setError("");
    try {
      const reply = await api<{ user?: SessionUser; hasPassword?: boolean }>("/api/auth/desktop/setup", {
        method: "POST",
        body: JSON.stringify({ displayName: trimmed }),
      });
      const next: SessionResponse = reply?.user
        ? {
          user: reply.user,
          hasPassword: reply.hasPassword ?? false,
          desktopMode: session?.desktopMode ?? true,
          localOrigin: session?.localOrigin ?? null,
          registrationOpen: session?.registrationOpen ?? false,
          githubEnabled: session?.githubEnabled,
        }
        : await api<SessionResponse>("/api/session");
      if (!next.user) throw new Error("初始化未完成，请重试");
      ++requestId.current;
      identity.current = next.user.id;
      writeOfflineSession(next.user);
      setOfflineSession(false);
      prefetchSpaces(next.user.id);
      setSession(next);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const checked = validateHandleInput(handle, registering);
    if (checked.error) { setError(checked.error); return; }
    if (checked.handle !== handle) setHandle(checked.handle);
    setBusy(true);
    setError("");
    try {
      const reply = await api<{ user?: SessionUser }>(`/api/auth/${registering ? "register" : "login"}`, {
        method: "POST",
        body: JSON.stringify({ handle: checked.handle, password, ...(registering ? { displayName: displayName.trim() } : {}) }),
      });
      const next: SessionResponse = reply?.user
        ? { user: reply.user, hasPassword: true, desktopMode: session?.desktopMode, localOrigin: session?.localOrigin ?? null, registrationOpen: session?.registrationOpen ?? false, githubEnabled: session?.githubEnabled }
        : await api<SessionResponse>("/api/session");
      if (!next.user) throw new Error("登录未完成，请重试");
      ++requestId.current;
      identity.current = next.user.id;
      writeOfflineSession(next.user);
      setOfflineSession(false);
      prefetchSpaces(next.user.id);
      setSession(next);
      setPassword("");
      setPasswordVisible(false);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  };

  if (cb.mountPending) {
    const retryHref = `/m/${encodeURIComponent(cb.mountPending.linkToken)}${cb.mountPending.peerOrigin ? `?mount_from=${encodeURIComponent(cb.mountPending.peerOrigin)}` : ""}`;
    return (
      <SessionContext.Provider value={value}>
        <main className="agent-auth">
          <section className="agent-auth__card" aria-label="挂载申请已提交">
            <div className="agent-auth__brand"><img src="/brand/heinote-icon.png" width="16" height="16" alt="" />小黑笔记 · 跨实例挂载</div>
            <h3 className="agent-auth__title">已提交挂载申请，等待拥有者审批</h3>
            <p className="agent-auth__body">
              你已申请挂载 <b>{cb.mountPending.spaceName}</b>。空间拥有者批准后，点击下方按钮即可完成凭证签发并挂载到你的小黑笔记侧边栏。
            </p>
            <div className="agent-auth__act">
              {cb.mountPending.peerOrigin ? <a className="btn" href={cb.mountPending.peerOrigin}>返回我的小黑笔记</a> : null}
              <a className="btn btn--primary" href={retryHref}>检查并完成挂载</a>
            </div>
          </section>
        </main>
      </SessionContext.Provider>
    );
  }

  if (session?.user) return (
    <SessionContext.Provider value={value}>
      {cb.mountSaving || cb.pendingMountGrant ? (
        <main className="agent-auth">
          <section className="agent-auth__card" aria-label="正在完成远程挂载">
            <div className="agent-auth__brand"><img src="/brand/heinote-icon.png" width="16" height="16" alt="" />小黑笔记</div>
            <h3 className="agent-auth__title">正在挂载远程协作空间…</h3>
            <p className="agent-auth__body">正在写入挂载凭证并连接目标实例，请稍候。</p>
          </section>
        </main>
      ) : cb.peerHandoff ? <PeerIdentityHandoff params={cb.peerHandoff} leave={cb.leavePeerHandoff} />
        : cb.authRequest ? <AgentAuthRequest requestId={cb.authRequest} leave={cb.leaveAuthRequest} />
        : cb.oauthRequest ? <OAuthAuthorize requestId={cb.oauthRequest} leave={cb.leaveOAuthRequest} />
        : children}
    </SessionContext.Provider>
  );

  const createWithTicket = async (ticket: string) => {
    try {
      const reply = await api<{ user?: SessionUser }>("/api/auth/github/signup", { method: "POST", body: JSON.stringify({ ticket }) });
      if (reply?.user) {
        ++requestId.current;
        identity.current = reply.user.id;
        writeOfflineSession(reply.user);
        setOfflineSession(false);
        prefetchSpaces(reply.user.id);
        setSession((previous) => ({
          user: reply.user!,
          registrationOpen: previous?.registrationOpen ?? false,
          githubEnabled: previous?.githubEnabled,
        }));
      } else {
        await refresh();
      }
      return {};
    } catch (reason) {
      const status = (reason as { status?: number }).status;
      return { message: errorMessage(reason), bad: status === 400 || status === 404 || status === 410 };
    }
  };
  const signupMode = Boolean(cb.signupTicket);
  const desktopSetupMode = Boolean(!signupMode && session?.desktopSetup && !desktopSetupFallback);

  return (
    <SessionContext.Provider value={value}>
      <main className="account-gate">
        <section className="account-gate__card" aria-label={signupMode ? "GitHub 登录选择" : desktopSetupMode ? "首次使用小黑笔记" : registering ? "创建小黑笔记账号" : "登录小黑笔记"} aria-busy={loading || busy}>
          <div className="account-gate__brand"><span className="account-gate__mark"><img src="/brand/heinote-icon-64.png" width="34" height="34" alt="" /></span>小黑笔记</div>
          <h1>{loading || cb.peerBusy ? "正在连接" : signupMode ? "GitHub 登录" : desktopSetupMode ? "欢迎使用小黑笔记" : registering ? "创建账号" : "登录"}</h1>
          {loading || cb.peerBusy ? <p className="account-muted" role="status">{cb.peerBusy ? "正在验证身份…" : "正在读取登录状态…"}</p> : !session ? (
            <>
              <p className="account-error" role="alert">{error || "无法连接服务器"}</p>
              <button type="button" className="btn btn--primary account-gate__submit" onClick={() => void load()}>重试</button>
            </>
          ) : signupMode && cb.signupTicket ? (
            <GithubSignupChoice ticket={cb.signupTicket} enabled={Boolean(session.githubEnabled)}
              onCreate={createWithTicket} onDismissed={() => cb.setSignupTicket(null)} />
          ) : desktopSetupMode ? (
            <>
              <p className="account-gate__subtitle">输入你的姓名即可开始使用。本机桌面端会自动免密登录，后续如需在手机或其他设备登录，可在账号设置中设置密码。</p>
              <form className="account-form" onSubmit={(event) => void submitDesktopSetup(event)}>
                <label className="account-field">你的姓名
                  <input name="displayName" autoComplete="name" placeholder="请输入你的姓名" value={displayName}
                    onFocus={warmWorkspace} onChange={(event) => { setDisplayName(event.target.value); setError(""); }}
                    required maxLength={100} disabled={busy} autoFocus />
                </label>
                {error ? <p className="account-error" role="alert">{error}</p> : null}
                <button type="submit" className="btn btn--primary account-gate__submit" disabled={busy}>
                  {busy ? <><LoaderCircle size={16} className="account-gate__progress" aria-hidden="true" />正在准备…</> : "开始使用"}
                </button>
              </form>
            </>
          ) : (
            <>
            {cb.githubOutcome ? <p className="account-notice" role={cb.githubOutcome === "linked" ? "status" : "alert"}>{githubMessages[cb.githubOutcome]}</p> : null}
            {cb.peerNotice ? <p className="account-error" role="alert">{cb.peerNotice}</p> : null}
            <form className="account-form" onSubmit={(event) => void submit(event)}>
              <label className="account-field">账号
                <input name="handle" autoComplete="username" autoCapitalize="none" spellCheck={false} value={handle}
                  onFocus={warmWorkspace}
                  onChange={(event) => { setHandle(event.target.value); setError(""); }} required maxLength={64}
                  aria-describedby={registering ? `${fieldId}-handle` : undefined} disabled={busy} autoFocus />
                {registering ? <small id={`${fieldId}-handle`} className="account-hint">2–40 位小写字母、数字或 _ . -，首位须为字母或数字</small> : null}
              </label>
              {registering ? <label className="account-field">名字
                <input name="displayName" autoComplete="name" value={displayName} onChange={(event) => setDisplayName(event.target.value)} required maxLength={100} disabled={busy} />
              </label> : null}
              <div className="account-field">
                <label htmlFor={`${fieldId}-password-input`}>密码</label>
                <div className="account-password">
                  <input id={`${fieldId}-password-input`} name="password" type={passwordVisible ? "text" : "password"} autoComplete={registering ? "new-password" : "current-password"}
                    value={password} onFocus={warmWorkspace} onChange={(event) => { setPassword(event.target.value); setError(""); }} required minLength={registering ? 10 : undefined} maxLength={256}
                    aria-describedby={registering ? `${fieldId}-password` : undefined} disabled={busy} />
                  <button type="button" className="account-password__toggle" aria-label={passwordVisible ? "隐藏密码" : "显示密码"} aria-pressed={passwordVisible} disabled={busy} onClick={() => setPasswordVisible(!passwordVisible)}>
                    {passwordVisible ? <EyeOff size={17} aria-hidden="true" /> : <Eye size={17} aria-hidden="true" />}
                  </button>
                </div>
                {registering ? <small id={`${fieldId}-password`} className="account-hint">至少 10 位</small> : null}
              </div>
              {error ? <p className="account-error" role="alert">{error}</p> : null}
              <button type="submit" className="btn btn--primary account-gate__submit" disabled={busy}>
                {busy ? <><LoaderCircle size={16} className="account-gate__progress" aria-hidden="true" />{registering ? "注册中…" : "登录中…"}</> : registering ? "注册" : "登录"}
              </button>
            </form>
            {session.githubEnabled ? (
              <a className="btn account-gate__github" href={cb.authRequest ? `/api/auth/github?auth_request=${encodeURIComponent(cb.authRequest)}` : cb.oauthRequest ? `/api/auth/github?oauth_request=${encodeURIComponent(cb.oauthRequest)}` : "/api/auth/github"} aria-disabled={busy} tabIndex={busy ? -1 : undefined}
                onClick={(event) => { if (busy) event.preventDefault(); }}><GithubMark />使用 GitHub 登录</a>
            ) : null}
            <PeerLoginBox authRequest={cb.authRequest} oauthRequest={cb.oauthRequest} disabled={busy} />
            {!registering ? (
              <AndroidQrLoginActions disabled={busy} onRedeem={cb.redeemQrCode} onNotice={cb.setPeerNotice} />
            ) : null}
            </>
          )}
        </section>
        {!loading && session && !signupMode ? <div className="account-gate__footer">
          {desktopSetupMode ? (
            <button type="button" className="account-gate__switch" disabled={busy}
              onClick={() => { setDesktopSetupFallback(true); setMode(session.registrationOpen ? "register" : "login"); setError(""); }}>
              {session.registrationOpen ? "改用自定义账号与密码注册" : "登录已有账号"}
            </button>
          ) : session.desktopSetup ? (
            <button type="button" className="account-gate__switch" disabled={busy}
              onClick={() => { setDesktopSetupFallback(false); setError(""); }}>
              返回快速开始（仅输入姓名）
            </button>
          ) : session.registrationOpen ? <><span>{registering ? "已经有账号？" : "还没有账号？"}</span><button type="button" className="account-gate__switch" aria-label={registering ? "已有账号，登录" : "创建账号"} disabled={busy}
            onClick={() => { setMode(registering ? "login" : "register"); setPasswordVisible(false); setError(""); }}>
            {registering ? "登录" : "创建账号"}
          </button></> : <span>暂未开放注册</span>}
        </div> : null}
      </main>
    </SessionContext.Provider>
  );
}
