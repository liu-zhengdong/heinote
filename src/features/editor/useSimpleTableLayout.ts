import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  fitTableColumns,
  hasSqueezedColumns,
  moveColumn,
  moveRow,
  resolvedTableWidths,
  setColumnWidth,
  TABLE_COLUMN_WIDTH,
  TABLE_PAGE_WIDTH,
  type TableGrid,
  type TableWrite,
} from "../../core/simple-table";
import { measureSymmetricBreakout } from "../../shared/symmetric-breakout";
import { tableEdges } from "../database/table-edges";
import {
  LIFT_DISTANCE,
  reordered,
  widthOf,
  type CellRange,
  type Moving,
  type TableMenu,
} from "./simple-table-selection";

interface SimpleTableLayoutDeps {
  grid: TableGrid;
  readOnly: boolean;
  mobile: boolean;
  surfaceContainer: "main" | "peek";
  stblRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  frameRef: RefObject<HTMLDivElement | null>;
  write(writes: ReadonlyArray<TableWrite | null>): boolean;
  setMenu: Dispatch<SetStateAction<TableMenu | null>>;
  setRange: Dispatch<SetStateAction<CellRange | null>>;
}

function landingAt(current: Moving, along: number): number | null {
  const to = current.middles.filter((middle) => middle < along).length;
  return to === current.from || to === current.from + 1 ? null : to;
}

