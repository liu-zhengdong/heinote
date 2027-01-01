/** Device-local reading width preference and symmetric breakout controller for
 *  inline databases inside documents (Plan B: flush with reading column by
 *  default, with an on-demand symmetric wide toggle). */

import { useLayoutEffect, useState, type RefObject } from "react";
import type { DatabaseProperty, DatabaseView as View } from "../../core/types";
import { measureSymmetricBreakout } from "../../shared/symmetric-breakout";
import { COLUMN_WIDTH, columnWidth as savedColumnWidth, TITLE_COLUMN } from "./database-model";

export const INLINE_WIDE_STORAGE_KEY = "heinote.inlineDb.wide";
export const INLINE_WIDE_MAX_ENTRIES = 128;

/** Visible width of `.db__add-property > button` (36px), avoiding spurious wide
 *  toggles on narrow tables that only overflow because of the 180px filler column. */
const ADD_PROPERTY_BUTTON_WIDTH = 36;

function readIds(): string[] {
  try {
    const raw = window.localStorage.getItem(INLINE_WIDE_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const item of parsed) {
      if (typeof item !== "string" || !item || seen.has(item)) continue;
      seen.add(item);
      ids.push(item);
    }
    return ids.slice(-INLINE_WIDE_MAX_ENTRIES);
  } catch {
    return [];
  }
}

function writeIds(ids: readonly string[]): void {
  try {
    if (ids.length === 0) window.localStorage.removeItem(INLINE_WIDE_STORAGE_KEY);
    else window.localStorage.setItem(INLINE_WIDE_STORAGE_KEY, JSON.stringify(ids.slice(-INLINE_WIDE_MAX_ENTRIES)));
  } catch {
    // Ignore storage quota or private-mode restrictions; in-memory state still works.
  }
}

export function isInlineDatabaseWide(databaseId: string): boolean {
  return Boolean(databaseId) && readIds().includes(databaseId);
}

export function setInlineDatabaseWide(databaseId: string, wide: boolean): void {
  if (!databaseId) return;
  const rest = readIds().filter((id) => id !== databaseId);
  if (wide) rest.push(databaseId);
  writeIds(rest.slice(-INLINE_WIDE_MAX_ENTRIES));
}

/** Whether an inline database view overflows or benefits from expanding beyond
 *  the centered reading column (`columnWidth`). */
export function doesInlineViewBenefitFromWide(
  rootEl: HTMLElement | null,
  view: View,
  shownProperties: readonly DatabaseProperty[],
  minimal: boolean,
  readOnly: boolean,
  columnWidth: number,
): boolean {
  if (view.kind === "gallery" || view.kind === "calendar") return true;
  if (view.kind === "list") return false;

  if (view.kind === "board") {
    const boardEl = rootEl?.querySelector<HTMLElement>(".board");
    if (!boardEl) return false;
    const children = [...boardEl.children].filter((child): child is HTMLElement => child instanceof HTMLElement);
    if (!children.length) return false;
    const style = getComputedStyle(boardEl);
    const gap = parseFloat(style.columnGap || style.gap) || 12;
    const total = children.reduce((sum, child) => sum + child.offsetWidth, 0) + gap * Math.max(0, children.length - 1);
    return total > columnWidth + 2;
  }

  // Table view: sum column widths against the reading column baseline so wide
  // toggle eligibility never oscillates as `48cqi` or `max(100%, ...)` grows.
  const titleWidth = savedColumnWidth(view, TITLE_COLUMN) ?? Math.max(168, Math.min(440, columnWidth * 0.48));
  const propsWidth = shownProperties.reduce(
    (sum, property) => sum + (savedColumnWidth(view, property.id) ?? COLUMN_WIDTH.property),
    0,
  );
  const addWidth = minimal || readOnly ? 0 : ADD_PROPERTY_BUTTON_WIDTH;
  return titleWidth + propsWidth + addWidth > columnWidth + 2;
}

export interface InlineWideController {
  canToggle: boolean;
  active: boolean;
  toggle(): void;
}

/** Manages symmetric wide breakout for an inline database block: measures safe
 *  margins around `.doc__inner` once, expands to full symmetric safe width when
 *  active (avoiding `48cqi` name-column growth clipping trailing columns),
 *  shifts `.page-frame` handles via `--table-outset`, and persists per database. */
export function useInlineDatabaseWidth({
  enabled,
  databaseId,
  rootRef,
  view,
  shownProperties,
  minimal,
  readOnly,
  mobile,
  boardLaneCount,
  rowCount,
}: {
  enabled: boolean;
  databaseId: string;
  rootRef: RefObject<HTMLDivElement | null>;
  view: View | null;
  shownProperties: readonly DatabaseProperty[];
  minimal: boolean;
  readOnly: boolean;
  mobile: boolean;
  boardLaneCount: number;
  rowCount: number;
}): InlineWideController {
  const [wideOverride, setWideOverride] = useState<{ id: string; wide: boolean } | null>(null);
  const widePref = enabled
    ? (wideOverride?.id === databaseId ? wideOverride.wide : isInlineDatabaseWide(databaseId))
    : false;
  const [layout, setLayout] = useState({ canToggle: false, active: false });

  const viewKind = view?.kind;

  useLayoutEffect(() => {
    if (!enabled || !view) return;
    const rootEl = rootRef.current;
    const inlineEl = rootEl?.closest<HTMLElement>(".dbv-inline");
    if (!rootEl || !inlineEl) return;
    const frameEl = inlineEl.closest<HTMLElement>(".page-frame[data-head-kind='database']");

    const clearBreakout = () => {
      inlineEl.removeAttribute("data-wide");
      inlineEl.style.removeProperty("width");
      inlineEl.style.removeProperty("margin-left");
      frameEl?.style.removeProperty("--table-outset");
    };

    const update = () => {
      const metrics = measureSymmetricBreakout(inlineEl, { disabled: mobile });
      const canToggle = metrics.eligible
        && metrics.outset > 0
        && doesInlineViewBenefitFromWide(rootEl, view, shownProperties, minimal, readOnly, metrics.columnWidth);
      const active = canToggle && widePref;

      if (active) {
        inlineEl.setAttribute("data-wide", "true");
        inlineEl.style.width = `${metrics.width}px`;
        inlineEl.style.marginLeft = `${-metrics.outset}px`;
        frameEl?.style.setProperty("--table-outset", `${metrics.outset}px`);
      } else {
        clearBreakout();
      }
      setLayout((prev) => (prev.canToggle === canToggle && prev.active === active ? prev : { canToggle, active }));
    };

    update();
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      const docEl = inlineEl.closest<HTMLElement>(".doc");
      const innerEl = inlineEl.closest<HTMLElement>(".doc__inner");
      if (docEl) observer.observe(docEl);
      if (innerEl) observer.observe(innerEl);
      const boardEl = viewKind === "board" ? rootEl.querySelector<HTMLElement>(".board") : null;
      if (boardEl) observer.observe(boardEl);
    }
    return () => {
      observer?.disconnect();
      clearBreakout();
    };
  }, [enabled, rootRef, view, viewKind, shownProperties, minimal, readOnly, mobile, widePref, boardLaneCount, rowCount]);

  return {
    canToggle: enabled && layout.canToggle,
    active: enabled && layout.active,
    toggle: () => {
      const next = !layout.active;
      setInlineDatabaseWide(databaseId, next);
      setWideOverride({ id: databaseId, wide: next });
    },
  };
}
