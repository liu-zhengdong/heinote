import { uuid } from "../core/ids";
import { parseBlockRecordId } from "../core/record-ids";
import type { RichText } from "../../schema-dsl";
import {
  coalescePageOps,
  rebasePendingPageBatch,
  type LocalPageChange,
} from "../collaboration/client";
import {
  documentKey,
  fieldAddress,
  isObject,
  type DocumentSnapshot,
  type JsonRecord,
  type PageOp,
  type PageOpCommitResult,
  type PageOpSubmission,
} from "../collaboration/protocol";
import {
  isMountScope,
  requestForScope,
  translateIncomingPageRecord,
  translateOutgoingPageRecord,
  wireScopeOf,
} from "./remote-mounts";

export type Value = Record<string, unknown>;

export type Write = {
  scope: string;
  collection: string;
  id: string;
  action: "put" | "patch" | "delete";
  value?: object;
  patch?: object;
  base?: object | null;
};

export type Pending = {
  write?: Write;
  change?: LocalPageChange;
  restoredSubmission?: PageOpSubmission;
  structural: boolean;
  transaction?: symbol;
  error?: unknown;
  elided?: boolean;
  accept(value: Value | null): void;
  refuse(reason: unknown): void;
};

export interface SavedBatch {
  requestId: string;
  writes: Write[];
  pageOps: PageOpSubmission[];
  protocol: 2;
  /** Marked until first transmission attempt so queued follow-up batches refresh against prior ACKs on reload. */
  unsent?: true;
}

export interface LiveCollectionHandle {
  readonly isPaused: boolean;
  readonly records: Array<{ id: string; value: object }>;
  hasPendingForPage(pageId: string): boolean;
  applySnapshot(snapshot: DocumentSnapshot): void;
  refreshNow(): void;
  restoreWrite(write: Write): void;
  acceptWrite(write: Write, value: Value | null): void;
  refuseWrite(write: Write, reason: unknown): void;
}

export const collectionKey = (scope: string, name: string) => JSON.stringify([scope, name]);

export const pageOf = (write: Write): string | undefined => (
  write.collection === "pages"
    ? write.id
    : write.collection === "blocks"
      ? parseBlockRecordId(write.id)?.pageId
      : undefined
);

export const REPLAYABLE_CODES = new Set([
  "conflict",
  "structure_conflict",
  "generation_conflict",
  "epoch_conflict",
  "seq_pruned",
  "seq_conflict",
  "not_ready",
]);
export const DENIED_CODES = new Set(["read_only", "archived", "forbidden", "unauthorized"]);
export const REPLAY_LIMIT = 3;
export const STAMP_FIELDS = new Set(["updated_at", "updated_by", "edited_at", "edited_by"]);

export function mergeRecord(value: Value, patch: Value): Value {
  const next = { ...value };
  for (const [key, item] of Object.entries(patch)) {
    if (item === null) delete next[key];
    else if (item && typeof item === "object" && !Array.isArray(item)) next[key] = mergeRecord((next[key] as Value) ?? {}, item as Value);
    else next[key] = item;
  }
  return next;
}

/** Leaf field paths of a patch: `{"table":{"rows":{r:{"cells":{c:[..]}}}}` yields `["table","rows","r","cells","c"]`. */
export function leafPaths(value: JsonRecord, path: string[] = []): string[][] {
  const result: string[][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (isObject(item)) {
      const nested = leafPaths(item, [...path, key]);
      result.push(...(nested.length ? nested : [[...path, key]]));
    } else {
      result.push([...path, key]);
    }
  }
  return result;
}

export function isPatchCoveredByTextOps(write: Write, ops: readonly PageOp[]): boolean {
  if (write.action !== "patch" || !isObject(write.patch)) return false;
  const leaves = leafPaths(write.patch as JsonRecord);
  if (!leaves.length) return true;
  const coveredPaths = new Set<string>();
  for (const op of ops) {
    if (op.type !== "text") continue;
    const addr = fieldAddress(op.field);
    if (addr && addr.collection === write.collection && addr.id === write.id) {
      coveredPaths.add(JSON.stringify(addr.path));
    }
  }
  return leaves.every((path) => (
    coveredPaths.has(JSON.stringify(path))
    || (path.length === 1 && STAMP_FIELDS.has(path[0]))
  ));
}

