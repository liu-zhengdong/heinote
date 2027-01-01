import { uuid } from "../core/ids";
import { parseBlockRecordId } from "../platform/record-ids";
import { sha256Hex } from "./ot/sha256";

export interface RecoveryDraft {
  id?: string;
  message: string;
  writes?: unknown[];
  documents?: unknown[];
  batches?: unknown[];
  createdAt?: string;
  /** Drafts with the same dedupe key merge into one entry instead of a list
   *  that grows with every refused write (for example a denied scope). */
  dedupe?: string;
}

export interface RecoveryEntry extends RecoveryDraft {
  id: string;
  createdAt: string;
  persisted: boolean;
}

export interface RecoverySegment {
  pageId?: string;
  label: string;
  text: string;
}

export interface RecoverySection {
  heading: string;
  reasons: string[];
  lines: string[];
}

const memory = new Map<string, RecoveryEntry[]>();
const seenMemory = new Map<string, Map<string, number>>();
const utf8 = new TextEncoder();
const key = (userId: string) => `notes:recovery:${userId}`;
const seenKey = (userId: string) => `notes:recovery-seen:${userId}`;
const SEEN_TTL_MS = 60_000;
const NON_CONTENT_COLLECTIONS = new Set(["workspace_settings", "versions", "page_events"]);
const PREFIXED_LABELS = new Set(["页名", "表格单元格", "属性"]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function mentionText(mention: Record<string, unknown>): string {
  if (mention.kind === "date") return String(mention.date ?? "[日期]");
  if (mention.kind === "image") return "[图片]";
  if (mention.kind === "file") return `[文件：${isRecord(mention.file) ? String(mention.file.name ?? "附件") : "附件"}]`;
  if (mention.kind === "equation") return String(mention.expression ?? "[公式]");
  return `[页面：${String(mention.page_id ?? "提及")}]`;
}

function runText(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value.map((run) => {
    if (!isRecord(run)) return "";
    const mention = isRecord(run.embed) && isRecord(run.embed.mention)
      ? run.embed.mention
      : isRecord(run.mention) ? run.mention : null;
    return mention ? mentionText(mention) : (typeof run.text === "string" ? run.text : "");
  }).join("");
}

function opInsertedText(ops: unknown): string {
  if (!Array.isArray(ops)) return "";
  return ops.map((step) => {
    if (!isRecord(step) || step.insert === undefined) return "";
    if (typeof step.insert === "string") return step.insert;
    if (isRecord(step.insert) && isRecord(step.insert.embed) && isRecord(step.insert.embed.mention)) {
      return mentionText(step.insert.embed.mention);
    }
    return "";
  }).join("");
}

const fieldLabel = (fieldKey: string): string =>
  fieldKey.endsWith("/title_content") ? "页名" : fieldKey.includes("/cells/") ? "表格单元格" : "正文";

function fieldPageId(fieldKey: string): string | undefined {
  const [collection, rawId] = fieldKey.split("/");
  if (!rawId) return undefined;
  try {
    const decoded = decodeURIComponent(rawId);
    return collection === "pages" ? decoded : collection === "blocks" ? parseBlockRecordId(decoded)?.pageId : undefined;
  } catch {
    return undefined;
  }
}

type SegmentSink = (pageId: string | undefined, label: string, text: string) => void;

function extractTableCells(table: unknown, baseTable: unknown, pageId: string | undefined, add: SegmentSink): void {
  if (!isRecord(table) || !isRecord(table.rows)) return;
  const baseRows = isRecord(baseTable) && isRecord(baseTable.rows) ? baseTable.rows : undefined;
  for (const [rowId, row] of Object.entries(table.rows)) {
    if (!isRecord(row) || !isRecord(row.cells)) continue;
    const baseCells = baseRows && isRecord(baseRows[rowId]) && isRecord(baseRows[rowId].cells)
      ? (baseRows[rowId].cells as Record<string, unknown>) : undefined;
    for (const [colId, cell] of Object.entries(row.cells)) {
      const nextText = runText(cell);
      if (nextText.trim() && (!baseCells || nextText !== runText(baseCells[colId]))) add(pageId, "表格单元格", nextText);
    }
  }
}

function extractWrite(write: unknown, add: SegmentSink): void {
  if (!isRecord(write) || write.action === "delete") return;
  const collection = typeof write.collection === "string" ? write.collection : "";
  if (NON_CONTENT_COLLECTIONS.has(collection)) return;
  const isPatch = write.action === "patch";
  const payload = isPatch ? write.patch : (write.value ?? write);
  const base = isPatch && isRecord(write.base) ? write.base : undefined;
  if (!isRecord(payload)) return;

  const id = typeof write.id === "string" ? write.id : "";
  const pageId = collection === "pages"
    ? (id || undefined)
    : collection === "blocks"
      ? (parseBlockRecordId(id)?.pageId ?? (typeof payload.page === "string" ? payload.page : undefined))
      : undefined;

  const addIfChanged = (label: string, nextText: string, prevText?: string) => {
    if (nextText.trim() && (prevText === undefined || nextText !== prevText)) add(pageId, label, nextText);
  };
  if ("title_content" in payload) addIfChanged("页名", runText(payload.title_content), base ? runText(base.title_content) : undefined);
  if ("content" in payload) addIfChanged("正文", runText(payload.content), base ? runText(base.content) : undefined);
  if ("table" in payload) extractTableCells(payload.table, base?.table, pageId, add);
  if (isRecord(payload.properties)) {
    const baseProps = isRecord(base?.properties) ? base.properties : undefined;
    for (const [propId, val] of Object.entries(payload.properties)) {
      if (typeof val === "string" && val !== "true" && val !== "false") {
        addIfChanged("属性", val, baseProps ? String(baseProps[propId] ?? "") : undefined);
      }
    }
  }
  if (typeof payload.title === "string") addIfChanged("页名", payload.title, base ? String(base.title ?? "") : undefined);
  if (typeof payload.text === "string") addIfChanged("文字", payload.text, base ? String(base.text ?? "") : undefined);
}

function extractPageOps(pageOps: unknown, add: SegmentSink): void {
  if (!Array.isArray(pageOps)) return;
  for (const sub of pageOps) {
    if (!isRecord(sub)) continue;
    const subPageId = typeof sub.pageId === "string" ? sub.pageId : undefined;
    const covered = new Set<string>();
    if (isRecord(sub.fallbackFields)) {
      for (const [fieldKey, intent] of Object.entries(sub.fallbackFields)) {
        if (!isRecord(intent) || !Array.isArray(intent.next)) continue;
        covered.add(fieldKey);
        const nextText = runText(intent.next);
        const baseText = Array.isArray(intent.base) ? runText(intent.base) : undefined;
        if (nextText.trim() && (baseText === undefined || nextText !== baseText)) {
          add(subPageId ?? fieldPageId(fieldKey), fieldLabel(fieldKey), nextText);
        }
      }
    }
    if (!Array.isArray(sub.ops)) continue;
    for (const op of sub.ops) {
      if (!isRecord(op)) continue;
      if (op.type === "text" && typeof op.field === "string" && !covered.has(op.field)) {
        add(subPageId ?? fieldPageId(op.field), fieldLabel(op.field), opInsertedText(op.ops));
      } else if (op.type === "create_block" && isRecord(op.block)) {
        add(subPageId, "正文", runText(op.block.content));
        extractTableCells(op.block.table, undefined, subPageId, add);
      } else if (op.type === "set_block_fields" && isRecord(op.patch)) {
        add(subPageId, "正文", runText(op.patch.content));
        extractTableCells(op.patch.table, undefined, subPageId, add);
      }
    }
  }
}

/** Irreversible SHA-256 content digest for cross-tab deduplication (never stores plaintext). */
export function recoverySegmentFingerprint(seg: Pick<RecoverySegment, "pageId" | "text">): string {
  return sha256Hex(utf8.encode(`${seg.pageId ?? ""}\0${seg.text.trim()}`));
}

/** Extract substantial, deduplicated non-empty unsaved text segments from recovery drafts.
 *  Empty blocks, settings, pure page metadata, deletes, format-only, and non-text ops yield `[]`. */
export function extractRecoverySegments(input: RecoveryDraft | readonly RecoveryDraft[]): RecoverySegment[] {
  const drafts = Array.isArray(input) ? input : [input];
  const segments: RecoverySegment[] = [];
  const seen = new Set<string>();
  const add: SegmentSink = (pageId, label, text) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const fp = `${pageId ?? ""}\0${trimmed}`;
    if (seen.has(fp)) return;
    seen.add(fp);
    segments.push({ ...(pageId ? { pageId } : {}), label, text });
  };

  for (const entry of drafts) {
    for (const doc of entry.documents ?? []) {
      if (!isRecord(doc) || !isRecord(doc.fields)) continue;
      const docPageId = typeof doc.pageId === "string" ? doc.pageId : undefined;
      for (const [fieldKey, runs] of Object.entries(doc.fields)) {
        add(docPageId ?? fieldPageId(fieldKey), fieldLabel(fieldKey), runText(runs));
      }
    }
    for (const write of entry.writes ?? []) extractWrite(write, add);
    for (const batch of entry.batches ?? []) {
      if (!isRecord(batch)) continue;
      if (Array.isArray(batch.writes)) for (const write of batch.writes) extractWrite(write, add);
      extractPageOps(batch.pageOps, add);
    }
  }
  return segments;
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Group recovery entries into verbatim page sections (no Markdown escaping/parsing). */
export function buildRecoverySections(
  entries: readonly RecoveryEntry[],
  resolvePageTitle?: (pageId: string) => string | undefined,
  excludeFingerprints?: ReadonlySet<string>,
): RecoverySection[] {
  const segments = extractRecoverySegments(entries).filter(
    (seg) => !excludeFingerprints?.has(recoverySegmentFingerprint(seg)),
  );
  if (!segments.length) return [];
  const reasons = [...new Set(entries.map((entry) => entry.message.trim()).filter(Boolean))];
  const stamp = formatTimestamp(entries[0]?.createdAt ?? new Date().toISOString());
  const byPage = new Map<string, RecoverySegment[]>();
  for (const seg of segments) {
    const bucketKey = seg.pageId ?? "";
    const list = byPage.get(bucketKey) ?? [];
    list.push(seg);
    byPage.set(bucketKey, list);
  }
  const sections: RecoverySection[] = [];
  for (const [pageId, group] of byPage) {
    const heading = (pageId ? resolvePageTitle?.(pageId)?.trim() : undefined) || (pageId ? "未命名页面" : "未保存草稿");
    sections.push({
      heading: `${heading} · ${stamp}`,
      reasons,
      lines: group.map((seg) => (PREFIXED_LABELS.has(seg.label) ? `${seg.label}：${seg.text}` : seg.text)),
    });
  }
  return sections;
}

/** Format sections as verbatim plain text (for atomic `/api/v1/pages` creation without Markdown parsing). */
export function formatRecoveryPlainText(sections: readonly RecoverySection[]): string {
  return sections.map((section) => [
    section.heading,
    ...(section.reasons.length ? [section.reasons.join("；")] : []),
    ...section.lines,
  ].join("\n")).join("\n\n");
}

/** Format recovery entries as Markdown (for clipboard copy and `.md` fallback download). */
export function formatRecoveryMarkdown(
  entries: readonly RecoveryEntry[],
  resolvePageTitle?: (pageId: string) => string | undefined,
  excludeFingerprints?: ReadonlySet<string>,
): string {
  const sections = buildRecoverySections(entries, resolvePageTitle, excludeFingerprints);
  return sections.map((section) => [
    `### ${section.heading}`,
    ...(section.reasons.length ? ["", `> ${section.reasons.join("；")}`] : []),
    ...section.lines.flatMap((line) => ["", line]),
  ].join("\n")).join("\n\n---\n\n");
}

function readSeenMap(userId: string, now: number): Map<string, number> {
  const map = new Map<string, number>();
  let prunedStorage = false;
  try {
    const raw = localStorage.getItem(seenKey(userId));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "number") {
          prunedStorage = true;
          continue;
        }
        if (now - item[1] <= SEEN_TTL_MS) map.set(item[0], item[1]);
        else prunedStorage = true;
      }
    }
  } catch { /* fall back to in-memory map */ }
  const mem = seenMemory.get(userId);
  if (mem) {
    for (const [fp, ts] of mem) {
      if (now - ts <= SEEN_TTL_MS) map.set(fp, ts);
      else mem.delete(fp);
    }
  }
  if (prunedStorage) {
    try {
      if (map.size) localStorage.setItem(seenKey(userId), JSON.stringify([...map.entries()].slice(-50)));
      else localStorage.removeItem(seenKey(userId));
    } catch { /* ignore */ }
  }
  return map;
}

