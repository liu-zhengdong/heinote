import { useSyncExternalStore } from "react";
import { createId } from "../../../core/ids";
import type { BlockTree, NotePage } from "../../../core/types";
import {
  closeLocalFileApi,
  importLocalFileApi,
  listLocalFiles,
  pickLocalFilesApi,
  readLocalFileApi,
  revealLocalFileApi,
  saveLocalFileApi,
  type LocalFileDocument,
  type LocalFileImportResponse,
  type LocalFileSummary,
} from "./local-files-api";
import type { LocalMarkdownMeta } from "./local-markdown";

type LocalMarkdownModule = typeof import("./local-markdown");
let localMarkdownMod: LocalMarkdownModule | null = null;
let localMarkdownPromise: Promise<LocalMarkdownModule> | null = null;

function loadLocalMarkdown(): Promise<LocalMarkdownModule> {
  if (localMarkdownMod) return Promise.resolve(localMarkdownMod);
  if (!localMarkdownPromise) {
    localMarkdownPromise = import("./local-markdown").then((mod) => {
      localMarkdownMod = mod;
      return mod;
    });
  }
  return localMarkdownPromise;
}

export interface LocalFileDocState {
  summary: LocalFileSummary;
  page: NotePage | null;
  meta: LocalMarkdownMeta | null;
  baseHash: string;
  baseSerialized: string;
  currentSerialized: string;
  dirty: boolean;
  saving: boolean;
  loading: boolean;
  externalChanged: boolean;
  externalDisk: LocalFileDocument | null;
  revision: number;
  error: string | null;
}

export interface LocalFilesState {
  initialized: boolean;
  managed: boolean;
  files: LocalFileSummary[];
  selectedId: string | null;
  docs: Record<string, LocalFileDocState>;
}

const listeners = new Set<() => void>();
let state: LocalFilesState = {
  initialized: false,
  managed: false,
  files: [],
  selectedId: null,
  docs: {},
};

