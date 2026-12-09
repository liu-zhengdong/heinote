import { useCallback } from "react";
import { useUi } from "../app/ui-context";
import { copyText } from "../core/clipboard";
import { resolveShareOrigin } from "../core/share-origin";

/** A page's own address: this app's, landing on the page — a block, which is
 *  a page, lands on it in the page it is shown in. */
export function pageUrl(pageId: string): string {
  const origin = resolveShareOrigin();
  if (window.location.pathname.startsWith("/s/")) {
    return `${origin}${window.location.pathname}#page=${encodeURIComponent(pageId)}`;
  }
  return `${origin}${window.location.pathname}#${pageId}`;
}

/** Copies a page's link and says whether it could — one way wherever a page's
 *  link is copied: its bar, its menus, the page list, Share. */
export function useCopyPageLink(): (pageId: string) => void {
  const { toast } = useUi();
  return useCallback((pageId: string) => {
    void copyText(pageUrl(pageId))
      .then(() => toast("Link copied to clipboard", "success"))
      .catch(() => toast("Could not copy that link", "error"));
  }, [toast]);
}
