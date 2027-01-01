import type { RecordPatch, RichText } from "../../schema-dsl";
import { pageOfRecordId } from "../core/record-ids";
import { isNetworkError } from "./pwa";
import { MAX_CACHED_BLOCK_PAGES, MIRRORED_COLLECTIONS, readMirror, scheduleWriteMirror } from "./mirror";
import {
  requestForScope,
  translateIncomingPageRecord,
  wireScopeOf,
} from "./remote-mounts";
import {
  activeSessionPageIds,
  activeSessionRecords,
  applyAcceptedRawRecord,
  collaborationVersion,
  isCollaborationConnected,
  onScopeChange,
  openWhenDocument,
  recordLocalTextEdit,
  subscribeSpaceDelta,
  syncRemotePageMetadata,
  type LocalPageChange,
} from "../collaboration/client";
import { isObject, type DocumentSnapshot, type JsonRecord } from "../collaboration/protocol";
import {
  isPatchCoveredByTextOps,
  mergeRecord,
  pageOf,
  type Value,
  type Write,
} from "./live-batch";
import {
  enqueuePending,
  isStrictRecordReplay,
  refreshAllOpenCollections,
  registerLiveCollection,
  restoreSavedWrites,
  submitPageOps,
  unregisterLiveCollection,
  withRecordTransaction,
  withStrictRecordReplay,
} from "./live-queue";

export {
  restoreSavedWrites,
  submitPageOps,
  withRecordTransaction,
  withStrictRecordReplay,
};

const POLL_CONNECTED_MS = 15_000;
const POLL_DISCONNECTED_MS = 1200;

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    LiveCollection.refreshOpenCollections();
  });
}

export class LiveCollection<R extends object> {
  private remote = new Map<string, R>();
  private pending: Write[] = [];
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private epoch = 0;
  private latest = 0;
  private readonly pageWatermarks = new Map<string, number>();
  private readonly settledPages = new Set<string>();
  private readonly mirrorBlocks = new Map<string, { watermark: number; rows: Array<[string, R]> }>();
  private blocksLru: string[] = [];
  private serverEpoch = "";
  private _directoryLoading = false;
  private _directorySynced = true;
  private paused: boolean;
  private inFlight: Promise<void> | null = null;
  private queuedRefresh = false;
  private cachedValues: Map<string, R> | null = null;
  private cachedRecords: Array<{ id: string; value: R }> | null = null;
  private cachedCollabVersion = -1;
  private stop: () => void;
  private stopSpaceDelta: (() => void) | null = null;

  private constructor(readonly name: string, readonly scope: string, private readonly lazy = false, paused = false) {
    this.paused = paused;
    this.stop = onScopeChange(scope, () => {
      if (name === "pages" || name === "blocks") this.epoch += 1;
      this.emit();
    });
    if (!this.paused) this.attachSpaceDelta();
  }

  get isPaused(): boolean {
    return this.paused;
  }

  hasPendingForPage(pageId: string): boolean {
    return this.pending.some((write) => pageOf(write) === pageId);
  }

  private attachSpaceDelta(): void {
    if (this.stopSpaceDelta || this.closed || this.paused) return;
    this.stopSpaceDelta = subscribeSpaceDelta(this.scope, () => {
      if (!this.paused && !this.closed) this.refreshNow();
    });
  }

  private detachSpaceDelta(): void {
    this.stopSpaceDelta?.();
    this.stopSpaceDelta = null;
  }

  private invalidateView(): void {
    this.cachedValues = null;
    this.cachedRecords = null;
  }

  get directoryLoading(): boolean {
    return this._directoryLoading;
  }

  get directorySynced(): boolean {
    return this._directorySynced;
  }

  private touchBlocksLru(pageId: string): void {
    this.blocksLru = [...this.blocksLru.filter((id) => id !== pageId), pageId].slice(-MAX_CACHED_BLOCK_PAGES);
  }