function emit(next: LocalFilesState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getLocalFilesState(): LocalFilesState {
  return state;
}

export function useLocalFilesState(): LocalFilesState {
  return useSyncExternalStore(subscribe, getLocalFilesState, getLocalFilesState);
}

function buildLoadedDocState(disk: LocalFileDocument, prevRevision: number, mdMod: LocalMarkdownModule): LocalFileDocState {
  if (!disk.exists) {
    return {
      summary: disk,
      page: null,
      meta: null,
      baseHash: "",
      baseSerialized: "",
      currentSerialized: "",
      dirty: false,
      saving: false,
      loading: false,
      externalChanged: false,
      externalDisk: null,
      revision: prevRevision + 1,
      error: null,
    };
  }
  const parsed = mdMod.parseLocalMarkdown(disk.id, disk.name, disk.content, () => createId("lblk"));
  return {
    summary: disk,
    page: parsed.page,
    meta: parsed.meta,
    baseHash: disk.hash,
    baseSerialized: parsed.initialSerialized,
    currentSerialized: parsed.initialSerialized,
    dirty: false,
    saving: false,
    loading: false,
    externalChanged: false,
    externalDisk: null,
    revision: prevRevision + 1,
    error: null,
  };
}

function patchDoc(id: string, patch: Partial<LocalFileDocState>): void {
  const existing = state.docs[id];
  if (!existing) return;
  emit({
    ...state,
    docs: { ...state.docs, [id]: { ...existing, ...patch } },
  });
}

function updateSummaryInFiles(summary: LocalFileSummary): LocalFileSummary[] {
  const found = state.files.some((item) => item.id === summary.id);
  if (!found) return [summary, ...state.files];
  return state.files.map((item) => (item.id === summary.id ? summary : item));
}

export async function refreshLocalFiles(preferredId?: string): Promise<LocalFilesState> {
  const res = await listLocalFiles();
  const validIds = new Set(res.files.map((f) => f.id));
  const nextDocs: Record<string, LocalFileDocState> = {};
  for (const [id, doc] of Object.entries(state.docs)) {
    if (!validIds.has(id)) continue;
    const freshSummary = res.files.find((f) => f.id === id) ?? doc.summary;
    nextDocs[id] = { ...doc, summary: freshSummary };
  }
  let nextSelected = preferredId && validIds.has(preferredId) ? preferredId : state.selectedId;
  if (!nextSelected || !validIds.has(nextSelected)) {
    nextSelected = res.files[0]?.id ?? null;
  }
  emit({
    initialized: true,
    managed: res.managed,
    files: res.files,
    selectedId: nextSelected,
    docs: nextDocs,
  });
  return state;
}

export async function selectAndLoadLocalFile(
  id: string,
  options?: { forceReload?: boolean },
): Promise<"loaded" | "reloaded" | "conflict" | "cached" | "error"> {
  const summary = state.files.find((item) => item.id === id);
  const existing = state.docs[id];
  emit({
    ...state,
    selectedId: id,
    docs: existing
      ? state.docs
      : {
          ...state.docs,
          [id]: {
            summary: summary ?? { id, path: "", name: "", dir: "", openedAt: "", exists: true, size: 0, mtimeMs: 0 },
            page: null,
            meta: null,
            baseHash: "",
            baseSerialized: "",
            currentSerialized: "",
            dirty: false,
            saving: false,
            loading: true,
            externalChanged: false,
            externalDisk: null,
            revision: 0,
            error: null,
          },
        },
  });

  if (existing && !options?.forceReload && !existing.loading && existing.page) {
    return checkLocalFileExternalChange(id);
  }

  patchDoc(id, { loading: true, error: null });
  try {
    const [disk, mdMod] = await Promise.all([readLocalFileApi(id), loadLocalMarkdown()]);
    const prevRev = state.docs[id]?.revision ?? 0;
    const loaded = buildLoadedDocState(disk, prevRev, mdMod);
    emit({
      ...state,
      files: updateSummaryInFiles(disk),
      docs: { ...state.docs, [id]: loaded },
    });
    return options?.forceReload ? "reloaded" : "loaded";
  } catch (error) {
    patchDoc(id, { loading: false, error: error instanceof Error ? error.message : "读取本地文件失败。" });
    return "error";
  }
}

export async function checkLocalFileExternalChange(
  id: string,
): Promise<"reloaded" | "conflict" | "cached" | "error"> {
  const existing = state.docs[id];
  if (!existing || existing.loading || existing.saving) return "cached";
  try {
    const [disk, mdMod] = await Promise.all([readLocalFileApi(id), loadLocalMarkdown()]);
    const current = state.docs[id];
    if (!current) return "cached";
    const files = updateSummaryInFiles(disk);
    if (!disk.exists) {
      if (current.dirty) {
        emit({
          ...state,
          files,
          docs: { ...state.docs, [id]: { ...current, summary: disk, externalChanged: true, externalDisk: disk } },
        });
        return "conflict";
      }
      emit({
        ...state,
        files,
        docs: { ...state.docs, [id]: buildLoadedDocState(disk, current.revision, mdMod) },
      });
      return "reloaded";
    }
    if (disk.hash === current.baseHash && current.summary.exists) {
      if (files !== state.files) emit({ ...state, files });
      return "cached";
    }
    if (!current.dirty) {
      emit({
        ...state,
        files,
        docs: { ...state.docs, [id]: buildLoadedDocState(disk, current.revision, mdMod) },
      });
      return "reloaded";
    }
    emit({
      ...state,
      files,
      docs: { ...state.docs, [id]: { ...current, summary: disk, externalChanged: true, externalDisk: disk } },
    });
    return "conflict";
  } catch {
    return "error";
  }
}

export function updateLocalFileTree(id: string, nextTree: BlockTree): void {
  const existing = state.docs[id];
  if (!existing?.page || !existing.meta || !localMarkdownMod) return;
  const serialized = localMarkdownMod.serializeLocalMarkdown(nextTree, existing.meta);
  const dirty = serialized !== existing.baseSerialized;
  emit({
    ...state,
    docs: {
      ...state.docs,
      [id]: {
        ...existing,
        page: { ...existing.page, block_tree: nextTree },
        currentSerialized: serialized,
        dirty,
      },
    },
  });
}

export async function saveLocalFile(
  id: string,
  options?: { force?: boolean },
): Promise<{ ok: true } | { ok: false; conflict?: boolean; error: string }> {
  const existing = state.docs[id];
  if (!existing?.page?.block_tree || !existing.meta) {
    return { ok: false, error: "文档尚未加载完成。" };
  }
  const mdMod = await loadLocalMarkdown();
  const content = mdMod.serializeLocalMarkdown(existing.page.block_tree, existing.meta);
  patchDoc(id, { saving: true, error: null });
  try {
    const res = await saveLocalFileApi(id, {
      content,
      expectedHash: options?.force ? undefined : existing.baseHash,
      force: Boolean(options?.force),
    });
    if (!res.ok) {
      patchDoc(id, {
        saving: false,
        externalChanged: true,
        externalDisk: res.disk,
        summary: res.disk,
      });
      return { ok: false, conflict: true, error: res.error };
    }
    const latest = state.docs[id];
    const stillDirty = Boolean(latest && latest.currentSerialized !== content);
    emit({
      ...state,
      files: updateSummaryInFiles(res.doc),
      docs: latest
        ? {
            ...state.docs,
            [id]: {
              ...latest,
              summary: res.doc,
              baseHash: res.doc.hash,
              baseSerialized: content,
              dirty: stillDirty,
              saving: false,
              externalChanged: false,
              externalDisk: null,
              error: null,
            },
          }
        : state.docs,
    });
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "保存本地文件失败。";
    patchDoc(id, { saving: false, error: message });
    return { ok: false, error: message };
  }
}

export async function closeLocalFile(id: string): Promise<void> {
  await closeLocalFileApi(id);
  const idx = state.files.findIndex((item) => item.id === id);
  const nextFiles = state.files.filter((item) => item.id !== id);
  const nextDocs = { ...state.docs };
  delete nextDocs[id];
  let nextSelected = state.selectedId;
  if (nextSelected === id) {
    nextSelected = nextFiles[idx]?.id ?? nextFiles[idx - 1]?.id ?? nextFiles[0]?.id ?? null;
  }
  emit({
    ...state,
    files: nextFiles,
    selectedId: nextSelected,
    docs: nextDocs,
  });
  if (nextSelected) {
    void selectAndLoadLocalFile(nextSelected);
  }
}

export async function pickAndOpenLocalFiles(): Promise<{ openedId: string | null; count: number; error?: string }> {
  const res = await pickLocalFilesApi();
  if (res.error) return { openedId: null, count: 0, error: res.error };
  if (res.cancelled || !res.files?.length) return { openedId: null, count: 0 };
  const targetId = res.files[res.files.length - 1].id;
  await refreshLocalFiles(targetId);
  await selectAndLoadLocalFile(targetId, { forceReload: true });
  return { openedId: targetId, count: res.files.length };
}

export async function revealLocalFile(id: string): Promise<void> {
  await revealLocalFileApi(id);
}

export async function importLocalFileToPersonal(id: string): Promise<LocalFileImportResponse> {
  const existing = state.docs[id];
  const markdown = existing?.dirty && existing.page?.block_tree && existing.meta
    ? (await loadLocalMarkdown()).serializeLocalMarkdown(existing.page.block_tree, existing.meta)
    : undefined;
  return importLocalFileApi(id, markdown);
}

export function resetLocalFilesStore(): void {
  emit({
    initialized: false,
    managed: false,
    files: [],
    selectedId: null,
    docs: {},
  });
}