/** Irreversible digests saved to personal「恢复草稿」within the last 60s across all tabs. */
export function getRecentlyRecovered(userId: string, now = Date.now()): Set<string> {
  return userId ? new Set(readSeenMap(userId, now).keys()) : new Set();
}

export function markRecovered(userId: string, fingerprints: readonly string[], now = Date.now()): void {
  if (!userId || !fingerprints.length) return;
  const map = readSeenMap(userId, now);
  for (const fp of fingerprints) map.set(fp, now);
  seenMemory.set(userId, map);
  try { localStorage.setItem(seenKey(userId), JSON.stringify([...map.entries()].slice(-50))); } catch { /* ignore */ }
}

export function clearRecentlyRecovered(userId: string): void {
  if (!userId) return;
  seenMemory.delete(userId);
  try { localStorage.removeItem(seenKey(userId)); } catch { /* ignore */ }
}

let closing = false;
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { closing = true; });
  window.addEventListener("unload", () => { closing = true; });
  window.addEventListener("pageshow", (event) => { if (event.persisted) closing = false; });
}

export function navigationClosing(): boolean {
  return closing;
}

function emitChanged(userId: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:recovery-changed", { detail: { userId } }));
  }
}

function persistEntries(userId: string, list: RecoveryEntry[]): void {
  if (!list.length) {
    memory.delete(userId);
    try { localStorage.removeItem(key(userId)); } catch { /* ignore */ }
    return;
  }
  try {
    localStorage.setItem(key(userId), JSON.stringify(list.map((entry) => ({ ...entry, persisted: true }))));
    for (const entry of list) entry.persisted = true;
    memory.delete(userId);
    return;
  } catch { /* Keep in-memory drafts when storage is unavailable. */ }
  memory.set(userId, list);
}

