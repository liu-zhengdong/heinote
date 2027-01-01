import { RefreshCw, WifiOff, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useWorkspace } from "../../workspace/workspace-context";
import {
  applyAppUpdate,
  dismissAppUpdate,
  getAppUpdateState,
  startAppUpdateMonitor,
  subscribeAppUpdateState,
} from "../../platform/app-update";
import { useSession } from "./AuthGate";
import { ChangelogModal, describeAppUpdateUi } from "./ChangelogModal";
import { errorMessage } from "./api";
import "../collaboration/collaboration.css";

/** Quiet corner pills for offline cold-start mode and non-disruptive app update prompts. */
export function PwaStatusBar() {
  const { offlineSession, refresh } = useSession();
  const { saveNow } = useWorkspace();
  const update = useSyncExternalStore(subscribeAppUpdateState, getAppUpdateState, getAppUpdateState);
  const [reconnecting, setReconnecting] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updateError, setUpdateError] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);

  useEffect(() => startAppUpdateMonitor(), []);

  const showOffline = offlineSession;
  const showUpdate = update.available && !update.dismissed;
  if (!showOffline && !showUpdate && !notesOpen) return null;

  const reconnect = () => {
    if (reconnecting) return;
    setReconnecting(true);
    void refresh().catch(() => undefined).finally(() => setReconnecting(false));
  };

  const ui = describeAppUpdateUi(update);

  const refreshToUpdate = () => {
    if (updating) return;
    setUpdating(true);
    setUpdateError("");
    void applyAppUpdate(saveNow)
      .then(() => {
        if (ui.unlocksOnResolve) setUpdating(false);
      })
      .catch((reason) => {
        setUpdateError(errorMessage(reason));
        setUpdating(false);
      });
  };

  return (
    <>
      {showOffline ? (
        <div className="pwa-pill pwa-pill--offline" role="status" aria-live="polite">
          <WifiOff size={13} aria-hidden="true" />
          <span className="pwa-pill__text">离线模式</span>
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
          <RefreshCw size={13} aria-hidden="true" className={updating ? "sync-indicator__spin" : undefined} />
          <span className="pwa-pill__text">{ui.pillLabel}</span>
          <button
            type="button"
            className="pwa-pill__action"
            disabled={updating}
            onClick={() => { setUpdateError(""); setNotesOpen(true); }}
          >
            {updating ? ui.pillBusyLabel : "查看更新"}
          </button>
          <button
            type="button"
            className="pwa-pill__close"
            aria-label="暂不更新"
            disabled={updating}
            onClick={() => dismissAppUpdate()}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      ) : null}
      <ChangelogModal
        open={notesOpen}
        mode="update"
        currentVersion={ui.currentVersion}
        targetVersion={update.latestVersion}
        updateKind={ui.updateKind}
        updating={updating}
        updatingLabel={ui.modalBusyLabel}
        actionError={ui.actionError(updateError)}
        onClose={() => { setUpdateError(""); setNotesOpen(false); }}
        onLater={() => {
          setUpdateError("");
          setNotesOpen(false);
          dismissAppUpdate();
        }}
        onConfirmUpdate={refreshToUpdate}
      />
    </>
  );
}
