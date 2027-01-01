import { useCallback, useEffect, useState } from "react";
import type { GithubStatus } from "../../core/github-auth";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import { api, ApiError, errorMessage } from "./api";
import { GithubMark } from "./Github";
import { ListStatus } from "./ListStatus";
import type { AccountPanelProps } from "./account-panel";

/** Show the bound GitHub identity. Check settings drafts before leaving HeiNote. */
export function GithubLoginMethods({ onBusyChange, active = true, refreshKey = 0, notice, noticeError, requestExternal }: AccountPanelProps & {
  refreshKey?: number;
  notice?: string;
  noticeError?: boolean;
  requestExternal(action: () => void): void;
}) {
  const { document: workspaceDocument } = useWorkspace();
  const { toast } = useUi();
  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"" | "link" | "unlink">("");
  const [revision, setRevision] = useState(0);
  const retry = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void api<GithubStatus>("/api/auth/github/status", { signal: controller.signal })
      .then((next) => { if (!controller.signal.aborted) setStatus(next); })
      .catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, active, refreshKey]);

  const link = async () => {
    if (pending || !status?.enabled) return;
    setPending("link");
    onBusyChange(true);
    setError("");
    try {
      const { url } = await api<{ url: string }>("/api/auth/github/link", { method: "POST" });
      if (typeof url !== "string" || !url) throw new Error("服务器返回了无效的授权地址");
      // Persist edits before leaving for GitHub.
      await workspaceDocument?.flush();
      window.location.assign(url);
      return;
    } catch (reason) { setError(errorMessage(reason)); }
    setPending("");
    onBusyChange(false);
  };

  const unlink = async () => {
    if (pending || !status?.canUnlink) return;
    setPending("unlink");
    onBusyChange(true);
    setError("");
    try {
      setStatus(await api<GithubStatus>("/api/auth/github/link", { method: "DELETE" }));
    } catch (reason) {
      setError(errorMessage(reason));
      if (!(reason instanceof ApiError) || reason.status >= 500) {
        try { setStatus(await api<GithubStatus>("/api/auth/github/status")); }
        catch { retry(); }
      }
    }
    setPending("");
    onBusyChange(false);
  };

  useEffect(() => {
    if (!notice) return;
    toast(notice, noticeError ? "error" : "success");
  }, [notice, noticeError, toast]);

  const identity = status?.identity ?? null;
  const subText = identity
    ? status && !status.canUnlink
      ? `已绑定 @${identity.login} · 当前唯一登录方式，无法解绑`
      : `已绑定 @${identity.login}`
    : status && !status.enabled
      ? "GitHub 登录已在服务端停用"
      : "未绑定 · 绑定后可直接用 GitHub 登录";

  return (
    <div className="settings-card-split">
      {loading || error || !status ? (
        <div className="settings-row">
          <ListStatus loading={loading} error={error} retry={retry} empty={!status} emptyText="无法读取 GitHub 登录状态" />
        </div>
      ) : null}
      {status ? (
        <ul className="account-list" aria-label="GitHub 登录方式" aria-busy={Boolean(pending)}>
          <li className="settings-row">
            <div className="settings-row__lead">
              <span className="settings-row__ico" aria-hidden="true"><GithubMark size={17} /></span>
              <div className="settings-row__text">
                <div className="settings-row__title">GitHub</div>
                <div className="settings-row__sub">{subText}</div>
              </div>
            </div>
            <div className="settings-row__right">
              {identity ? (
                status.canUnlink ? (
                  <button type="button" className="btn btn--soft" disabled={Boolean(pending)} onClick={() => void unlink()}>
                    {pending === "unlink" ? "解除中…" : "解除绑定"}
                  </button>
                ) : null
              ) : status.enabled ? (
                <button type="button" className="btn btn--soft" aria-label="绑定 GitHub" disabled={Boolean(pending)} onClick={() => requestExternal(() => void link())}>
                  {pending === "link" ? "正在跳转…" : "绑定"}
                </button>
              ) : null}
            </div>
          </li>
        </ul>
      ) : null}
    </div>
  );
}