export function getRecovery(userId: string): RecoveryEntry[] {
  if (!userId) return [];
  let saved: RecoveryEntry[] = [];
  let storageReadable = false;
  let prunedLegacy = false;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key(userId)) ?? "[]");
    storageReadable = true;
    if (Array.isArray(parsed)) {
      const valid = parsed.filter((entry): entry is RecoveryEntry =>
        Boolean(entry && typeof entry === "object" && typeof entry.id === "string" && typeof entry.message === "string"),
      );
      saved = valid.filter((entry) => extractRecoverySegments(entry).length > 0);
      prunedLegacy = saved.length !== valid.length;
    }
  } catch { /* Keep in-memory drafts when storage is unavailable. */ }
  const entries = new Map(saved.map((entry) => [entry.id, entry]));
  for (const entry of memory.get(userId) ?? []) {
    if ((!storageReadable || !entry.persisted) && extractRecoverySegments(entry).length > 0) {
      entries.set(entry.id, entry);
    }
  }
  const list = [...entries.values()];
  if (prunedLegacy) {
    try {
      if (list.length) localStorage.setItem(key(userId), JSON.stringify(list));
      else localStorage.removeItem(key(userId));
    } catch { /* ignore */ }
  }
  return list;
}

export function addRecovery(userId: string, draft: RecoveryDraft): RecoveryEntry | null {
  if (extractRecoverySegments(draft).length === 0) return null;
  const entries = new Map(getRecovery(userId).map((entry) => [entry.id, entry]));
  const existing = draft.dedupe ? [...entries.values()].find((entry) => entry.dedupe === draft.dedupe) : undefined;
  const entry: RecoveryEntry = existing
    ? Object.assign(existing, {
        message: draft.message,
        writes: [...(existing.writes ?? []), ...(draft.writes ?? [])],
        documents: [...(existing.documents ?? []), ...(draft.documents ?? [])],
        batches: [...(existing.batches ?? []), ...(draft.batches ?? [])],
      })
    : { ...draft, id: draft.id ?? uuid(), createdAt: draft.createdAt ?? new Date().toISOString(), persisted: false };
  if (!userId || closing) return entry;
  entries.set(entry.id, entry);
  persistEntries(userId, [...entries.values()]);
  emitChanged(userId);
  return entry;
}

export function removeRecoveryEntries(userId: string, ids: readonly string[]): void {
  if (!userId || !ids.length) return;
  const drop = new Set(ids);
  persistEntries(userId, getRecovery(userId).filter((entry) => !drop.has(entry.id)));
  emitChanged(userId);
}

export function clearRecovery(userId: string): void {
  memory.delete(userId);
  seenMemory.delete(userId);
  try {
    localStorage.removeItem(key(userId));
    localStorage.removeItem(seenKey(userId));
  } catch { /* ignore */ }
  emitChanged(userId);
}

export function publishRecovery(userId: string, draft: RecoveryDraft): RecoveryEntry | null {
  const entry = addRecovery(userId, draft);
  if (!entry) return null;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:save-refused", { detail: { ...entry, userId } }));
  }
  return entry;
}
