import { useEffect, useState, type FormEvent } from "react";
import { BookOpen, Database, FolderKanban, Globe, LoaderCircle, ShieldCheck } from "lucide-react";
import { ProfileAvatar } from "../../components/ProfileAvatar";
import { api, errorMessage } from "../account/api";
import { useStandaloneTheme } from "../account/AgentAuthRequest";
import type { RemoteMountKind } from "../../core/types";

const LAST_PEER_KEY = "heinote:last_peer_origin";

interface MountPreviewReply {
  token: string;
  spaceId: string;
  spaceName: string;
  spaceKind: RemoteMountKind;
  defaultRole: "editor" | "viewer";
  requireApproval: boolean;
  allowAgent: boolean;
  enabled: boolean;
  archived: boolean;
  origin: string;
  owner: {
    displayName: string;
    handle: string;
    avatarUrl: string | null;
  } | null;
}

const KIND_LABELS: Record<RemoteMountKind, string> = {
  knowledge_base: "团队知识库",
  database: "协作数据库",
  space: "协作空间",
};

function KindIcon({ kind }: { kind: RemoteMountKind }) {
  if (kind === "knowledge_base") return <BookOpen size={15} aria-hidden="true" />;
  if (kind === "database") return <Database size={15} aria-hidden="true" />;
  return <FolderKanban size={15} aria-hidden="true" />;
}

function readInitialPeerUrl(): string {
  try {
    const fromQuery = new URLSearchParams(window.location.search).get("mount_from")?.trim();
    if (fromQuery) return fromQuery;
    return window.localStorage.getItem(LAST_PEER_KEY) ?? "";
  } catch {
    return "";
  }
}

export function RemoteMountLanding() {
  useStandaloneTheme();
  const token = decodeURIComponent(window.location.pathname.replace(/^\/m\//, "").split("/")[0] ?? "");
  const [preview, setPreview] = useState<MountPreviewReply | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [peerUrl, setPeerUrl] = useState(readInitialPeerUrl);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState("");

  useEffect(() => {
    if (!token) {
      setLoadError("挂载链接无效。");
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError("");
    void api<MountPreviewReply>(`/api/public/mount/${encodeURIComponent(token)}`)
      .then((res) => { if (active) setPreview(res); })
      .catch((reason) => { if (active) setLoadError(errorMessage(reason)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token]);

  const startMount = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !preview) return;
    const raw = peerUrl.trim();
    if (!raw) {
      setSubmitError("请填写你的小黑笔记实例地址（例如 https://notes.example.com 或 http://127.0.0.1:3000）。");
      return;
    }
    const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    setBusy(true);
    setSubmitError("");
    try {
      try { window.localStorage.setItem(LAST_PEER_KEY, normalized); } catch { /* ignore */ }
      const reply = await api<{ redirectUrl: string }>("/api/mount/start", {
        method: "POST",
        body: JSON.stringify({
          linkToken: preview.token,
          peerUrl: normalized,
          note: note.trim(),
        }),
      });
      window.location.assign(reply.redirectUrl);
    } catch (reason) {
      setSubmitError(errorMessage(reason));
      setBusy(false);
    }
  };

  return (
    <main className="agent-auth">
      <section className="agent-auth__card" aria-label="挂载外部小黑笔记空间">
        <div className="agent-auth__brand">
          <img src="/brand/heinote-icon.png" width="16" height="16" alt="" />
          小黑笔记 · 跨实例挂载协作
        </div>

        {loading ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "18px 0", color: "var(--ink-secondary)" }}>
            <LoaderCircle size={16} className="account-gate__progress" aria-hidden="true" />
            正在读取共享空间信息…
          </div>
        ) : loadError || !preview ? (
          <>
            <h3 className="agent-auth__title">无法读取挂载链接</h3>
            <p className="account-error" role="alert">{loadError || "挂载链接不存在或已失效。"}</p>
            <div className="agent-auth__act">
              <a className="btn" href="/">返回首页</a>
            </div>
          </>
        ) : (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--ink-secondary)", marginBottom: 6 }}>
              <KindIcon kind={preview.spaceKind} />
              <span>{KIND_LABELS[preview.spaceKind]}</span>
              <span>·</span>
              <span>{preview.defaultRole === "viewer" ? "默认只读" : "默认可编辑"}</span>
              <span>·</span>
              <span>{preview.requireApproval ? "需拥有者审批" : "免审批直接加入"}</span>
            </div>
            <h3 className="agent-auth__title">{preview.spaceName}</h3>
            {preview.owner ? (
              <div className="agent-auth__who">
                <ProfileAvatar src={preview.owner.avatarUrl} name={preview.owner.displayName || preview.owner.handle} size={30} />
                <div>
                  <div className="agent-auth__name">{preview.owner.displayName || preview.owner.handle}</div>
                  <div className="agent-auth__meta">来自 {preview.origin}</div>
                </div>
              </div>
            ) : null}

            <p className="agent-auth__body">
              挂载后，此空间会直接出现在你自有小黑笔记的侧边栏中，数据仍保存在对方实例，无需重复注册密码或迁移笔记。
            </p>

            {!preview.enabled ? (
              <p className="account-error" role="alert">
                {preview.archived ? "该知识库已归档，当前不可挂载。" : "该挂载链接已关闭。"}
              </p>
            ) : (
              <form onSubmit={(event) => void startMount(event)} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <label className="account-field">
                  <span>我的小黑笔记实例地址</span>
                  <input
                    type="url"
                    name="peerUrl"
                    placeholder="例如 http://127.0.0.1:3000 或 https://my.heinote.example"
                    value={peerUrl}
                    onChange={(event) => setPeerUrl(event.target.value)}
                    disabled={busy}
                    required
                  />
                </label>
                {preview.requireApproval ? (
                  <label className="account-field">
                    <span>申请附言（可选）</span>
                    <input
                      type="text"
                      name="note"
                      maxLength={200}
                      placeholder="例如：我是队员小明，申请加入协作"
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      disabled={busy}
                    />
                  </label>
                ) : null}
                {submitError ? <p className="account-error" role="alert">{submitError}</p> : null}
                <div className="agent-auth__act">
                  <button type="submit" className="btn btn--primary agent-auth__approve" disabled={busy}>
                    {busy ? (
                      <><LoaderCircle size={15} className="account-gate__progress" aria-hidden="true" />跳转验证身份…</>
                    ) : (
                      <><Globe size={15} aria-hidden="true" />挂载到我的小黑笔记</>
                    )}
                  </button>
                </div>
              </form>
            )}

            <footer className="agent-auth__foot">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                <ShieldCheck size={13} aria-hidden="true" />
                仅授予此单个空间的协作凭证
              </span>
              <a className="agent-auth__link" href="/">在本站打开</a>
            </footer>
          </>
        )}
      </section>
    </main>
  );
}
