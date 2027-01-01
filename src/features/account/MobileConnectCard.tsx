import { Check, CheckCircle2, Copy, RefreshCw, Smartphone } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { copyText } from "../../core/clipboard";
import { encodeQr, qrMatrixToSvgPath } from "../../core/qr";
import {
  getShareOriginInfo,
  isLoopbackOnlyShareOrigin,
  resolveShareOrigin,
  subscribeShareOriginInfo,
  type ShareOriginInfo,
} from "../../core/share-origin";
import { api, errorMessage } from "./api";

type QrMode = "url" | "login";

interface LoginTicket {
  ticketId: string;
  code: string;
  expiresAtMs: number;
  status: "pending" | "redeemed" | "expired";
}

function collectReachableOrigins(info: ShareOriginInfo | null): string[] {
  if (isLoopbackOnlyShareOrigin()) return [];
  const primary = resolveShareOrigin();
  const list: string[] = [];
  const push = (origin: string | null | undefined) => {
    if (origin && !list.includes(origin)) list.push(origin);
  };
  push(primary);
  // When PUBLIC_URL pins the site origin, server CSRF checks enforce that exact origin.
  if (info?.shareOriginSource !== "public_url") {
    for (const lan of info?.lanOrigins ?? []) push(lan);
  }
  return list;
}

