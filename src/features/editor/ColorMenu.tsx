import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent, type RefObject } from "react";
import { COLOR_NAMES } from "../../../schema";
import {
  getColorMemorySnapshot,
  getServerColorMemorySnapshot,
  rememberColor,
  subscribeColorMemory,
} from "../../core/local-prefs";
import type { ColorName, ContentColor } from "../../core/types";

const COLOR_LABELS: Record<ColorName, string> = {
  gray: "灰色",
  brown: "棕色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  purple: "紫色",
  pink: "粉色",
  red: "红色",
};

const GRID_COLUMNS = 5;

export const isBackgroundColor = (color: ContentColor | undefined): boolean => Boolean(color?.endsWith("_background"));

export function colorDisplayName(color: ContentColor | undefined): string {
  if (!color) return "默认";
  return color.endsWith("_background")
    ? `${COLOR_LABELS[color.slice(0, -"_background".length) as ColorName]}背景`
    : COLOR_LABELS[color as ColorName];
}

export function useColorMemory(): readonly ContentColor[] {
  return useSyncExternalStore(subscribeColorMemory, getColorMemorySnapshot, getServerColorMemorySnapshot);
}

/** Split colour trigger shared by the text selection and table cell toolbars. */
export function ColorSplitButton({
  containerRef,
  currentColor,
  currentBackground,
  menuOpen,
  menuLabel,
  onApplyLast,
  onToggleMenu,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  currentColor?: ContentColor;
  currentBackground?: ContentColor;
  menuOpen: boolean;
  menuLabel: string;
  onApplyLast(color: ContentColor): void;
  onToggleMenu(): void;
}) {
  const lastColor = useColorMemory()[0];
  const indicator = lastColor ?? currentColor ?? currentBackground;
  const lastName = lastColor ? colorDisplayName(lastColor) : null;

  return (
    <div ref={containerRef} className={`color-split ${currentColor || currentBackground ? "is-on" : ""}`}>
      <button
        type="button"
        className="color-split__apply"
        aria-label={lastName ? `套用上次颜色：${lastName}` : `${menuLabel}（选择颜色）`}
        title={lastName ? `点击直接套用上次颜色：${lastName}（再点取消 · ⌘⇧H）` : "选择颜色"}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { if (lastColor) onApplyLast(lastColor); else onToggleMenu(); }}
      >
        <span className="color-split__glyph" data-color={indicator} aria-hidden="true">A</span>
        {isBackgroundColor(indicator) ? null : <span className="color-split__bar" data-color={indicator} aria-hidden="true" />}
      </button>
      <button
        type="button"
        className={`color-split__caret ${menuOpen ? "is-open" : ""}`}
        aria-label={menuLabel}
        title="展开全部颜色"
        aria-expanded={menuOpen}
        aria-haspopup="menu"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onToggleMenu}
      >
        <ChevronDown size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

function ColorSwatchButton({
  color,
  kind,
  label,
  title = label,
  selected,
  recent = false,
  onSelect,
}: {
  color?: ContentColor;
  kind: "text" | "background";
  label: string;
  title?: string;
  selected: boolean;
  recent?: boolean;
  onSelect(): void;
}) {
  return (
    <button
      type="button"
      data-menu-item
      role="menuitem"
      className={`color-grid__swatch ${recent ? "color-grid__swatch--recent" : ""} ${selected ? "is-selected" : ""}`}
      data-color={color}
      data-kind={kind}
      aria-label={label}
      aria-current={selected ? "true" : undefined}
      title={title}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onSelect}
    >
      A
    </button>
  );
}

