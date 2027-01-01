import { uuid } from "../core/ids";
import { ApiError } from "./http";
import { originKeyOfScope } from "./remote-mounts";
import { ensureCollaborationHost } from "./collab-host";
import {
  acknowledgePageBatch,
  awaitCollaborativeBasis,
  bindPendingRequest,
  collaborationAccount,
  failPageBatch,
  installPendingWriteChecker,
  installRecordReader,
  installRecordRefresh,
  installSnapshotConsumer,
  installUndoSubmitter,
  preparePendingSubmissions,
  restoreJournalPageBatches,
  type LocalPageChange,
} from "../collaboration/client";
import { navigationClosing, publishRecovery } from "../collaboration/recovery";
import {
  documentKey,
  isObject,
  type JsonRecord,
  type PageOpCommitResult,
  type PageOpSubmission,
} from "../collaboration/protocol";
import {
  assembleBatch,
  batchScopes,
  collectionKey,
  DENIED_CODES,
  isStampOnlyBatch,
  mergeRecord,
  rebaseBatch,
  REPLAY_LIMIT,
  REPLAYABLE_CODES,
  retryDelay,
  sendWireBatch,
  type LiveCollectionHandle,
  type Pending,
  type SavedBatch,
  type Value,
  type Write,
} from "./live-batch";

interface AccountQueue {
  account: string;
  staged: Pending[];
  scheduled: boolean;
  /** Typing bursts coalesce within 400ms / 2000ms into one op commit. */
  textTimer: ReturnType<typeof setTimeout> | undefined;
  textSince: number;
  tails: Map<string, Promise<void>>;
  /** Scopes whose writes are permanently refused (permission lost). */
  denied: Set<string>;
  journal: Map<string, SavedBatch>;
  restoration: Promise<void> | null;
}

let queue: AccountQueue | undefined;
let transaction: symbol | undefined;
let strictReplay = false;
const collections = new Map<string, Set<LiveCollectionHandle>>();
const journalKey = (account: string) => `notes:pending:${account}`;

const TEXT_DEBOUNCE_MS = 400;
const TEXT_MAX_WAIT_MS = 2000;

export function registerLiveCollection(scope: string, name: string, handle: LiveCollectionHandle): void {
  const key = collectionKey(scope, name);
  const group = collections.get(key) ?? new Set();
  group.add(handle);
  collections.set(key, group);
}

export function unregisterLiveCollection(scope: string, name: string, handle: LiveCollectionHandle): void {
  const key = collectionKey(scope, name);
  const group = collections.get(key);
  group?.delete(handle);
  if (!group?.size) collections.delete(key);
}

export function refreshAllOpenCollections(): void {
  for (const group of collections.values()) {
    for (const live of group) {
      if (!live.isPaused) live.refreshNow();
    }
  }
}

export function isStrictRecordReplay(): boolean {
  return strictReplay;
}

let syncing = 0;
function syncState(delta: number): void {
  syncing = Math.max(0, syncing + delta);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:sync-state", { detail: { pending: syncing } }));
  }
}

const isCurrent = (owner: AccountQueue): boolean => (
  queue === owner && !!owner.account && collaborationAccount() === owner.account
);

function loadJournal(): AccountQueue {
  const account = collaborationAccount();
  if (queue?.account === account) return queue;
  const owner: AccountQueue = {
    account,
    staged: [],
    scheduled: false,
    textTimer: undefined,
    textSince: 0,
    tails: new Map(),
    denied: new Set(),
    journal: new Map(),
    restoration: null,
  };
  queue = owner;
  if (!account) return owner;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(journalKey(account)) ?? "[]");
    if (Array.isArray(saved)) {
      let migratedLegacy = false;
      for (const raw of saved) {
        if (!isObject(raw) || typeof raw.requestId !== "string" || !Array.isArray(raw.writes)) continue;
        if (Array.isArray(raw.pageOps)) {
          owner.journal.set(raw.requestId, {
            requestId: raw.requestId,
            writes: raw.writes as Write[],
            pageOps: raw.pageOps as PageOpSubmission[],
            protocol: 2,
            ...(raw.unsent === true ? { unsent: true as const } : {}),
          });
        } else if (Array.isArray(raw.textUpdates) && raw.textUpdates.length) {
          // Pre-upgrade Yjs journal entry: surface safely in SaveRecovery instead of crashing (H7).
          migratedLegacy = true;
          publishRecovery(account, {
            message: "检测到升级前未同步的离线文字修改，已保留为恢复草稿。",
            writes: raw.writes,
            batches: [raw],
            dedupe: `legacy-journal:${raw.requestId}`,
          });
        } else if (raw.writes.length) {
          owner.journal.set(raw.requestId, {
            requestId: raw.requestId,
            writes: raw.writes as Write[],
            pageOps: [],
            protocol: 2,
          });
        }
      }
      if (migratedLegacy) persistJournal(owner);
    }
  } catch {
    /* A corrupt journal is never sent as a request. */
  }
  return owner;
}

