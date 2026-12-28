import { QrCode } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  isAndroidApp,
  openAndroidQrScanner,
  openAndroidServerSwitcher,
  subscribeAndroidEvents,
} from "../../platform/android-bridge";

const QR_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** Extracts a one-time QR login code from a URL fragment (`#qr_login=<code>`). */
export function extractQrLoginCodeFromHash(rawHash: string | null | undefined): string | null {
  const trimmed = (rawHash ?? "").trim().replace(/^#/, "");
  if (!trimmed) return null;
  const params = new URLSearchParams(trimmed);
  const code = params.get("qr_login")?.trim() ?? "";
  return QR_CODE_RE.test(code) ? code : null;
}

export type ScannedQrOutcome =
  | { kind: "redeem"; code: string }
  | { kind: "other_origin"; origin: string }
  | { kind: "same_origin_no_code" }
  | { kind: "invalid" };

/** Classifies a QR payload scanned from inside the Android login screen. */
export function parseQrLoginScannedUrl(raw: string, currentOrigin: string): ScannedQrOutcome {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "invalid" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "invalid" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { kind: "invalid" };
  let current: URL;
  try {
    current = new URL(currentOrigin);
  } catch {
    return { kind: "invalid" };
  }
  if (parsed.origin !== current.origin) {
    return { kind: "other_origin", origin: parsed.origin };
  }
  const code = extractQrLoginCodeFromHash(parsed.hash);
  if (code) return { kind: "redeem", code };
  return { kind: "same_origin_no_code" };
}

/** Android-only quick QR login & server switcher actions rendered on AuthGate. */
export function AndroidQrLoginActions({
  disabled,
  onRedeem,
  onNotice,
}: {
  disabled: boolean;
  onRedeem: (code: string) => void;
  onNotice: (message: string) => void;
}) {
  const awaitingScan = useRef(false);
  const callbacksRef = useRef({ onRedeem, onNotice });
  callbacksRef.current = { onRedeem, onNotice };

  useEffect(() => {
    if (!isAndroidApp()) return;
    return subscribeAndroidEvents((ev) => {
      if (ev.type !== "qr_result" || !awaitingScan.current) return;
      awaitingScan.current = false;
      if (ev.cancelled) return;
      if (ev.error) {
        callbacksRef.current.onNotice(ev.error);
        return;
      }
      const outcome = parseQrLoginScannedUrl(ev.value ?? "", window.location.origin);
      if (outcome.kind === "redeem") {
        callbacksRef.current.onRedeem(outcome.code);
      } else if (outcome.kind === "other_origin") {
        callbacksRef.current.onNotice(`该二维码指向另一站点（${outcome.origin}），请点下方「切换服务器」后扫码连接。`);
      } else if (outcome.kind === "same_origin_no_code") {
        callbacksRef.current.onNotice("这是纯站点地址二维码，请在电脑端切到「含免密登录」后再扫。");
      } else {
        callbacksRef.current.onNotice("未识别到有效的小黑笔记登录二维码。");
      }
    });
  }, []);

  if (!isAndroidApp()) return null;

  const startScan = () => {
    if (disabled) return;
    callbacksRef.current.onNotice("");
    awaitingScan.current = true;
    if (!openAndroidQrScanner()) {
      awaitingScan.current = false;
      callbacksRef.current.onNotice("无法拉起系统扫码器，请手动登录或点「切换服务器」。");
    }
  };

  return (
    <>
      <button type="button" className="btn account-gate__github" disabled={disabled} onClick={startScan}>
        <QrCode size={16} aria-hidden="true" />
        扫码快捷登录
      </button>
      <button
        type="button"
        className="account-gate__switch"
        style={{ marginTop: 10, display: "block", width: "100%", textAlign: "center" }}
        disabled={disabled}
        onClick={() => openAndroidServerSwitcher()}
      >
        切换服务器
      </button>
    </>
  );
}
