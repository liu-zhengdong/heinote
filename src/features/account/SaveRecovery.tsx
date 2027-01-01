import { Check, CircleAlert, Copy, Download, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import {
  addRecovery,
  buildRecoverySections,
  extractRecoverySegments,
  formatRecoveryMarkdown,
  formatRecoveryPlainText,
  getRecentlyRecovered,
  getRecovery,
  markRecovered,
  recoverySegmentFingerprint,
  removeRecoveryEntries,
  type RecoveryDraft,
  type RecoveryEntry,
  type RecoverySection,
} from "../../collaboration/recovery";
import { copyText } from "../../core/clipboard";
import { saveExportFile } from "../../platform/download";
import { ApiError, request } from "../../platform/http";
import { useSession } from "./AuthGate";
import "../collaboration/collaboration.css";

const RECOVERY_PAGE_TITLE = "恢复草稿";
const COALESCE_MS = 120;
const OP_CHUNK_SIZE = 90;

interface PageSummaryItem { id: string; title: string; kind: string; spaceId?: string; shelved?: boolean; trashed?: boolean }
interface PageDetailItem {
  id: string;
  trashed?: boolean;
  page?: { shelved?: boolean; share_space_id?: string };
  collaboration?: { scope?: string; epoch?: string; revision?: string };
}

function conciseToastSummary(entries: readonly RecoveryEntry[]): string {
  const joined = entries.map((entry) => entry.message).join(" ");
  if (/权限|撤销|查看|归档/.test(joined)) return `原页面暂无写入权限，内容已自动存到「${RECOVERY_PAGE_TITLE}」`;
  if (/移除|删除/.test(joined)) return `段落已被移除，内容已自动存到「${RECOVERY_PAGE_TITLE}」`;
  if (/结构|版本|位置/.test(joined)) return `页面结构已变化，输入中的文字已自动存到「${RECOVERY_PAGE_TITLE}」`;
  return `部分文字未能保存到原页面，已自动存到「${RECOVERY_PAGE_TITLE}」`;
}

function deterministicRequestId(prefix: string, ids: readonly string[]): string {
  const raw = ids.join(",");
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}:${(ids[0] ?? "batch").slice(0, 36)}:${(hash >>> 0).toString(36)}`;
}

function isActivePersonalPage(detail: PageDetailItem): boolean {
  return (
    detail.collaboration?.scope === "personal"
    && !detail.trashed
    && !detail.page?.shelved
    && !detail.page?.share_space_id
  );
}

function buildLiteralAppendOps(sections: readonly RecoverySection[]): Array<Record<string, unknown>> {
  const ops: Array<Record<string, unknown>> = [];
  for (const section of sections) {
    ops.push({ type: "insert_block", kind: "divider" });
    ops.push({ type: "insert_block", kind: "heading3", text: section.heading });
    if (section.reasons.length) ops.push({ type: "insert_block", kind: "quote", text: section.reasons.join("；") });
    for (const line of section.lines) ops.push({ type: "insert_block", kind: "text", text: line });
  }
  return ops;
}

async function appendOrCreatePersonalRecoveryPage(
  sections: readonly RecoverySection[],
  batchIds: readonly string[],
): Promise<string> {
  const list = await request<PageSummaryItem[]>("/api/v1/pages?summary=1&space=personal&parentId=top");
  const existingId = list.find(
    (item) => item.kind === "document" && item.title === RECOVERY_PAGE_TITLE && !item.trashed && !item.shelved && (!item.spaceId || item.spaceId === "personal"),
  )?.id ?? null;

  if (existingId) {
    const allOps = buildLiteralAppendOps(sections);
    let sentOffset = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let detail: PageDetailItem;
      try {
        detail = await request<PageDetailItem>(`/api/v1/pages/${encodeURIComponent(existingId)}`);
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 404) break;
        throw reason;
      }
      if (!isActivePersonalPage(detail)) break;
      let epoch = detail.collaboration?.epoch;
      let baseRevision = detail.collaboration?.revision;
      if (!epoch || !baseRevision) break;
      try {
        for (let offset = sentOffset; offset < allOps.length; offset += OP_CHUNK_SIZE) {
          const updated: PageDetailItem = await request<PageDetailItem>(`/api/v1/pages/${encodeURIComponent(existingId)}/operations`, {
            method: "POST",
            body: JSON.stringify({
              requestId: deterministicRequestId(`rec-op-${offset}`, batchIds),
              epoch,
              baseRevision,
              mode: "apply",
              operations: allOps.slice(offset, offset + OP_CHUNK_SIZE),
            }),
          });
          sentOffset = offset + OP_CHUNK_SIZE;
          epoch = updated.collaboration?.epoch ?? epoch;
          baseRevision = updated.collaboration?.revision ?? baseRevision;
        }
        return existingId;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 404) break;
        if (reason instanceof ApiError && reason.status === 409 && attempt === 0) continue;
        throw reason;
      }
    }
  }
  const created = await request<{ id: string }>("/api/v1/pages", {
    method: "POST",
    body: JSON.stringify({
      requestId: deterministicRequestId("rec-new", batchIds),
      scope: "personal",
      title: RECOVERY_PAGE_TITLE,
      text: formatRecoveryPlainText(sections),
    }),
  });
  return created.id;
}

async function withRecoveryLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(`heinote:recovery:${userId}`, fn);
  }
  return fn();
}

function RecoveryFallbackCard({
  entries,
  reason,
  resolveTitle,
  onClear,
}: {
  entries: RecoveryEntry[];
  reason: string;
  resolveTitle: (pageId: string) => string | undefined;
  onClear(ids: string[]): void;
}) {
  const { toast } = useUi();
  const [copied, setCopied] = useState(false);
  const [backedUp, setBackedUp] = useState(false);
  const [discardArmed, setDiscardArmed] = useState(false);

  const segments = extractRecoverySegments(entries);
  const markdown = formatRecoveryMarkdown(entries, resolveTitle);
  if (!segments.length || !markdown) return null;

  const handleCopy = () => {
    void copyText(markdown).then(() => {
      setCopied(true); setBackedUp(true); setDiscardArmed(false);
      toast("已复制未保存文字", "success");
    }).catch(() => toast("复制失败，请尝试下载 Markdown", "error"));
  };
  const handleDownload = () => {
    void saveExportFile(new Blob([markdown], { type: "text/markdown;charset=utf-8" }), "notes-unsaved-draft.md")
      .then((result) => {
        if (result.status === "cancelled") return;
        setBackedUp(true); setDiscardArmed(false);
        toast(result.path ? `草稿已保存到 ${result.path}` : "已下载恢复草稿（Markdown）", "success");
      })
      .catch((err) => toast(err instanceof Error ? err.message : "下载失败，请重试", "error"));
  };
  const handleDiscard = () => {
    if (!backedUp && !discardArmed) { setDiscardArmed(true); return; }
    onClear(entries.map((entry) => entry.id));
  };

  return (
    <div className="recovery-fallback" role="region" aria-label="未保存文字兜底">
      <div className="recovery-fallback__head">
        <CircleAlert size={15} aria-hidden className="recovery-fallback__icon" />
        <strong className="recovery-fallback__title">部分文字未能自动保存</strong>
        <span className="recovery-fallback__count">{segments.length} 段</span>
      </div>
      <p className="recovery-fallback__reason">{reason}</p>
      <p className="recovery-fallback__preview">{segments[0].text}</p>
      <div className="recovery-fallback__actions">
        <button type="button" className="recovery-fallback__btn is-primary" onClick={handleCopy}>
          {copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
          {copied ? "已复制" : "复制全文"}
        </button>
        <button type="button" className="recovery-fallback__btn" onClick={handleDownload}>
          <Download size={13} aria-hidden />
          下载 Markdown
        </button>
        <button type="button" className={`recovery-fallback__btn${discardArmed ? " is-danger" : ""}`} onClick={handleDiscard}>
          <Trash2 size={13} aria-hidden />
          {discardArmed ? "确认放弃" : "放弃"}
        </button>
      </div>
    </div>
  );
}

/**
 * Quiet background recovery coordinator (Direction A):
 * Auto-appends genuine unsaved text verbatim into the user's personal「恢复草稿」page
 * with a gentle jump toast; only mounts `RecoveryFallbackCard` when the
 * personal space itself cannot be written.
 */
export function SaveRecovery() {
  const workspace = useWorkspace();
  const { toast } = useUi();
  const { user } = useSession();
  const platformId = workspace.platform?.bootstrap.user.id;
  const userId = user?.id && (!platformId || platformId === user.id) ? user.id : null;

  const [state, setState] = useState<{ userId: string | null; entries: RecoveryEntry[] }>({ userId: null, entries: [] });
  const [fallback, setFallback] = useState<{ ids: string[]; reason: string }>({ ids: [], reason: "" });

  const identity = useRef(userId);
  identity.current = userId;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const failedIdsRef = useRef(new Set<string>());
  const drainingRef = useRef(false);
  const drainTimerRef = useRef<number | null>(null);

  useEffect(() => {
    failedIdsRef.current.clear();
    drainingRef.current = false;
    if (drainTimerRef.current !== null) { window.clearTimeout(drainTimerRef.current); drainTimerRef.current = null; }
    setFallback({ ids: [], reason: "" });

    const refresh = () => setState({ userId, entries: userId ? getRecovery(userId) : [] });
    refresh();
    const onChanged = (event: Event) => { if ((event as CustomEvent<{ userId?: string }>).detail?.userId === userId) refresh(); };
    const onRefused = (event: Event) => {
      if (!userId) return;
      const detail = (event as CustomEvent<RecoveryDraft & { userId?: string }>).detail;
      if (!detail || (detail.userId && detail.userId !== userId) || typeof detail.message !== "string") return;
      if (!detail.id || !getRecovery(userId).some((entry) => entry.id === detail.id)) addRecovery(userId, detail);
      refresh();
    };
    const onStorage = (event: StorageEvent) => { if (userId && event.key === `notes:recovery:${userId}`) refresh(); };
    window.addEventListener("notes:recovery-changed", onChanged);
    window.addEventListener("notes:save-refused", onRefused);
    window.addEventListener("storage", onStorage);
    return () => {
      if (drainTimerRef.current !== null) window.clearTimeout(drainTimerRef.current);
      window.removeEventListener("notes:recovery-changed", onChanged);
      window.removeEventListener("notes:save-refused", onRefused);
      window.removeEventListener("storage", onStorage);
    };
  }, [userId, platformId]);

  useEffect(() => {
    if (!userId || state.userId !== userId || !state.entries.length) return;
    if (!state.entries.some((entry) => !failedIdsRef.current.has(entry.id)) || drainingRef.current) return;

    if (drainTimerRef.current !== null) window.clearTimeout(drainTimerRef.current);
    drainTimerRef.current = window.setTimeout(() => {
      drainTimerRef.current = null;
      if (drainingRef.current || identity.current !== userId) return;
      drainingRef.current = true;
      void withRecoveryLock(userId, async () => {
        for (;;) {
          if (identity.current !== userId) return;
          const current = getRecovery(userId)
            .filter((entry) => !failedIdsRef.current.has(entry.id))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
          if (!current.length) return;

          const recentSet = getRecentlyRecovered(userId);
          const freshSegments = extractRecoverySegments(current).filter(
            (seg) => !recentSet.has(recoverySegmentFingerprint(seg)),
          );
          const batchIds = current.map((entry) => entry.id);
          const resolveTitle = (pageId: string) => workspaceRef.current.document?.state.pages[pageId]?.title;
          const sections = freshSegments.length ? buildRecoverySections(current, resolveTitle, recentSet) : [];
          if (!sections.length) {
            removeRecoveryEntries(userId, batchIds);
            continue;
          }
          try {
            const pageId = await appendOrCreatePersonalRecoveryPage(sections, batchIds);
            if (identity.current !== userId) return;
            markRecovered(userId, freshSegments.map(recoverySegmentFingerprint));
            removeRecoveryEntries(userId, batchIds);
            toastRef.current(conciseToastSummary(current), "info", {
              action: { label: "去查看", onClick: () => { void workspaceRef.current.openLocatedPage(pageId); } },
            });
          } catch (reason) {
            if (identity.current !== userId) return;
            for (const id of batchIds) failedIdsRef.current.add(id);
            setFallback((prev) => ({
              ids: [...new Set([...prev.ids, ...batchIds])],
              reason: reason instanceof Error && reason.message ? reason.message : "个人空间暂不可写入",
            }));
            return;
          }
        }
      }).finally(() => {
        drainingRef.current = false;
      });
    }, COALESCE_MS);
  }, [state, userId]);

  const fallbackEntries = (state.userId === userId ? state.entries : [])
    .filter((entry) => fallback.ids.includes(entry.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!userId || !fallbackEntries.length) return null;

  return (
    <RecoveryFallbackCard
      entries={fallbackEntries}
      reason={fallback.reason}
      resolveTitle={(pageId) => workspace.document?.state.pages[pageId]?.title}
      onClear={(ids) => {
        for (const id of ids) failedIdsRef.current.delete(id);
        removeRecoveryEntries(userId, ids);
        setFallback({ ids: [], reason: "" });
      }}
    />
  );
}