  private persistMirror(): void {
    if (this.closed || !MIRRORED_COLLECTIONS.has(this.name)) return;
    if (this.name === "blocks") {
      const grouped = new Map<string, Array<[string, unknown]>>();
      for (const [pageId, entry] of this.mirrorBlocks) grouped.set(pageId, entry.rows);
      for (const pageId of this.settledPages) grouped.set(pageId, []);
      for (const [id, value] of this.remote) {
        const pageId = pageOfRecordId(id) ?? (typeof (value as Value).page === "string" ? (value as Value).page as string : null);
        if (!pageId) continue;
        const list = grouped.get(pageId) ?? [];
        list.push([id, value]);
        grouped.set(pageId, list);
        if (!this.blocksLru.includes(pageId)) this.touchBlocksLru(pageId);
      }
      const keep = new Set(this.blocksLru.slice(-MAX_CACHED_BLOCK_PAGES));
      const pages: Record<string, Array<[string, unknown]>> = {};
      const pageWatermarks: Array<[string, number]> = [];
      for (const pageId of keep) {
        const watermark = this.pageWatermarks.get(pageId) ?? this.mirrorBlocks.get(pageId)?.watermark;
        const rows = grouped.get(pageId) ?? [];
        if (watermark === undefined || (watermark <= 0 && (!this.settledPages.has(pageId) || rows.length === 0))) continue;
        pageWatermarks.push([pageId, watermark]);
        pages[pageId] = rows;
      }
      if (!pageWatermarks.length) return;
      scheduleWriteMirror(this.scope, "blocks", { kind: "blocks", epoch: this.serverEpoch, pageWatermarks, pages, lru: [...keep] });
      return;
    }
    if (this.latest <= 0) return;
    scheduleWriteMirror(this.scope, this.name, {
      kind: "full",
      epoch: this.serverEpoch,
      latest: this.latest,
      rows: [...this.remote.entries()],
    });
  }

  static async open<R extends object>(
    name: string,
    scope: string,
    options: { lazy?: boolean; paused?: boolean; seedPageId?: string } = {},
  ): Promise<LiveCollection<R>> {
    const live = new LiveCollection<R>(name, scope, options.lazy ?? false, options.paused ?? false);
    registerLiveCollection(scope, name, live);
    try {
      if (!live.paused) {
        const cached = MIRRORED_COLLECTIONS.has(name) ? await readMirror(scope, name) : null;
        if (live.closed) return live;
        if (name === "blocks" && cached?.kind === "blocks") {
          live.serverEpoch = cached.epoch;
          live.blocksLru = [...cached.lru];
          for (const [pageId, mark] of cached.pageWatermarks) {
            live.mirrorBlocks.set(pageId, { watermark: mark, rows: (cached.pages[pageId] ?? []) as Array<[string, R]> });
          }
          live.schedule();
          return live;
        }
        if (!live.lazy && cached?.kind === "full" && cached.latest > 0) {
          live.remote = new Map(cached.rows as Array<[string, R]>);
          live.latest = cached.latest;
          live.serverEpoch = cached.epoch;
          if (
            (name === "pages" && cached.rows.length === 0)
            || (name === "workspace_settings" && !cached.rows.some(([id]) => id === "preferences"))
          ) {
            await live.refresh();
            live.schedule();
            return live;
          }
          if (name === "pages") live._directorySynced = false;
          void live.refresh()
            .then(() => {
              if (live.closed || live._directorySynced) return;
              live._directorySynced = true;
              live.emit();
            })
            .catch(() => undefined)
            .finally(() => live.schedule());
          return live;
        }
        if (!live.lazy && name === "pages" && options.seedPageId) {
          const base = `/api/records/${encodeURIComponent(wireScopeOf(scope))}/${name}`;
          const fullPromise = requestForScope<{ latest: number; epoch?: string; rows: Array<{ id: string; value: R }>; deleted: string[] }>(scope, `${base}?after=0`);
          fullPromise.catch(() => undefined);
          const fastDelta = await requestForScope<{ latest: number; epoch?: string; rows: Array<{ id: string; value: R }>; deleted: string[] }>(
            scope,
            `${base}?ancestors=${encodeURIComponent(options.seedPageId)}`,
          ).catch(() => null);
          if (live.closed) { await fullPromise.catch(() => undefined); throw new Error("closed"); }
          if (fastDelta && fastDelta.rows.length > 0) {
            live.remote = new Map(fastDelta.rows.map((row) => [row.id, translateIncomingPageRecord(scope, row.value)]));
            live.serverEpoch = fastDelta.epoch ?? "";
            live._directoryLoading = true;
            live._directorySynced = false;
            void fullPromise.then((fullDelta) => {
              if (live.closed) return;
              live.remote = new Map(fullDelta.rows.map((row) => [row.id, translateIncomingPageRecord(scope, row.value)]));
              live.latest = fullDelta.latest;
              live.serverEpoch = fullDelta.epoch ?? live.serverEpoch;
              live._directoryLoading = false;
              live._directorySynced = true;
              live.persistMirror();
              live.emit();
              live.schedule();
            }).catch(() => {
              if (live.closed) return;
              live._directoryLoading = false;
              live.emit();
              live.schedule();
            });
            return live;
          }
          const fullDelta = await fullPromise;
          if (live.closed) throw new Error("closed");
          live.remote = new Map(fullDelta.rows.map((row) => [row.id, translateIncomingPageRecord(scope, row.value)]));
          live.latest = fullDelta.latest;
          live.serverEpoch = fullDelta.epoch ?? "";
          live.persistMirror();
          live.schedule();
          return live;
        }
        await live.refresh();
        live.schedule();
      }
      return live;
    } catch (error) {
      if (MIRRORED_COLLECTIONS.has(name) && isNetworkError(error)) {
        if (name === "pages") {
          live._directoryLoading = false;
          live._directorySynced = false;
        }
        live.schedule();
        return live;
      }
      await live.close();
      throw error;
    }
  }

