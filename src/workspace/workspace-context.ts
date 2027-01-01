import { createContext, useContext } from "react";
import type {
  BlockMutation,
  BlockTree,
  CollaboratorPresence,
  DatabaseConfig,
  NotePage,
  PageVersion,
  SourceFileMeta,
  SpaceRoster,
  SpaceSummary,
  WorkspacePreferences,
} from "../core/types";
import type { PaneNavHistory } from "../core/nav-history";
import type { OpenPageMode, PaneId, SpaceTabLayout } from "../core/tab-layout";
import type { HistoryFocus, HistoryInput } from "../core/workspace-history";
import type { SemanticLocalOpInput } from "../collaboration/client";
import type { KnowledgeBaseClient, PlatformClient } from "../platform/client";
import type { SyncStatus, WorkspaceDocument, WorkspaceMutation } from "../platform/workspace-document";

/** The fields of a page a caller may change directly; its body is the
 *  editor's, written block by block. */
export type PagePatch = Partial<Omit<NotePage, "id" | "block_tree" | "created_at" | "created_by" | "updated_at" | "updated_by">>;

export interface CreatePageOptions {
  /** Open the page once it exists. On by default: creating a page is usually
   *  the start of writing in it. An inline database is the exception — it is
   *  made to be drawn where you already are, not to take you somewhere else. */
  select?: boolean;
  /** A database's starting shape, in place of the blank one-table default. */
  database?: DatabaseConfig;
  /** Leave the page's block at the end of its parent's body, as Notion does
   *  for a page made from the sidebar. The editor, which leaves its own block
   *  where the caret is, does not ask. */
  block?: boolean;
  /** Its name from the start — a page made from a mention is named by what
   *  was typed after the `@`. */
  title?: string;
  /** Pre-parsed body blocks (e.g. from importing a single Markdown file). */
  blockTree?: BlockTree;
  /** Original source file metadata when imported from a code/config/text file. */
  sourceFile?: SourceFileMeta;
  pane?: PaneId;
  openMode?: OpenPageMode;
}

export interface MovePageOptions {
  /** Target manual sidebar order for the moved/reordered page. */
  sidebarOrder?: number;
  /** Optional sibling re-spacing map produced by `planSidebarReorder`. */
  rewriteOrders?: Record<string, number>;
}

export interface MovePagesOptions {
  /** Target manual sidebar order per moved/reordered page. */
  sidebarOrders?: Record<string, number>;
  /** Optional sibling re-spacing map produced by `planSidebarBatchReorder`. */
  rewriteOrders?: Record<string, number>;
}

/** Stable workspace actions — separated so action-only consumers do not need
 *  to re-render on selection, preference, or roster changes. */
