import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { githubMessages, type GithubResult } from "../../core/github-auth";
import { clearPrefetchedSpaces, prefetchSpaces } from "../../platform/http";
import { writeOfflineSession } from "../../platform/pwa";
import { saveRemoteMountGrant } from "../../platform/remote-mounts";
import { api, errorMessage } from "./api";
import type { SessionResponse, SessionUser } from "./AuthGate";
import type { PeerHandoffParams } from "./PeerIdentityHandoff";
import { extractQrLoginCodeFromHash } from "./qr-login";

type MountGrantInput = Parameters<typeof saveRemoteMountGrant>[0];

function parseMountGrantFromHash(rawGrant: string): MountGrantInput | null {
  try {
    const base64 = rawGrant.replace(/-/g, "+").replace(/_/g, "/");
    const pad = base64.length % 4 ? "=".repeat(4 - (base64.length % 4)) : "";
    const binary = window.atob(base64 + pad);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    if (typeof decoded.remoteOrigin !== "string" || typeof decoded.remoteSpaceId !== "string" || typeof decoded.mountToken !== "string") {
      return null;
    }
    return {
      remoteOrigin: decoded.remoteOrigin,
      remoteSpaceId: decoded.remoteSpaceId,
      remoteRootPageId: typeof decoded.remoteRootPageId === "string" ? decoded.remoteRootPageId : null,
      spaceName: typeof decoded.spaceName === "string" ? decoded.spaceName : "远程共享空间",
      spaceKind: decoded.spaceKind === "knowledge_base" || decoded.spaceKind === "database" ? decoded.spaceKind : "space",
      remoteRole: decoded.remoteRole === "owner" || decoded.remoteRole === "admin" || decoded.remoteRole === "viewer" ? decoded.remoteRole : "editor",
      remoteUserId: typeof decoded.remoteUserId === "string" ? decoded.remoteUserId : "",
      mountToken: decoded.mountToken,
      allowAgent: Boolean(decoded.allowAgent),
    };
  } catch {
    return null;
  }
}

function consumeHashParam(queryKey: string, hashKey: string): string {
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const value = hashParams.get(hashKey) ?? "";
  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete(queryKey);
  cleanUrl.hash = "";
  window.history.replaceState(null, "", cleanUrl);
  return value;
}

interface QueryCallbackTargets {
  requestId: MutableRefObject<number>;
  identity: MutableRefObject<string | null>;
  setOfflineSession: Dispatch<SetStateAction<boolean>>;
  setSession: Dispatch<SetStateAction<SessionResponse | null>>;
  setAuthRequest: Dispatch<SetStateAction<string | null>>;
  setOauthRequest: Dispatch<SetStateAction<string | null>>;
  setPeerHandoff: Dispatch<SetStateAction<PeerHandoffParams | null>>;
  setPeerNotice: Dispatch<SetStateAction<string>>;
  setPeerBusy: Dispatch<SetStateAction<boolean>>;
  setMountPending: Dispatch<SetStateAction<{ spaceName: string; linkToken: string; peerOrigin: string } | null>>;
  setPendingMountGrant: Dispatch<SetStateAction<MountGrantInput | null>>;
  setGithubOutcome: Dispatch<SetStateAction<GithubResult | null>>;
  setSignupTicket: Dispatch<SetStateAction<string | null>>;
}

