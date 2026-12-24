import {
  AlertTriangle,
  Copy,
  FileCode2,
  FolderInput,
  FolderPlus,
  FolderSearch,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Tooltip } from "../../../components/Tooltip";
import { copyText } from "../../../core/clipboard";
import { isApplePlatform } from "../../../core/keyboard";
import { DocumentEditor } from "../DocumentEditor";
import { UnsavedLocalCloseModal } from "./LocalFileCloseConfirm";
import {
  checkLocalFileExternalChange,
  closeLocalFile,
  importLocalFileToPersonal,
  pickAndOpenLocalFiles,
  revealLocalFile,
  saveLocalFile,
  selectAndLoadLocalFile,
  updateLocalFileTree,
  useLocalFilesState,
} from "./local-files-store";
import "./local-files.css";

export function LocalFileWorkspace({
  onOpenImportedPage,
  toast,
}: {
  onOpenImportedPage(pageId: string): Promise<void>;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}) {
  const { files, selectedId, docs } = useLocalFilesState();
  const [confirmClose, setConfirmClose] = useState(false);
  const [importing, setImporting] = useState(false);
  const [savingBeforeClose, setSavingBeforeClose] = useState(false);

  const activeId = selectedId ?? files[0]?.id ?? null;
  const activeSummary = activeId ? files.find((item) => item.id === activeId) ?? null : null;
  const activeDoc = activeId ? docs[activeId] ?? null : null;
  const saveHint = isApplePlatform() ? "⌘S" : "Ctrl+S";
  const revealLabel = isApplePlatform() ? "在访达中显示" : "在资源管理器中显示";

  useEffect(() => {
    if (!activeId) return;
    if (!activeDoc) {
      void selectAndLoadLocalFile(activeId);
    }
  }, [activeDoc, activeId]);

  useEffect(() => {
    if (!activeId) return;
    const onFocus = () => {
      void checkLocalFileExternalChange(activeId).then((status) => {
        if (status === "reloaded") {
          toast("原文件已在外部更新，已重新加载", "info");
        }
      });
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [activeId, toast]);

  const handleSave = useCallback(async (force = false) => {
    if (!activeId) return;
    const result = await saveLocalFile(activeId, { force });
    if (result.ok) {
      toast("已保存到原文件", "success");
    } else if (result.conflict) {
      toast("磁盘上的原文件已被外部修改，请先处理冲突", "info");
    } else {
      toast(result.error, "error");
    }
  }, [activeId, toast]);

  const handleClose = useCallback(() => {
    if (!activeId) return;
    if (activeDoc?.dirty) {
      setConfirmClose(true);
      return;
    }
    void closeLocalFile(activeId).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : "关闭失败。", "error");
    });
  }, [activeDoc?.dirty, activeId, toast]);

  const handleImport = useCallback(async () => {
    if (!activeId || importing) return;
    setImporting(true);
    try {
      const created = await importLocalFileToPersonal(activeId);
      await onOpenImportedPage(created.pageId);
      toast(`已存入个人空间：《${created.title}》`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "存入个人空间失败。", "error");
    } finally {
      setImporting(false);
    }
  }, [activeId, importing, onOpenImportedPage, toast]);

  const handlePick = useCallback(async () => {
    try {
      const result = await pickAndOpenLocalFiles();
      if (result.error) toast(result.error, "error");
    } catch (err) {
      toast(err instanceof Error ? err.message : "无法打开文件选择器。", "error");
    }
  }, [toast]);

  if (!activeId || !activeSummary) {
    return (
      <div className="local-ws">
        <div className="local-ws__empty">
          <span className="local-ws__empty-icon" aria-hidden="true">
            <FileCode2 size={22} />
          </span>
          <h2>本地 Markdown 文件空间</h2>
          <p>
            双击电脑上的 <code>.md</code> 文件会自动在此打开，与「个人空间」完全隔离。编辑后按 {saveHint} 直接写回原文件，关闭文档仅移出列表、绝不删除原文件。
          </p>
          <button type="button" className="local-ws__btn local-ws__btn--primary" onClick={() => void handlePick()}>
            <FolderPlus size={14} aria-hidden="true" />
            <span>打开本地 .md 文件…</span>
          </button>
        </div>
      </div>
    );
  }

  const summary = activeDoc?.summary ?? activeSummary;
  const dirty = Boolean(activeDoc?.dirty);
  const saving = Boolean(activeDoc?.saving);
  const missing = !summary.exists;
  const externalChanged = Boolean(activeDoc?.externalChanged);

  return (
    <div className="local-ws" data-local-workspace-id={activeId}>
      <header className="local-ws__bar">
        <div className="local-ws__path-group">
          <span
            className={`local-ws__status ${missing ? "local-ws__status--missing" : dirty ? "local-ws__status--dirty" : ""}`}
          >
            <span className="local-ws__status-dot" aria-hidden="true" />
            <span>{missing ? "原文件不存在" : saving ? "保存中…" : dirty ? "未保存" : "已保存"}</span>
          </span>
          <span className="local-ws__path" title={summary.path} data-testid="local-file-abs-path">
            {summary.path}
          </span>
          <Tooltip label="复制绝对路径">
            <button
              type="button"
              className="icon-btn"
              aria-label="复制绝对路径"
              onClick={() => void copyText(summary.path).then(() => toast("已复制文件路径", "success"))}
            >
              <Copy size={14} />
            </button>
          </Tooltip>
          <Tooltip label={revealLabel}>
            <button
              type="button"
              className="icon-btn"
              aria-label={revealLabel}
              onClick={() => void revealLocalFile(activeId).catch((err: unknown) => {
                toast(err instanceof Error ? err.message : "定位文件失败。", "error");
              })}
            >
              <FolderSearch size={14} />
            </button>
          </Tooltip>
        </div>

        <div className="local-ws__actions">
          <button
            type="button"
            className={`local-ws__btn ${dirty ? "local-ws__btn--primary" : ""}`}
            disabled={saving || (!dirty && !missing)}
            onClick={() => void handleSave(false)}
          >
            <Save size={13} aria-hidden="true" />
            <span>{saving ? "保存中…" : "保存"}</span>
            <kbd className="local-ws__kbd">{saveHint}</kbd>
          </button>
          <Tooltip label="复制到个人空间成为正式笔记">
            <button
              type="button"
              className="local-ws__btn"
              disabled={importing || (missing && !activeDoc?.page)}
              onClick={() => void handleImport()}
            >
              <FolderInput size={13} aria-hidden="true" />
              <span>{importing ? "存入中…" : "存入个人空间"}</span>
            </button>
          </Tooltip>
          <Tooltip label="关闭文档（不删除原文件）">
            <button
              type="button"
              className="local-ws__btn"
              aria-label="关闭文档"
              onClick={handleClose}
            >
              <X size={13} aria-hidden="true" />
              <span>关闭</span>
            </button>
          </Tooltip>
        </div>
      </header>

      {externalChanged ? (
        <div className="local-ws__banner" role="alert">
          <span className="local-ws__banner-text">
            <AlertTriangle size={15} aria-hidden="true" />
            <span>
              {activeDoc?.externalDisk && !activeDoc.externalDisk.exists
                ? "磁盘上的原文件已被移动或删除，可重新写入原路径或直接关闭。"
                : "磁盘上的原文件已被其他程序修改，请选择重新加载或覆盖保存。"}
            </span>
          </span>
          <span className="local-ws__banner-actions">
            {activeDoc?.externalDisk?.exists !== false ? (
              <button
                type="button"
                className="local-ws__btn"
                onClick={() => void selectAndLoadLocalFile(activeId, { forceReload: true }).then(() => {
                  toast("已重新加载磁盘版本", "success");
                })}
              >
                <RefreshCw size={12} aria-hidden="true" />
                <span>重新加载磁盘版本</span>
              </button>
            ) : null}
            <button
              type="button"
              className="local-ws__btn local-ws__btn--primary"
              disabled={saving}
              onClick={() => void handleSave(true)}
            >
              <span>覆盖原文件</span>
            </button>
          </span>
        </div>
      ) : null}

      <div className="local-ws__scroll">
        {activeDoc?.loading ? (
          <div className="page-loading" aria-busy="true">
            <span className="page-loading__line" />
            <span className="page-loading__line" />
            <span className="page-loading__line" />
          </div>
        ) : activeDoc?.error ? (
          <div className="local-ws__empty">
            <AlertTriangle size={22} />
            <h2>无法读取本地文件</h2>
            <p>{activeDoc.error}</p>
            <button
              type="button"
              className="local-ws__btn"
              onClick={() => void selectAndLoadLocalFile(activeId, { forceReload: true })}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>重试</span>
            </button>
          </div>
        ) : missing && !activeDoc?.page ? (
          <div className="local-ws__empty">
            <AlertTriangle size={22} />
            <h2>原文件已不存在</h2>
            <p>{summary.path}</p>
            <div className="local-ws__actions">
              <button
                type="button"
                className="local-ws__btn"
                onClick={() => void selectAndLoadLocalFile(activeId, { forceReload: true })}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>重新检查</span>
              </button>
              <button type="button" className="local-ws__btn local-ws__btn--primary" onClick={handleClose}>
                <X size={13} aria-hidden="true" />
                <span>从列表关闭</span>
              </button>
            </div>
          </div>
        ) : activeDoc?.page ? (
          <div className="local-ws__paper">
            {activeDoc.meta?.frontmatter ? (
              <div className="local-ws__frontmatter-note" title="保存时将原样保留文件开头的 YAML Frontmatter">
                已保留 YAML Frontmatter
              </div>
            ) : null}
            <DocumentEditor
              key={`${activeId}:${activeDoc.revision}`}
              page={activeDoc.page}
              standalone={{
                ariaLabel: `编辑本地文件 ${summary.name}`,
                onTreeChange: (nextTree) => updateLocalFileTree(activeId, nextTree),
                onShortcut: (event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                    void handleSave(false);
                    return true;
                  }
                  return false;
                },
              }}
            />
          </div>
        ) : null}
      </div>

      <UnsavedLocalCloseModal
        open={confirmClose}
        fileName={summary.name}
        saving={savingBeforeClose}
        onCancel={() => setConfirmClose(false)}
        onDiscardAndClose={() => {
          setConfirmClose(false);
          void closeLocalFile(activeId);
        }}
        onSaveAndClose={() => {
          setSavingBeforeClose(true);
          void saveLocalFile(activeId).then(async (res) => {
            setSavingBeforeClose(false);
            setConfirmClose(false);
            if (!res.ok) {
              toast(res.error, "error");
              return;
            }
            await closeLocalFile(activeId);
            toast("已保存并关闭", "success");
          });
        }}
      />
    </div>
  );
}