function moveGridFocus(container: HTMLElement, recentCount: number, key: string): HTMLButtonElement | undefined {
  const flat = [...container.querySelectorAll<HTMLButtonElement>("[data-menu-item]:not([disabled])")];
  if (!flat.length) return undefined;
  const focused = document.activeElement instanceof HTMLButtonElement ? flat.indexOf(document.activeElement) : -1;
  if (key === "Home") return flat[0];
  if (key === "End") return flat[flat.length - 1];
  if (key === "ArrowRight" || key === "ArrowLeft") {
    const delta = key === "ArrowRight" ? 1 : -1;
    return flat[(focused < 0 ? 0 : focused + delta + flat.length) % flat.length];
  }
  if (key !== "ArrowDown" && key !== "ArrowUp") return undefined;
  const rows: HTMLButtonElement[][] = recentCount > 0 ? [flat.slice(0, recentCount)] : [];
  for (let i = recentCount; i < flat.length; i += GRID_COLUMNS) rows.push(flat.slice(i, i + GRID_COLUMNS));
  let r = 0;
  let c = 0;
  if (focused >= 0) {
    r = rows.findIndex((row) => row.includes(flat[focused]));
    c = rows[r].indexOf(flat[focused]);
    r = (r + (key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
  }
  return rows[r][Math.min(c, rows[r].length - 1)];
}

/** Compact zero-scroll two-track colour grid with shared local colour memory. */
export function ColorMenu({
  current,
  currentBackground,
  backgroundLabel = "背景颜色",
  autoFocus = true,
  onPick,
}: {
  current?: ContentColor;
  currentBackground?: ContentColor;
  backgroundLabel?: string;
  autoFocus?: boolean;
  onPick(color: ContentColor | undefined, where: "text" | "background"): void;
}) {
  const recent = useColorMemory();
  const background = currentBackground === undefined ? current : currentBackground;
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!autoFocus) return;
    const first = ref.current?.querySelector<HTMLButtonElement>("[data-menu-item]:not([disabled])");
    (first ?? ref.current)?.focus({ preventScroll: true });
  }, [autoFocus]);

  const choose = (color: ContentColor | undefined, where: "text" | "background") => {
    if (color) rememberColor(color);
    onPick(color, where);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = ref.current ? moveGridFocus(ref.current, recent.length, event.key) : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
  };

  return (
    <div ref={ref} className="color-grid" role="menu" aria-label="颜色" tabIndex={-1} onKeyDown={onKeyDown}>
      {recent.length > 0 ? (
        <>
          <div className="color-grid__head">
            <span>最近使用</span>
            <kbd className="color-grid__kbd">⌘⇧H</kbd>
          </div>
          <div className="color-grid__recent">
            {recent.map((color) => {
              const kind = isBackgroundColor(color) ? "background" : "text";
              const label = colorDisplayName(color);
              return (
                <ColorSwatchButton
                  key={`recent-${color}`}
                  color={color}
                  kind={kind}
                  label={`最近：${label}`}
                  title={label}
                  selected={kind === "background" ? background === color : current === color}
                  recent
                  onSelect={() => choose(color, kind)}
                />
              );
            })}
          </div>
        </>
      ) : null}

      <div className="color-grid__head"><span>文字颜色</span></div>
      <div className="color-grid__row">
        <ColorSwatchButton kind="text" label="默认" title="默认文字" selected={!current} onSelect={() => choose(undefined, "text")} />
        {COLOR_NAMES.map((name) => (
          <ColorSwatchButton key={name} color={name} kind="text" label={COLOR_LABELS[name]} selected={current === name} onSelect={() => choose(name, "text")} />
        ))}
      </div>

      <div className="color-grid__head"><span>{backgroundLabel}</span></div>
      <div className="color-grid__row">
        <ColorSwatchButton kind="background" label="默认背景" selected={!background} onSelect={() => choose(undefined, "background")} />
        {COLOR_NAMES.map((name) => {
          const token: ContentColor = `${name}_background`;
          return (
            <ColorSwatchButton key={token} color={token} kind="background" label={`${COLOR_LABELS[name]}背景`} selected={background === token} onSelect={() => choose(token, "background")} />
          );
        })}
      </div>
    </div>
  );
}