export interface WorkspaceActionsValue {
  switchSpace(spaceId: string): void;
  activateSpace(spaceId: string, options?: { seedPageId?: string }): Promise<void>;
  ensureAllSpaces(): Promise<void>;
  openLocatedPage(wanted: string): Promise<boolean>;
  setSidebarSort(sort: WorkspacePreferences["sidebar_sort"]): Promise<void>;
  refreshSpaces(): Promise<void>;
  knowledgeBases: KnowledgeBaseClient;
  selectPage(pageId: string, options?: { pane?: PaneId; mode?: OpenPageMode }): { pinProtected?: boolean } | void;
  openInNewTab(pageId: string, pane?: PaneId): void;
  openInRightSplit(pageId: string): void;
  goBack(pane?: PaneId): boolean;
  goForward(pane?: PaneId): boolean;
  activateTab(pane: PaneId, pageId: string): void;
  togglePinTab(pane: PaneId, pageId: string): boolean | null;
  closeTab(pane: PaneId, pageId: string, options?: { viaShortcut?: boolean }): { blockedByPin?: boolean; collapsedSplit?: boolean };
  closeOtherTabs(pane: PaneId, keepPageId: string): void;
  closeRightTabs(pane: PaneId, fromPageId: string): void;
  moveTab(fromPane: PaneId, pageId: string, toPane: PaneId, insertIndex?: number): void;
  toggleSplit(): { split: boolean; merged?: boolean };
  focusPane(pane: PaneId): void;
  setSplitRatio(ratio: number): void;
  createPageInPane(pane: PaneId, kind?: NotePage["kind"]): string | null;
  /** Pulls pages' bodies into the window (UC-48). Idempotent; safe to call
   *  from rendering code whenever a page is about to be shown or read. */
  loadPages(pageIds: readonly string[]): void;
  /** Pulls pages' version history and edit events on demand (UC-56). */
  loadHistory(pageIds: readonly string[]): Promise<void>;
  /** ⌘/Ctrl+S: waits on every write so far, then answers where they stand —
   *  "saved" only once the server really has them. */
  saveNow(): Promise<SyncStatus>;
  openGraph(): void;
  closeGraph(): void;
  createPage(parentId?: string | null, kind?: NotePage["kind"], options?: CreatePageOptions): string | null;
  /** Changes some of a page's fields — only those named, however long ago
   *  the caller read the page, so nothing written since is put back. */
  updatePage(pageId: string, patch: PagePatch): void;
  /** Copies a page tree. `toPersonal`: the copy's root lands at the top
   *  level of the member's own space — the sanctioned way content leaves a
   *  shared space or a knowledge base. */
  duplicatePage(pageId: string, options?: { block?: boolean; sameTitle?: boolean; toPersonal?: boolean }): string | null;
  /** Copies a page and its subtree into another document page — or, with
   *  `parentId` null, to the top level of the member's own space. */
  copyPageTo(pageId: string, parentId: string | null): Promise<string | null>;
  /** Moves a page to another folder and/or updates its manual sidebar order. */
  movePage(pageId: string, parentId: string | null, options?: MovePageOptions): void;
  /** Moves multiple pages atomically to another folder and/or updates their manual sidebar order. */
  movePages(pageIds: readonly string[], parentId: string | null, options?: MovePagesOptions): void;
  /** Creates a new database and groups eligible ordinary pages under it as rows. */
  groupPagesIntoDatabase(pageIds: readonly string[]): Promise<{ databaseId: string; movedCount: number; skipped: number; atomic: boolean } | { refusal: string }>;
  /** Converts an ordinary document page in place into a database. */
  convertDocumentToDatabase(pageId: string): Promise<{ rowCount: number; preservedBodyRowId?: string } | { refusal: string }>;
  /** Converts a database back into an ordinary document page while keeping its rows as child pages. */
  convertDatabaseToDocument(databaseId: string): { rowCount: number } | { refusal: string };
  applyBlockMutations(pageId: string, mutations: BlockMutation[]): void;
  /** Writes a change already worked out as writes — the editor's, sent to
   *  the pages holding what it touched. `record: false` keeps it out of undo. */
  commitWrites(mutations: WorkspaceMutation[], record?: boolean): void;
  /** Commits single-page semantic OT ops directly on the active PageSession.
   *  Returns false if no editable collaborative session is open yet. */
  commitPageOps(pageId: string, ops: readonly SemanticLocalOpInput[], options?: { record?: boolean; fold?: boolean }): boolean;
  /** Keeps a checkpoint of the page in its history. False when the page is
   *  too large for one: nothing is kept. */
  checkpointPage(pageId: string, summary: string): boolean;
  /** Archive (shelve) or unarchive a completed project page tree. */
  setPageShelved(pageId: string, shelved: boolean): void;
  /** Archive (shelve) or unarchive multiple completed project page trees atomically. */
  setPagesShelved(pageIds: readonly string[], shelved: boolean): { roots: string[]; totalAffected: number; skipped: number };
  /** To the trash. The page's block leaves its parent's body with it and is
   *  kept for a restore. */
  archivePage(pageId: string): void;
  /** Move multiple page trees to the trash atomically. */
  archivePages(pageIds: readonly string[]): { roots: string[]; totalAffected: number; skipped: number };
  /** Out of the trash, its row back where it was — and open, unless
   *  `select` is false. */
  restorePage(pageId: string, options?: { select?: boolean }): void;
  /** Restore multiple trashed pages atomically. */
  restorePages(pageIds: readonly string[], options?: { select?: boolean }): { restored: string[]; skipped: number };
  deletePage(pageId: string): Promise<void>;
  deletePages(pageIds: readonly string[]): Promise<{ deletedRoots: string[]; totalAffected: number; failed: number; skipped: number }>;
  restoreVersion(pageId: string, version: PageVersion): void;
  savePinnedVersion(pageId: string, summary?: string): Promise<PageVersion>;
  deleteVersion(pageId: string, versionId: string): Promise<void>;
  canDeleteVersion(pageId: string, version: PageVersion): boolean;
  /** The space a shared page lives in — its own, or its shared parent's —
   *  created (and the page tree carried into it) the first time. */
  ensureShareSpace(pageId: string): Promise<string>;
  /** Brings a shared page tree back to this member's own pages, and removes
   *  everyone else from its space. The owner's to do. */
  stopSharing(pageId: string): Promise<void>;
  /** Leaves the space a page was shared through; its pages go with it. */
  leaveShare(pageId: string): Promise<void>;
  /** The space a page lives in, if it is shared — itself or through a parent. */
  spaceOf(pageId: string): string | undefined;
  /** False for a page in a space where this member can only view. */
  canEdit(pageId: string): boolean;
  /** Whether a page may move under a target (null: the top level; left out:
   *  anywhere) — the one rule behind dragging a page in the list and "Move
   *  to". */
  canMovePage(pageId: string, targetId?: string | null): boolean;
  /** Whether this member may reorder a page among its current siblings. */
  canOrderPage(pageId: string): boolean;
  /** Whether this member may archive (shelve) or unarchive a page (`canShelvePage`). */
  canShelvePage(pageId: string): boolean;
  /** Whether this member may move a page to the trash (`canTrashPage`). */
  canTrashPage(pageId: string): boolean;
  canRestorePage(pageId: string): boolean;
  canDeletePage(pageId: string): boolean;
  isFavorite(pageId: string): boolean;
  toggleFavorite(pageId: string): void;
  setFavorites(pageIds: readonly string[], favorite: boolean): void;
  setPreference<K extends keyof WorkspacePreferences>(key: K, value: WorkspacePreferences[K]): void;
  /** ⌘Z and ⌘⇧Z: take back, or put back, this window's last change, and put
   *  the caret where it was. False when there is nothing to take back. */
  undo(): boolean;
  redo(): boolean;
  canUndo(): boolean;
  canRedo(): boolean;
  /** Ends the step in progress, so the editor's next write is a step of its
   *  own; `focus` is where that step leaves the caret. */
  checkpointHistory(focus?: HistoryFocus | null): void;
  /** Marks the change being made as typing, so a run of it folds into one step. */
  annotateHistory(input: HistoryInput): void;
}