function persistJournal(owner: AccountQueue): void {
  if (!isCurrent(owner)) return;
  try {
    localStorage.setItem(journalKey(owner.account), JSON.stringify([...owner.journal.values()]));
  } catch {
    publishRecovery(owner.account, {
      message: "浏览器未能保留待保存内容。请立即下载草稿。",
      batches: [...owner.journal.values()],
    });
  }
}

function preserveBatch(owner: AccountQueue, batch: SavedBatch, error: unknown, dedupe?: string): void {
  const { unsent: _unsent, ...clean } = batch;
  const message = error instanceof Error ? error.message : "操作未能保存。";
  const entry = publishRecovery(owner.account, {
    message,
    writes: clean.writes,
    batches: [clean],
    dedupe,
  });
  if (entry === null && !isStampOnlyBatch(clean) && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("notes:toast", { detail: { message, tone: "error" } }));
  }
}

function cancelBatch(_batch: SavedBatch, items: Pending[]): void {
  const error = new Error("账号已切换。待保存内容保留在原账号中。");
  for (const item of items) item.refuse(error);
}

function refuseBatch(owner: AccountQueue, batch: SavedBatch, items: Pending[], error: unknown, dedupe?: string): void {
  if (navigationClosing()) {
    // Window is leaving: keep batch in journal for reload replay without a modal draft.
    for (const item of items) item.refuse(error);
    return;
  }
  preserveBatch(owner, batch, error, dedupe);
  owner.journal.delete(batch.requestId);
  persistJournal(owner);
  const liveChanges = items.flatMap((item) => (item.change ? [item.change] : []));
  if (liveChanges.length) failPageBatch(liveChanges);
  for (const item of items) item.refuse(error);
}

function prepareBatchForDispatch(owner: AccountQueue, batch: SavedBatch, items: Pending[], liveChanges: LocalPageChange[]): SavedBatch {
  const shouldPrepare = liveChanges.length > 0 && (!items.some((item) => item.restoredSubmission) || batch.unsent === true);
  let next = batch;
  let changed = false;
  if (shouldPrepare) {
    const prepared = preparePendingSubmissions(liveChanges);
    if (prepared) {
      next = { ...next, pageOps: prepared };
      changed = true;
    }
  }
  if (next.unsent) {
    const { unsent: _unsent, ...dispatched } = next;
    next = dispatched;
    changed = true;
  }
  if (changed) {
    owner.journal.set(next.requestId, next);
    persistJournal(owner);
  }
  return next;
}

