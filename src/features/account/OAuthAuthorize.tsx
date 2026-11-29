import { useEffect, useState } from "react";
import { AgentMark } from "../../components/AgentMark";
import { expiresIn, presetFor, useStandaloneTheme } from "./AgentAuthRequest";
import { api, errorMessage } from "./api";
import { useSession } from "./AuthGate";

/** UC-69: ?oauth_request=<id> 打开的 OAuth 2.1 MCP 授权确认页。 */

interface PendingOAuthRequest {
  id: string;
  clientName: string;
  redirectUri: string;
  redirectHost: string;
  defaultAccess: "read" | "write";
  expiresAt: string;
}

type View =
  | { kind: "loading" }
  | { kind: "pending"; request: PendingOAuthRequest }
  | { kind: "gone"; message: string };

export function OAuthAuthorize({ requestId, leave }: { requestId: string; leave: () => void }) {
  const { user, logout } = useSession();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [access, setAccess] = useState<"read" | "write">("write");
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);

  useStandaloneTheme();

  useEffect(() => {
    api<PendingOAuthRequest>(`/api/oauth/requests/${encodeURIComponent(requestId)}`)
      .then((request) => {
        setAccess(request.defaultAccess);
        setView({ kind: "pending", request });
      })
      .catch((reason) => setView({ kind: "gone", message: errorMessage(reason) }));
  }, [requestId]);

  const decide = async (approve: boolean) => {
    if (view.kind !== "pending" || busy) return;
    setBusy(approve ? "approve" : "deny");
    try {
      const { redirectTo } = await api<{ redirectTo: string }>(`/api/oauth/requests/${encodeURIComponent(requestId)}/decision`, {
        method: "POST",
        body: JSON.stringify(approve ? { approve: true, access } : { approve: false }),
      });
      window.location.assign(redirectTo);
    } catch (reason) {
      setView({ kind: "gone", message: errorMessage(reason) });
      setBusy(null);
    }
  };

  const req = view.kind === "pending" ? view.request : null;

  return (
    <main className="agent-auth">
      <section className="agent-auth__card" aria-label={req ? `授权 ${req.clientName} 连接小黑笔记` : "OAuth 授权请求"}>
        <div className="agent-auth__brand"><img src="/brand/heinote-icon.png" width="16" height="16" alt="" />小黑笔记 · MCP 连接</div>

        {view.kind === "loading" ? <p className="agent-auth__muted">正在核对授权请求…</p> : null}

        {req ? (
          <>
            <div className="agent-auth__who">
              <AgentMark id={presetFor(req.clientName)} name={req.clientName} size={32} />
              <div>
                <div className="agent-auth__name">{req.clientName}</div>
                <div className="agent-auth__meta">回调至 {req.redirectHost} · {expiresIn(req.expiresAt)}</div>
              </div>
            </div>
            <h3 className="agent-auth__title">授权 {req.clientName} 访问你的笔记？</h3>
            <p className="agent-auth__body">
              选择授予此连接的 MCP 权限范围：
            </p>
            <div className="oauth-scope" role="radiogroup" aria-label="授权权限档位">
              <label className={`oauth-scope__opt${access === "read" ? " is-selected" : ""}`}>
                <input
                  type="radio"
                  name="oauth-access"
                  value="read"
                  checked={access === "read"}
                  disabled={Boolean(busy)}
                  onChange={() => setAccess("read")}
                />
                <span className="oauth-scope__title">只读</span>
                <span className="oauth-scope__desc">仅搜索和阅读页面、数据库与闪念</span>
              </label>
              <label className={`oauth-scope__opt${access === "write" ? " is-selected" : ""}`}>
                <input
                  type="radio"
                  name="oauth-access"
                  value="write"
                  checked={access === "write"}
                  disabled={Boolean(busy)}
                  onChange={() => setAccess("write")}
                />
                <span className="oauth-scope__title">读写</span>
                <span className="oauth-scope__desc">读取、创建和修改页面、数据库条目与闪念</span>
              </label>
            </div>
            <ul className="agent-auth__hint">
              <li>批准后可在「设置 · Agent 令牌」查看操作记录并随时撤销</li>
              <li>仅限通过 MCP 访问笔记内容，不含账号、成员与令牌管理</li>
            </ul>
            <div className="agent-auth__act">
              <button type="button" className="btn btn--danger" disabled={Boolean(busy)} onClick={() => void decide(false)}>
                {busy === "deny" ? "拒绝中…" : "拒绝"}
              </button>
              <button type="button" className="btn btn--primary agent-auth__approve" disabled={Boolean(busy)} onClick={() => void decide(true)}>
                {busy === "approve" ? "跳转中…" : "批准连接"}
              </button>
            </div>
          </>
        ) : null}

        {view.kind === "gone" ? (
          <div className="agent-auth__state">
            <h3>授权请求已失效</h3>
            <p>{view.message}请回到客户端重新发起连接。</p>
            <button type="button" className="agent-auth__link" onClick={leave}>回到小黑笔记</button>
          </div>
        ) : null}

        {req ? (
          <footer className="agent-auth__foot">
            <span>以 {user?.displayName ?? user?.handle} 签发</span>
            <button type="button" className="agent-auth__link" onClick={() => void logout()}>切换账号</button>
          </footer>
        ) : null}
      </section>
    </main>
  );
}
