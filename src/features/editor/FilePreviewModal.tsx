import { Check, Copy, Download, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AudioPlayer } from "../../components/AudioPlayer";
import { copyText } from "../../core/clipboard";
import { downloadFileName, filePreviewKind, formatFileSize } from "../../core/files";
import type { StoredFile } from "../../core/types";
import { FileCategoryIcon } from "./FileIcon";
import "./file-preview.css";

export function FilePreviewModal({
  file,
  streamUrl,
  downloadUrl,
  readBlob,
  onDownload,
  onClose,
}: {
  file: StoredFile;
  streamUrl: string;
  downloadUrl?: string;
  readBlob?: () => Promise<Blob>;
  onDownload?(): void;
  onClose(): void;
}) {
  const kind = filePreviewKind(file);
  const [loading, setLoading] = useState(kind === "pdf" || kind === "text");
  const [error, setError] = useState<string | null>(null);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (kind !== "pdf" && kind !== "text") {
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError(null);
    setPdfUrl(null);
    setTextContent(null);

    const load = async () => {
      const isCrossOrigin = /^https?:\/\//i.test(streamUrl)
        && typeof window !== "undefined"
        && !streamUrl.startsWith(window.location.origin);
      const blob = readBlob
        ? await readBlob()
        : await fetch(streamUrl, { credentials: isCrossOrigin ? "omit" : "same-origin" }).then((res) => {
          if (!res.ok) throw new Error("无法加载附件内容");
          return res.blob();
        });
      if (cancelled) return;
      if (kind === "pdf") {
        objectUrl = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
        setPdfUrl(objectUrl);
      } else {
        setTextContent(await blob.text());
      }
      setLoading(false);
    };

    void load().catch((reason: unknown) => {
      if (cancelled) return;
      setError(reason instanceof Error ? reason.message : "预览加载失败");
      setLoading(false);
    });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.path, kind, readBlob, streamUrl]);

  const handleCopy = () => {
    if (textContent === null) return;
    void copyText(textContent).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  const filename = downloadFileName(file);
  const triggerDownload = () => {
    if (onDownload) {
      onDownload();
      return;
    }
    if (!downloadUrl) return;
    const link = document.createElement("a");
    link.href = downloadUrl;
    link.download = filename;
    link.rel = "noopener";
    document.body.append(link);
    link.click();
    link.remove();
  };

  const modal = (
    <div
      className="file-preview__backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`file-preview__dialog ${kind ? `file-preview__dialog--${kind}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${file.name}`}
      >
        <div className="file-preview__header">
          <FileCategoryIcon file={file} size={18} />
          <div className="file-preview__title-wrap">
            <h2 className="file-preview__title" title={file.name}>{file.name}</h2>
            <span className="file-preview__size">{formatFileSize(file.size)}</span>
          </div>
          <div className="file-preview__actions">
            {kind === "text" && textContent !== null ? (
              <button type="button" className="btn btn--ghost" onClick={handleCopy}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>{copied ? "已复制" : "复制"}</span>
              </button>
            ) : null}
            <button type="button" className="btn btn--ghost" onClick={triggerDownload}>
              <Download size={14} />
              <span>下载</span>
            </button>
            <button type="button" className="icon-btn" aria-label="关闭预览" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="file-preview__body">
          {loading ? (
            <div className="file-preview__state" role="status">
              <span className="spinner" aria-hidden="true" />
              <span>正在加载预览…</span>
            </div>
          ) : error ? (
            <div className="file-preview__state" role="alert">
              <span>{error}</span>
              <button type="button" className="btn" onClick={triggerDownload}>
                <Download size={14} />
                <span>下载原文件</span>
              </button>
            </div>
          ) : kind === "pdf" && pdfUrl ? (
            <iframe className="file-preview__frame" title={file.name} src={pdfUrl} />
          ) : kind === "video" ? (
            <video className="file-preview__video" controls playsInline preload="metadata" src={streamUrl} />
          ) : kind === "audio" ? (
            <div className="file-preview__audio-wrap">
              <AudioPlayer
                file={file}
                src={streamUrl}
                downloadHref={downloadUrl}
                onDownload={onDownload}
              />
            </div>
          ) : kind === "text" && textContent !== null ? (
            <pre className="file-preview__code"><code>{textContent}</code></pre>
          ) : (
            <div className="file-preview__state">
              <span>当前文件类型暂不支持在线预览。</span>
              <button type="button" className="btn" onClick={triggerDownload}>
                <Download size={14} />
                <span>下载原文件</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : null;
}
