import { useEffect, useMemo, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { resolveIncomingAppRoute } from "../core/deep-link";
import { inTrash, isPurging } from "../core/page-tree";
import { firstPageInSpace, isNavigableSpace, navigationSpaceOf } from "../core/space-navigation";
import {
  activePageOfLayout,
  emptySpaceTabLayout,
  openPageInLayout,
  pruneSpaceTabLayout,
  readTabLayouts,
  writeTabLayouts,
  type StoredTabLayouts,
} from "../core/tab-layout";
import type { Person, SpaceSummary } from "../core/types";
import { createPlatformClient, type PlatformClient } from "../platform/client";
import { consumePrefetchedSpaces, request } from "../platform/http";
import { isNetworkError, readCachedSpaces, writeCachedSpaces } from "../platform/pwa";
import { loadAndBootstrapRemoteMounts } from "../platform/remote-mounts";
import { WorkspaceDocument, type SyncStatus } from "../platform/workspace-document";
import type { WorkspaceStateStore } from "../workspace/workspace-store";
import { readSpaceNavigation } from "./space-navigation-state";
import type { WorkspaceTabCore } from "./workspace-tabs-hook";

interface BootstrappedWorkspace {
  client: PlatformClient;
  doc: WorkspaceDocument;
  initialSpaces: SpaceSummary[];
  initialSpaceId: string;
  storedLayouts: StoredTabLayouts;
  savedInitialLayout: StoredTabLayouts["spaces"][string] | undefined;
  catalog: Record<string, SpaceSummary>;
  rememberedPages: Record<string, string>;
  pendingMountSpace: string | null;
}

async function openInitialWorkspace(
  sessionUser: Person | null,
  initialUrlPage: string | undefined,
): Promise<BootstrappedWorkspace> {
  const client = await createPlatformClient(sessionUser);
  const remembered = readSpaceNavigation(client.bootstrap.user.id);
  const prefetched = consumePrefetchedSpaces<SpaceSummary[]>(client.bootstrap.user.id);
  const spacesPromise = (
    prefetched
      ? Promise.all([
          prefetched,
          loadAndBootstrapRemoteMounts().catch(() => [] as SpaceSummary[]),
        ]).then(([local, remote]) => [...local, ...remote])
      : client.spaces.installations()
  )
    .then((list) => {
      writeCachedSpaces(client.bootstrap.user.id, list);
      return list;
    })
    .catch((reason: unknown) => {
      if (isNetworkError(reason)) return readCachedSpaces(client.bootstrap.user.id) ?? ([] as SpaceSummary[]);
      throw reason;
    });
  const locatePromise = initialUrlPage && remembered.pages[remembered.spaceId] !== initialUrlPage
    ? request<{ scope: string; spaceId: string; pageId?: string }>(`/api/records/locate?page=${encodeURIComponent(initialUrlPage)}`).catch(() => null)
    : Promise.resolve(null);
  const [initialSpaces, located] = await Promise.all([spacesPromise, locatePromise])
    .catch(async (reason: unknown) => { await client.close(); throw reason; });
  const catalog = Object.fromEntries(initialSpaces.map((space) => [space.spaceId, space]));
  const pendingMountSpace = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("heinote:pending_mount_space") : null;
  let initialSpaceId = pendingMountSpace && isNavigableSpace(catalog[pendingMountSpace])
    ? pendingMountSpace
    : (isNavigableSpace(catalog[remembered.spaceId]) ? remembered.spaceId : "personal");
  if (located && (located.spaceId === "personal" || isNavigableSpace(catalog[located.spaceId]))) {
    initialSpaceId = located.spaceId;
  }
  const storedLayouts = readTabLayouts(client.bootstrap.user.id);
  const savedInitialLayout = storedLayouts.spaces[initialSpaceId];
  const savedInitialActive = savedInitialLayout ? activePageOfLayout(savedInitialLayout) : "";
  const seedPageId = (located?.pageId || initialUrlPage) ?? (
    savedInitialActive
    || remembered.pages[initialSpaceId]
    || catalog[initialSpaceId]?.knowledgeBase?.homePageId
    || catalog[initialSpaceId]?.remote?.rootPageId
    || undefined
  );
  const doc = await WorkspaceDocument.open(client, initialSpaces, { activeSpaceId: initialSpaceId, seedPageId })
    .catch(async (reason: unknown) => { await client.close(); throw reason; });
  return {
    client,
    doc,
    initialSpaces,
    initialSpaceId,
    storedLayouts,
    savedInitialLayout,
    catalog,
    rememberedPages: remembered.pages,
    pendingMountSpace,
  };
}

export function useWorkspaceBootstrap({
  sessionUser,
  store,
  platformRef,
  spacesRef,
  initialSpacesRef,
  activeSpaceRef,
  tabCore,
  setSpaceCatalog,
  setEmptySpaceId,
}: {
  sessionUser: Person | null;
  store: WorkspaceStateStore;
  platformRef: MutableRefObject<PlatformClient | null>;
  spacesRef: MutableRefObject<Record<string, SpaceSummary>>;
  initialSpacesRef: MutableRefObject<SpaceSummary[] | undefined>;
  activeSpaceRef: MutableRefObject<string>;
  tabCore: WorkspaceTabCore;
  setSpaceCatalog(list: readonly SpaceSummary[]): void;
  setEmptySpaceId: Dispatch<SetStateAction<string>>;
}) {
  const [document, setDocument] = useState<WorkspaceDocument | null>(null);
  const [platformClient, setPlatform] = useState<PlatformClient | null>(null);
  const [loading, setLoading] = useState(true);
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directorySynced, setDirectorySynced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SyncStatus>("saved");

  const initialResolvedRoute = typeof window !== "undefined"
    ? resolveIncomingAppRoute(window.location.href, window.location.origin)
    : null;
  const initialUrlPage = useRef(
    initialResolvedRoute
      ? (new URL(initialResolvedRoute, "http://heinote.local").searchParams.get("page") ?? undefined)
      : undefined,
  ).current;

  const platform = useMemo(() => platformClient && sessionUser?.id === platformClient.bootstrap.user.id
    ? { ...platformClient, bootstrap: { ...platformClient.bootstrap, user: { ...platformClient.bootstrap.user, displayName: sessionUser.displayName, avatarUrl: sessionUser.avatarUrl } } }
    : platformClient, [platformClient, sessionUser]);
  platformRef.current = platform;

  const { applySpaceLayout, selectedRef, setSelectedPageIdRaw, setTabLayouts, tabLayoutsRef } = tabCore;

  useEffect(() => {
    let active = true;
    let opened: WorkspaceDocument | null = null;
    let unsubscribe = () => {};

    void openInitialWorkspace(sessionUser, initialUrlPage)
      .then(async (boot) => {
        if (!active) {
          await boot.doc.close();
          await boot.client.close();
          return;
        }
        if (boot.pendingMountSpace && typeof sessionStorage !== "undefined") {
          try { sessionStorage.removeItem("heinote:pending_mount_space"); } catch { /* ignore */ }
        }
        const { client, doc: next, initialSpaces, initialSpaceId, storedLayouts, savedInitialLayout, catalog, rememberedPages } = boot;
        initialSpacesRef.current = initialSpaces;
        opened = next;
        platformRef.current = client;
        setPlatform(client);
        setDocument(next);
        setDirectoryLoading(next.directoryLoading);
        setDirectorySynced(next.directorySynced);
        const stopSync = next.onSyncStatus(setSaveStatus);
        const saveNow = () => { if (next.unsaved) void next.flush().catch(() => undefined); };
        const onVisibility = () => { if (globalThis.document.visibilityState === "hidden") saveNow(); };
        const onBeforeUnload = (event: BeforeUnloadEvent) => { if (!next.unsaved) return; saveNow(); event.preventDefault(); };
        window.addEventListener("pagehide", saveNow);
        window.addEventListener("beforeunload", onBeforeUnload);
        globalThis.document.addEventListener("visibilitychange", onVisibility);

        setSpaceCatalog(initialSpaces);
        setEmptySpaceId(initialSpaceId);
        activeSpaceRef.current = initialSpaceId;

        let baseLayout = savedInitialLayout ?? emptySpaceTabLayout();
        if (!next.directoryLoading && next.directorySynced) {
          baseLayout = pruneSpaceTabLayout(
            baseLayout,
            (id) => Boolean(next.state.pages[id] && !isPurging(next.state.pages, id)),
            (id) => inTrash(next.state.pages, id),
          );
        }
        const landedId = firstPageInSpace(
          next.state, catalog, initialSpaceId,
          initialUrlPage ?? (activePageOfLayout(baseLayout) || rememberedPages[initialSpaceId]),
        );
        const initialLayout = initialUrlPage && next.state.pages[initialUrlPage]
          ? openPageInLayout(baseLayout, initialUrlPage, { mode: "default" }).layout
          : (baseLayout.left.tabs.length > 0 ? baseLayout : emptySpaceTabLayout(landedId));
        const nextStoredLayouts: StoredTabLayouts = {
          v: 1,
          spaces: { ...storedLayouts.spaces, [initialSpaceId]: initialLayout },
        };
        tabLayoutsRef.current = nextStoredLayouts;
        setTabLayouts(nextStoredLayouts);
        writeTabLayouts(client.bootstrap.user.id, nextStoredLayouts);
        const initialActiveId = activePageOfLayout(initialLayout);
        selectedRef.current = initialActiveId;
        setSelectedPageIdRaw(initialActiveId);
        if (initialLayout.split) {
          const toLoad = [initialLayout.left.activePageId, initialLayout.right.activePageId].filter(Boolean);
          if (toLoad.length) void next.loadPages(toLoad).catch(() => undefined);
        }
        store.set(next.state);
        const stopChanges = next.onChange((nextState) => {
          store.set(nextState);
          setDirectoryLoading(next.directoryLoading);
          setDirectorySynced(next.directorySynced);
          if (selectedRef.current && isPurging(nextState.pages, selectedRef.current)) {
            const purgingId = selectedRef.current;
            const spaceKey = navigationSpaceOf(nextState.pages, spacesRef.current, purgingId);
            activeSpaceRef.current = spaceKey;
            setEmptySpaceId(spaceKey);
            applySpaceLayout(spaceKey, (prev) => pruneSpaceTabLayout(prev, (id) => id !== purgingId && !isPurging(nextState.pages, id)));
          }
        });
        unsubscribe = () => {
          stopChanges();
          stopSync();
          window.removeEventListener("pagehide", saveNow);
          window.removeEventListener("beforeunload", onBeforeUnload);
          globalThis.document.removeEventListener("visibilitychange", onVisibility);
        };
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "HeiNote could not open"))
      .finally(() => { if (active) setLoading(false); });

    return () => {
      active = false;
      if (opened) {
        unsubscribe();
        void opened.close().finally(() => opened?.platform.close());
      }
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- sessionUser and initialUrlPage are bootstrap-once inputs for mounting the workspace provider
  }, [applySpaceLayout, store, setSpaceCatalog]);

  return { document, platform, loading, directoryLoading, directorySynced, error, saveStatus };
}
