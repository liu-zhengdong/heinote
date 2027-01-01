import { createContext, useContext, useEffect } from "react";
import type { ToastAction, ToastTone } from "../components/Toast";
import type { GithubResult } from "../core/github-auth";
import type { ImportJobDto } from "../core/import-types";
import type { TodoNavTarget } from "../core/todos";
import { syncThemeColor, type SharedPayload } from "../platform/pwa";

export type MemoQuickFilter = "all" | "pinned" | "commented" | "untagged";

export interface MemoJumpTarget {
  memoId: string;
  commentId?: string;
  nonce: number;
}

export interface TodoJumpTarget {
  id: string;
  completed?: boolean;
  nonce: number;
}

export interface ChatOpenTarget {
  pageId?: string;
  messageId?: string;
  quoteBlockId?: string;
  quotePreview?: string;
  nonce: number;
}

export interface HistoryOpenTarget {
  pageId: string;
  versionId: string;
  blockId?: string;
  query?: string;
  nonce: number;
}

export interface ToastOptions {
  action?: ToastAction;
}

export type AccountSettingsSection = "profile" | "preferences" | "invitations" | "tokens" | "data";

export interface UiContextValue {
  toast(message: string, tone?: ToastTone, options?: ToastOptions): void;
  quickFindOpen: boolean;
  setQuickFindOpen(open: boolean): void;
  drawerOpen: boolean;
  setDrawerOpen(open: boolean): void;
  memoQuickFilter: MemoQuickFilter;
  setMemoQuickFilter(filter: MemoQuickFilter): void;
  memoTagFilter: string | null;
  setMemoTagFilter(tag: string | null): void;
  memoTarget: MemoJumpTarget | null;
  openMemo(memoId?: string, commentId?: string): void;
  memoRefreshNonce: number;
  bumpMemoRefresh(): void;
  memoFocusNonce: number;
  focusMemoComposer(): void;
  todoNav: TodoNavTarget;
  setTodoNav(nav: TodoNavTarget): void;
  todoTarget: TodoJumpTarget | null;
  openTodo(id: string, completed?: boolean): void;
  todoRefreshNonce: number;
  bumpTodoRefresh(): void;
  todoFocusNonce: number;
  focusTodoComposer(): void;
  pendingMemoShare: SharedPayload | null;
  setPendingMemoShare(payload: SharedPayload | null): void;
  /** The page whose sharing is open, or null. Keyed by page rather than a
   *  boolean so that opening Share *as part of* a navigation — creating a page
   *  and immediately sharing it — cannot be undone by the navigation. */
  sharePageId: string | null;
  requestShare(pageId: string): void;
  closeShare(): void;
  /** Document page whose share-image studio is open, or null. Lives at app level
   *  so viewport changes across the 560px breakpoint do not unmount it inside TopBar. */
  shareImagePageId: string | null;
  openShareImage(pageId: string): void;
  closeShareImage(): void;
  /** The page open in the side peek, Notion's — a database row opened beside
   *  the page it is in, or a link followed (a block is a page) — or null. One
   *  at a time, for the window. */
  peekPageId: string | null;
  openPeek(pageId: string): void;
  closePeek(): void;
  /** The admin console view. Seamless integrated workspace on desktop, full-screen on mobile. */
  adminOpen: boolean;
  setAdminOpen(open: boolean): void;
  openAdmin(): void;
  closeAdmin(): void;
  /** Whether the page history sheet/panel is open, plus optional target version & block to preview. */
  historyOpen: boolean;
  setHistoryOpen(open: boolean): void;
  historyTarget: HistoryOpenTarget | null;
  openHistoryVersion(target: Omit<HistoryOpenTarget, "nonce">): void;
  clearHistoryTarget(): void;
  /** Whether the page chat room drawer is open, plus optional target message or block quote. */
  chatOpen: boolean;
  setChatOpen(open: boolean): void;
  chatTarget: ChatOpenTarget | null;
  openChat(options?: { pageId?: string; messageId?: string; quoteBlockId?: string; quotePreview?: string }): void;
  clearChatTarget(): void;
  /** Account settings dialog state lives at app level so viewport changes across
   *  the 560px breakpoint do not unmount open settings inside Sidebar. */
  accountSettingsOpen: boolean;
  accountSettingsNotice: GithubResult | null;
  accountSettingsSection: AccountSettingsSection | null;
  openAccountSettings(notice?: GithubResult | null, section?: AccountSettingsSection | null): void;
  closeAccountSettings(): void;
  importJobs: ImportJobDto[];
  selectedImportId: string | null;
  selectImport(id: string | null): void;
  refreshImports(): Promise<void>;
  cancelImportJob(id: string): Promise<void>;
  dismissImportJob(id: string): Promise<void>;
}

export const UiContext = createContext<UiContextValue | null>(null);

/** Applies the member's theme choice to the document element, always as a
 *  concrete value: "system" is resolved here against the media query and
 *  re-resolved when the desk changes underneath it. */
export function useThemeAttribute(theme: string): void {
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "light" || theme === "dark") {
      root.dataset.theme = theme;
      syncThemeColor(theme);
      return;
    }
    const query = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const resolved = query.matches ? "dark" : "light";
      root.dataset.theme = resolved;
      syncThemeColor(resolved);
    };
    apply();
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [theme]);
}

export function useUi(): UiContextValue {
  const context = useContext(UiContext);
  if (!context) throw new Error("useUi must be used inside UiProvider");
  return context;
}