async function executeBatchLoop(
  owner: AccountQueue,
  initialBatch: SavedBatch,
  items: Pending[],
  involved: string[],
): Promise<void> {
  if (!isCurrent(owner)) { cancelBatch(initialBatch, items); return; }
  const error = items.find((item) => item.error)?.error;
  if (error || involved.some((scope) => owner.denied.has(scope))) {
    refuseBatch(
      owner,
      initialBatch,
      items,
      error ?? new Error("此范围已不可写入。内容已保留为草稿。"),
      error ? undefined : `denied:${involved.find((scope) => owner.denied.has(scope))}`,
    );
    return;
  }

  const liveChanges = items.flatMap((item) => (item.change ? [item.change] : []));
  let batch = prepareBatchForDispatch(owner, initialBatch, items, liveChanges);
  let delay = 250;
  let replays = 0;
  let announced = false;
  const announce = () => { if (!announced) { announced = true; syncState(1); } };

  try {
    for (;;) {
      if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
      if (liveChanges.length) bindPendingRequest(liveChanges, batch.requestId);
      try {
        let writeResults: Array<Value | null> = [];
        let pageResults: PageOpCommitResult[] = [];
        if (batch.writes.length || batch.pageOps.length) {
          ({ writeResults, pageResults } = await sendWireBatch(batch));
        } else if (liveChanges.length) {
          failPageBatch(liveChanges);
        }
        if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
        if (pageResults.length) await acknowledgePageBatch(batch.requestId, pageResults);
        if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
        owner.journal.delete(batch.requestId);
        persistJournal(owner);
        let index = 0;
        for (const item of items) {
          item.accept(
            item.write
              ? (item.elided ? mergeRecord((item.write.base ?? {}) as Value, (item.write.patch ?? {}) as Value) : (writeResults[index++] ?? null))
              : null,
          );
        }
        return;
      } catch (err) {
        if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
        if (err instanceof ApiError && err.status < 500) {
          if (err.status === 409 && REPLAYABLE_CODES.has(err.code) && replays < REPLAY_LIMIT) {
            announce();
            try {
              const rebased = await rebaseBatch(batch, items);
              if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
              if (rebased) {
                replays += 1;
                owner.journal.delete(batch.requestId);
                batch = rebased;
                owner.journal.set(batch.requestId, batch);
                persistJournal(owner);
                continue;
              }
            } catch (reason) {
              if (!isCurrent(owner)) { cancelBatch(batch, items); return; }
              const transient = reason instanceof TypeError
                || (reason instanceof ApiError && (reason.status >= 500 || (reason.status === 409 && REPLAYABLE_CODES.has(reason.code))));
              if (!transient) {
                if (reason instanceof ApiError && (reason.status === 401 || (reason.status === 403 && DENIED_CODES.has(reason.code)))) {
                  for (const scope of involved) owner.denied.add(scope);
                }
                refuseBatch(owner, batch, items, reason);
                return;
              }
              await retryDelay(delay);
              delay = Math.min(delay * 2, 10_000);
              continue;
            }
            refuseBatch(owner, batch, items, err);
            return;
          }
          if (err.status === 401 || (err.status === 403 && DENIED_CODES.has(err.code))) {
            for (const scope of involved) owner.denied.add(scope);
            refuseBatch(owner, batch, items, err, `denied:${involved.join(",")}`);
            return;
          }
          refuseBatch(owner, batch, items, err);
          return;
        }
        announce();
        await retryDelay(delay);
        delay = Math.min(delay * 2, 10_000);
      }
    }
  } finally {
    if (announced) syncState(-1);
  }
}

function runBatch(owner: AccountQueue, batch: SavedBatch, items: Pending[]): Promise<void> {
  const involved = batchScopes(batch);
  const prior = new Set(involved.flatMap((scope) => owner.tails.get(scope) ?? []));
  const work = Promise.all(prior).then(() => executeBatchLoop(owner, batch, items, involved));
  for (const scope of involved) owner.tails.set(scope, work);
  void work.then(() => {
    for (const scope of involved) if (owner.tails.get(scope) === work) owner.tails.delete(scope);
  });
  return work;
}

function drain(owner: AccountQueue): void {
  owner.scheduled = false;
  clearTimeout(owner.textTimer);
  owner.textTimer = undefined;
  owner.textSince = 0;
  const staged = owner.staged;
  owner.staged = [];
  if (!staged.length) return;

  const groups: Pending[][] = [];
  let previous: string | symbol | undefined;
  let previousOrigin: string | undefined;
  let closed = false;
  for (const item of staged) {
    const scope = item.write?.scope ?? item.change?.scope ?? item.restoredSubmission?.scope;
    const originKey = originKeyOfScope(scope);
    const key = item.transaction ?? scope;
    const solo = item.structural && item.transaction === undefined && !item.change;
    if (!groups.length || key !== previous || originKey !== previousOrigin || solo || closed) groups.push([]);
    groups.at(-1)!.push(item);
    previous = key;
    previousOrigin = originKey;
    closed = solo;
  }

  for (const items of groups) {
    const batch = assembleBatch(items, uuid());
    if (!batch.writes.length && !batch.pageOps.length) {
      for (const item of items) item.accept(null);
      continue;
    }
    if (!isCurrent(owner)) {
      preserveBatch(owner, batch, new Error("账号已切换。内容已保留为原账号草稿。"));
      cancelBatch(batch, items);
      continue;
    }
    batch.unsent = true;
    owner.journal.set(batch.requestId, batch);
    persistJournal(owner);
    void runBatch(owner, batch, items);
  }
}

