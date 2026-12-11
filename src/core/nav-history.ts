import type { PaneId } from "./tab-layout";

export const NAV_HISTORY_LIMIT = 50;

export interface NavStack {
  entries: string[];
  index: number;
}

export type PaneNavHistory = Record<PaneId, NavStack>;

export function emptyNavStack(): NavStack {
  return { entries: [], index: -1 };
}

export function createPaneNavHistory(): PaneNavHistory {
  return {
    left: emptyNavStack(),
    right: emptyNavStack(),
  };
}

/** Appends `pageId` to the navigation stack, discarding any forward branch
 *  and capping total depth to `limit`. Consecutive duplicates are ignored. */
export function recordNav(stack: NavStack, pageId: string, limit = NAV_HISTORY_LIMIT): NavStack {
  if (!pageId) return stack;
  const current = stack.index >= 0 && stack.index < stack.entries.length ? stack.entries[stack.index] : "";
  if (current === pageId) return stack;
  const head = stack.index >= 0 ? stack.entries.slice(0, stack.index + 1) : [];
  head.push(pageId);
  const max = Math.max(1, limit);
  const entries = head.length > max ? head.slice(head.length - max) : head;
  return { entries, index: entries.length - 1 };
}

function findStepIndex(
  stack: NavStack,
  delta: -1 | 1,
  currentPageId?: string,
  isValid?: (pageId: string) => boolean,
): number {
  if (stack.index < 0 || stack.index >= stack.entries.length) return -1;
  const active = currentPageId ?? stack.entries[stack.index];
  for (let i = stack.index + delta; i >= 0 && i < stack.entries.length; i += delta) {
    const candidate = stack.entries[i];
    if (!candidate || candidate === active) continue;
    if (isValid && !isValid(candidate)) continue;
    return i;
  }
  return -1;
}

export function canStepNav(
  stack: NavStack,
  delta: -1 | 1,
  currentPageId?: string,
  isValid?: (pageId: string) => boolean,
): boolean {
  return findStepIndex(stack, delta, currentPageId, isValid) >= 0;
}

export function stepNav(
  stack: NavStack,
  delta: -1 | 1,
  currentPageId?: string,
  isValid?: (pageId: string) => boolean,
): { stack: NavStack; pageId: string } | null {
  const nextIndex = findStepIndex(stack, delta, currentPageId, isValid);
  if (nextIndex < 0) return null;
  return {
    stack: { entries: stack.entries, index: nextIndex },
    pageId: stack.entries[nextIndex],
  };
}