export function assembleBatch(items: Pending[], requestId: string): SavedBatch {
  const groupedOps = new Map<string, {
    scope: string;
    pageId: string;
    epoch: string;
    baseSeq: number;
    ops: PageOp[];
    fallbackFields: Record<string, { base: RichText; next: RichText }>;
  }>();

  const coveredRecordPaths = new Map<string, Set<string>>();

  const addSubmission = (sub: {
    scope: string;
    pageId: string;
    epoch: string;
    baseSeq: number;
    ops: readonly PageOp[];
    fallbackFields?: Record<string, { base: RichText; next: RichText }>;
  }) => {
    const key = documentKey(sub);
    let bucket = groupedOps.get(key);
    if (!bucket) {
      bucket = {
        scope: sub.scope,
        pageId: sub.pageId,
        epoch: sub.epoch,
        baseSeq: sub.baseSeq,
        ops: [],
        fallbackFields: {},
      };
      groupedOps.set(key, bucket);
    }
    bucket.ops.push(...sub.ops);
    if (sub.fallbackFields) {
      for (const [fieldKey, intent] of Object.entries(sub.fallbackFields)) {
        const existing = bucket.fallbackFields[fieldKey];
        bucket.fallbackFields[fieldKey] = existing
          ? { base: existing.base, next: intent.next }
          : { base: intent.base, next: intent.next };
      }
    }
    for (const op of sub.ops) {
      if (op.type !== "text") continue;
      const addr = fieldAddress(op.field);
      if (!addr) continue;
      const recKey = `${addr.collection}/${addr.id}`;
      const set = coveredRecordPaths.get(recKey) ?? new Set<string>();
      set.add(JSON.stringify(addr.path));
      coveredRecordPaths.set(recKey, set);
    }
  };

  for (const item of items) {
    if (item.change) addSubmission(item.change);
    else if (item.restoredSubmission) addSubmission(item.restoredSubmission);
  }

  for (const item of items) {
    if (item.elided || item.write?.action !== "patch" || !isObject(item.write.patch)) continue;
    const leaves = leafPaths(item.write.patch as JsonRecord);
    if (item.change) {
      const recKey = `${item.write.collection}/${item.write.id}`;
      const set = coveredRecordPaths.get(recKey);
      if (leaves.every((path) => set?.has(JSON.stringify(path)) || (path.length === 1 && STAMP_FIELDS.has(path[0])))) {
        item.elided = true;
      }
      continue;
    }
    // A page stamp-only patch (`updated_at`/`updated_by`) is redundant when the same batch carries `pageOps` for that page.
    if (
      item.write.collection === "pages"
      && groupedOps.has(documentKey({ scope: item.write.scope, pageId: item.write.id }))
      && leaves.every((path) => path.length === 1 && STAMP_FIELDS.has(path[0]))
    ) {
      item.elided = true;
    }
  }

  const pageOps: PageOpSubmission[] = [];
  for (const bucket of groupedOps.values()) {
    const ops = coalescePageOps(bucket.ops);
    if (!ops.length) continue;
    pageOps.push({
      scope: bucket.scope,
      pageId: bucket.pageId,
      epoch: bucket.epoch,
      baseSeq: bucket.baseSeq,
      ops,
      ...(Object.keys(bucket.fallbackFields).length ? { fallbackFields: bucket.fallbackFields } : {}),
    });
  }

  return {
    requestId,
    writes: items.flatMap((item) => (item.write && !item.elided ? [item.write] : [])),
    pageOps,
    protocol: 2,
  };
}

export function batchScopes(batch: SavedBatch): string[] {
  return [...new Set([...batch.writes, ...batch.pageOps].map((item) => item.scope))];
}

export function isStampOnlyBatch(batch: SavedBatch): boolean {
  if (batch.pageOps.length > 0 || !batch.writes.length) return false;
  return batch.writes.every((write) => (
    write.action === "patch"
    && isObject(write.patch)
    && Object.keys(write.patch).every((key) => STAMP_FIELDS.has(key))
  ));
}

function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => equal(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    return [...keys].every((key) => equal(left[key], right[key]));
  }
  return false;
}

function rebaseWrite(write: Write, current: JsonRecord | undefined): Write | null {
  if (write.action === "put") {
    const value = write.value as JsonRecord;
    if (!current) return { ...write, base: null };
    if (equal(current, value)) return { ...write, base: current };
    const base: JsonRecord = isObject(write.base) ? write.base : {};
    const patch: JsonRecord = {};
    let contested = false;
    for (const [key, desired] of Object.entries(value)) {
      if (equal(current[key], desired)) continue;
      if (equal(current[key], base[key])) patch[key] = desired;
      else contested = true;
    }
    for (const key of Object.keys(current)) {
      if (!(key in value) && !equal(current[key], base[key])) contested = true;
    }
    if (contested) return null;
    return { ...write, action: "patch", patch, base: current };
  }
  if (write.action === "patch") {
    if (!current) return null;
    const base: JsonRecord = isObject(write.base) ? write.base : {};
    const patch: JsonRecord = {};
    for (const [key, desired] of Object.entries(write.patch ?? {})) {
      if (equal(current[key], desired)) continue;
      if (equal(current[key], base[key])) patch[key] = desired;
    }
    return { ...write, patch, base: current };
  }
  if (!current) return { ...write, action: "patch", patch: {}, base: null };
  return { ...write, base: current };
}

