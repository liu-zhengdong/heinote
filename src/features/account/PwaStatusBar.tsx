import { RefreshCw, WifiOff, X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { applyPwaUpdate, dismissPwaUpdate, getPwaState, subscribePwaState } from "../../platform/pwa";
import { useSession } from "./AuthGate";
import "../collaboration/collaboration.css";

/** Quiet corner pills for offline cold-start mode and non-disruptive SW updates (UC-72). */
export function PwaStatusBar() {
  const { offlineSession, refresh } = useSession();
  const pwa = useSyncExternalStore(subscribePwaState, getPwaState, getPwaState);
  const [reconnecting, setReconnecting] = useState(false);

  const showOffline = offlineSession;
  const showUpdate = pwa.updateAvailable && !pwa.updateDismissed;
  if (!showOffline && !showUpdate) return null;

  const reconnect = () => {
    if (reconnecting) return;
    setReconnecting(true);
    void refresh().catch(() => undefined).finally(() => setReconnecting(false));
  };

  return (
    <>
      {showOffline ? (
        <div className="pwa-pill pwa-pill--offline" role="status" aria-live="polite">
          <WifiOff size={13} aria-hidden="true" />
          <span>离线模式</span>
          <button
            type="button"
            className="pwa-pill__action"
            disabled={reconnecting}
            onClick={reconnect}
          >
            {reconnecting ? "重连中…" : "重连"}
          </button>
        </div>
      ) : null}
      {showUpdate ? (
        <div className="pwa-pill pwa-pill--update" role="status" aria-live="polite">
          <RefreshCw size={13} aria-hidden="true" />
          <span>发现新版本</span>
          <button
            type="button"
            className="pwa-pill__action"
            onClick={() => applyPwaUpdate()}
          >
            刷新更新
          </button>
          <button
            type="button"
            className="pwa-pill__close"
            aria-label="暂不更新"
            onClick={() => dismissPwaUpdate()}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </>
  );
}
