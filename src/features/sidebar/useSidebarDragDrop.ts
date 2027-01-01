import { useCallback, useRef, useState } from "react";
import { resolveCapturedDrop, type CapturedDrop } from "../../core/browser-drop";
import type { PageKind } from "../../core/types";
import {
  importLocalEntriesAction,
  importMarkdownFilesAction,
  type DropIndicatorState,
} from "./sidebar-drag";

interface SidebarDragDropDeps {
  activeSpaceId: string;
  inRemote: boolean;
  writable: boolean;
  createPage(parentId?: string | null, kind?: PageKind, options?: { block?: boolean; title?: string }): string | null;
  revealParent(parentId: string | null): void;
  refreshImports(): Promise<void>;
  afterNavigate(): void;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

export function useSidebarDragDrop({
  activeSpaceId,
  inRemote,
  writable,
  createPage,
  revealParent,
  refreshImports,
  afterNavigate,
  toast,
}: SidebarDragDropDeps) {
  const draggingIdsRef = useRef<string[]>([]);
  const [draggingIds, setDraggingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dropIndicator, setDropIndicator] = useState<DropIndicatorState | null>(null);
  const [rootDrop, setRootDrop] = useState(false);
  const [externalFileDrop, setExternalFileDrop] = useState(false);

  const clearDrag = useCallback(() => {
    draggingIdsRef.current = [];
    setDraggingIds(new Set());
    setDropIndicator(null);
    setRootDrop(false);
    setExternalFileDrop(false);
  }, []);

  const importMarkdownFiles = useCallback(
    (files: File[], parentId: string | null) => importMarkdownFilesAction({
      files, parentId, activeSpaceId, inRemote, writable, createPage, revealParent, refreshImports, afterNavigate, toast,
    }),
    [activeSpaceId, afterNavigate, createPage, inRemote, refreshImports, revealParent, toast, writable],
  );

  const importDroppedPayload = useCallback(
    async (captured: CapturedDrop, parentId: string | null) => {
      try {
        const entries = await resolveCapturedDrop(captured);
        await importLocalEntriesAction({
          entries, parentId, activeSpaceId, inRemote, writable, createPage, revealParent, refreshImports, afterNavigate, toast,
        });
      } catch (error) {
        toast(error instanceof Error ? error.message : "读取拖入的文件或文件夹失败", "error");
      }
    },
    [activeSpaceId, afterNavigate, createPage, inRemote, refreshImports, revealParent, toast, writable],
  );

  return {
    draggingIdsRef,
    draggingIds,
    setDraggingIds,
    dropIndicator,
    setDropIndicator,
    rootDrop,
    setRootDrop,
    externalFileDrop,
    setExternalFileDrop,
    clearDrag,
    importMarkdownFiles,
    importDroppedPayload,
  };
}