function useTableMetrics(
  grid: TableGrid,
  mobile: boolean,
  surfaceContainer: "main" | "peek",
  total: number,
  widthsKey: string,
  stblRef: RefObject<HTMLDivElement | null>,
  scrollRef: RefObject<HTMLDivElement | null>,
  frameRef: RefObject<HTMLDivElement | null>,
) {
  const [scrollClientWidth, setScrollClientWidth] = useState(0);
  const [breakout, setBreakout] = useState<{ width: number; outset: number } | null>(null);
  const [tableBox, setTableBox] = useState({ top: 0, left: 0 });
  const [rowBoxes, setRowBoxes] = useState<Array<{ top: number; height: number }>>([]);

  useLayoutEffect(() => {
    const stblEl = stblRef.current;
    const scrollEl = scrollRef.current;
    if (!stblEl || !scrollEl) return;

    const stopEdges = tableEdges(scrollEl);
    const blockContentEl = stblEl.closest<HTMLElement>(".block__content");

    const updateScrollFade = () => {
      const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
      const fade = maxScroll > 2 ? Math.max(0, Math.min(1, (maxScroll - scrollEl.scrollLeft) / 24)) : 0;
      stblEl.style.setProperty("--stbl-fade", String(Number(fade.toFixed(3))));
    };

    const updateLayout = () => {
      updateScrollFade();
      const nextScrollW = Math.round(stblEl.clientWidth);
      if (nextScrollW > 0) setScrollClientWidth((prev) => (prev === nextScrollW ? prev : nextScrollW));

      const metrics = measureSymmetricBreakout(stblEl, {
        disabled: mobile || surfaceContainer !== "main",
        desiredWidth: total + 36,
      });

      if (metrics.outset > 0) {
        const next = { width: metrics.width, outset: metrics.outset };
        setBreakout((prev) => (prev && prev.width === next.width && prev.outset === next.outset ? prev : next));
        blockContentEl?.style.setProperty("--table-outset", `${metrics.outset}px`);
      } else {
        setBreakout((prev) => (prev === null ? prev : null));
        blockContentEl?.style.removeProperty("--table-outset");
      }
    };

    updateLayout();
    scrollEl.addEventListener("scroll", updateScrollFade, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateLayout);
      observer.observe(scrollEl);
      const docEl = stblEl.closest<HTMLElement>(".doc");
      const innerEl = stblEl.closest<HTMLElement>(".doc__inner");
      if (docEl) observer.observe(docEl);
      if (innerEl) observer.observe(innerEl);
    }
    return () => {
      observer?.disconnect();
      scrollEl.removeEventListener("scroll", updateScrollFade);
      stopEdges?.();
      blockContentEl?.style.removeProperty("--table-outset");
    };
  }, [mobile, surfaceContainer, total, grid.columns.length, scrollRef, stblRef]);

  useLayoutEffect(() => {
    const table = frameRef.current?.querySelector(".stbl__table");
    if (!table) return;
    const measure = () => {
      const box0 = table.getBoundingClientRect();
      setTableBox({ top: box0.top, left: box0.left });
      const top = box0.top;
      setRowBoxes([...table.querySelectorAll(":scope > tbody > tr")].map((tr) => {
        const box = tr.getBoundingClientRect();
        return { top: box.top - top, height: box.height };
      }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    return () => observer.disconnect();
  }, [grid, widthsKey, breakout?.width, breakout?.outset, frameRef]);

  return { scrollClientWidth, breakout, tableBox, rowBoxes };
}

export function useSimpleTableLayout({
  grid, readOnly, mobile, surfaceContainer, stblRef, scrollRef, frameRef, write, setMenu, setRange,
}: SimpleTableLayoutDeps) {
  const [sizing, setSizing] = useState<{ columnId: string; width: number } | null>(null);
  const [moving, setMovingState] = useState<Moving | null>(null);
  const movingRef = useRef<Moving | null>(null);
  const dragged = useRef(false);
  const setMoving = (next: Moving | null) => {
    movingRef.current = next;
    setMovingState(next);
  };

  const resolvedWidths = useMemo(() => (readOnly ? resolvedTableWidths(grid) : null), [grid, readOnly]);
  const widths = grid.columns.map((column, index) => (
    sizing && sizing.columnId === column.id
      ? sizing.width
      : (resolvedWidths ? resolvedWidths[index] : widthOf(column.width))
  ));
  const widthById = new Map(grid.columns.map((column, index) => [column.id, widths[index]]));
  const lefts: number[] = [0];
  for (let i = 0; i < widths.length; i += 1) lefts.push(lefts[i] + widths[i]);
  const total = lefts.at(-1) ?? 0;

  const { scrollClientWidth, breakout, tableBox, rowBoxes } = useTableMetrics(
    grid, mobile, surfaceContainer, total, widths.join(","), stblRef, scrollRef, frameRef,
  );

  const squeezed = useMemo(() => !readOnly && hasSqueezedColumns(grid), [grid, readOnly]);
  const canAutoFit = useMemo(() => !readOnly && fitTableColumns(grid) !== null, [grid, readOnly]);
  const col0Id = grid.columns[0]?.id;
  const hasCol0HorizontalSpan = Boolean(col0Id && grid.spans.some((span) => span.column === col0Id && span.columns > 1));
  const isOverflowing = scrollClientWidth > 0 ? total > scrollClientWidth + 2 : total > TABLE_PAGE_WIDTH;
  const stickyFirst = isOverflowing
    && grid.columns.length >= 4
    && !hasCol0HorizontalSpan
    && (!scrollClientWidth || (widths[0] ?? 0) <= scrollClientWidth * 0.48);

  useEffect(() => {
    if (!moving) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMoving(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(moving)]);

  const gripDown = (event: ReactPointerEvent<HTMLButtonElement>, kind: "row" | "column", index: number) => {
    if (readOnly || event.button !== 0) return;
    dragged.current = false;
    if ((kind === "row" ? grid.rows.length : grid.columns.length) < 2) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setMoving({
      kind,
      id: kind === "row" ? grid.rows[index].id : grid.columns[index].id,
      from: index,
      origin: kind === "row" ? event.clientY : event.clientX,
      offset: 0,
      to: null,
      middles: kind === "row"
        ? rowBoxes.map((box) => box.top + box.height / 2)
        : widths.map((width, at) => lefts[at] + width / 2),
      lifted: false,
    });
  };

  const gripMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = movingRef.current;
    if (!current) return;
    const offset = (current.kind === "row" ? event.clientY : event.clientX) - current.origin;
    if (!current.lifted && Math.abs(offset) < LIFT_DISTANCE) return;
    const box = frameRef.current?.querySelector(".stbl__table")?.getBoundingClientRect();
    if (!box) return;
    if (!current.lifted) {
      dragged.current = true;
      setMenu(null);
      setRange(null);
    }
    const along = current.kind === "row" ? event.clientY - box.top : event.clientX - box.left;
    setMoving({ ...current, offset, to: landingAt(current, along), lifted: true });
  };

  const gripUp = () => {
    const current = movingRef.current;
    if (!current) return;
    setMoving(null);
    if (!current.lifted || current.to === null) return;
    const moved = write([current.kind === "row" ? moveRow(grid, current.id, current.to) : moveColumn(grid, current.id, current.to)]);
    if (!moved) return;
    const landed = current.to > current.from ? current.to - 1 : current.to;
    setRange(current.kind === "row"
      ? { anchor: { row: landed, column: 0 }, focus: { row: landed, column: grid.columns.length - 1 } }
      : { anchor: { row: 0, column: landed }, focus: { row: grid.rows.length - 1, column: landed } });
    frameRef.current?.focus({ preventScroll: true });
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>, columnId: string, from: number) => {
    if (readOnly || event.button !== 0 || event.pointerType === "touch") return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    let width = from;
    setSizing({ columnId, width });
    const move = (next: PointerEvent) => {
      width = Math.round(Math.max(TABLE_COLUMN_WIDTH.min, Math.min(TABLE_COLUMN_WIDTH.max, from + next.clientX - startX)));
      setSizing({ columnId, width });
    };
    const end = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", key, true);
      setSizing(null);
      if (commit && width !== from) write([setColumnWidth(grid, columnId, width)]);
    };
    const up = () => end(true);
    const key = (next: globalThis.KeyboardEvent) => {
      if (next.key !== "Escape") return;
      next.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", key, true);
  };

  const lifted = moving?.lifted ? moving : null;
  const tableHeight = rowBoxes.length ? rowBoxes[rowBoxes.length - 1].top + rowBoxes[rowBoxes.length - 1].height : 0;
  const within = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
  const ghostBox = !lifted ? undefined : lifted.kind === "row"
    ? (() => {
      const box = rowBoxes[lifted.from] ?? { top: 0, height: 0 };
      return { top: within(box.top + lifted.offset, -box.height / 2, tableHeight - box.height / 2), left: 0, width: total, height: box.height };
    })()
    : { top: 0, left: within(lefts[lifted.from] + lifted.offset, -widths[lifted.from] / 2, total - widths[lifted.from] / 2), width: widths[lifted.from], height: tableHeight };
  const shownRows = lifted?.kind === "row" ? reordered(grid.rows, lifted.from, lifted.to) : grid.rows;
  const shownColumns = lifted?.kind === "column" ? reordered(grid.columns, lifted.from, lifted.to) : grid.columns;

  return {
    sizing, moving, movingRef, dragged, setMoving,
    widths, widthById, lefts, total, breakout, tableBox, rowBoxes,
    squeezed, canAutoFit, isOverflowing, stickyFirst,
    lifted, ghostBox, shownRows, shownColumns,
    gripDown, gripMove, gripUp, startResize,
  };
}
