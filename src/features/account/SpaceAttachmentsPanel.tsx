import { Download, Eye, FileText, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { downloadFileName, filePreviewKind, formatFileSize, type FileCategory } from "../../core/files";
import type { StoredFile } from "../../core/types";
import { FileCategoryIcon } from "../editor/FileIcon";
import { FilePreviewModal } from "../editor/FilePreviewModal";
import { errorMessage } from "./api";
import { downloadHrefFile, isDesktopWebView } from "../../platform/download";
import { buildScopeMediaUrl, requestForScope, wireScopeOf } from "../../platform/remote-mounts";
import "./space-attachments.css";

interface ScopeFilePageRef {
  id: string;
  title: string;
  archived: boolean;
}

interface ScopeFileItem {
  path: string;
  name: string;
  type: string;
  category: FileCategory;
  size: number;
  createdAt: string | null;
  pages: ScopeFilePageRef[];
  inChat: boolean;
  onlyInHistory: boolean;
}

interface ScopeFileListResponse {
  scope: string;
  totalCount: number;
  filteredCount: number;
  totalBytes: number;
  items: ScopeFileItem[];
  hasMore: boolean;
  nextOffset: number | null;
}

const CATEGORIES = [
  { value: "all", label: "全部" },
  { value: "image", label: "图片" },
  { value: "document", label: "文档" },
  { value: "media", label: "音视频" },
  { value: "archive", label: "压缩包" },
  { value: "other", label: "其他" },
] as const;

export function SpaceAttachmentsPanel({
  scope,
  spaces,
  onOpenPage,
}: {
  scope: string;
  spaces?: ReadonlyArray<{ id: string; label: string }>;
  onOpenPage?: (pageId: string) => void;
}) {
  const [activeScope, setActiveScope] = useState(scope);
  const [sort, setSort] = useState<"size_desc" | "created_desc">("size_desc");
  const [category, setCategory] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<ScopeFileListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [previewing, setPreviewing] = useState<ScopeFileItem | null>(null);

  useEffect(() => { setActiveScope(scope); }, [scope]);

  const load = useCallback(async (offset = 0, append = false) => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ sort, category, limit: "30", offset: String(offset) });
      if (query.trim()) params.set("q", query.trim());
      const res = await requestForScope<ScopeFileListResponse>(activeScope, `/api/files/${encodeURIComponent(wireScopeOf(activeScope))}/list?${params.toString()}`);
      setData((current) => (append && current ? { ...res, items: [...current.items, ...res.items] } : res));
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [activeScope, category, query, sort]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(0, false); }, query ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [load, query]);

  const fileUrl = useCallback((item: ScopeFileItem, download = false) => {
    const params = new URLSearchParams({ path: item.path });
    if (download) {
      params.set("download", "1");
      params.set("name", downloadFileName(item));
    }
    return buildScopeMediaUrl(activeScope, `/api/files/${encodeURIComponent(wireScopeOf(activeScope))}?${params.toString()}`);
  }, [activeScope]);

  const previewStored = useMemo<StoredFile | null>(() => {
    if (!previewing) return null;
    return {
      path: previewing.path,
      owner: "",
      ...(activeScope === "personal" ? {} : { space: activeScope }),
      name: previewing.name,
      size: previewing.size,
      type: previewing.type,
    };
  }, [activeScope, previewing]);

  return (
    <div className="space-files" data-testid="space-attachments-panel">
      <div className="settings-sec__head">
        <h2 className="settings-sec__title">空间附件</h2>
        <span className="settings-sec__hint">
          {data ? `共 ${data.totalCount} 个 · 去重占用 ${formatFileSize(data.totalBytes)}` : "正在统计…"}
        </span>
      </div>

      <div className="settings-card">
        <div className="space-files__toolbar">
          <div className="space-files__bar">
            {spaces && spaces.length > 1 ? (
              <select
                className="space-files__select"
                aria-label="选择空间"
                value={activeScope}
                onChange={(event) => setActiveScope(event.target.value)}
              >
                {spaces.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
            ) : null}
            <div className="space-files__search-wrap">
              <Search size={13} aria-hidden="true" />
              <input
                type="search"
                className="space-files__search"
                placeholder="搜索附件文件名…"
                aria-label="搜索附件文件名"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <select
              className="space-files__select"
              aria-label="附件排序方式"
              value={sort}
              onChange={(event) => setSort(event.target.value as "size_desc" | "created_desc")}
            >
              <option value="size_desc">按大小降序</option>
              <option value="created_desc">按上传时间</option>
            </select>
          </div>
          <div className="space-files__pills" role="radiogroup" aria-label="筛选附件类型">
            {CATEGORIES.map((item) => (
              <button
                key={item.value}
                type="button"
                role="radio"
                aria-checked={category === item.value}
                className={`space-files__pill${category === item.value ? " is-on" : ""}`}
                onClick={() => setCategory(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {error ? <div className="settings-row"><p className="account-error" role="alert" style={{ margin: 0 }}>{error}</p></div> : null}

        <ul className="space-files__list" aria-label="空间附件列表">
          {!loading && data && data.items.length === 0 ? (
            <li className="space-files__empty">当前筛选条件下暂无附件。</li>
          ) : null}
          {data?.items.map((item) => {
            const canPreview = Boolean(filePreviewKind(item));
            const dlUrl = fileUrl(item, true);
            return (
              <li key={item.path} className="space-files__row">
                <FileCategoryIcon file={item} size={17} />
                <div className="space-files__meta">
                  <div className="space-files__head">
                    <span className="space-files__name" title={item.name}>{item.name}</span>
                    <span className="space-files__size">{formatFileSize(item.size)}</span>
                  </div>
                  <div className="space-files__refs">
                    {item.pages.map((ref) => (
                      onOpenPage ? (
                        <button
                          key={ref.id}
                          type="button"
                          className="space-files__ref-btn"
                          title={`打开页面：${ref.title}`}
                          onClick={() => onOpenPage(ref.id)}
                        >
                          <FileText size={11} aria-hidden="true" />
                          <span>{ref.title}{ref.archived ? "（回收站）" : ""}</span>
                        </button>
                      ) : (
                        <span key={ref.id} className="space-files__badge">{ref.title}</span>
                      )
                    ))}
                    {item.inChat ? <span className="space-files__badge">页面聊天室</span> : null}
                    {item.onlyInHistory ? <span className="space-files__badge">仅历史版本引用</span> : null}
                    {!item.pages.length && !item.inChat && !item.onlyInHistory ? (
                      <span className="space-files__badge">未引用（等待回收）</span>
                    ) : null}
                  </div>
                </div>
                <div className="space-files__actions">
                  {canPreview ? (
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`预览 ${item.name}`}
                      title="预览"
                      onClick={() => setPreviewing(item)}
                    >
                      <Eye size={14} />
                    </button>
                  ) : null}
                  <a
                    className="icon-btn"
                    href={dlUrl}
                    download={downloadFileName(item)}
                    aria-label={`下载 ${item.name}`}
                    title="下载"
                    onClick={(event) => {
                      if (!isDesktopWebView()) return;
                      event.preventDefault();
                      void downloadHrefFile(dlUrl, downloadFileName(item), { scope: activeScope, path: item.path }).catch((reason) => {
                        setError(reason instanceof Error ? reason.message : "下载附件失败");
                      });
                    }}
                  >
                    <Download size={14} />
                  </a>
                </div>
              </li>
            );
          })}
        </ul>

        {data?.hasMore && data.nextOffset !== null ? (
          <div className="space-files__more">
            <button type="button" className="btn btn--soft" disabled={loading} onClick={() => void load(data.nextOffset!, true)}>
              {loading ? "加载中…" : "加载更多附件"}
            </button>
          </div>
        ) : null}
      </div>

      {previewing && previewStored ? (
        <FilePreviewModal
          file={previewStored}
          streamUrl={fileUrl(previewing, false)}
          downloadUrl={fileUrl(previewing, true)}
          onClose={() => setPreviewing(null)}
        />
      ) : null}
    </div>
  );
}
