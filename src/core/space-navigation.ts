import { inTrash, isShelved, spaceOfPage } from "./page-tree";
import type { NotePage, SpaceSummary, WorkspaceState } from "./types";

/** Navigable spaces (team knowledge bases & mounted remote spaces) switch cleanly
 *  in WorkspaceDocument instead of mixing into personal pages. */
export function isNavigableSpace(space: SpaceSummary | undefined): boolean {
  return Boolean(space?.knowledgeBase || space?.remote);
}

/** Ordinary shared pages stay in the existing personal navigation. */
export function navigationSpaceOf(pages: Record<string, NotePage>, spaces: Record<string, SpaceSummary>, pageId: string): string {
  const scope = spaceOfPage(pages, pageId);
  return scope && isNavigableSpace(spaces[scope]) ? scope : "personal";
}

export function pagesInSpace(pages: Record<string, NotePage>, spaces: Record<string, SpaceSummary>, spaceId: string): Record<string, NotePage> {
  return Object.fromEntries(Object.entries(pages).filter(([id]) => navigationSpaceOf(pages, spaces, id) === spaceId));
}

export function firstPageInSpace(state: WorkspaceState, spaces: Record<string, SpaceSummary>, spaceId: string, rememberedId?: string): string {
  const available = (id: string) => Boolean(state.pages[id] && !inTrash(state.pages, id) && navigationSpaceOf(state.pages, spaces, id) === spaceId);
  const active = (id: string) => available(id) && !isShelved(state.pages, id);
  if (rememberedId && available(rememberedId)) return rememberedId;
  if (spaceId !== "personal") {
    const space = spaces[spaceId];
    const home = space?.knowledgeBase?.homePageId ?? space?.remote?.rootPageId ?? "";
    if (home && available(home)) return home;
    if (space?.remote) {
      return state.roots.find(active) ?? Object.keys(state.pages).find(active) ?? state.roots.find(available) ?? Object.keys(state.pages).find(available) ?? "";
    }
    return "";
  }
  return state.roots.find(active) ?? Object.keys(state.pages).find(active) ?? state.roots.find(available) ?? Object.keys(state.pages).find(available) ?? "";
}
