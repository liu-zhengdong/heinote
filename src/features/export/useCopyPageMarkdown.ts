import { useCallback } from "react";
import { copyText } from "../../core/clipboard";
import { formatPageMarkdown, formatPageMarkdownSync } from "./page-markdown";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";

/** Copies any non-app page as a complete Markdown document (`# 标题` +正文)
 *  with lazy UC-48 body hydration when triggered from the sidebar before a
 *  page has been opened. Stays synchronous before `copyText` whenever the
 *  body is already loaded so Safari/WebKit preserves clipboard user activation. */
export function useCopyPageMarkdown(): (pageId: string) => Promise<boolean> {
  const { document, preferences } = useWorkspace();
  const { toast } = useUi();

  return useCallback(async (pageId: string): Promise<boolean> => {
    const pages = document?.state.pages;
    const initial = pages?.[pageId];
    if (!pages || !initial || initial.kind === "app") {
      toast("该页面不支持复制为 Markdown", "info");
      return false;
    }
    const viewId = preferences.database_views[pageId];
    if (initial.kind !== "slides" && initial.block_tree !== undefined) {
      const markdown = formatPageMarkdownSync(initial, { pages, viewId });
      if (markdown === null) return false;
      try {
        await copyText(markdown);
        toast("已复制 Markdown", "success");
        return true;
      } catch {
        toast("复制失败，请重试", "error");
        return false;
      }
    }
    try {
      if (initial.block_tree === undefined && document) {
        await document.loadPages([pageId]);
      }
      const latestPages = document?.state.pages ?? pages;
      const target = latestPages[pageId] ?? initial;
      const markdown = await formatPageMarkdown(target, { pages: latestPages, viewId });
      if (markdown === null) {
        toast("该页面不支持复制为 Markdown", "info");
        return false;
      }
      await copyText(markdown);
      toast("已复制 Markdown", "success");
      return true;
    } catch {
      toast("复制失败，请重试", "error");
      return false;
    }
  }, [document, preferences.database_views, toast]);
}
