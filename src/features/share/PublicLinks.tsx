import "./share.css";
import { Copy, ExternalLink, Link, Plus } from "lucide-react";
import { useState } from "react";
import { useUi } from "../../app/ui-context";
import { copyText } from "../../core/clipboard";
import { buildShareUrl, isLoopbackOnlyShareOrigin } from "../../core/share-origin";
import { api, errorMessage } from "../account/api";
import { ListStatus } from "../account/ListStatus";
import { formatDate, useAccountList } from "../account/useAccountList";
import { notifyPublicLinksChanged } from "./usePublicLinks";
import type { ChatMode } from "../../core/page-chat";

interface PublicLink { id: string; url: string; createdAt: string; allowJoin: boolean; chatMode: ChatMode }

const CHAT_MODE_OPTIONS: Array<{ value: ChatMode; label: string }> = [
  { value: "open", label: "公开讨论（登录可发言）" },
  { value: "readonly", label: "仅公开查看" },
  { value: "hidden", label: "隐藏聊天室" },
];

export function PublicLinks({ pageId }: { pageId: string }) {
  const { items, setItems, loading, error, setError, retry } = useAccountList<PublicLink>(`/api/shares?pageId=${encodeURIComponent(pageId)}`);
  const { toast } = useUi();
  const [pending, setPending] = useState("");
  const [confirming, setConfirming] = useState("");
  const create = async () => {
    if (pending) return;
    setPending("create");
    setError("");
    try {
      const link = await api<PublicLink>("/api/shares", { method: "POST", body: JSON.stringify({ pageId }) });
      setItems((current) => [...current, link]);
      notifyPublicLinksChanged();
      toast("公开链接已创建", "success");
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  };
  const toggleAllowJoin = async (link: PublicLink) => {
    if (pending) return;
    const next = !link.allowJoin;
    setPending(`toggle:${link.id}`);
    setError("");
    setItems((current) => current.map((item) => (item.id === link.id ? { ...item, allowJoin: next } : item)));
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ allowJoin: next }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      notifyPublicLinksChanged();
      toast(next ? "已开启读者申请加入共建" : "已关闭读者申请加入共建", "info");
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === link.id ? { ...item, allowJoin: link.allowJoin } : item)));
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };
  const updateChatMode = async (link: PublicLink, next: ChatMode) => {
    if (pending || link.chatMode === next) return;
    setPending(`chat:${link.id}`);
    setError("");
    setItems((current) => current.map((item) => (item.id === link.id ? { ...item, chatMode: next } : item)));
    try {
      const updated = await api<PublicLink>(`/api/shares/${encodeURIComponent(link.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ chatMode: next }),
      });
      setItems((current) => current.map((item) => (item.id === link.id ? updated : item)));
      notifyPublicLinksChanged();
      const labels: Record<ChatMode, string> = {
        open: "已设为公开讨论（读者登录后可发言）",
        readonly: "已设为仅公开查看聊天记录",
        hidden: "已在该公开链接隐藏聊天室",
      };
      toast(labels[next], "info");
    } catch (reason) {
      setItems((current) => current.map((item) => (item.id === link.id ? { ...item, chatMode: link.chatMode } : item)));
      setError(errorMessage(reason));
    } finally {
      setPending("");
    }
  };
  const revoke = async (link: PublicLink) => {
    if (pending) return;
    setPending(link.id);
    setError("");
    try {
      await api(`/api/shares/${encodeURIComponent(link.id)}`, { method: "DELETE" });
      setItems((current) => current.filter((item) => item.id !== link.id));
      setConfirming("");
      notifyPublicLinksChanged();
      toast("公开链接已撤销", "success");
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setPending(""); }
  };
  const copy = async (url: string) => {
    const absolute = buildShareUrl(url);
    try {
      await copyText(absolute);
      toast(isLoopbackOnlyShareOrigin() ? "链接已复制（当前仅本机可访问，联网后将自动使用局域网地址）" : "链接已复制", "success");
    }
    catch { toast("复制失败，请选中地址手动复制", "error"); }
  };
  return <section className="public-links" aria-label="公开只读链接" aria-busy={loading || Boolean(pending)}>
    <div className="public-links__head">
      <div>
        <h2><Link size={15} aria-hidden="true" />公开只读链接</h2>
        <p className="public-links__description">获得链接的人无需账号即可阅读此页及子页；开启申请加入后，读者可注册并向你申请共建。</p>
      </div>
      <button type="button" className="btn public-links__create" disabled={loading || Boolean(pending)} onClick={() => void create()}>
        <Plus size={14} aria-hidden="true" />{pending === "create" ? "创建中…" : "创建链接"}
      </button>
    </div>
    <ListStatus loading={loading} error={error} retry={retry} empty={!items.length} emptyText="暂无公开链接" />
    <ul className="public-links__list" aria-label="此页的公开链接">
      {items.map((item) => {
        const absolute = buildShareUrl(item.url);
        return <li className="public-links__item" key={item.id}>
          <div className="public-links__address">
            <input className="public-links__input" aria-label="公开链接地址" title={absolute} value={absolute} readOnly onFocus={(event) => event.target.select()} />
            <a className="icon-btn public-links__url" href={absolute} target="_blank" rel="noopener noreferrer" aria-label={`打开公开链接 ${absolute}`} title="在新标签页打开"><ExternalLink size={14} aria-hidden="true" /></a>
            <button type="button" className="btn public-links__copy" disabled={Boolean(pending)} aria-label={`复制公开链接 ${item.url}`} onClick={() => void copy(absolute)}><Copy size={14} aria-hidden="true" />复制</button>
          </div>
          <label className="public-links__toggle">
            <input
              type="checkbox"
              checked={item.allowJoin}
              disabled={Boolean(pending)}
              aria-label={`允许读者通过 ${item.url} 申请加入共建`}
              onChange={() => void toggleAllowJoin(item)}
            />
            <span>允许读者申请加入共建</span>
          </label>
          <div className="public-links__chat-mode">
            <span className="public-links__chat-label">页面聊天室</span>
            <select
              value={item.chatMode ?? "open"}
              disabled={Boolean(pending)}
              aria-label={`公开链接 ${item.url} 的聊天室权限`}
              onChange={(event) => void updateChatMode(item, event.target.value as ChatMode)}
            >
              {CHAT_MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </div>
          <div className="public-links__meta">
            <small>创建于 {formatDate(item.createdAt)}</small>
            {confirming !== item.id ? <button type="button" className="btn public-links__revoke" disabled={Boolean(pending)} aria-label={`撤销公开链接 ${item.url}`} onClick={() => setConfirming(item.id)}>撤销</button> : null}
          </div>
          {confirming === item.id ? <div className="public-links__confirm">
            <p>撤销后，原链接将无法访问。</p>
            <button type="button" className="btn" disabled={Boolean(pending)} onClick={() => setConfirming("")}>取消</button>
            <button type="button" className="btn btn--danger" aria-label={`确认撤销公开链接 ${item.url}`} disabled={Boolean(pending)} onClick={() => void revoke(item)}>{pending === item.id ? "撤销中…" : "确认撤销"}</button>
          </div> : null}
        </li>;
      })}
    </ul>
  </section>;
}
