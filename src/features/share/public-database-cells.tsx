import { Check, ChevronRight, FileText, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { EMPTY_TREE, orderedBlocks } from "../../core/block-tree";
import { inlinePlainText } from "../../core/inline-content";
import { inTrash } from "../../core/page-tree";
import type { DatabaseProperty, DatabaseView as View, NotePage, StoredFile } from "../../core/types";
import { Avatar } from "../../components/Avatar";
import { pageCover } from "../editor/page-decoration";
import {
  CALC_LABELS,
  calcValue,
  isMetaType,
  multiValues,
  propertyName,
  propertyValue,
  relationIds,
  rowImages,
  type CardPreview,
  type ViewGroup,
} from "../database/database-model";
import { formatDay, formatMoment, OptionTag, PropertyLink, TableTextCell } from "../database/properties";

/** What the public database view needs of the reader that hosts it: its
 *  pages for relation names, the link a page opens under, and where a file
 *  path's bytes live. The public share answers with its token and
 *  `/api/public/…` addresses; an export answers with paths inside the zip. */
export interface PublicDbContext {
  pages: Map<string, NotePage>;
  pageHref(id: string): string | undefined;
  pageTitle(page: NotePage): string;
  /** Where a stored file path's bytes live for this reader. */
  fileHref(path: string): string;
  /** Renders a page's icon as the reader does (image file or emoji). */
  pageIcon?(page: NotePage): ReactNode;
}

export function previewLines(row: NotePage, lines: number): string[] {
  return orderedBlocks(row.block_tree ?? EMPTY_TREE)
    .map((block) => inlinePlainText(block.content).trim())
    .filter(Boolean)
    .slice(0, lines);
}

/** A row's name cell: its icon and title as the link to the page. An unnamed
 *  row's resolved name is its first line or "无标题" — data-empty's "Untitled"
 *  prefix is only for a row with no name at all, never before a fallback. */
export function NameCell({ row, wrap, context }: { row: NotePage; wrap: boolean; context: PublicDbContext }) {
  const title = context.pageTitle(row);
  return (
    <a className={`db__row-name ${wrap ? "is-wrapped" : ""}`} href={context.pageHref(row.id)}>
      {context.pageIcon ? <span className="db__row-icon db__row-mark">{context.pageIcon(row)}</span> : null}
      <span className="db__row-title" {...(title ? {} : { "data-empty": "" })}>{title}</span>
    </a>
  );
}

const NOOP = () => {};

function PublicImageThumbs({ files, limit, context }: {
  files: readonly StoredFile[];
  limit?: number;
  context: PublicDbContext;
}) {
  const shown = limit === undefined ? files : files.slice(0, limit);
  const overflow = limit === undefined ? 0 : Math.max(0, files.length - limit);
  return (
    <span className="img-thumbs">
      {shown.map((file) => (
        <span key={file.path} className="img-thumb">
          <img src={context.fileHref(file.preview ?? file.path)} alt={file.name} loading="lazy" />
        </span>
      ))}
      {overflow > 0 ? <span className="img-thumbs__more">+{overflow}</span> : null}
    </span>
  );
}

function PublicRelationLinks({ ids, limit, context }: {
  ids: readonly string[];
  limit?: number;
  context: PublicDbContext;
}) {
  const shown = limit === undefined ? ids : ids.slice(0, limit);
  const overflow = limit === undefined ? 0 : Math.max(0, ids.length - limit);
  return (
    <>
      {shown.map((id) => {
        const linked = context.pages.get(id);
        const gone = !linked || inTrash(context.pages, id);
        return gone ? (
          <span key={id} className="db-rel db-rel--ghost"><Lock size={10} aria-hidden="true" /><span className="db-rel__name">No access</span></span>
        ) : (
          <a key={id} className="db-rel" href={context.pageHref(id)}><FileText size={10} aria-hidden="true" /><span className="db-rel__name">{context.pageTitle(linked)}</span></a>
        );
      })}
      {overflow > 0 ? <span className="db-rel__name">+{overflow}</span> : null}
    </>
  );
}

/** One property cell, read-only — the table's shapes with nothing to type. */
export function PublicCell({ row, property, allProperties, wrap, interactive, context }: {
  row: NotePage;
  property: DatabaseProperty;
  allProperties: readonly DatabaseProperty[];
  wrap: boolean;
  interactive: boolean;
  context: PublicDbContext;
}) {
  const value = propertyValue(row, property, allProperties);
  switch (property.type) {
    case "image": {
      const files = rowImages(row, property.id);
      if (!files.length) return null;
      return (
        <span className="db__images" aria-label={property.name}>
          <PublicImageThumbs files={files} context={context} />
        </span>
      );
    }
    case "status":
    case "select":
      return value ? <span className="db__cell db__cell--select"><OptionTag property={property} value={value} /></span> : null;
    case "multi_select": {
      const names = multiValues(value);
      if (!names.length) return null;
      return (
        <span className="db__multi"><span className="db__multi-pills">
          {names.map((name) => <span key={name} className="db__multi-pill"><OptionTag property={property} value={name} /></span>)}
        </span></span>
      );
    }
    case "checkbox":
      return (
        <span className="db__check">
          <span className={`checkbox ${value === "true" ? "is-checked" : ""}`} role="img" aria-label={value === "true" ? "Checked" : "Unchecked"}>
            {value === "true" ? <Check size={12} strokeWidth={3} /> : null}
          </span>
        </span>
      );
    case "person":
      return value ? <span className="db__person"><Avatar name={value} size={20} /><span>{value}</span></span> : null;
    case "relation": {
      const ids = relationIds(value);
      if (!ids.length) return null;
      return (
        <span className="db-rel__list">
          <PublicRelationLinks ids={ids} context={context} />
        </span>
      );
    }
    case "url":
    case "email":
    case "phone":
      return value ? <span className="db__line"><PropertyLink property={property} value={value} /></span> : null;
    case "date":
      return value ? <span className="db__cell db__cell--line">{formatDay(value)}</span> : null;
    case "number":
      return value ? <span className="db__cell db__cell--line db__cell--number">{value}</span> : null;
    default: {
      if (isMetaType(property.type)) {
        const shown = property.type === "created_time" || property.type === "last_edited_time" ? formatMoment(value) : value;
        const who = property.type === "created_by" || property.type === "last_edited_by";
        return (
          <span className="db__meta" data-meta={property.type} title={property.type === "id" ? value : undefined}>
            {who && shown ? <Avatar name={value} size={20} /> : null}
            <span className="db__meta-value">{shown}</span>
          </span>
        );
      }
      if (interactive) {
        return (
          <TableTextCell
            property={property}
            value={value}
            readOnly
            wrap={wrap}
            rowId={row.id}
            onChange={NOOP}
          />
        );
      }
      return (
        <div className={`db__text ${wrap ? "" : "is-one-line"}`} data-value={value}>
          <span className="db__cell">{value}</span>
        </div>
      );
    }
  }
}

/** Compact property chips for Board / List / Gallery cards — mirrors RowChips
 *  in `views/shared.tsx` without depending on workspace context. */
export function PublicRowChips({ row, properties, exclude, limit, context }: {
  row: NotePage;
  properties: DatabaseProperty[];
  exclude?: string;
  limit: number;
  context: PublicDbContext;
}) {
  const allProps = (row.parent_id ? context.pages.get(row.parent_id)?.database?.properties : undefined) ?? properties;
  const chips = properties
    .filter((property) => property.id !== exclude)
    .map((property) => ({ property, value: propertyValue(row, property, allProps) }))
    .filter((chip) => (chip.property.type === "image" ? rowImages(row, chip.property.id).length > 0 : Boolean(chip.value)))
    .slice(0, limit);
  if (!chips.length) return null;
  return (
    <span className="db-chips">
      {chips.map(({ property, value }) => {
        if (property.type === "image") {
          return <PublicImageThumbs key={property.id} files={rowImages(row, property.id)} limit={3} context={context} />;
        }
        if (property.type === "status" || property.type === "select") {
          return <OptionTag key={property.id} property={property} value={value} />;
        }
        if (property.type === "multi_select") {
          return (
            <span key={property.id} className="db-chip db-chip--multi">
              {multiValues(value).map((name) => <OptionTag key={name} property={property} value={name} />)}
            </span>
          );
        }
        if (property.type === "checkbox") {
          return (
            <span key={property.id} className={`db-chip db-chip--check ${value === "true" ? "is-checked" : ""}`} aria-label={value === "true" ? "Checked" : "Unchecked"}>
              <span className={`checkbox ${value === "true" ? "is-checked" : ""}`}>{value === "true" ? <Check size={11} strokeWidth={3} /> : null}</span>
              {propertyName(property)}
            </span>
          );
        }
        if (property.type === "relation") {
          return (
            <span key={property.id} className="db-chip db-chip--relation">
              <PublicRelationLinks ids={relationIds(value)} limit={3} context={context} />
            </span>
          );
        }
        if (property.type === "url" || property.type === "email" || property.type === "phone") {
          return <span key={property.id} className="db-chip"><PropertyLink property={property} value={value} /></span>;
        }
        if (property.type === "created_time" || property.type === "last_edited_time") {
          return <span key={property.id} className="db-chip">{formatMoment(value)}</span>;
        }
        if (property.type === "created_by" || property.type === "last_edited_by" || property.type === "person") {
          return <span key={property.id} className="db-chip"><Avatar name={value} size={16} />{value}</span>;
        }
        return <span key={property.id} className="db-chip">{property.type === "date" ? formatDay(value) : value}</span>;
      })}
    </span>
  );
}

/** The header a group's own kind of value asks for: a tag for optioned
 *  properties, the day for dates, the two states for a checkbox — and the
 *  no-value group reading as the property's name. */
export function GroupHead({ group, property, folded, onToggle }: {
  group: ViewGroup;
  property?: DatabaseProperty;
  folded: boolean;
  onToggle?: () => void;
}) {
  let label: ReactNode = "No value";
  if (property) {
    if (!group.value) label = <span className="grp-h__none">No {propertyName(property)}</span>;
    else if (property.type === "select" || property.type === "status" || property.type === "multi_select") label = <OptionTag property={property} value={group.value} />;
    else if (property.type === "checkbox") label = group.value === "true" ? "Checked" : "Unchecked";
    else if (property.type === "person") label = <><Avatar name={group.value} size={16} />{group.value}</>;
    else if (property.type === "date") label = formatDay(group.value);
    else label = group.value;
  }
  if (!onToggle) {
    return <span className="grp-h"><span className="grp-h__label">{label}</span><span className="grp-h__count">{group.rows.length}</span></span>;
  }
  return (
    <div className="grp-h">
      <button
        type="button"
        className="grp-h__toggle"
        aria-expanded={!folded}
        aria-label={`${folded ? "Expand" : "Collapse"} group ${group.value || "No value"}`}
        onClick={onToggle}
      >
        <ChevronRight className={`grp-h__chev ${folded ? "is-closed" : ""}`} size={14} />
        <span className="grp-h__label">{label}</span>
        <span className="grp-h__count">{group.rows.length}</span>
      </button>
    </div>
  );
}

export function PublicCalcCell({ column, property, view, rows }: {
  column: string;
  property?: DatabaseProperty;
  view: View;
  rows: readonly NotePage[];
}) {
  const kind = view.calcs?.[column];
  if (!kind) return null;
  const value = calcValue(rows, column, property, kind);
  return (
    <div className="db__th">
      <span className="db__calc">
        <span className="db__calc-fn">{CALC_LABELS[kind] ?? kind}</span>
        <span className={`db__calc-val ${value === null ? "is-empty" : ""}`}>{value ?? "—"}</span>
      </span>
    </div>
  );
}

export function PublicCardTop({ row, preview, context }: { row: NotePage; preview: CardPreview; context: PublicDbContext }) {
  if (preview.kind === "none") return null;
  if (preview.kind === "image") {
    const files = rowImages(row, preview.property.id);
    const first = files[0];
    return (
      <span className={`db-card__preview ${first ? "db-card__preview--cover" : "is-blank"}`} aria-hidden="true">
        {first ? (
          <img className="db-card__cover-image" src={context.fileHref(first.preview ?? first.path)} alt="" loading="lazy" />
        ) : (
          <span className="db-card__glyph">{context.pageIcon ? context.pageIcon(row) : <FileText size={22} strokeWidth={1.5} />}</span>
        )}
      </span>
    );
  }
  const blank = <span className="db-card__glyph">{context.pageIcon ? context.pageIcon(row) : <FileText size={22} strokeWidth={1.5} />}</span>;
  if (preview.kind === "cover") {
    const cover = pageCover(row);
    if (cover?.kind === "image") {
      return (
        <span className="db-card__preview db-card__preview--cover" aria-hidden="true">
          <img className="db-card__cover-image" src={context.fileHref(cover.file.preview ?? cover.file.path)} alt="" loading="lazy" />
        </span>
      );
    }
    const background = cover?.background;
    return (
      <span className={`db-card__preview ${background ? "db-card__preview--cover" : "is-blank"}`} style={background ? { background } : undefined} aria-hidden="true">
        {background ? null : blank}
      </span>
    );
  }
  const lines = previewLines(row, 4);
  return (
    <span className={`db-card__preview ${lines.length ? "" : "is-blank"}`} aria-hidden="true">
      {lines.length ? lines.map((line, index) => <span key={index}>{line}</span>) : blank}
    </span>
  );
}
