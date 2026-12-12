import { Download, Eye, Paperclip, Replace, RotateCw, Trash2, X } from "lucide-react";
import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { AudioPlayer } from "../../components/AudioPlayer";
import { fileCategory, filePreviewKind, formatFileSize, normalizeStoredFile } from "../../core/files";
import type { Block, StoredFile } from "../../core/types";
import { FileCategoryIcon } from "./FileIcon";
import { peekFileUrl, type ShownFile } from "./file-store";

export type UploadState = "uploading" | "failed";

/** What a file block asks of its editor. */
export interface MediaActions {
  /** The file's bytes on screen, held for the view until it lets go. */
  showFile(file: StoredFile, which: "page" | "original"): ShownFile;
  /** Direct streaming URL for inline media players (e.g. audio blocks). */
  fileStreamUrl?(file: StoredFile, options?: { download?: boolean }): string | null;
  pickFile(block: Block): void;
  downloadFile(block: Block): void;
  previewFile?(file: StoredFile): void;
  deleteFileBlock?(block: Block): void;
  retryUpload(block: Block): void;
  cancelUpload?(block: Block): void;
}

/** The picture's bytes as a URL: at once when this session has them, else
 *  once they are read. `failed` after the reads have given up. */
export function useFileUrl(file: StoredFile | undefined, which: "page" | "original", actions: Pick<MediaActions, "showFile">) {
  const [state, setState] = useState<{ key: string; url: string | null; failed: boolean }>({ key: "", url: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  const key = file ? `${file.space ?? ""}:${file.owner}:${file.path}:${which === "page" ? file.preview ?? "" : ""}:${attempt}` : "";
  const peeked = file ? peekFileUrl(file, which) : null;
  useEffect(() => {
    if (!file) return;
    const shown = actions.showFile(file, which);
    let live = true;
    shown.ready
      .then((url) => { if (live) setState({ key, url, failed: false }); })
      .catch(() => { if (live) setState({ key, url: null, failed: true }); });
    return () => {
      live = false;
      shown.release();
    };
    // `key` names everything about the file that decides what is read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const current = state.key === key ? state : { url: null, failed: false };
  return {
    url: current.url ?? peeked,
    failed: current.failed && !peeked,
    retry: () => setAttempt((count) => count + 1),
  };
}

/** Notion's two edge handles, for a picture or a card: a drag on either one
 *  sizes `figure` — about its centre when its column centres it, else from
 *  the edge it stands against — drawn as the pointer moves, written
 *  once, when it is let go — between `least` and `most` (and never past its
 *  column, the figure's parent). `done` gets the width, or `undefined` at
 *  the size the figure has with none (`natural`, from the column's width),
 *  so a figure dragged back to its own size keeps no number. The pointer is
 *  the handle's for the whole drag, and a frame inside the figure (a
 *  player) takes none of it while `is-resizing`. */
export function dragEdge(
  event: ReactPointerEvent<HTMLElement>,
  side: "left" | "right",
  figure: HTMLElement | null,
  { least, most = Infinity, natural, done }: { least: number; most?: number; natural(column: number): number; done(width: number | undefined): void },
) {
  const column = figure?.parentElement;
  if (!figure || !column || event.button !== 0 || event.pointerType === "touch") return;
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget;
  const pointer = event.pointerId;
  try {
    handle.setPointerCapture(pointer);
  } catch {
    // A pointer the browser no longer has: the window's listeners serve.
  }
  const startX = event.clientX;
  const startWidth = figure.getBoundingClientRect().width;
  const columnWidth = column.getBoundingClientRect().width;
  const widest = Math.min(most, columnWidth);
  const narrowest = Math.min(least, widest);
  const own = Math.min(natural(columnWidth), widest);
  const centred = getComputedStyle(column).alignItems === "center";
  let next = startWidth;
  figure.classList.add("is-resizing");
  const move = (moveEvent: PointerEvent) => {
    const delta = (moveEvent.clientX - startX) * (side === "right" ? 1 : -1) * (centred ? 2 : 1);
    next = Math.round(Math.min(widest, Math.max(narrowest, startWidth + delta)));
    figure.style.width = `${next}px`;
  };
  const finish = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    try {
      handle.releasePointerCapture(pointer);
    } catch {
      // Already let go.
    }
    figure.classList.remove("is-resizing");
    if (Math.abs(next - startWidth) >= 1) done(Math.abs(next - own) <= 2 ? undefined : next);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", finish);
  window.addEventListener("pointercancel", finish);
}

/** Notion's empty file block: a grey bar that asks for the file. */
function EmptyMedia({ block, readOnly, actions }: { block: Block; readOnly: boolean; actions: MediaActions }) {
  return (
    <button type="button" className="block__media-empty" disabled={readOnly} onClick={() => actions.pickFile(block)}>
      <Paperclip size={18} />
      <span>Add a file</span>
    </button>
  );
}

/** A file block: its name and size on one quiet row; clicking previews or saves it. */
export function FileBlock({
  block,
  readOnly,
  upload,
  progress,
  actions,
}: {
  block: Block;
  readOnly: boolean;
  upload?: UploadState;
  progress?: number;
  actions: MediaActions;
}) {
  const file = normalizeStoredFile(block.file);
  if (!file) return <EmptyMedia block={block} readOnly={readOnly} actions={actions} />;
  if (fileCategory(file) === "audio") {
    const streamUrl = actions.fileStreamUrl?.(file) ?? null;
    const statusNode = upload === "uploading" ? (
      <>
        <span className="spinner" aria-hidden="true" />
        <span>上传中{typeof progress === "number" ? ` ${progress}%` : "…"}</span>
        {actions.cancelUpload ? (
          <button type="button" className="icon-btn icon-btn--sm" aria-label="取消上传" title="取消上传" onClick={() => actions.cancelUpload?.(block)}>
            <X size={13} />
          </button>
        ) : null}
      </>
    ) : upload === "failed" ? (
      <>
        <span>上传失败</span>
        <button type="button" className="btn" onClick={() => actions.retryUpload(block)}><RotateCw size={12} />重试</button>
      </>
    ) : null;
    return (
      <AudioPlayer
        file={file}
        src={streamUrl}
        onDownload={() => actions.downloadFile(block)}
        status={statusNode}
        actions={!upload && !readOnly ? (
          <>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label="替换音频"
              title="替换音频"
              onClick={() => actions.pickFile(block)}
            >
              <Replace size={13} />
            </button>
            {actions.deleteFileBlock ? (
              <button
                type="button"
                className="icon-btn icon-btn--sm is-danger"
                aria-label="删除音频"
                title="删除音频"
                onClick={() => actions.deleteFileBlock?.(block)}
              >
                <Trash2 size={13} />
              </button>
            ) : null}
          </>
        ) : null}
      />
    );
  }
  const canPreview = Boolean(actions.previewFile && filePreviewKind(file));
  const onOpen = () => {
    if (canPreview) actions.previewFile?.(file);
    else actions.downloadFile(block);
  };
  return (
    <div className="block__file" contentEditable={false}>
      <button
        type="button"
        className="block__file-open"
        title={canPreview ? `预览 ${file.name}` : `下载 ${file.name}`}
        onClick={onOpen}
      >
        <FileCategoryIcon file={file} size={16} className="block__file-icon" />
        <span className="block__file-name">{file.name}</span>
        <span className="block__file-size">{formatFileSize(file.size)}</span>
      </button>
      {upload ? null : (
        <span className="block__file-actions">
          {canPreview ? (
            <button type="button" className="icon-btn block__file-replace" aria-label="预览文件" title="预览" onClick={() => actions.previewFile?.(file)}>
              <Eye size={14} />
            </button>
          ) : null}
          <button type="button" className="icon-btn block__file-replace" aria-label="下载文件" title="下载" onClick={() => actions.downloadFile(block)}>
            <Download size={14} />
          </button>
          {readOnly ? null : (
            <button type="button" className="icon-btn block__file-replace" aria-label="替换文件" title="替换文件" onClick={() => actions.pickFile(block)}>
              <Replace size={14} />
            </button>
          )}
        </span>
      )}
      {upload === "uploading" ? (
        <span className="block__file-status" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>上传中{typeof progress === "number" ? ` ${progress}%` : "…"}</span>
          {actions.cancelUpload ? (
            <button type="button" className="icon-btn" aria-label="取消上传" title="取消上传" onClick={() => actions.cancelUpload?.(block)}>
              <X size={13} />
            </button>
          ) : null}
        </span>
      ) : null}
      {upload === "failed" ? (
        <span className="block__file-status is-failed" role="alert">
          上传失败
          <button type="button" className="btn" onClick={() => actions.retryUpload(block)}><RotateCw size={13} />重试</button>
        </span>
      ) : null}
    </div>
  );
}

/* The picture viewer itself lives in ImageViewer.tsx — its own file, its
   own concerns: the zoom, the pan and the marks are no longer this block's
   to keep among the embeds. */
