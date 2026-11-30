import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { NotebookPen } from "lucide-react";
import { ErrorBoundary } from "./app/ErrorBoundary";
import {
  initPwaInstallListeners,
  installStandaloneExternalLinkHandler,
  registerPwaServiceWorker,
} from "./platform/pwa";
import "./styles/index.css";
import "./styles/standalone.css";

initPwaInstallListeners();
installStandaloneExternalLinkHandler();

const isPublicShare = window.location.pathname.startsWith("/s/");
const PublicShare = lazy(() => import("./features/share/PublicShare").then((module) => ({ default: module.PublicShare })));
const AuthGate = lazy(() => import("./features/account/AuthGate").then((module) => ({ default: module.AuthGate })));
const WorkspaceShell = lazy(() => import("./app/WorkspaceShell").then((module) => ({ default: module.WorkspaceShell })));

const loadingScreen = (
  <div className="state-screen state-screen--loading" role="status" aria-label="正在打开小黑笔记">
    <span className="state-screen__mark"><NotebookPen size={20} /></span>
    <p>正在打开小黑笔记…</p>
  </div>
);

/* Two boundaries, so a render error never leaves a blank window. One inside
   the workspace, around what draws it: the workspace stays open behind the
   message and goes on saving what was written. One outside everything, for
   an error in the workspace itself: Try again opens it afresh. */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      {isPublicShare ? (
        <Suspense fallback={loadingScreen}><PublicShare /></Suspense>
      ) : (
        <Suspense fallback={loadingScreen}>
          <AuthGate>
            <Suspense fallback={loadingScreen}>
              <WorkspaceShell />
            </Suspense>
          </AuthGate>
        </Suspense>
      )}
    </ErrorBoundary>
  </StrictMode>,
);

/* Load Noto Sans SC Variable asynchronously after first paint so initial CSS
   stays render-unblocked (UC-56) while Windows/Linux render CJK in Noto Sans
   SC instead of Microsoft YaHei. On macOS, PingFang SC matches earlier in the
   stack so zero .woff2 slices are fetched. */
queueMicrotask(() => {
  void import("./styles/noto-sans");
  void registerPwaServiceWorker();
});