export function enqueuePending(pending: Pending): void {
  const owner = loadJournal();
  pending.transaction = transaction;
  owner.staged.push(pending);
  // Pure non-external typing bursts debounce 400ms / 2000ms; structural ops, undo/redo, and raw writes flush immediately.
  if (pending.change && !pending.change.hasStructural && !pending.change.external && (!pending.write || pending.elided)) {
    if (!owner.textSince) owner.textSince = Date.now();
    clearTimeout(owner.textTimer);
    owner.textTimer = setTimeout(
      () => drain(owner),
      Math.max(0, Math.min(TEXT_DEBOUNCE_MS, owner.textSince + TEXT_MAX_WAIT_MS - Date.now())),
    );
    return;
  }
  if (owner.scheduled) return;
  owner.scheduled = true;
  queueMicrotask(() => drain(owner));
}

/** Enqueue semantic `PageOp`s into the unified account write queue (tracked by WorkspaceDocument). */
export function submitPageOps(change: LocalPageChange): Promise<unknown> {
  return new Promise((resolve, reject) => {
    enqueuePending({
      change,
      structural: change.hasStructural,
      accept: resolve,
      refuse: reject,
    });
  });
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { if (queue?.staged.length) drain(queue); });
}
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && queue?.staged.length) drain(queue);
  });
}

export function withRecordTransaction(action: () => void): void {
  const previous = transaction;
  transaction ??= Symbol("record transaction");
  try {
    action();
  } finally {
    transaction = previous;
  }
}

export function withStrictRecordReplay(action: () => void): void {
  const previous = strictReplay;
  strictReplay = true;
  try {
    withRecordTransaction(action);
  } finally {
    strictReplay = previous;
  }
}

async function ensureRestoreSessions(owner: AccountQueue): Promise<void> {
  const pages = new Set<string>();
  for (const batch of owner.journal.values()) {
    for (const sub of batch.pageOps) {
      if (pages.add(documentKey(sub))) await awaitCollaborativeBasis(sub.scope, sub.pageId);
    }
  }
}

export async function restoreSavedWrites(): Promise<void> {
  const owner = loadJournal();
  if (!owner.account) return;
  if (!owner.restoration) {
    owner.restoration = (async () => {
      await ensureRestoreSessions(owner);
      const restoredBatches = [...owner.journal.values()];
      if (!isCurrent(owner)) return;
      const restoredChanges = await restoreJournalPageBatches(restoredBatches);
      if (!isCurrent(owner)) return;
      const restored: Promise<void>[] = [];
      for (const batch of restoredBatches) {
        const items: Pending[] = batch.writes.map((write) => {
          const lives = [...(collections.get(collectionKey(write.scope, write.collection)) ?? [])];
          lives.forEach((live) => live.restoreWrite(write));
          return {
            write,
            structural: false,
            accept: (value) => lives.forEach((live) => live.acceptWrite(write, value)),
            refuse: (reason) => lives.forEach((live) => live.refuseWrite(write, reason)),
          };
        });
        for (const sub of batch.pageOps) {
          const restoredChange = restoredChanges.get(sub);
          if (restoredChange) {
            items.push({ change: restoredChange, restoredSubmission: sub, structural: restoredChange.hasStructural, accept: () => {}, refuse: () => {} });
          } else {
            items.push({ restoredSubmission: sub, structural: sub.ops.some((op) => op.type !== "text"), accept: () => {}, refuse: () => {} });
          }
        }
        restored.push(runBatch(owner, batch, items));
      }
      await Promise.all(restored);
    })();
  }
  await owner.restoration;
}

ensureCollaborationHost();
installUndoSubmitter((change) => submitPageOps(change));
installRecordReader((scope, name) => [...(collections.get(collectionKey(scope, name)) ?? [])].at(-1)?.records as Array<{ id: string; value: JsonRecord }> ?? []);
installPendingWriteChecker((scope, pageId) => {
  for (const name of ["pages", "blocks"]) {
    for (const live of collections.get(collectionKey(scope, name)) ?? []) {
      if (live.hasPendingForPage(pageId)) return true;
    }
  }
  return false;
});
installSnapshotConsumer((snapshot) => {
  for (const name of ["pages", "blocks"]) {
    for (const live of collections.get(collectionKey(snapshot.scope, name)) ?? []) {
      live.applySnapshot(snapshot);
    }
  }
});
installRecordRefresh((scope) => {
  for (const name of ["pages", "blocks", "versions", "page_events", "workspace_settings"]) {
    for (const live of collections.get(collectionKey(scope, name)) ?? []) {
      if (!live.isPaused) live.refreshNow();
    }
  }
});