  static refreshOpenCollections(): void {
    refreshAllOpenCollections();
  }

  get loadedPageIds(): ReadonlySet<string> {
    const ids = new Set(this.settledPages);
    if (this.lazy) {
      for (const pageId of activeSessionPageIds(this.scope)) ids.add(pageId);
      for (const [id, value] of this.remote) {
        const pageId = pageOfRecordId(id);
        if (pageId) ids.add(pageId);
        else if (typeof (value as Value).page === "string") ids.add((value as Value).page as string);
      }
      for (const write of this.pending) {
        const pageId = pageOf(write);
        if (pageId) ids.add(pageId);
      }
    }
    return ids;
  }

  hasSettledPages(pageIds: readonly string[]): boolean {
    return !this.lazy || pageIds.every((id) => this.settledPages.has(id));
  }

  pause(): void {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.detachSpaceDelta();
  }

  resume(): void {
    if (this.closed || !this.paused) return;
    this.paused = false;
    this.attachSpaceDelta();
    void this.refresh().catch(() => undefined).finally(() => this.schedule());
  }

  async loadPages(pageIds: readonly string[]): Promise<void> {
    if (!this.lazy || this.closed) return;
    let addedCold = false;
    let warmHydrated = false;
    for (const pageId of pageIds) {
      if (!pageId) continue;
      if (this.name === "blocks") this.touchBlocksLru(pageId);
      if (this.pageWatermarks.has(pageId)) continue;
      const cached = this.mirrorBlocks.get(pageId);
      if (cached) {
        for (const [id, val] of cached.rows) this.remote.set(id, val);
        this.pageWatermarks.set(pageId, cached.watermark);
        this.settledPages.add(pageId);
        this.mirrorBlocks.delete(pageId);
        warmHydrated = true;
      } else {
        this.pageWatermarks.set(pageId, 0);
        addedCold = true;
      }
    }
    if (warmHydrated) this.emit();
    if (addedCold) await this.refresh().catch(() => undefined);
    else if (warmHydrated) void this.refresh().catch(() => undefined);
    else if (this.inFlight) await this.inFlight.catch(() => undefined);
  }