function formatCountdown(remainingMs: number): string {
  const sec = Math.max(0, Math.ceil(remainingMs / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function revokeTicketBeacon(ticketId: string): void {
  void fetch(`/api/auth/qr/${encodeURIComponent(ticketId)}`, {
    method: "DELETE",
    credentials: "same-origin",
    keepalive: true,
  }).catch(() => undefined);
}

function useQrLoginTicket(active: boolean) {
  const [ticket, setTicket] = useState<LoginTicket | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const activeTicketRef = useRef<LoginTicket | null>(null);
  const seqRef = useRef(0);

  activeTicketRef.current = ticket;

  const revokeIfPending = useCallback(() => {
    const cur = activeTicketRef.current;
    if (cur && cur.status === "pending") revokeTicketBeacon(cur.ticketId);
  }, []);

  useEffect(() => () => revokeIfPending(), [revokeIfPending]);

  const mint = useCallback(async () => {
    const seq = ++seqRef.current;
    revokeIfPending();
    setCreating(true);
    setError("");
    try {
      const reply = await api<{ ticketId: string; code: string; expiresAt: string; expiresInMs: number }>("/api/auth/qr/create", {
        method: "POST",
      });
      if (seq !== seqRef.current) {
        revokeTicketBeacon(reply.ticketId);
        return;
      }
      const parsedExp = Date.parse(reply.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : Date.now() + reply.expiresInMs;
      setNowMs(Date.now());
      setTicket({ ticketId: reply.ticketId, code: reply.code, expiresAtMs, status: "pending" });
    } catch (reason) {
      if (seq !== seqRef.current) return;
      setTicket(null);
      setError(errorMessage(reason));
    } finally {
      if (seq === seqRef.current) setCreating(false);
    }
  }, [revokeIfPending]);

  const cancel = useCallback(() => {
    ++seqRef.current;
    revokeIfPending();
    setTicket(null);
    setCreating(false);
    setError("");
  }, [revokeIfPending]);

  const ticketId = ticket?.ticketId;
  const ticketStatus = ticket?.status;

  useEffect(() => {
    if (!active || !ticketId || ticketStatus !== "pending") return;
    let alive = true;
    const tickTimer = window.setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      setTicket((cur) => (cur && cur.status === "pending" && cur.expiresAtMs <= now ? { ...cur, status: "expired" } : cur));
    }, 1000);
    const pollTimer = window.setInterval(() => {
      void api<{ status: "pending" | "redeemed" | "expired" }>(`/api/auth/qr/status/${encodeURIComponent(ticketId)}`)
        .then((res) => {
          if (!alive) return;
          if (res.status === "redeemed" || res.status === "expired") {
            setTicket((cur) => (cur && cur.ticketId === ticketId ? { ...cur, status: res.status } : cur));
          }
        })
        .catch(() => undefined);
    }, 2000);
    return () => {
      alive = false;
      window.clearInterval(tickTimer);
      window.clearInterval(pollTimer);
    };
  }, [active, ticketId, ticketStatus]);

  return { ticket, nowMs, creating, error, mint, cancel };
}

function QrCodeStage({
  payload,
  mode,
  effectiveOrigin,
  creating,
  loginExpired,
  loginRedeemed,
  onRegenerate,
}: {
  payload: string;
  mode: QrMode;
  effectiveOrigin: string;
  creating: boolean;
  loginExpired: boolean;
  loginRedeemed: boolean;
  onRegenerate: () => void;
}) {
  const qrSvg = useMemo(() => {
    if (!payload) return null;
    try {
      return qrMatrixToSvgPath(encodeQr(payload), 4);
    } catch {
      return null;
    }
  }, [payload]);

  return (
    <div className="settings-qr__stage">
      <div className={`settings-qr__frame${!qrSvg ? " is-dim" : ""}`} aria-label={mode === "login" ? "手机扫码免密登录二维码" : "手机扫码连接站点二维码"}>
        {qrSvg ? (
          <svg
            viewBox={`0 0 ${qrSvg.viewBoxSize} ${qrSvg.viewBoxSize}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={mode === "login" ? "一次性免密登录二维码" : `站点地址 ${effectiveOrigin} 二维码`}
          >
            <rect width={qrSvg.viewBoxSize} height={qrSvg.viewBoxSize} fill="#ffffff" />
            <path d={qrSvg.path} fill="#111111" />
          </svg>
        ) : (
          <div className="settings-qr__placeholder" aria-hidden="true" />
        )}
        {creating || loginExpired || loginRedeemed ? (
          <div className="settings-qr__overlay" role="status">
            {creating ? (
              <span className="settings-qr__overlay-text">正在生成…</span>
            ) : loginRedeemed ? (
              <>
                <CheckCircle2 size={20} className="settings-qr__ok-ico" aria-hidden="true" />
                <span className="settings-qr__overlay-text">已在新设备登录</span>
                <button type="button" className="btn btn--soft" onClick={onRegenerate}>再生成一个</button>
              </>
            ) : (
              <>
                <span className="settings-qr__overlay-text">登录码已过期</span>
                <button type="button" className="btn btn--primary" onClick={onRegenerate}>重新生成</button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function MobileConnectCard() {
  const shareInfo = useSyncExternalStore(subscribeShareOriginInfo, getShareOriginInfo, () => null);
  const origins = useMemo(() => collectReachableOrigins(shareInfo), [shareInfo]);
  const [selectedOrigin, setSelectedOrigin] = useState(() => origins[0] ?? "");
  const [mode, setMode] = useState<QrMode>("url");
  const [copied, setCopied] = useState(false);
  const { ticket, nowMs, creating, error, mint, cancel } = useQrLoginTicket(mode === "login");

  const effectiveOrigin = origins.includes(selectedOrigin) ? selectedOrigin : (origins[0] ?? "");

  const switchMode = (next: QrMode) => {
    if (next === mode) return;
    setMode(next);
    if (next === "url") cancel();
    else void mint();
  };

  const payload = !effectiveOrigin
    ? ""
    : mode === "login"
      ? (ticket && ticket.status === "pending" ? `${effectiveOrigin}/#qr_login=${ticket.code}` : "")
      : effectiveOrigin;

  const copyOrigin = () => {
    if (!effectiveOrigin) return;
    void copyText(effectiveOrigin).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => undefined);
  };

  if (origins.length === 0) {
    return (
      <section className="settings-sec" aria-label="手机扫码连接" data-setting="mobile-connect" tabIndex={-1}>
        <div className="settings-sec__head">
          <h2 className="settings-sec__title">手机连接</h2>
        </div>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row__lead">
              <span className="settings-row__ico" aria-hidden="true"><Smartphone size={15} /></span>
              <div className="settings-row__text">
                <div className="settings-row__title">当前仅检测到本机回环地址</div>
                <div className="settings-row__sub">接入局域网或配置公网访问地址并刷新后，即可生成供手机客户端扫码的连接二维码。</div>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const remainingMs = ticket ? Math.max(0, ticket.expiresAtMs - nowMs) : 0;
  const loginExpired = mode === "login" && ticket?.status === "expired";
  const loginRedeemed = mode === "login" && ticket?.status === "redeemed";

  return (
    <section className="settings-sec" aria-label="手机扫码连接" data-setting="mobile-connect" tabIndex={-1}>
      <div className="settings-sec__head">
        <h2 className="settings-sec__title">手机连接</h2>
        <span className="settings-sec__hint">Android 客户端 · 手机浏览器</span>
      </div>
      <div className="settings-card">
        <div className="settings-qr">
          <QrCodeStage
            payload={payload}
            mode={mode}
            effectiveOrigin={effectiveOrigin}
            creating={creating}
            loginExpired={loginExpired}
            loginRedeemed={loginRedeemed}
            onRegenerate={() => void mint()}
          />

          <div className="settings-qr__info">
            <div className="settings-row__title">
              手机扫码连接
              {mode === "login" && ticket?.status === "pending" ? (
                <span className="settings-pill settings-pill--blue">免密 · {formatCountdown(remainingMs)}</span>
              ) : loginRedeemed ? (
                <span className="settings-pill settings-pill--green">已登录</span>
              ) : loginExpired ? (
                <span className="settings-pill">已过期</span>
              ) : (
                <span className="settings-pill">仅地址</span>
              )}
            </div>

            <p className="settings-qr__desc">
              {mode === "login"
                ? "用小黑笔记 Android 端或手机浏览器扫码，自动填入站点并免密登录当前账号；2 分钟内单次有效，关闭弹窗即作废。"
                : "用小黑笔记 Android 端「扫码连接」自动填入当前站点地址；如需免输密码直接登录，可切到右侧「含免密登录」。"}
            </p>

            <div className="settings-qr__controls">
              <div className="settings-seg" role="radiogroup" aria-label="二维码类型">
                <button type="button" role="radio" aria-checked={mode === "url"} className={mode === "url" ? "is-on" : ""} onClick={() => switchMode("url")}>
                  仅站点地址
                </button>
                <button type="button" role="radio" aria-checked={mode === "login"} className={mode === "login" ? "is-on" : ""} onClick={() => switchMode("login")}>
                  含免密登录
                </button>
              </div>
              {mode === "login" ? (
                <button type="button" className="btn btn--soft" disabled={creating} onClick={() => void mint()}>
                  <RefreshCw size={13} className={creating ? "spin" : undefined} aria-hidden="true" />
                  刷新
                </button>
              ) : null}
            </div>

            <div className="settings-qr__origin-row">
              {origins.length > 1 ? (
                <select
                  className="settings-qr__select"
                  aria-label="选择供手机访问的站点地址"
                  value={effectiveOrigin}
                  onChange={(event) => setSelectedOrigin(event.target.value)}
                >
                  {origins.map((origin) => (
                    <option key={origin} value={origin}>{origin}</option>
                  ))}
                </select>
              ) : (
                <code className="settings-qr__origin">{effectiveOrigin}</code>
              )}
              <button type="button" className="btn btn--soft" onClick={copyOrigin}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                {copied ? "已复制" : "复制地址"}
              </button>
            </div>

            {error ? <p className="account-error" role="alert" style={{ margin: 0 }}>{error}</p> : null}
          </div>
        </div>
      </div>
    </section>
  );
}
