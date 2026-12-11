import { useId, useRef, useState, type FormEvent } from "react";
import { Globe, X } from "lucide-react";
import { Modal } from "../../components/Modal";
import { useKnowledgeBaseModal } from "../knowledge/KnowledgeBaseDialog";

/** Modal in Instance A allowing U1 to paste a remote `/m/:token` mount link
 *  shared by Instance B and jump straight into the Browser Messenger handshake. */
export function MountRemoteDialog({ onClose }: { onClose(): void }) {
  const [urlInput, setUrlInput] = useState("");
  const [error, setError] = useState("");
  const scope = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const trapFocus = useKnowledgeBaseModal(scope);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const raw = urlInput.trim();
    if (!raw) {
      setError("请粘贴对方分享的跨实例挂载链接（形如 https://example.com/m/...）。");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      setError("链接格式无效，请粘贴完整的 http:// 或 https:// 挂载链接。");
      return;
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      setError("仅支持 http:// 或 https:// 挂载链接。");
      return;
    }
    if (parsed.origin === window.location.origin) {
      setError("不能挂载当前站点自身的链接，请使用其他小黑笔记实例的挂载链接。");
      return;
    }
    if (!/^\/m\/[A-Za-z0-9_-]{8,128}\/?$/.test(parsed.pathname)) {
      setError("这不是有效的跨实例挂载链接（路径应为 /m/<token>）。");
      return;
    }
    parsed.searchParams.set("mount_from", window.location.origin);
    window.location.assign(parsed.toString());
  };

  return (
    <Modal open onClose={onClose} label="挂载远程协作空间">
      <div ref={scope} className="kb-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={trapFocus}>
        <div className="kb-dialog__head">
          <h2 id={titleId}>挂载远程协作空间</h2>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        <p className="kb-dialog__hint">
          粘贴队友在其他小黑笔记实例分享的知识库、数据库或页面挂载链接（<code>/m/...</code>），通过你的小黑身份完成授权后即可直接挂载到左侧边栏实时共编。
        </p>
        <form className="kb-dialog__form" onSubmit={submit}>
          <label className="kb-dialog__field">
            <span>远程挂载链接</span>
            <input
              type="url"
              value={urlInput}
              onChange={(event) => { setUrlInput(event.target.value); setError(""); }}
              placeholder="https://teammate.example.com/m/..."
              autoFocus
              required
            />
          </label>
          {error ? <p className="kb-dialog__error" role="alert">{error}</p> : null}
          <div className="kb-dialog__actions">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="submit" className="btn btn--primary">
              <Globe size={14} aria-hidden="true" />
              前往挂载
            </button>
          </div>
        </form>
      </div>
    </Modal>
  );
}