export function retryDelay(delay: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      if (typeof window !== "undefined") window.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    if (typeof window !== "undefined") window.addEventListener("online", finish, { once: true });
  });
}

export async function rebaseBatch(batch: SavedBatch, items: Pending[]): Promise<SavedBatch | null> {
  const collectionsNeeded = new Map<string, Set<string>>();
  for (const write of batch.writes) {
    const key = collectionKey(write.scope, write.collection);
    const ids = collectionsNeeded.get(key) ?? new Set<string>();
    ids.add(write.id);
    collectionsNeeded.set(key, ids);
  }
  const records = new Map<string, Map<string, JsonRecord>>();
  for (const [key, ids] of collectionsNeeded) {
    const [scope, name] = JSON.parse(key) as [string, string];
    const current = new Map<string, JsonRecord>();
    const list = [...ids];
    for (let index = 0; index < list.length; index += 100) {
      const query = list.slice(index, index + 100).map(encodeURIComponent).join(",");
      const rows = await requestForScope<Array<{ id: string; value: JsonRecord }>>(
        scope,
        `/api/records/${encodeURIComponent(wireScopeOf(scope))}/${name}?ids=${query}`,
      );
      for (const row of rows) {
        current.set(row.id, name === "pages" ? translateIncomingPageRecord(scope, row.value) : row.value);
      }
    }
    records.set(key, current);
  }

  const simulated = new Map<string, JsonRecord | undefined>();
  const writes: Write[] = [];
  for (const write of batch.writes) {
    const recordKey = collectionKey(write.scope, write.collection);
    const stateKey = `${recordKey}:${write.id}`;
    const current = simulated.has(stateKey) ? simulated.get(stateKey) : records.get(recordKey)?.get(write.id);
    const rebased = rebaseWrite(write, current);
    if (!rebased) return null;
    const after = rebased.action === "put"
      ? (rebased.value as JsonRecord)
      : rebased.action === "patch"
        ? mergeRecord(current ?? {}, (rebased.patch ?? {}) as Value)
        : undefined;
    simulated.set(stateKey, after);
    writes.push(rebased);
  }

  const liveChanges = items.flatMap((item) => (item.change ? [item.change] : []));
  const pageOps: PageOpSubmission[] = [];
  for (const submission of batch.pageOps) {
    const matching = liveChanges.filter((c) => c.scope === submission.scope && c.pageId === submission.pageId);
    const rebased = await rebasePendingPageBatch(submission, matching);
    if (!rebased) return null;
    if (rebased.ops.length) pageOps.push(rebased);
  }

  return {
    requestId: uuid(),
    writes,
    pageOps,
    protocol: 2,
  };
}

export async function sendWireBatch(batch: SavedBatch): Promise<{
  writeResults: Array<Value | null>;
  pageResults: PageOpCommitResult[];
}> {
  const batchScope = batch.writes[0]?.scope ?? batch.pageOps[0]?.scope;
  const wireWrites = batch.writes.map((w) => {
    if (!isMountScope(w.scope)) return w;
    return {
      ...w,
      scope: wireScopeOf(w.scope),
      ...(w.collection === "pages" && w.value ? { value: translateOutgoingPageRecord(w.scope, w.value) } : {}),
      ...(w.collection === "pages" && w.patch ? { patch: translateOutgoingPageRecord(w.scope, w.patch) } : {}),
      ...(w.collection === "pages" && w.base ? { base: translateOutgoingPageRecord(w.scope, w.base) } : {}),
    };
  });
  const wirePageOps = batch.pageOps.map(({ fallbackFields: _fb, ...rest }) => (
    isMountScope(rest.scope)
      ? {
          ...rest,
          scope: wireScopeOf(rest.scope),
          ops: rest.ops.map((op) => (
            op.type === "set_page_fields" && op.patch.share_space_id === rest.scope
              ? { ...op, patch: { ...op.patch, share_space_id: wireScopeOf(rest.scope) } }
              : op
          )),
        }
      : rest
  ));
  const wirePayload = {
    requestId: batch.requestId,
    writes: wireWrites,
    pageOps: wirePageOps,
    protocol: 2,
  };
  const raw = await requestForScope<Array<Value | null> | { writes: Array<Value | null>; pageResults?: PageOpCommitResult[] }>(
    batchScope,
    "/api/records/batch",
    { method: "POST", body: JSON.stringify(wirePayload) },
  );
  let writeResults = Array.isArray(raw) ? raw : (raw.writes ?? []);
  let pageResults = Array.isArray(raw) ? [] : (raw.pageResults ?? []);
  if (isMountScope(batchScope)) {
    writeResults = writeResults.map((val, idx) => {
      const w = batch.writes[idx];
      return val && w?.collection === "pages" ? translateIncomingPageRecord(w.scope, val) : val;
    });
    pageResults = pageResults.map((r) => ({ ...r, scope: batchScope }));
  }
  return { writeResults, pageResults };
}
