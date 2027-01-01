import {
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignHorizontalJustifyStart,
  AlignLeft,
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  Columns3,
  Combine,
  Copy,
  Eraser,
  GripHorizontal,
  GripVertical,
  Rows3,
  Trash2,
  Ungroup,
} from "lucide-react";
import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { Tooltip } from "../../components/Tooltip";
import type { ToggleableMark } from "../../core/inline-content";
import {
  clearRows,
  deleteColumn,
  deleteRow,
  duplicateColumn,
  duplicateRow,
  fitTableColumns,
  insertColumn,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  type CellAlign,
  type CellRect,
  type TableGrid,
  type TableWrite,
} from "../../core/simple-table";
import type { ContentColor } from "../../core/types";
import { rectOf } from "../../hooks/useAnchoredPosition";
import { ColorMenu, ColorSplitButton } from "./ColorMenu";
import { MARKS } from "./marks";
import { CELL_GRAMMAR } from "./RichField";
import {
  EMPTY_INLINE,
  markSharedIn,
  newTableId,
  selectedColorIn,
  selectedFillIn,
  selectionAlignIn,
  selectionOpsIn,
  type CellRange,
  type Moving,
  type TableMenu,
} from "./simple-table-selection";

export function SimpleTableGhost({
  lifted,
  ghostBox,
  grid,
  widths,
  total,
  rowBoxes,
  head,
}: {
  lifted: Moving;
  ghostBox: { top: number; left: number; width: number; height: number } | undefined;
  grid: TableGrid;
  widths: number[];
  total: number;
  rowBoxes: Array<{ top: number; height: number }>;
  head(row: number, column: number): boolean;
}) {
  return (
    <div className="stbl__ghost" style={ghostBox} aria-hidden="true">
      <table className="stbl__table" style={{ width: lifted.kind === "row" ? total : widths[lifted.from] }}>
        <colgroup>
          {(lifted.kind === "row" ? widths : [widths[lifted.from]]).map((width, index) => <col key={index} style={{ width }} />)}
        </colgroup>
        <tbody>
          {(lifted.kind === "row" ? [grid.rows[lifted.from]] : grid.rows).map((row, index) => {
            const rowIndex = lifted.kind === "row" ? lifted.from : index;
            return (
              <tr key={row.id} style={{ height: rowBoxes[rowIndex]?.height }}>
                {(lifted.kind === "row" ? grid.columns : [grid.columns[lifted.from]]).map((column, columnIndex) => (
                  <td key={column.id} className={`stbl__cell ${head(rowIndex, lifted.kind === "row" ? columnIndex : lifted.from) ? "is-head" : ""}`}>
                    <div className="title-field stbl__text" dangerouslySetInnerHTML={{ __html: CELL_GRAMMAR.html(row.cells[column.id] ?? EMPTY_INLINE) }} />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      <span className={`stbl__grip stbl__grip--${lifted.kind} is-active`}>
        {lifted.kind === "row" ? <GripVertical size={12} /> : <GripHorizontal size={12} />}
      </span>
    </div>
  );
}

interface SimpleTableOverlaysProps {
  grid: TableGrid;
  readOnly: boolean;
  mobile: boolean;
  menu: TableMenu | null;
  menuRowIndex: number;
  menuColumnIndex: number;
  range: CellRange | null;
  selRect: CellRect | null;
  activeRect: CellRect | null;
  rangeBox: { top: number; left: number; width: number; height: number } | null;
  tableBox: { top: number; left: number };
  lifted: Moving | null;
  canAutoFit: boolean;
  colorOpen: boolean;
  setColorOpen: Dispatch<SetStateAction<boolean>>;
  closeMenu(): void;
  runMenuWrite(writes: ReadonlyArray<TableWrite | null>): void;
  addRow(at: number, column?: number): boolean;
  clearSelected(): void;
  mergeSelected(): void;
  splitSelected(): void;
  toggleSelectedMark(mark: ToggleableMark): void;
  applyAlign(align: CellAlign): void;
  applyColorToSelected(color: ContentColor | undefined, where?: "text" | "background"): void;
  applyQuickColor(color: ContentColor): void;
}

function RowMenuList({
  grid,
  index,
  closeMenu,
  runMenuWrite,
  addRow,
}: {
  grid: TableGrid;
  index: number;
  closeMenu(): void;
  runMenuWrite(writes: ReadonlyArray<TableWrite | null>): void;
  addRow(at: number, column?: number): boolean;
}) {
  const row = grid.rows[index];
  return (
    <MenuList label="行操作" autoFocus>
      {index === 0 ? (
        <>
          <MenuItem
            icon={<Rows3 size={16} />}
            label="标题行"
            selected={grid.header_row}
            onSelect={() => runMenuWrite([{ kind: "header", which: "header_row", on: !grid.header_row }])}
          />
          <MenuDivider />
        </>
      ) : null}
      <MenuItem icon={<ArrowUp size={16} />} label="在上方插入行" disabled={grid.rows.length >= MAX_TABLE_ROWS} onSelect={() => { closeMenu(); addRow(index, 0); }} />
      <MenuItem icon={<ArrowDown size={16} />} label="在下方插入行" disabled={grid.rows.length >= MAX_TABLE_ROWS} onSelect={() => { closeMenu(); addRow(index + 1, 0); }} />
      <MenuItem icon={<Copy size={16} />} label="创建副本" disabled={grid.rows.length >= MAX_TABLE_ROWS} onSelect={() => runMenuWrite(duplicateRow(grid, row.id, newTableId("row")))} />
      <MenuDivider />
      <MenuItem icon={<Eraser size={16} />} label="清空内容" onSelect={() => runMenuWrite(clearRows(grid, [row.id]))} />
      <MenuItem icon={<Trash2 size={16} />} label="删除行" tone="danger" disabled={grid.rows.length <= 1} onSelect={() => runMenuWrite(deleteRow(grid, row.id))} />
    </MenuList>
  );
}

function ColumnMenuList({
  grid,
  index,
  canAutoFit,
  runMenuWrite,
}: {
  grid: TableGrid;
  index: number;
  canAutoFit: boolean;
  runMenuWrite(writes: ReadonlyArray<TableWrite | null>): void;
}) {
  const column = grid.columns[index];
  const full = grid.columns.length >= MAX_TABLE_COLUMNS;
  return (
    <MenuList label="列操作" autoFocus>
      {index === 0 ? (
        <>
          <MenuItem
            icon={<Columns3 size={16} />}
            label="标题列"
            selected={grid.header_column}
            onSelect={() => runMenuWrite([{ kind: "header", which: "header_column", on: !grid.header_column }])}
          />
          <MenuDivider />
        </>
      ) : null}
      <MenuItem icon={<ArrowLeft size={16} />} label="在左侧插入列" disabled={full} onSelect={() => runMenuWrite(insertColumn(grid, index, newTableId("column")))} />
      <MenuItem icon={<ArrowRight size={16} />} label="在右侧插入列" disabled={full} onSelect={() => runMenuWrite(insertColumn(grid, index + 1, newTableId("column")))} />
      <MenuItem icon={<Copy size={16} />} label="创建副本" disabled={full} onSelect={() => runMenuWrite(duplicateColumn(grid, column.id, newTableId("column")))} />
      <MenuItem icon={<ArrowLeftRight size={16} />} label="自动适配列宽" disabled={!canAutoFit} onSelect={() => runMenuWrite([fitTableColumns(grid)])} />
      <MenuDivider />
      <MenuItem icon={<Eraser size={16} />} label="清空内容" onSelect={() => runMenuWrite(clearRows(grid, grid.rows.map((row) => row.id), [column.id]))} />
      <MenuItem icon={<Trash2 size={16} />} label="删除列" tone="danger" disabled={grid.columns.length <= 1} onSelect={() => runMenuWrite(deleteColumn(grid, column.id))} />
    </MenuList>
  );
}

function AlignPickerPopover({
  open,
  anchor,
  grid,
  activeRect,
  applyAlign,
  onClose,
}: {
  open: boolean;
  anchor: ReturnType<typeof rectOf> | null;
  grid: TableGrid;
  activeRect: CellRect | null;
  applyAlign(align: CellAlign): void;
  onClose(): void;
}) {
  return (
    <Popover
      open={open}
      anchor={anchor}
      placement="bottom-start"
      label="Alignment"
      group="cells"
      closeOnScroll={false}
      onDismiss={onClose}
    >
      <div className="align-picker" role="radiogroup" aria-label="Cell alignment">
        {(["top", "middle", "bottom"] as const).map((v) =>
          (["left", "center", "right"] as const).map((h) => {
            const shared = selectionAlignIn(grid, activeRect);
            const on = (shared.h ?? "left") === h && (shared.v ?? "top") === v;
            const Icon = h === "left" ? AlignHorizontalJustifyStart : h === "center" ? AlignHorizontalJustifyCenter : AlignHorizontalJustifyEnd;
            return (
              <button
                key={`${v}-${h}`}
                type="button"
                className={`align-picker__cell ${on ? "is-on" : ""}`}
                role="radio"
                aria-checked={on}
                aria-label={`${v} ${h}`}
                onClick={() => { applyAlign({ h, v }); onClose(); }}
              >
                <Icon size={14} />
                <i className="align-picker__pin" data-v={v} aria-hidden="true" />
              </button>
            );
          }),
        )}
      </div>
    </Popover>
  );
}

function CellFormatBarPopover(props: {
  grid: TableGrid;
  readOnly: boolean;
  mobile: boolean;
  menu: TableMenu | null;
  range: CellRange | null;
  activeRect: CellRect | null;
  rangeBox: { top: number; left: number; width: number; height: number } | null;
  tableBox: { top: number; left: number };
  lifted: Moving | null;
  ops: { mergeable: boolean; splittable: boolean };
  colorOpen: boolean;
  setColorOpen: Dispatch<SetStateAction<boolean>>;
  mergeSelected(): void;
  splitSelected(): void;
  toggleSelectedMark(mark: ToggleableMark): void;
  applyAlign(align: CellAlign): void;
  applyColorToSelected(color: ContentColor | undefined, where?: "text" | "background"): void;
  applyQuickColor(color: ContentColor): void;
}) {
  const {
    grid, readOnly, mobile, menu, range, activeRect, rangeBox, tableBox, lifted, ops,
    colorOpen, setColorOpen, mergeSelected, splitSelected, toggleSelectedMark, applyAlign,
    applyColorToSelected, applyQuickColor,
  } = props;
  const colorBtnRef = useRef<HTMLDivElement | null>(null);
  const [alignOpen, setAlignOpen] = useState(false);
  const alignBtnRef = useRef<HTMLButtonElement | null>(null);
  const currentColor = selectedColorIn(grid, activeRect);
  const currentFill = selectedFillIn(grid, activeRect);

  return (
    <>
      <Popover
        open={Boolean(range) && !readOnly && !menu && !lifted && !mobile}
        anchor={rangeBox ? {
          top: tableBox.top + rangeBox.top,
          left: tableBox.left + rangeBox.left,
          bottom: tableBox.top + rangeBox.top + rangeBox.height,
          right: tableBox.left + rangeBox.left + rangeBox.width,
          width: rangeBox.width,
          height: rangeBox.height,
        } : null}
        placement="top-start"
        role="toolbar"
        label="Cell format"
        group="cells"
        closeOnScroll={false}
        onDismiss={(reason) => { if (reason === "escape") setColorOpen(false); }}
      >
        <div className="format-bar" onPointerDown={(event) => event.preventDefault()}>
          <div className="format-bar__group">
            <Tooltip label="Merge cells">
              <button type="button" className="icon-btn" aria-label="Merge cells" disabled={!ops.mergeable} onClick={mergeSelected}>
                <Combine size={16} />
              </button>
            </Tooltip>
            <Tooltip label="Split cells">
              <button type="button" className="icon-btn" aria-label="Split cells" disabled={!ops.splittable} onClick={splitSelected}>
                <Ungroup size={16} />
              </button>
            </Tooltip>
          </div>
          <div className="format-bar__group">
            {MARKS.map((item) => (
              <Tooltip key={item.mark} label={item.label} hint={`⌘${item.shift ? "⇧" : ""}${item.key.toUpperCase()}`}>
                <button
                  type="button"
                  className={`icon-btn ${markSharedIn(grid, activeRect, item.mark) ? "is-on" : ""}`}
                  aria-label={item.label}
                  onClick={() => toggleSelectedMark(item.mark)}
                >
                  <item.icon size={16} />
                </button>
              </Tooltip>
            ))}
          </div>
          <div className="format-bar__group">
            <Tooltip label="Alignment">
              <button
                type="button"
                ref={alignBtnRef}
                className="format-bar__turn"
                aria-label="Cell alignment"
                onClick={() => setAlignOpen((open) => !open)}
              >
                <AlignLeft size={16} />
                <ChevronDown size={12} />
              </button>
            </Tooltip>
          </div>
          <div className="format-bar__group">
            <ColorSplitButton
              containerRef={colorBtnRef}
              currentColor={currentColor}
              currentBackground={currentFill}
              menuOpen={colorOpen}
              menuLabel="Color"
              onApplyLast={applyQuickColor}
              onToggleMenu={() => setColorOpen((open) => !open)}
            />
          </div>
        </div>
      </Popover>

      <AlignPickerPopover
        open={alignOpen && Boolean(range)}
        anchor={alignBtnRef.current ? rectOf(alignBtnRef.current) : null}
        grid={grid}
        activeRect={activeRect}
        applyAlign={applyAlign}
        onClose={() => setAlignOpen(false)}
      />

      <Popover
        open={colorOpen && Boolean(range)}
        anchor={colorBtnRef.current ? rectOf(colorBtnRef.current) : null}
        placement="bottom-start"
        label="Color"
        group="cells"
        closeOnScroll={false}
        onDismiss={() => setColorOpen(false)}
      >
        <ColorMenu
          current={currentColor}
          currentBackground={currentFill}
          backgroundLabel="单元格背景"
          autoFocus={false}
          onPick={(color, where) => { applyColorToSelected(color, where); setColorOpen(false); }}
        />
      </Popover>
    </>
  );
}

export function SimpleTableOverlays(props: SimpleTableOverlaysProps) {
  const {
    grid, readOnly, mobile, menu, menuRowIndex, menuColumnIndex, range, selRect, activeRect,
    rangeBox, tableBox, lifted, canAutoFit, colorOpen, setColorOpen, closeMenu, runMenuWrite,
    addRow, clearSelected, mergeSelected, splitSelected, toggleSelectedMark, applyAlign,
    applyColorToSelected, applyQuickColor,
  } = props;
  const ops = selectionOpsIn(grid, activeRect);

  return (
    <>
      <Popover
        open={menu?.kind === "row" && menuRowIndex >= 0}
        anchor={menu?.kind === "row" ? menu.anchor : null}
        placement="right-start"
        label="行操作"
        onDismiss={closeMenu}
      >
        {menuRowIndex >= 0 ? <RowMenuList grid={grid} index={menuRowIndex} closeMenu={closeMenu} runMenuWrite={runMenuWrite} addRow={addRow} /> : <div />}
      </Popover>

      <Popover
        open={menu?.kind === "column" && menuColumnIndex >= 0}
        anchor={menu?.kind === "column" ? menu.anchor : null}
        placement="bottom-start"
        label="列操作"
        onDismiss={closeMenu}
      >
        {menuColumnIndex >= 0 ? <ColumnMenuList grid={grid} index={menuColumnIndex} canAutoFit={canAutoFit} runMenuWrite={runMenuWrite} /> : <div />}
      </Popover>

      <Popover
        open={menu?.kind === "cells"}
        anchor={menu?.kind === "cells" ? menu.anchor : null}
        placement="right-start"
        label="单元格操作"
        group="cells"
        onDismiss={closeMenu}
      >
        {menu?.kind === "cells" ? (
          <MenuList label="单元格操作" autoFocus>
            <MenuItem
              icon={<Combine size={16} />}
              label={selRect && selRect.rows * selRect.columns > 1 ? `合并 ${selRect.columns}×${selRect.rows} 单元格` : "合并单元格"}
              disabled={!ops.mergeable}
              onSelect={() => { closeMenu(); mergeSelected(); }}
            />
            <MenuItem
              icon={<Ungroup size={16} />}
              label="拆分单元格"
              disabled={!ops.splittable}
              onSelect={() => { closeMenu(); splitSelected(); }}
            />
            <MenuDivider />
            <MenuItem
              icon={<Eraser size={16} />}
              label="清空内容"
              onSelect={() => { closeMenu(); clearSelected(); }}
            />
          </MenuList>
        ) : <div />}
      </Popover>

      <CellFormatBarPopover
        grid={grid} readOnly={readOnly} mobile={mobile} menu={menu} range={range}
        activeRect={activeRect} rangeBox={rangeBox} tableBox={tableBox} lifted={lifted} ops={ops}
        colorOpen={colorOpen} setColorOpen={setColorOpen}
        mergeSelected={mergeSelected} splitSelected={splitSelected}
        toggleSelectedMark={toggleSelectedMark} applyAlign={applyAlign}
        applyColorToSelected={applyColorToSelected} applyQuickColor={applyQuickColor}
      />
    </>
  );
}
