import { ChevronRight, Plus } from "lucide-react";
import {
  Fragment,
  useState,
} from "react";
import { Avatar } from "../../../components/Avatar";
import type { DatabaseProperty, NotePage } from "../../../core/types";
import { propertyName, type ViewGroup } from "../database-model";
import { formatDay, OptionTag } from "../properties";
import {
  renameOnFreeSpace,
  RowActions,
  RowChips,
  RowGrip,
  RowName,
  RowPageMark,
  useDatabaseRowDrag,
  type LayoutProps,
  type RowRenaming,
} from "./shared";

/* A list row works exactly like a table row: its name — mark and words — is
   a link to the page, the space beside it is where the name is typed (or the
   pencil), and "New" hands you the new row's name to type. The row used
   to be one big button, which made its name the one thing on it you could
   not edit. */
export function ListLayout({
  rows,
  properties,
  bare,
  peekId,
  renamingId,
  renameCaret,
  onStartRename,
  onStopRename,
  onOpen,
  onAddInline,
  onRename,
  readOnly,
  reorderable,
  onReorderRow,
  titleLabel,
  groups,
  groupedBy,
}: LayoutProps & RowRenaming & {
  onAddInline(values?: Record<string, string>): void;
  titleLabel: string;
  /** The row groups and the property they group by — none, one open group. */
  groups: readonly ViewGroup[];
  groupedBy: DatabaseProperty | undefined;
}) {
  // As the table's groups fold, a list's do — for the moment only.
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const fold = (key: string) => setFolded((held) => {
    const next = new Set(held);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  const { rowDrag, clearRowSpot, rowOver, headOver, rowOut, rowDrop, stepRow } = useDatabaseRowDrag(rows, groupedBy, onReorderRow);

  const listRow = (row: NotePage, group: ViewGroup | undefined) => (
    <div
      key={row.id}
      className={`db-list__row ${peekId === row.id ? "is-peeked" : ""}`}
      data-page-id={row.id}
      onDragOver={reorderable ? rowOver(row, group) : undefined}
      onDragLeave={reorderable ? rowOut : undefined}
      onDrop={reorderable ? rowDrop : undefined}
    >
      {reorderable && row.id !== renamingId ? (
        <RowGrip
          row={row}
          ghost=".db-list__row"
          onDragStart={() => { rowDrag.current = row.id; }}
          onDragEnd={() => { rowDrag.current = null; clearRowSpot(); }}
          onMove={(step) => stepRow(row, group, step)}
        />
      ) : null}
      <span
        className={`db-list__name ${readOnly ? "" : "is-renamable"}`}
        onClick={(event) => renameOnFreeSpace(event, row, readOnly, onStartRename)}
      >
        <RowName
          row={row}
          mark={bare.has(row.id) ? <span className="db-list__icon" aria-hidden="true" /> : <RowPageMark row={row} className="db-list__icon" size={15} onOpen={onOpen} />}
          titleClass="db-list__title"
          label={titleLabel}
          readOnly={readOnly}
          renaming={row.id === renamingId}
          caret={renameCaret}
          onOpen={onOpen}
          onStopRename={onStopRename}
          onRename={onRename}
        />
      </span>
      <RowChips row={row} properties={properties} limit={2} />
      {row.id === renamingId ? null : <RowActions row={row} onOpen={onOpen} />}
    </div>
  );
  const groupLabel = (group: ViewGroup) => group.key === ""
    ? <span className="grp-h__none">No {groupedBy ? propertyName(groupedBy) : "value"}</span>
    : !groupedBy ? group.value
    : groupedBy.type === "select" || groupedBy.type === "status" || groupedBy.type === "multi_select"
      ? <OptionTag property={groupedBy} value={group.value} />
      : groupedBy.type === "checkbox"
        ? (group.value === "true" ? "Checked" : "Unchecked")
        : groupedBy.type === "person"
          ? <><Avatar name={group.value} size={16} />{group.value}</>
          : groupedBy.type === "date" ? formatDay(group.value) : group.value;
  const groupHead = (group: ViewGroup) => {
    const closed = folded.has(group.key);
    return (
      <div
        className="db-list__group grp-h"
        onDragOver={reorderable && groupedBy ? headOver(group) : undefined}
        onDragLeave={reorderable && groupedBy ? rowOut : undefined}
        onDrop={reorderable && groupedBy ? rowDrop : undefined}
      >
        <button
          type="button"
          className="grp-h__toggle"
          aria-expanded={!closed}
          aria-label={`${closed ? "Expand" : "Collapse"} group ${group.value || "No value"}`}
          onClick={() => fold(group.key)}
        >
          <ChevronRight className={`grp-h__chev ${closed ? "is-closed" : ""}`} size={14} />
          <span className="grp-h__label">{groupLabel(group)}</span>
          <span className="grp-h__count">{group.rows.length}</span>
        </button>
        {readOnly || group.seed === null || !groupedBy ? null : (
          <button type="button" className="grp-h__add" aria-label={`New row in ${group.value}`} onClick={() => onAddInline({ [groupedBy.id]: group.seed ?? "" })}>
            <Plus size={13} />New
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="db-list">
      {groupedBy ? groups.map((group) => (
        <Fragment key={`${groupedBy.id}~${group.key}`}>
          {groupHead(group)}
          {folded.has(group.key) ? null : group.rows.map((row) => listRow(row, group))}
        </Fragment>
      )) : rows.map((row) => listRow(row, groups[0]))}
    </div>
  );
}
