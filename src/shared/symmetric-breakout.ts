/** Shared symmetric breakout geometry for wide document blocks (simple tables,
 *  inline databases) inside `.doc > .doc__inner`. Measures equal horizontal
 *  room on both sides of the centered reading column — respecting left block
 *  handles and any pinned right outline (`padding-right` on `.doc`). */

export interface SymmetricBreakoutOptions {
  /** Disables breakout outright (e.g. mobile viewport or non-main surface). */
  disabled?: boolean;
  /** Target total width in px. When omitted, expands to the full symmetric safe
   *  width (`columnWidth + maxOutset * 2`). */
  desiredWidth?: number;
}

export interface SymmetricBreakoutMetrics {
  /** True when the block is in the main document flow with >= 12px room/side. */
  eligible: boolean;
  /** Current width (px) of the centered `.doc__inner` reading column. */
  columnWidth: number;
  /** Applied per-side expansion (px) (0 when no breakout). */
  outset: number;
  /** Resulting block width (px): `columnWidth + outset * 2` when active. */
  width: number;
}

const MIN_OUTSET = 12;
const MIN_PAD_LEFT = 52;
const MIN_PAD_RIGHT = 24;

const NONE: SymmetricBreakoutMetrics = { eligible: false, columnWidth: 0, outset: 0, width: 0 };

const DISALLOWED_ANCESTORS = [
  ".block--quote",
  ".block--callout",
  ".side-peek",
  ".memo-doc--compact",
  ".page-frame:not([data-head-kind='database'])",
].join(", ");

export function measureSymmetricBreakout(
  host: HTMLElement,
  { disabled = false, desiredWidth }: SymmetricBreakoutOptions = {},
): SymmetricBreakoutMetrics {
  if (disabled) return NONE;

  const docEl = host.closest<HTMLElement>(".doc");
  const innerEl = host.closest<HTMLElement>(".doc__inner");
  if (!docEl || !innerEl) return NONE;

  const blockEl = host.closest<HTMLElement>(".block");
  if ((blockEl && parseFloat(getComputedStyle(blockEl).marginLeft) > 1) || host.closest(DISALLOWED_ANCESTORS)) {
    return NONE;
  }

  const docRect = docEl.getBoundingClientRect();
  const innerRect = innerEl.getBoundingClientRect();
  const columnWidth = innerRect.width;
  if (columnWidth <= 0) return NONE;

  const docStyle = getComputedStyle(docEl);
  const padLeft = Math.max(MIN_PAD_LEFT, parseFloat(docStyle.paddingLeft) || 0);
  const padRight = Math.max(MIN_PAD_RIGHT, parseFloat(docStyle.paddingRight) || 0);
  const roomLeft = Math.max(0, innerRect.left - (docRect.left + padLeft));
  const roomRight = Math.max(0, (docRect.right - padRight) - innerRect.right);
  const maxOutset = Math.floor(Math.min(roomLeft, roomRight));

  if (maxOutset < MIN_OUTSET) {
    return { eligible: false, columnWidth, outset: 0, width: Math.round(columnWidth) };
  }

  const rawOutset = desiredWidth === undefined
    ? maxOutset
    : Math.floor(Math.min(maxOutset, Math.max(0, desiredWidth - columnWidth) / 2));
  const outset = rawOutset >= MIN_OUTSET ? rawOutset : 0;

  return {
    eligible: true,
    columnWidth,
    outset,
    width: outset > 0 ? Math.round(columnWidth + outset * 2) : Math.round(columnWidth),
  };
}
