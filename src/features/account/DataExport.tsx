import { Download, FolderOpen } from "lucide-react";
import { useState } from "react";
import {
  isDesktopWebView,
  revealExportedFile,
  saveDesktopAccountExport,
} from "../../platform/download";
import type { AccountPanelProps } from "./account-panel";
import { DataImport } from "./DataImport";

interface SavedExportInfo {
  path: string;
  fileName: string;
  revealToken?: string;
}

/* 数据：把账号的笔记打包成 zip 带走，或从 Obsidian / Notion 导入。
   桌面端走原生另存为直写磁盘；浏览器端交由浏览器流式下载。 */
export function DataExport({ onBusyChange, onOpenPage }: AccountPanelProps & { onOpenPage?(pageId: string): void }) {
  const desktop = isDesktopWebView();
  const [pending, setPending] = useState(false);
  const [started, setStarted] = useState(false);
  const [saved, setSaved] = useState<SavedExportInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const startDesktopExport = async () => {
    setPending(true);
    setError(null);
    onBusyChange(true);
    try {
      const result = await saveDesktopAccountExport();
      if (result.status === "cancelled") return;
      if (result.status === "saved") {
        setSaved({
          path: result.path || result.fileName,
          fileName: result.fileName,
          revealToken: result.revealToken,
        });
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "导出失败，请重试。");
    } finally {
      setPending(false);
      onBusyChange(false);
    }
  };

  const start = () => {
    if (pending) return;
    if (desktop) {
      void startDesktopExport();
      return;
    }
    setPending(true);
    setError(null);
    onBusyChange(true);
    setStarted(true);
    // The download itself is the browser's; give the request a beat to begin
    // so a second click cannot fire two exports at once.
    window.setTimeout(() => { setPending(false); onBusyChange(false); }, 3000);
    const link = document.createElement("a");
    link.href = "/api/account/export";
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
  };

  const handleReveal = async () => {
    if (!saved?.revealToken) return;
    setError(null);
    try {
      await revealExportedFile({ token: saved.revealToken });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "无法打开所在文件夹。");
    }
  };

  return <>
    <section className="settings-group" aria-label="导出笔记">
      <h2>导出</h2>
      <div className="settings-row">
        <span className="settings-row__icon" aria-hidden="true"><Download size={15} /></span>
        <div className="settings-row__text">
          <label>导出笔记数据</label>
          <p>全部笔记打包成 zip：每页一个 Markdown、图片与文件附件、无损原始记录（含历史版本）。回收站一并导出。</p>
        </div>
        <button type="button" className="btn settings-row__action" disabled={pending} onClick={start} data-setting="export-download">
          {pending ? "导出中…" : "导出"}
        </button>
      </div>
      {desktop && pending ? <p className="account-muted" role="status">正在选择保存位置并生成导出包…</p> : null}
      {desktop && !pending && saved ? (
        <div className="data-export__saved" role="status" data-testid="desktop-export-saved">
          <span className="data-export__path" title={saved.path}>
            已保存到 <code>{saved.path}</code>
          </span>
          {saved.revealToken ? (
            <button
              type="button"
              className="btn btn--outline data-export__reveal"
              onClick={() => void handleReveal()}
              data-testid="desktop-export-reveal"
            >
              <FolderOpen size={14} aria-hidden="true" />
              打开所在文件夹
            </button>
          ) : null}
        </div>
      ) : null}
      {!desktop && started && !pending ? <p className="account-muted" role="status">下载已开始，请在浏览器下载列表查看。</p> : null}
      {!desktop && started && pending ? <p className="account-muted" role="status">正在生成导出包…</p> : null}
      {error ? <p className="account-error" role="alert">{error}</p> : null}
    </section>
    <DataImport onBusyChange={onBusyChange} onOpenPage={onOpenPage} />
  </>;
}