  private refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.inFlight) { this.queuedRefresh = true; return this.inFlight; }
    const run = (async () => {
      do {
        this.queuedRefresh = false;
        await this.pullOnce();
      } while (this.queuedRefresh && !this.closed);
    })().finally(() => { if (this.inFlight === run) this.inFlight = null; });
    this.inFlight = run;
    return run;
  }

  private async pullOnce(): Promise<void> {
    if (this.lazy) {
      if (!this.pageWatermarks.size) return;
      const epoch = this.epoch;
      const specs = [...this.pageWatermarks].map(([pageId, mark]) => `${pageId}:${mark}`);
      const chunks: string[][] = [];
      for (let index = 0; index < specs.length; index += 100) chunks.push(specs.slice(index, index + 100));
      let changed = false;
      for (const chunk of chunks) {
        const delta = await requestForScope<{ latest: number; epoch?: string; reset?: boolean; rows: Array<{ id: string; value: R }>; deleted: string[] }>(
          this.scope,
          `/api/records/${encodeURIComponent(wireScopeOf(this.scope))}/${this.name}?after=0&pages=${chunk.map((spec) => encodeURIComponent(spec)).join(",")}`,
        );
        if (this.closed) return;
        if (epoch !== this.epoch) { this.queuedRefresh = true; return; }
        const epochMismatch = Boolean(delta.epoch && this.serverEpoch && delta.epoch !== this.serverEpoch);
        const rewound = chunk.some((spec) => {
          const since = Number(spec.slice(spec.lastIndexOf(":") + 1));
          return since > 0 && delta.latest < since;
        });
        if (delta.reset || epochMismatch || rewound) {
          this.serverEpoch = delta.epoch ?? "";
          this.remote.clear();
          this.invalidateView();
          this.mirrorBlocks.clear();
          this.settledPages.clear();
          for (const pageId of this.pageWatermarks.keys()) this.pageWatermarks.set(pageId, 0);
          this.queuedRefresh = true;
          return;
        }
        const needPersistEpoch = Boolean(delta.epoch && !this.serverEpoch);
        if (delta.epoch) this.serverEpoch = delta.epoch;
        for (const row of delta.rows) {
          this.remote.set(row.id, this.name === "pages" ? translateIncomingPageRecord(this.scope, row.value) : row.value);
          changed = true;
        }
        for (const id of delta.deleted) { if (this.remote.delete(id)) changed = true; }
        for (const spec of chunk) {
          const pageId = spec.slice(0, spec.lastIndexOf(":"));
          const firstLoad = !this.settledPages.has(pageId);
          this.settledPages.add(pageId);
          const before = this.pageWatermarks.get(pageId);
          if (before === undefined) continue;
          if (firstLoad || (before === 0 && delta.latest !== before)) changed = true;
          if (delta.latest !== before) this.pageWatermarks.set(pageId, delta.latest);
        }
        if (changed || needPersistEpoch) this.persistMirror();
      }
      if (changed) this.emit();
      return;
    }

    const epoch = this.epoch;
    const cold = this.latest === 0;
    const delta = await requestForScope<{ latest: number; epoch?: string; reset?: boolean; rows: Array<{ id: string; value: R }>; deleted: string[] }>(
      this.scope,
      `/api/records/${encodeURIComponent(wireScopeOf(this.scope))}/${this.name}?after=${this.latest}`,
    );
    if (this.closed) return;
    if (epoch !== this.epoch) { this.queuedRefresh = true; return; }
    if (delta.reset || (delta.epoch && this.serverEpoch && delta.epoch !== this.serverEpoch) || delta.latest < this.latest) {
      this.latest = 0;
      this.serverEpoch = delta.epoch ?? "";
      this.remote.clear();
      this.invalidateView();
      this.queuedRefresh = true;
      return;
    }
    const needPersistEpoch = Boolean(delta.epoch && !this.serverEpoch);
    if (delta.epoch) this.serverEpoch = delta.epoch;
    this.latest = delta.latest;
    if (cold) {
      this.remote = new Map(
        delta.rows.map((row) => [row.id, this.name === "pages" ? translateIncomingPageRecord(this.scope, row.value) : row.value]),
      );
      this.persistMirror();
      this.emit();
      return;
    }
    if (!delta.rows.length && !delta.deleted.length) {
      if (needPersistEpoch) this.persistMirror();
      return;
    }
    for (const row of delta.rows) {
      const value = this.name === "pages" ? translateIncomingPageRecord(this.scope, row.value) : row.value;
      this.remote.set(row.id, value);
      if (this.name === "pages") syncRemotePageMetadata(this.scope, row.id, value as JsonRecord);
    }
    for (const id of delta.deleted) this.remote.delete(id);
    this.persistMirror();
    this.emit();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.closed && !this.paused) {
      const interval = isCollaborationConnected(this.scope) ? POLL_CONNECTED_MS : POLL_DISCONNECTED_MS;
      this.timer = setTimeout(() => void this.refresh().catch(() => undefined).finally(() => this.schedule()), interval);
    }
  }

  private values(): Map<string, R> {
    const version = collaborationVersion();
    if (this.cachedValues && this.cachedCollabVersion === version) return this.cachedValues;
    const values = new Map(this.remote);

    // Unified projection sovereignty (H1): active collaborative PageSessions are the
    // single authoritative view for their open page and block records.
    if (this.name === "pages" || this.name === "blocks") {
      const active = activeSessionRecords(this.scope, this.name);
      if (active) {
        if (this.name === "pages") {
          for (const [id, rec] of active.records) values.set(id, rec as R);
        } else {
          for (const [id, row] of values) {
            const pageId = pageOfRecordId(id) ?? (typeof (row as Value).page === "string" ? (row as Value).page as string : null);
            if (pageId && active.pageIds.has(pageId)) values.delete(id);
          }
          for (const [id, rec] of active.records) values.set(id, rec as R);
        }
      }
    }

    // Raw record writes (non-OT metadata, cross-page moves, offline creation) overlay on top.
    for (const write of this.pending) {
      if (write.action === "delete") values.delete(write.id);
      else values.set(write.id, (write.action === "put" ? write.value : mergeRecord((values.get(write.id) ?? {}) as Value, write.patch as Value)) as R);
    }

    this.cachedValues = values;
    this.cachedRecords = null;
    this.cachedCollabVersion = version;
    return values;
  }

  get records(): Array<{ id: string; value: R }> {
    const map = this.values();
    if (!this.cachedRecords) this.cachedRecords = [...map].map(([id, value]) => ({ id, value }));
    return this.cachedRecords;
  }

  get(id: string): R | undefined {
    return this.values().get(id);
  }

  subscribe(listener: () => void, options: { immediate?: boolean } = {}): () => void {
    this.listeners.add(listener);
    if (options.immediate !== false) listener();
    return () => { this.listeners.delete(listener); };
  }

  private emit(): void {
    this.invalidateView();
    if (!this.closed) for (const listener of this.listeners) listener();
  }

  refreshNow(): void {
    if (!this.paused && !this.closed) void this.refresh().catch(() => undefined);
  }

  sync(): Promise<void> {
    return this.refresh();
  }

  applySnapshot(snapshot: DocumentSnapshot): void {
    if (!snapshot.records || this.closed) return;
    this.epoch += 1;
    this.invalidateView();
    if (this.name === "pages") {
      this.remote.set(snapshot.pageId, snapshot.records.page as R);
      this.persistMirror();
    } else if (this.name === "blocks") {
      for (const [id, row] of this.remote) {
        if ((row as Value).page === snapshot.pageId) this.remote.delete(id);
      }
      for (const row of snapshot.records.blocks) {
        this.remote.set(row.id, row.value as R);
      }
      if (this.lazy) {
        this.settledPages.add(snapshot.pageId);
        if (!this.pageWatermarks.has(snapshot.pageId)) {
          this.pageWatermarks.set(snapshot.pageId, Math.max(0, ...this.pageWatermarks.values()));
        }
      }
      this.persistMirror();
    }
  }

  restoreWrite(write: Write): void {
    this.pending.push(write);
    this.emit();
  }

  acceptWrite(write: Write, value: Value | null): void {
    this.epoch += 1;
    this.pending = this.pending.filter((item) => item !== write);
    if (value) this.remote.set(write.id, value as R);
    else this.remote.delete(write.id);
    if (this.name === "pages" || this.name === "blocks") {
      applyAcceptedRawRecord(
        this.scope,
        this.name,
        write.id,
        value,
        write.action === "patch" && isObject(write.patch) ? Object.keys(write.patch) : undefined,
      );
    }
    this.persistMirror();
    this.emit();
  }

  refuseWrite(write: Write, _reason: unknown): void {
    this.pending = this.pending.filter((item) => item !== write);
    void this.refresh().catch(() => undefined);
    this.emit();
  }

  put(id: string, value: R): Promise<unknown> {
    return this.write({ action: "put", id, value });
  }

  delete(id: string): Promise<unknown> {
    return this.write({ action: "delete", id });
  }

  patch(id: string, patch: RecordPatch<R>, options: { base?: Record<string, RichText> } = {}): Promise<unknown> {
    return this.write({ action: "patch", id, patch }, options.base);
  }

  private write(input: Omit<Write, "scope" | "collection" | "base">, richBase?: Record<string, RichText>): Promise<unknown> {
    const before = this.get(input.id) as Value | undefined;
    const write: Write = { ...input, scope: this.scope, collection: this.name, base: before ? { ...before, ...richBase } : null };
    const after = input.action === "delete"
      ? undefined
      : input.action === "put"
        ? (input.value as Value)
        : mergeRecord(before ?? {}, input.patch as Value);
    const pageId = pageOf(write);
    if (pageId && (this.name === "pages" || this.name === "blocks")) {
      void openWhenDocument(this.scope, pageId).catch(() => undefined);
    }

    let change: LocalPageChange | undefined;
    let error: unknown;
    let elided = false;
    if (!isStrictRecordReplay() && input.action === "patch" && before && after) {
      try {
        change = recordLocalTextEdit(this.scope, this.name, input.id, before, after) ?? undefined;
        if (change && isPatchCoveredByTextOps(write, change.ops)) {
          elided = true;
        }
      } catch (reason) {
        error = reason;
      }
    }

    // Pure collaborative text edits live exclusively in `PageSession.optimistic` so a
    // stale raw `pending` write never shadows concurrent remote merges.
    if (!elided) this.pending.push(write);
    this.emit();

    return new Promise((resolve, reject) => enqueuePending({
      write,
      change,
      elided,
      structural: !elided && (this.name === "pages" || this.name === "blocks"),
      error,
      accept: (value) => {
        if (!elided) this.acceptWrite(write, value);
        resolve(value);
      },
      refuse: (reason) => {
        if (!elided) this.refuseWrite(write, reason);
        reject(reason);
      },
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.detachSpaceDelta();
    this.stop();
    this.listeners.clear();
    unregisterLiveCollection(this.scope, this.name, this);
  }
}