function processAuthCallbackQuery(t: QueryCallbackTargets) {
  const params = new URLSearchParams(window.location.search);
  const request = params.get("auth_request");
  if (/^[\w-]{8,40}$/.test(request ?? "")) t.setAuthRequest(request);
  const oauthReq = params.get("oauth_request");
  if (/^[\w-]{8,64}$/.test(oauthReq ?? "")) t.setOauthRequest(oauthReq);
  if (params.get("peer_handoff") === "1") {
    const aud = params.get("aud") ?? "";
    const nonce = params.get("nonce") ?? "";
    const returnTo = params.get("return_to") ?? "";
    const handoffMode = params.get("mode") === "mount" ? "mount" : "login";
    if (aud && nonce && returnTo) t.setPeerHandoff({ aud, nonce, returnTo, mode: handoffMode });
  }
  if (params.get("mount_callback") === "1") {
    const assertion = consumeHashParam("mount_callback", "assertion");
    if (assertion) {
      t.setPeerBusy(true);
      void api<{ status: "granted" | "pending"; redirectUrl?: string; spaceName?: string; linkToken?: string; peerOrigin?: string }>("/api/mount/complete", {
        method: "POST",
        body: JSON.stringify({ assertion }),
      })
        .then((reply) => {
          if (reply?.status === "granted" && reply.redirectUrl) { window.location.replace(reply.redirectUrl); return; }
          if (reply?.status === "pending" && reply.linkToken) {
            t.setMountPending({ spaceName: reply.spaceName || "共享空间", linkToken: reply.linkToken, peerOrigin: reply.peerOrigin || "" });
          }
        })
        .catch((reason) => t.setPeerNotice(errorMessage(reason)))
        .finally(() => t.setPeerBusy(false));
    } else {
      t.setPeerNotice("未收到跨实例挂载身份凭证，请重试。");
    }
  }
  if (params.get("mount_complete") === "1") {
    const rawGrant = consumeHashParam("mount_complete", "grant");
    if (rawGrant) {
      const parsed = parseMountGrantFromHash(rawGrant);
      if (parsed) t.setPendingMountGrant(parsed);
      else t.setPeerNotice("远程挂载凭证格式不完整或无法解析，请重新挂载。");
    }
  }
  if (params.get("peer_callback") === "1") {
    const assertion = consumeHashParam("peer_callback", "assertion");
    if (assertion) {
      t.setPeerBusy(true);
      void api<{ user?: SessionUser; redirectTo?: string }>("/api/auth/peer/complete", {
        method: "POST",
        body: JSON.stringify({ assertion }),
      })
        .then((reply) => {
          if (reply?.redirectTo && reply.redirectTo !== "/") { window.location.replace(reply.redirectTo); return; }
          if (reply?.user) {
            ++t.requestId.current;
            t.identity.current = reply.user.id;
            writeOfflineSession(reply.user);
            t.setOfflineSession(false);
            prefetchSpaces(reply.user.id);
            t.setSession((previous) => ({
              user: reply.user!,
              registrationOpen: previous?.registrationOpen ?? false,
              githubEnabled: previous?.githubEnabled,
            }));
          }
        })
        .catch((reason) => t.setPeerNotice(errorMessage(reason)))
        .finally(() => t.setPeerBusy(false));
    } else {
      t.setPeerNotice("未收到跨实例身份凭证，请重试。");
    }
  }
  const code = params.get("github");
  if (code && Object.hasOwn(githubMessages, code)) t.setGithubOutcome(code as GithubResult);
  const ticket = params.get("github_signup");
  if (!code && ticket) t.setSignupTicket(ticket);
  if (params.has("github") || params.has("github_signup")) {
    const url = new URL(window.location.href);
    url.searchParams.delete("github");
    url.searchParams.delete("github_signup");
    window.history.replaceState(null, "", url);
  }
}

interface AuthCallbacksDeps {
  user: SessionUser | null;
  requestId: MutableRefObject<number>;
  identity: MutableRefObject<string | null>;
  setOfflineSession: Dispatch<SetStateAction<boolean>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSession: Dispatch<SetStateAction<SessionResponse | null>>;
  refresh(): Promise<void>;
}