/** What changes rarely — the actions, the selection, the member's spaces
 *  and preferences — so a view reading it is not redrawn by every keystroke.
 *  The pages themselves are read through the workspace store
 *  (`useWorkspaceState`, `usePage`, `usePages`), the save state and who is
 *  here through `useActivity`. */
export interface WorkspaceContextValue extends WorkspaceActionsValue {
  document: WorkspaceDocument | null;
  platform: PlatformClient | null;
  selectedPageId: string;
  tabLayout: SpaceTabLayout;
  navHistory: PaneNavHistory;
  loading: boolean;
  directoryLoading: boolean;
  error: string | null;
  preferences: WorkspacePreferences;
  activeSpaceId: string;
  activeSpace: SpaceSummary | null;
  sidebarSort: WorkspacePreferences["sidebar_sort"];
  /** Whether the page pane shows the graph instead of the selected page —
   *  opened there as a note opens there. Choosing a page, even the one that
   *  was open, or making one, puts the page back. */
  graphOpen: boolean;
  /** The spaces this member belongs to, by id: their role in each and what
   *  it lets them do. Kept current by the live membership feed. */
  spaces: Record<string, SpaceSummary>;
  /** Who is in each space and who has been asked in, by space — each kept
   *  current by its own live roster. */
  rosters: Record<string, SpaceRoster>;
  /** Set when rendering inside an unauthenticated public share host (`/s/:token`). */
  shareToken?: string;
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);
export const WorkspaceActionsContext = createContext<WorkspaceActionsValue | null>(null);

/** What this window is doing now: where its writes are — stored, on their
 *  way, or refused — and who else is on the page. Apart from the rest, as it
 *  changes with every save. */
export interface ActivityValue {
  saveStatus: SyncStatus;
  presence: CollaboratorPresence[];
}
export const ActivityContext = createContext<ActivityValue>({ saveStatus: "saved", presence: [] });

/** Where this window's writes are, and who else is on the page. */
export function useActivity(): ActivityValue {
  return useContext(ActivityContext);
}

/** Stable workspace actions only, decoupled from navigation and roster state. */
export function useWorkspaceActions(): WorkspaceActionsValue {
  const context = useContext(WorkspaceActionsContext);
  if (!context) throw new Error("useWorkspaceActions must be used inside WorkspaceProvider");
  return context;
}

export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return context;
}

/* The public reader renders outside any workspace — hooks that only need
 *  preferences fall back to null there. */
export function useWorkspaceOptional(): WorkspaceContextValue | null {
  return useContext(WorkspaceContext);
}
