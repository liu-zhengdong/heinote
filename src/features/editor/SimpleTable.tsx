import { ArrowLeftRight, GripHorizontal, GripVertical, Plus } from "lucide-react";
import {
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cellField } from "../../collaboration/protocol";
import { Tooltip } from "../../components/Tooltip";
import type { ToggleableMark } from "../../core/inline-content";
import { blockRecordId } from "../../core/record-ids";
import {
  alignOf,
  clearRows,
  colorOf,
  expandRectForSpans,
  fitTableColumns,
  insertColumn,
  insertRow,
  isPhantom,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  mergeCells,
  setAligns,
  spanAnchorAt,
  splitCells,
  tableGrid,
  writeCell,
  type CellAlign,
  type CellRect,
  type TableGrid,
  type TableWrite,
} from "../../core/simple-table";
import type { Block, ContentColor, InlineContent } from "../../core/types";
import { pointRect, rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";
import { clearEditSurface } from "../../workspace/edit-surface";
import { isBackgroundColor } from "./ColorMenu";
import { CELL_GRAMMAR, RichField } from "./RichField";
import { focusRange } from "./selection";
import {
  colorWrites,
  EMPTY_INLINE,
  newTableId,
  rectOfRange,
  selectedColorIn,
  selectedFillIn,
  toggleMarkWrites,
  widthOf,
  type CellAt,
  type CellRange,
  type TableMenu,
} from "./simple-table-selection";
import { SimpleTableGhost, SimpleTableOverlays } from "./SimpleTableOverlays";
import { readGrid } from "./table-clipboard";
import { useSimpleTableInput } from "./useSimpleTableInput";
import { useSimpleTableLayout } from "./useSimpleTableLayout";
import { useSimpleTableMobileSurface } from "./useSimpleTableMobileSurface";

export interface TableActions {
  /** Writes to the table; false when refused (it would grow too large). */
  writeTable(block: Block, writes: readonly TableWrite[]): boolean;
  /** The caret leaves the table — up (-1) out of its first row, down (1) out of its last — near `x`. */
  leaveTable(block: Block, direction: -1 | 1, x: number): void;
  /** The table selected as a block (Escape from a selected cell). */
  selectTable(block: Block): void;
}

const fresh = new Set<string>();
export function markFreshTable(blockId: string): void {
  fresh.add(blockId);
}

/** Where the caret goes into a table from the line above (1) or below (-1): a cell of its first or last row, under `x`. */
export function tableEntryCell(row: Element, direction: -1 | 1, x: number): HTMLElement | null {
  const rows = [...row.querySelectorAll<HTMLTableRowElement>(":scope .stbl__table > tbody > tr")];
  const line = direction === 1 ? rows[0] : rows.at(-1);
  if (!line) return null;
  const cells = [...line.querySelectorAll<HTMLElement>(":scope > td")];
  const under = cells.find((cell) => {
    const box = cell.getBoundingClientRect();
    return x >= box.left && x <= box.right;
  }) ?? (x < (cells[0]?.getBoundingClientRect().left ?? 0) ? cells[0] : cells.at(-1));
  return under?.querySelector<HTMLElement>(".stbl__text") ?? null;
}

export const SimpleTable = memo(function SimpleTable({
  block,
  owningPageId,
  readOnly,
  surfaceContainer = "main",
  actions,
}: {
  block: Block;
  owningPageId?: string;
  readOnly: boolean;
  surfaceContainer?: "main" | "peek";
  actions: TableActions;
}) {
  const mobile = useFold();
  const surfaceId = useId();
  const grid = useMemo(() => tableGrid(block.table), [block.table]);
  const stblRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const cells = useRef(new Map<string, HTMLElement>());
  const [range, setRange] = useState<CellRange | null>(null);
  const [focusedCell, setFocusedCell] = useState<CellAt | null>(null);
  const [menu, setMenu] = useState<TableMenu | null>(null);
  const [hover, setHover] = useState<{ row: number; column: number } | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const pending = useRef<{ row: string; column: string; at: "start" | "end" } | null>(null);

  const cellKey = (rowId: string, columnId: string) => `${rowId}:${columnId}`;
  const cellElement = (at: CellAt) => {
    const row = grid.rows[at.row];
    const column = grid.columns[at.column];
    return row && column ? cells.current.get(cellKey(row.id, column.id)) ?? null : null;
  };
  const focusCell = (at: CellAt, where: "start" | "end" | "all" = "end") => {
    const element = cellElement(at);
    if (!element) return;
    const length = element.textContent?.length ?? 0;
    setRange(null);
    focusRange(element, where === "end" ? length : 0, where === "start" ? 0 : length);
  };
  const write = (writes: ReadonlyArray<TableWrite | null>): boolean => {
    const kept = writes.filter((item): item is TableWrite => Boolean(item));
    return kept.length ? actions.writeTable(block, kept) : false;
  };

  useLayoutEffect(() => {
    if (fresh.delete(block.id)) {
      focusCell({ row: 0, column: 0 }, "start");
      return;
    }
    const wanted = pending.current;
    if (!wanted) return;
    const element = cells.current.get(cellKey(wanted.row, wanted.column));
    if (!element) return;
    pending.current = null;
    const length = element.textContent?.length ?? 0;
    focusRange(element, wanted.at === "end" ? length : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid]);

  const lastRow = grid.rows.length - 1;
  const lastColumn = grid.columns.length - 1;

  const addRow = (at: number, column = 0, cellsOf: Record<string, InlineContent> = {}) => {
    const rowId = newTableId("row");
    if (grid.rows.length >= MAX_TABLE_ROWS) return false;
    const made = write(insertRow(grid, at, rowId, cellsOf));
    if (made) pending.current = { row: rowId, column: grid.columns[Math.min(column, lastColumn)].id, at: "start" };
    return made;
  };

  const selectCells = (next: CellRange | null) => {
    setRange(next);
    if (!next) return;
    setFocusedCell(null);
    const active = document.activeElement;
    if (active instanceof HTMLElement && frameRef.current?.contains(active)) active.blur();
    window.getSelection()?.removeAllRanges();
    frameRef.current?.focus({ preventScroll: true });
  };

  const selRect: CellRect | null = range ? expandRectForSpans(grid, rectOfRange(range)) : null;
  const activeRect: CellRect | null = selRect
    ?? (focusedCell ? expandRectForSpans(grid, { row: focusedCell.row, column: focusedCell.column, rows: 1, columns: 1 }) : null);

  const selectedCells = (): { rows: number[]; columns: number[] } => {
    if (!selRect) return { rows: [], columns: [] };
    const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
    return { rows: span(selRect.row, selRect.row + selRect.rows - 1), columns: span(selRect.column, selRect.column + selRect.columns - 1) };
  };

  const clearSelected = () => {
    const { rows, columns } = selectedCells();
    write(clearRows(grid, rows.map((i) => grid.rows[i].id), columns.map((i) => grid.columns[i].id)));
  };

  const toggleSelectedMark = (mark: ToggleableMark) => {
    write(toggleMarkWrites(grid, activeRect, mark));
  };

  const applyColorToSelected = (color: ContentColor | undefined, where: "text" | "background" = "text") => {
    write(colorWrites(grid, activeRect, color, where));
  };

  const applyQuickColor = (color: ContentColor) => {
    const where = isBackgroundColor(color) ? "background" : "text";
    const current = where === "background" ? selectedFillIn(grid, activeRect) : selectedColorIn(grid, activeRect);
    applyColorToSelected(current === color ? undefined : color, where);
    setColorOpen(false);
  };

  const mergeSelected = () => {
    if (!selRect) return;
    const writes = mergeCells(grid, selRect);
    if (!writes.length || !write(writes)) return;
    setRange({ anchor: { row: selRect.row, column: selRect.column }, focus: { row: selRect.row + selRect.rows - 1, column: selRect.column + selRect.columns - 1 } });
  };

  const splitSelected = () => {
    if (!selRect) return;
    write(splitCells(grid, selRect));
  };

  const applyAlign = (align: CellAlign) => {
    if (!activeRect) return;
    write(setAligns(grid, activeRect, align));
  };

  const layout = useSimpleTableLayout({
    grid, readOnly, mobile, surfaceContainer, stblRef, scrollRef, frameRef, write, setMenu, setRange,
  });

  const { subOverlayOpenRef } = useSimpleTableMobileSurface({
    surfaceId, block, owningPageId, surfaceContainer, mobile, readOnly, grid, range,
    focusedCell, activeRect, frameRef, cellElement, write, setFocusedCell, setRange,
    applyAlign, mergeSelected, splitSelected, applyColorToSelected, toggleSelectedMark,
  });

  const { pointer, onCellKey, onFrameKey, onFrameCopy, onFramePaste, pasteAt, onPointerDown } = useSimpleTableInput({
    block, grid, readOnly, range, frameRef, cellElement, focusCell, selectCells,
    setRange, write, addRow, selectedCells, clearSelected, toggleSelectedMark,
    applyQuickColor, leaveTable: actions.leaveTable, selectTable: actions.selectTable,
  });

  const openRowMenu = (index: number, anchor: AnchorRect) => {
    setRange({ anchor: { row: index, column: 0 }, focus: { row: index, column: lastColumn } });
    frameRef.current?.focus({ preventScroll: true });
    setMenu({ kind: "row", rowId: grid.rows[index].id, anchor });
  };
  const openColumnMenu = (index: number, anchor: AnchorRect) => {
    setRange({ anchor: { row: 0, column: index }, focus: { row: lastRow, column: index } });
    frameRef.current?.focus({ preventScroll: true });
    setMenu({ kind: "column", columnId: grid.columns[index].id, anchor });
  };

  const menuRowIndex = menu?.kind === "row" ? grid.rows.findIndex((row) => row.id === menu.rowId) : -1;
  const menuColumnIndex = menu?.kind === "column" ? grid.columns.findIndex((column) => column.id === menu.columnId) : -1;
  const closeMenu = () => { setMenu(null); setRange(null); };
  const runMenuWrite = (writes: ReadonlyArray<TableWrite | null>) => { setMenu(null); setRange(null); write(writes); };

  const head = (row: number, column: number) => (grid.header_row && row === 0) || (grid.header_column && column === 0);
  const gripRow = layout.moving ? (layout.moving.kind === "row" ? layout.moving.from : -1) : menu?.kind === "column" ? -1 : (hover?.row ?? -1);
  const gripColumn = layout.moving ? (layout.moving.kind === "column" ? layout.moving.from : -1) : menu?.kind === "row" ? -1 : (hover?.column ?? -1);
  const inSelected = (r: number, c: number) => Boolean(selRect)
    && r >= selRect!.row && r < selRect!.row + selRect!.rows
    && c >= selRect!.column && c < selRect!.column + selRect!.columns;
  const rangeBox = (() => {
    if (!selRect || layout.lifted) return null;
    const first = layout.rowBoxes[selRect.row];
    const last = layout.rowBoxes[selRect.row + selRect.rows - 1];
    if (!first || !last) return null;
    return { top: first.top, left: layout.lefts[selRect.column], width: layout.lefts[selRect.column + selRect.columns] - layout.lefts[selRect.column], height: last.top + last.height - first.top };
  })();

  return (
    <div
      ref={stblRef}
      className={`stbl ${readOnly ? "is-readonly" : ""}`}
      data-wide={layout.breakout ? "true" : undefined}
      data-overflowing={layout.isOverflowing ? "true" : undefined}
      data-sticky-first={layout.stickyFirst ? "true" : undefined}
      style={layout.breakout ? { width: layout.breakout.width, marginLeft: -layout.breakout.outset } : undefined}
      contentEditable={false}
      onMouseLeave={() => { if (!menu && !layout.movingRef.current) setHover(null); }}
    >
      <div ref={scrollRef} className="stbl__scroll" role="region" tabIndex={0} aria-label="Table">
        <div
          ref={frameRef}
          className="stbl__frame"
          tabIndex={-1}
          role="grid"
          aria-label="Table"
          aria-rowcount={grid.rows.length}
          aria-colcount={grid.columns.length}
          onKeyDown={onFrameKey}
          onCopy={(event) => onFrameCopy(event, false)}
          onCut={(event) => onFrameCopy(event, true)}
          onPaste={onFramePaste}
          onMouseMove={(event) => {
            const cell = (event.target as Element).closest<HTMLElement>("td[data-row-index]");
            if (!cell || menu || layout.movingRef.current || pointer.current) return;
            const next = { row: Number(cell.dataset.rowIndex), column: Number(cell.dataset.columnIndex) };
            if (next.row !== hover?.row || next.column !== hover?.column) setHover(next);
          }}
        >
          <table
            className="stbl__table"
            style={{ width: layout.total }}
            onPointerDown={onPointerDown}
            onClick={(event) => {
              if (readOnly) return;
              const target = event.target as Element | null;
              if (!target || target.closest(".stbl__text, a, button")) return;
              const cell = target.closest<HTMLElement>("td[data-row-index]");
              if (!cell || cell.closest(".stbl__table") !== event.currentTarget) return;
              const text = cell.querySelector<HTMLElement>(".stbl__text");
              if (text && document.activeElement !== text) focusRange(text, text.textContent?.length ?? 0);
            }}
            onContextMenu={(event) => {
              const cell = (event.target as Element).closest<HTMLElement>("td[data-row-index]");
              if (!cell || cell.closest(".stbl__table") !== event.currentTarget) return;
              event.preventDefault();
              const at = { row: Number(cell.dataset.rowIndex), column: Number(cell.dataset.columnIndex) };
              if (!inSelected(at.row, at.column)) selectCells({ anchor: at, focus: at });
              else frameRef.current?.focus({ preventScroll: true });
              setMenu({ kind: "cells", anchor: pointRect(event.clientX, event.clientY) });
            }}
          >
            <colgroup>
              {layout.shownColumns.map((column) => <col key={column.id} style={{ width: layout.widthById.get(column.id) ?? widthOf(column.width) }} />)}
            </colgroup>
            <tbody>
              {layout.shownRows.map((row, rowIndex) => (
                <tr key={row.id} className={layout.lifted?.kind === "row" && layout.lifted.id === row.id ? "is-moving" : undefined}>
                  {layout.shownColumns.map((column, columnIndex) => {
                    if (isPhantom(grid, rowIndex, columnIndex)) return null;
                    const anchored = spanAnchorAt(grid, rowIndex, columnIndex);
                    const align = alignOf(grid, rowIndex, columnIndex);
                    const fill = colorOf(grid, rowIndex, columnIndex);
                    return (
                      <td
                        key={column.id}
                        data-color={fill ? `${fill}_background` : undefined}
                        data-row-index={rowIndex}
                        data-column-index={columnIndex}
                        data-sticky-col={layout.stickyFirst && columnIndex === 0 && !layout.lifted ? "true" : undefined}
                        colSpan={anchored && anchored.span.columns > 1 ? anchored.span.columns : undefined}
                        rowSpan={anchored && anchored.span.rows > 1 ? anchored.span.rows : undefined}
                        style={align.h || align.v ? { textAlign: align.h ?? "left", verticalAlign: align.v === "middle" ? "middle" : align.v ?? "top" } : undefined}
                        className={[
                          "stbl__cell",
                          head(rowIndex, columnIndex) ? "is-head" : "",
                          anchored ? "is-merged" : "",
                          inSelected(rowIndex, columnIndex) ? "is-selected" : "",
                          layout.lifted?.kind === "column" && layout.lifted.id === column.id ? "is-moving" : "",
                        ].filter(Boolean).join(" ")}
                      >
                        <RichField
                          grammar={CELL_GRAMMAR}
                          content={row.cells[column.id] ?? EMPTY_INLINE}
                          className="stbl__text"
                          label={`Row ${rowIndex + 1}, column ${columnIndex + 1}`}
                          placeholder=""
                          readOnly={readOnly}
                          historyField={`cell:${block.id}:${row.id}:${column.id}`}
                          collaboration={owningPageId ? { pageId: owningPageId, key: cellField(blockRecordId(owningPageId, block.id), row.id, column.id) } : undefined}
                          elementRef={(element) => {
                            const key = cellKey(row.id, column.id);
                            if (element) cells.current.set(key, element);
                            else cells.current.delete(key);
                          }}
                          onChange={(next) => write([writeCell(grid, row.id, column.id, next)])}
                          onKeyDown={(event) => onCellKey(event, { row: rowIndex, column: columnIndex })}
                          onPasteFirst={(event) => {
                            if (readOnly) return false;
                            const pasted = readGrid(event.clipboardData, { singleRow: true });
                            if (!pasted) return false;
                            event.preventDefault();
                            pasteAt({ row: rowIndex, column: columnIndex }, pasted);
                            return true;
                          }}
                          onFocus={() => {
                            if (range) setRange(null);
                            if (mobile && !readOnly) setFocusedCell({ row: rowIndex, column: columnIndex });
                          }}
                          onBlur={() => {
                            if (!mobile || readOnly) return;
                            requestAnimationFrame(() => {
                              if (subOverlayOpenRef.current) return;
                              const active = document.activeElement;
                              if (active instanceof Element && (frameRef.current?.contains(active) || active.closest(".mobile-edit-bar, .bottom-sheet, .topbar--mobile, .side-peek__head--mobile"))) return;
                              setFocusedCell(null);
                              clearEditSurface(surfaceId);
                            });
                          }}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>

          {rangeBox ? <div className="stbl__range" style={rangeBox} aria-hidden="true" /> : null}

          {readOnly ? null : (
            <SimpleTableChrome
              grid={grid}
              layout={layout}
              gripRow={gripRow}
              gripColumn={gripColumn}
              menuRowIndex={menuRowIndex}
              menuColumnIndex={menuColumnIndex}
              head={head}
              openRowMenu={openRowMenu}
              openColumnMenu={openColumnMenu}
              onAddRow={() => addRow(grid.rows.length, 0)}
              onAddColumn={() => {
                const columnId = newTableId("column");
                if (write(insertColumn(grid, grid.columns.length, columnId))) {
                  pending.current = { row: grid.rows[0].id, column: columnId, at: "start" };
                }
              }}
            />
          )}
        </div>
      </div>
      {layout.isOverflowing ? <div className="stbl__fade" aria-hidden="true" /> : null}
      {layout.squeezed && !readOnly ? (
        <button
          type="button"
          className="stbl__autofit"
          aria-label="Auto-fit columns"
          onClick={() => write([fitTableColumns(grid)])}
        >
          <ArrowLeftRight size={13} aria-hidden="true" />
          <span>Auto-fit</span>
        </button>
      ) : null}

      <SimpleTableOverlays
        grid={grid} readOnly={readOnly} mobile={mobile} menu={menu}
        menuRowIndex={menuRowIndex} menuColumnIndex={menuColumnIndex}
        range={range} selRect={selRect} activeRect={activeRect}
        rangeBox={rangeBox} tableBox={layout.tableBox} lifted={layout.lifted}
        canAutoFit={layout.canAutoFit} colorOpen={colorOpen} setColorOpen={setColorOpen}
        closeMenu={closeMenu} runMenuWrite={runMenuWrite} addRow={addRow}
        clearSelected={clearSelected} mergeSelected={mergeSelected} splitSelected={splitSelected}
        toggleSelectedMark={toggleSelectedMark} applyAlign={applyAlign}
        applyColorToSelected={applyColorToSelected} applyQuickColor={applyQuickColor}
      />
    </div>
  );
});

function SimpleTableChrome({
  grid, layout, gripRow, gripColumn, menuRowIndex, menuColumnIndex,
  head, openRowMenu, openColumnMenu, onAddRow, onAddColumn,
}: {
  grid: TableGrid;
  layout: ReturnType<typeof useSimpleTableLayout>;
  gripRow: number;
  gripColumn: number;
  menuRowIndex: number;
  menuColumnIndex: number;
  head(row: number, column: number): boolean;
  openRowMenu(index: number, anchor: AnchorRect): void;
  openColumnMenu(index: number, anchor: AnchorRect): void;
  onAddRow(): void;
  onAddColumn(): void;
}) {
  return (
    <>
      {gripRow >= 0 && layout.rowBoxes[gripRow] ? (
        <button
          type="button"
          className={`stbl__grip stbl__grip--row ${menuRowIndex === gripRow ? "is-active" : ""} ${layout.lifted ? "is-held" : ""}`}
          style={{ top: layout.rowBoxes[gripRow].top + layout.rowBoxes[gripRow].height / 2 }}
          aria-label={`Row ${gripRow + 1} options`}
          aria-haspopup="menu"
          onPointerDown={(event) => layout.gripDown(event, "row", gripRow)}
          onPointerMove={layout.gripMove}
          onPointerUp={layout.gripUp}
          onPointerCancel={() => layout.setMoving(null)}
          onClick={(event) => {
            if (layout.dragged.current) { layout.dragged.current = false; return; }
            openRowMenu(gripRow, rectOf(event.currentTarget));
          }}
        >
          <GripVertical size={12} />
        </button>
      ) : null}

      {gripColumn >= 0 ? (
        <button
          type="button"
          className={`stbl__grip stbl__grip--column ${menuColumnIndex === gripColumn ? "is-active" : ""} ${layout.lifted ? "is-held" : ""}`}
          style={{ left: layout.lefts[gripColumn] + layout.widths[gripColumn] / 2 }}
          aria-label={`Column ${gripColumn + 1} options`}
          aria-haspopup="menu"
          onPointerDown={(event) => layout.gripDown(event, "column", gripColumn)}
          onPointerMove={layout.gripMove}
          onPointerUp={layout.gripUp}
          onPointerCancel={() => layout.setMoving(null)}
          onClick={(event) => {
            if (layout.dragged.current) { layout.dragged.current = false; return; }
            openColumnMenu(gripColumn, rectOf(event.currentTarget));
          }}
        >
          <GripHorizontal size={12} />
        </button>
      ) : null}

      {layout.lifted ? (
        <SimpleTableGhost
          lifted={layout.lifted} ghostBox={layout.ghostBox} grid={grid}
          widths={layout.widths} total={layout.total} rowBoxes={layout.rowBoxes} head={head}
        />
      ) : null}

      {grid.columns.map((column, index) => (
        <div
          key={column.id}
          className={`stbl__resize ${layout.sizing?.columnId === column.id ? "is-active" : ""}`}
          style={{ left: layout.lefts[index + 1] - 3 }}
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize column ${index + 1}`}
          onPointerDown={(event) => layout.startResize(event, column.id, layout.widths[index])}
        />
      ))}

      <Tooltip label="Add a row">
        <button
          type="button"
          className="stbl__add stbl__add--row"
          style={{ width: layout.total }}
          aria-label="Add a row"
          disabled={grid.rows.length >= MAX_TABLE_ROWS}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onAddRow}
        >
          <Plus size={14} />
        </button>
      </Tooltip>
      <Tooltip label="Add a column">
        <button
          type="button"
          className="stbl__add stbl__add--column"
          style={{ left: layout.total }}
          aria-label="Add a column"
          disabled={grid.columns.length >= MAX_TABLE_COLUMNS}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onAddColumn}
        >
          <Plus size={14} />
        </button>
      </Tooltip>
    </>
  );
}