export function useAuthCallbacks({
  user,
  requestId,
  identity,
  setOfflineSession,
  setLoading,
  setSession,
  refresh,
}: AuthCallbacksDeps) {
  const [githubOutcome, setGithubOutcome] = useState<GithubResult | null>(null);
  const [signupTicket, setSignupTicket] = useState<string | null>(null);
  const [authRequest, setAuthRequest] = useState<string | null>(null);
  const [oauthRequest, setOauthRequest] = useState<string | null>(null);
  const [peerHandoff, setPeerHandoff] = useState<PeerHandoffParams | null>(null);
  const [peerNotice, setPeerNotice] = useState("");
  const [peerBusy, setPeerBusy] = useState(false);
  const [mountPending, setMountPending] = useState<{ spaceName: string; linkToken: string; peerOrigin: string } | null>(null);
  const [pendingMountGrant, setPendingMountGrant] = useState<MountGrantInput | null>(null);
  const [mountSaving, setMountSaving] = useState(false);
  const parsedQuery = useRef(false);

  useEffect(() => {
    if (parsedQuery.current) return;
    parsedQuery.current = true;
    processAuthCallbackQuery({
      requestId, identity, setOfflineSession, setSession,
      setAuthRequest, setOauthRequest, setPeerHandoff, setPeerNotice, setPeerBusy,
      setMountPending, setPendingMountGrant, setGithubOutcome, setSignupTicket,
    });
  }, [identity, requestId, setOfflineSession, setSession]);

  const redeemQrCode = useCallback((code: string) => {
    setPeerNotice("");
    setPeerBusy(true);
    void api<{ user?: SessionUser }>("/api/auth/qr/redeem", {
      method: "POST",
      body: JSON.stringify({ code }),
    })
      .then((reply) => {
        if (!reply?.user) return;
        const switchedAccount = Boolean(identity.current && identity.current !== reply.user.id);
        writeOfflineSession(reply.user);
        if (switchedAccount) { window.location.replace("/"); return; }
        ++requestId.current;
        identity.current = reply.user.id;
        setOfflineSession(false);
        setLoading(false);
        prefetchSpaces(reply.user.id);
        setSession((previous) => ({
          ...previous,
          user: reply.user!,
          registrationOpen: previous?.registrationOpen ?? false,
          githubEnabled: previous?.githubEnabled,
        }));
        void refresh().catch(() => undefined);
      })
      .catch((reason) => setPeerNotice(errorMessage(reason)))
      .finally(() => setPeerBusy(false));
  }, [identity, refresh, requestId, setLoading, setOfflineSession, setSession]);

  useEffect(() => {
    const consumeHashQrLogin = () => {
      const qrCode = extractQrLoginCodeFromHash(window.location.hash);
      if (!qrCode) return;
      const cleanUrl = new URL(window.location.href);
      cleanUrl.hash = "";
      window.history.replaceState(null, "", cleanUrl);
      redeemQrCode(qrCode);
    };
    consumeHashQrLogin();
    window.addEventListener("hashchange", consumeHashQrLogin);
    return () => window.removeEventListener("hashchange", consumeHashQrLogin);
  }, [redeemQrCode]);

  useEffect(() => {
    if (!user || !pendingMountGrant || mountSaving) return;
    setMountSaving(true);
    void saveRemoteMountGrant(pendingMountGrant)
      .then((saved) => {
        try { sessionStorage.setItem("heinote:pending_mount_space", saved.spaceId); } catch { /* ignore */ }
        clearPrefetchedSpaces();
        setPendingMountGrant(null);
        window.location.replace("/");
      })
      .catch((reason) => {
        setPeerNotice(errorMessage(reason));
        setPendingMountGrant(null);
      })
      .finally(() => setMountSaving(false));
  }, [mountSaving, pendingMountGrant, user]);

  const clearGithubOutcome = useCallback(() => setGithubOutcome(null), []);
  const leaveAuthRequest = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("auth_request");
    window.history.replaceState(null, "", url);
    setAuthRequest(null);
  }, []);
  const leaveOAuthRequest = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("oauth_request");
    window.history.replaceState(null, "", url);
    setOauthRequest(null);
  }, []);
  const leavePeerHandoff = useCallback(() => {
    const url = new URL(window.location.href);
    url.searchParams.delete("peer_handoff");
    url.searchParams.delete("mode");
    url.searchParams.delete("aud");
    url.searchParams.delete("nonce");
    url.searchParams.delete("return_to");
    window.history.replaceState(null, "", url);
    setPeerHandoff(null);
  }, []);

  return {
    githubOutcome, clearGithubOutcome, signupTicket, setSignupTicket,
    authRequest, leaveAuthRequest, oauthRequest, leaveOAuthRequest,
    peerHandoff, leavePeerHandoff, peerNotice, setPeerNotice, peerBusy,
    mountPending, pendingMountGrant, mountSaving, redeemQrCode,
  };
}
