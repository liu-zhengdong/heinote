import { ChevronRight, Plus } from "lucide-react";
import { Fragment, useState } from "react";
import { Avatar } from "../../../components/Avatar";
import { pageTitleContent } from "../../../core/title";
import type { DatabaseProperty, NotePage } from "../../../core/types";
import { propertyName, type ViewGroup } from "../database-model";
import { formatDay, OptionTag } from "../properties";
import { buildSubItemRows, type SubItemTreeRow } from "../sub-items";
import { PageIconMark } from "../../editor/PageIcon";
import { followHref } from "../../editor/RichField";
import { linkedWordsAt, NameWords } from "../../editor/TitleField";
import { fullPage, pageOpener, RowChips } from "./shared";

/** Full-width mobile reading feed for table views (<560px): titles span the
 *  entire viewport without horizontal scrolling or permanent Open buttons, and
 *  non-empty visible properties sit as compact metadata underneath. */
export function MobileFeedLayout({
  rows,
  properties,
  peekId,
  onOpen,
  onAddInline,
  readOnly,
  groups,
  groupedBy,
  subItemsParentId,
}: {
  rows: NotePage[];
  properties: DatabaseProperty[];
  peekId: string | null;
  onOpen(pageId: string, full?: boolean): void;
  onAddInline(values?: Record<string, string>): void;
  readOnly: boolean;
  groups: readonly ViewGroup[];
  groupedBy: DatabaseProperty | undefined;
  subItemsParentId?: string;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const [collapsedSubs, setCollapsedSubs] = useState<ReadonlySet<string>>(new Set());
  const toggleSet = (setter: typeof setFolded, key: string) => setter((held) => {
    const next = new Set(held);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const openPage = pageOpener(onOpen);

  const renderRow = (row: NotePage, tree?: SubItemTreeRow) => (
    <div
      key={row.id}
      role="listitem"
      className={`db-feed__row ${peekId === row.id ? "is-peeked" : ""}`}
      data-page-id={row.id}
      data-sub-depth={tree?.depth ? String(tree.depth) : undefined}
      style={tree?.depth ? { paddingLeft: `${16 + Math.min(tree.depth, 5) * 16}px` } : undefined}
    >
      <button
        type="button"
        className="db-feed__trigger"
        aria-label={`Open ${row.title || "Untitled"}`}
        onClick={(event) => onOpen(row.id, fullPage(event))}
      />
      {tree?.hasChildren ? (
        <button
          type="button"
          className="db__sub-toggle db-feed__sub-toggle"
          aria-expanded={!tree.collapsed}
          aria-label={tree.collapsed ? "展开子项" : "折叠子项"}
          onClick={() => toggleSet(setCollapsedSubs, row.id)}
        >
          <ChevronRight size={14} className={`db__sub-chev ${tree.collapsed ? "" : "is-open"}`} />
        </button>
      ) : null}
      <div className="db-feed__body">
        <div className="db-feed__head">
          {row.icon || row.icon_image ? (
            <span className="db-feed__icon" aria-hidden="true">
              <PageIconMark page={row} size={15} />
            </span>
          ) : null}
          <span
            className="db-feed__title"
            data-block-name={row.id}
            {...(row.title ? {} : { "data-empty": "" })}
            onClick={(event) => {
              const href = linkedWordsAt(event.target);
              if (!href) return;
              event.stopPropagation();
              followHref(href, fullPage(event), openPage);
            }}
          >
            {row.title ? <NameWords content={pageTitleContent(row)} /> : null}
          </span>
          {tree?.collapsed ? (
            <span className="db__sub-count" title={`${tree.childCount} 个子项`}>{tree.childCount}</span>
          ) : null}
        </div>
        <div className="db-feed__meta">
          <RowChips row={row} properties={properties} exclude={groupedBy?.id} limit={6} />
        </div>
      </div>
      <ChevronRight size={15} className="db-feed__chev" aria-hidden="true" />
    </div>
  );

  const renderSlice = (slice: readonly NotePage[]) =>
    subItemsParentId
      ? buildSubItemRows(slice, subItemsParentId, collapsedSubs).map((tree) => renderRow(tree.row, tree))
      : slice.map((row) => renderRow(row));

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

  return (
    <div className="db-feed" role="list" aria-label="Database items">
      {groups.length > 1 || groupedBy ? groups.map((group) => {
        const closed = folded.has(group.key);
        return (
          <Fragment key={`${groupedBy?.id ?? ""}~${group.key}`}>
            <div className="db-feed__group grp-h">
              <button
                type="button"
                className="grp-h__toggle"
                aria-expanded={!closed}
                aria-label={`${closed ? "Expand" : "Collapse"} group ${group.value || "No value"}`}
                onClick={() => toggleSet(setFolded, group.key)}
              >
                <ChevronRight className={`grp-h__chev ${closed ? "is-closed" : ""}`} size={14} />
                <span className="grp-h__label">{groupLabel(group)}</span>
                <span className="grp-h__count">{group.rows.length}</span>
              </button>
              {readOnly || group.seed === null || !groupedBy ? null : (
                <button
                  type="button"
                  className="grp-h__add db-feed__group-add"
                  aria-label={`New row in ${group.value}`}
                  onClick={() => onAddInline({ [groupedBy.id]: group.seed ?? "" })}
                >
                  <Plus size={13} />New
                </button>
              )}
            </div>
            {closed ? null : renderSlice(group.rows)}
          </Fragment>
        );
      }) : renderSlice(rows)}
      {!rows.length ? <div className="db-feed__empty">Empty</div> : null}
      {readOnly ? null : (
        <button type="button" className="db-feed__add" onClick={() => onAddInline()}>
          <Plus size={15} />New
        </button>
      )}
    </div>
  );
}
