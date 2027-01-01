import "../database/database.css";
import { ChevronRight, List, Search, Table2 } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { imeComposing } from "../../core/keyboard";
import type { DatabaseProperty, DatabaseView as View, NotePage } from "../../core/types";
import { useFold } from "../../hooks/useFold";
import {
  boardProperty,
  calendarProperty,
  calcValue,
  cardPreview,
  cardProperties,
  COLUMN_WIDTH,
  columnWidth,
  columnWraps,
  databaseRows,
  groupProperty,
  propertyName,
  propertyOptions,
  propertyValue,
  TITLE_COLUMN,
  titleName,
  viewGroups,
  viewKindLabel,
  viewRows,
  visibleProperties,
  type CardPreview,
  type ViewGroup,
} from "../database/database-model";
import { OptionTag, PropertyIcon, TitleIcon } from "../database/properties";
import { tableEdges } from "../database/table-edges";
import { ViewIcon } from "../database/view-icons";
import { CalendarGrid } from "../database/views/CalendarGrid";
import {
  GroupHead,
  NameCell,
  previewLines,
  PublicCalcCell,
  PublicCardTop,
  PublicCell,
  PublicRowChips,
  type PublicDbContext,
} from "./public-database-cells";

export type { PublicDbContext };

/** Match TableLayout's default title column width so shared databases size
 *  identically to edit mode inside the `.dbv` inline-size container. */
const TITLE_DEFAULT_WIDTH = "max(168px, min(440px, 48cqi))";

function useFoldedGroups() {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const toggleFold = (key: string) => setFolded((held) => {
    const next = new Set(held);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  return { folded, toggleFold };
}

function PublicTableLayout({ database, view, properties, rows, groups, groupedBy, interactive, context }: {
  database: NotePage;
  view: View;
  properties: DatabaseProperty[];
  rows: NotePage[];
  groups: readonly ViewGroup[];
  groupedBy?: DatabaseProperty;
  interactive: boolean;
  context: PublicDbContext;
}) {
  const config = database.database!;
  const { folded, toggleFold } = useFoldedGroups();

  const titleWidth = columnWidth(view, TITLE_COLUMN);
  const rawTitle = titleWidth === undefined ? TITLE_DEFAULT_WIDTH : `${titleWidth}px`;
  const title = `min(${rawTitle}, var(--db-name-max, 10000px))`;
  const widths = properties.map((property) => columnWidth(view, property.id) ?? COLUMN_WIDTH.property);
  const fixed = widths.reduce((sum, width) => sum + width, 0);
  const tableWidth = `max(100%, calc(${title} + ${fixed}px))`;
  const namesWrap = columnWraps(view, TITLE_COLUMN);
  const hasCalcs = Boolean(view.calcs && Object.keys(view.calcs).length);

  const rowTr = (row: NotePage, hidden = false) => (
    <tr key={row.id} data-page-id={row.id} className={hidden ? "is-folded" : undefined}>
      <td className="db__name"><NameCell row={row} wrap={namesWrap} context={context} /></td>
      {properties.map((property) => (
        <td key={property.id}>
          <PublicCell row={row} property={property} allProperties={database.database?.properties ?? properties} wrap={columnWraps(view, property.id)} interactive={interactive} context={context} />
        </td>
      ))}
    </tr>
  );

  return (
    <div ref={tableEdges} className="db__table-wrap" role="region" tabIndex={0} aria-label={database.title || "Database table"}>
      <table className="db__table" style={{ width: tableWidth }} aria-label={database.title || "Database"}>
        <colgroup>
          <col className="db__name" style={{ width: title }} />
          {properties.map((property, index) => <col key={property.id} style={{ width: widths[index] }} />)}
        </colgroup>
        <thead>
          <tr>
            <th className="db__name"><div className="db__th"><TitleIcon icon={config.title_icon} /><span className="db__th-name">{titleName(config)}</span></div></th>
            {properties.map((property) => (
              <th key={property.id}><div className="db__th"><PropertyIcon property={property} /><span className="db__th-name">{propertyName(property)}</span></div></th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.length > 1 || groupedBy ? groups.map((group) => {
            const isFolded = interactive && folded.has(group.key);
            return (
              <Fragment key={`${groupedBy?.id ?? ""}~${group.key}`}>
                <tr className="grp-row">
                  <td className="db__name">
                    <GroupHead
                      group={group}
                      property={groupedBy}
                      folded={isFolded}
                      onToggle={interactive ? () => toggleFold(group.key) : undefined}
                    />
                  </td>
                  {properties.map((property) => {
                    const kind = view.calcs?.[property.id];
                    const value = kind ? calcValue(group.rows, property.id, property, kind) : null;
                    return <td key={property.id} className={value !== null ? `grp-sum${property.type === "number" ? " grp-sum--number" : ""}` : undefined}>{value !== null ? <span className="grp-sum__val">{value}</span> : null}</td>;
                  })}
                </tr>
                {group.rows.map((row) => rowTr(row, isFolded))}
              </Fragment>
            );
          }) : rows.map((row) => rowTr(row))}
          {!rows.length ? (
            <tr><td className="db__name" colSpan={properties.length + 1}><span className="db__row-name account-muted">Empty</span></td></tr>
          ) : null}
        </tbody>
        {hasCalcs ? (
          <tfoot>
            <tr>
              <td className="db__name"><PublicCalcCell column={TITLE_COLUMN} view={view} rows={rows} /></td>
              {properties.map((property) => (
                <td key={property.id} className={property.type === "number" ? "db__calc-td--number" : undefined}><PublicCalcCell column={property.id} property={property} view={view} rows={rows} /></td>
              ))}
            </tr>
          </tfoot>
        ) : null}
      </table>
    </div>
  );
}

function PublicBoardLayout({ rows, properties, property, context }: {
  rows: NotePage[];
  properties: DatabaseProperty[];
  property: DatabaseProperty;
  context: PublicDbContext;
}) {
  const options = propertyOptions(property);
  const unset = property.type === "select" ? rows.filter((row) => !propertyValue(row, property)) : [];
  const columns = unset.length ? ["", ...options] : options;
  return (
    <div className="board">
      {columns.map((value) => {
        const items = rows.filter((row) => propertyValue(row, property) === value);
        const label = value || `No ${propertyName(property)}`;
        return (
          <section key={value || "none"} className="board__column" aria-label={label}>
            <header className="board__column-head">
              {value ? <OptionTag property={property} value={value} /> : <span className="tag">{label}</span>}
              <span className="board__count">{items.length}</span>
            </header>
            {items.map((row) => {
              const preview = previewLines(row, 1)[0];
              const title = context.pageTitle(row);
              return (
                <div key={row.id} className="board__card" data-page-id={row.id}>
                  <a className="board__card-title" href={context.pageHref(row.id)}>
                    {title || "Untitled"}
                  </a>
                  <PublicRowChips row={row} properties={properties} exclude={property.id} limit={3} context={context} />
                  {preview ? <p>{preview}</p> : null}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

function PublicListLayout({ rows, properties, groups, groupedBy, interactive, context, feed = false }: {
  rows: NotePage[];
  properties: DatabaseProperty[];
  groups: readonly ViewGroup[];
  groupedBy?: DatabaseProperty;
  interactive: boolean;
  context: PublicDbContext;
  feed?: boolean;
}) {
  const { folded, toggleFold } = useFoldedGroups();

  const listRow = (row: NotePage) => {
    const title = context.pageTitle(row);
    if (feed) {
      return (
        <div key={row.id} role="listitem" className="db-feed__row" data-page-id={row.id}>
          <a className="db-feed__trigger" href={context.pageHref(row.id)} aria-label={`Open ${title || "Untitled"}`} />
          <div className="db-feed__body">
            <div className="db-feed__head">
              {context.pageIcon && (row.icon || row.icon_image) ? <span className="db-feed__icon" aria-hidden="true">{context.pageIcon(row)}</span> : null}
              <span className="db-feed__title" {...(title ? {} : { "data-empty": "" })}>{title}</span>
            </div>
            <div className="db-feed__meta"><PublicRowChips row={row} properties={properties} exclude={groupedBy?.id} limit={6} context={context} /></div>
          </div>
          <ChevronRight size={15} className="db-feed__chev" aria-hidden="true" />
        </div>
      );
    }
    return (
      <div key={row.id} className="db-list__row" data-page-id={row.id}>
        <span className="db-list__name">
          {context.pageIcon ? <span className="db-list__icon db__row-mark">{context.pageIcon(row)}</span> : null}
          <a className="db-list__title" href={context.pageHref(row.id)} {...(title ? {} : { "data-empty": "" })}>{title}</a>
        </span>
        <PublicRowChips row={row} properties={properties} limit={properties.length} context={context} />
      </div>
    );
  };

  return (
    <div className={feed ? "db-feed" : "db-list"} role={feed ? "list" : undefined} aria-label={feed ? "Database items" : undefined}>
      {groups.length > 1 || groupedBy ? groups.map((group) => {
        const isFolded = interactive && folded.has(group.key);
        return (
          <Fragment key={`${groupedBy?.id ?? ""}~${group.key}`}>
            <div className={feed ? "db-feed__group" : "db-list__group"}>
              <GroupHead
                group={group}
                property={groupedBy}
                folded={isFolded}
                onToggle={interactive ? () => toggleFold(group.key) : undefined}
              />
            </div>
            {isFolded ? null : group.rows.map(listRow)}
          </Fragment>
        );
      }) : rows.map(listRow)}
      {!rows.length ? (feed ? <div className="db-feed__empty">Empty</div> : <div className="db-list__row"><span className="db-list__name account-muted">Empty</span></div>) : null}
    </div>
  );
}

function PublicGalleryLayout({ rows, properties, preview, context }: {
  rows: NotePage[];
  properties: DatabaseProperty[];
  preview: CardPreview;
  context: PublicDbContext;
}) {
  return (
    <div className={`db-gallery ${preview.kind === "none" ? "db-gallery--bare" : ""}`}>
      {rows.map((row) => {
        const title = context.pageTitle(row);
        return (
          <div key={row.id} className="db-card" data-page-id={row.id}>
            <PublicCardTop row={row} preview={preview} context={context} />
            <span className="db-card__body">
              <a className="db-card__title" href={context.pageHref(row.id)}>
                {title || "Untitled"}
              </a>
              <PublicRowChips
                row={row}
                properties={properties}
                exclude={preview.kind === "image" ? preview.property.id : undefined}
                limit={properties.length}
                context={context}
              />
            </span>
          </div>
        );
      })}
      {!rows.length ? <p className="account-muted">Empty</p> : null}
    </div>
  );
}

/** A shared database as the public reader (and HTML export) shows it: every
 *  view — table, board, list, gallery and calendar — rendered with the same
 *  `.db` / `.dbv` layout furniture, column widths, wrap rules and summary
 *  calculations as edit mode, all read-only, row names opening their page
 *  under the share. */
export function PublicDatabase({
  database,
  pages,
  context,
  interactive = true,
  initialViewId,
  renderAllViews = false,
}: {
  database: NotePage;
  /** Every page on the share — the rows come from it. */
  pages: NotePage[];
  context: PublicDbContext;
  /** False in static HTML exports where no client runtime hydrates controls. */
  interactive?: boolean;
  /** Initial active view id (defaults to the first view). */
  initialViewId?: string;
  /** When non-interactive, pre-render every view panel so offline JS can switch tabs. */
  renderAllViews?: boolean;
}) {
  const config = database.database;
  const views = config?.views ?? [];
  const [selectedViewId, setSelectedViewId] = useState<string>(() => (
    (initialViewId && views.some((item) => item.id === initialViewId) ? initialViewId : views[0]?.id) ?? ""
  ));
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const mobile = useFold();
  const [mobileGrid, setMobileGrid] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);

  const view = views.find((item) => item.id === selectedViewId) ?? views[0];

  useEffect(() => {
    if (!interactive || !tabsRef.current) return;
    const activeTab = tabsRef.current.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest", container: "nearest" } as ScrollIntoViewOptions);
  }, [interactive, view?.id]);

  const allPagesById = useMemo(
    () => Object.fromEntries(pages.map((page) => [page.id, page])),
    [pages],
  );
  const ownRows = useMemo(
    () => (config ? databaseRows(allPagesById, database.id) : []),
    [allPagesById, config, database.id],
  );

  if (!config || !view) return null;

  const renderViewLayout = (targetView: View): ReactNode => {
    const properties = visibleProperties(targetView, config.properties);
    const rows = viewRows(ownRows, targetView, config.properties, query, (pageId) => (allPagesById[pageId] ? allPagesById[pageId].title : undefined));
    const groups = viewGroups(rows, targetView, config.properties);
    const groupedBy = groupProperty(targetView, config.properties);
    const board = boardProperty(targetView, config.properties);
    const dates = calendarProperty(targetView, config.properties);

    if (targetView.kind === "board" && board) {
      return <PublicBoardLayout rows={rows} properties={properties} property={board} context={context} />;
    }
    if (targetView.kind === "list") {
      return (
        <PublicListLayout
          rows={rows}
          properties={properties}
          groups={groups}
          groupedBy={groupedBy}
          interactive={interactive}
          context={context}
        />
      );
    }
    if (targetView.kind === "gallery") {
      return (
        <PublicGalleryLayout
          rows={rows}
          properties={cardProperties(targetView, config.properties).filter((property) => !targetView.hidden?.includes(property.id))}
          preview={cardPreview(targetView, config.properties)}
          context={context}
        />
      );
    }
    if (targetView.kind === "calendar" && dates) {
      return (
        <CalendarGrid
          rows={rows}
          property={dates}
          interactive={interactive}
          renderItem={(row) => (
            <a key={row.id} className="db-cal__item" data-page-id={row.id} href={context.pageHref(row.id)}>
              {context.pageTitle(row) || "Untitled"}
            </a>
          )}
        />
      );
    }
    if (interactive && mobile && !targetView.minimal && !mobileGrid) {
      return <PublicListLayout rows={rows} properties={properties} groups={groups} groupedBy={groupedBy} interactive={interactive} context={context} feed />;
    }
    return (
      <PublicTableLayout
        database={database}
        view={targetView}
        properties={properties}
        rows={rows}
        groups={groups}
        groupedBy={groupedBy}
        interactive={interactive}
        context={context}
      />
    );
  };

  const showTabs = views.length > 1;
  const showToolbar = showTabs || interactive;
  const staticMultiView = !interactive && renderAllViews && views.length > 1;

  const onTabKeyDown = (index: number) => (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (imeComposing(event)) return;
    const next = event.key === "ArrowRight" ? (index + 1) % views.length
      : event.key === "ArrowLeft" ? (index + views.length - 1) % views.length
      : event.key === "Home" ? 0
      : event.key === "End" ? views.length - 1
      : null;
    if (next === null) return;
    event.preventDefault();
    setSelectedViewId(views[next].id);
    tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div className="db public-reader__db">
      <div className="dbv dbv--page dbv--readonly">
        {showToolbar ? (
          <div className="db__toolbar">
            {showTabs ? (
              <div className="db__tabs">
                <div className="db__views" role="tablist" aria-label="Views" ref={tabsRef}>
                  {views.map((item, index) => {
                    const active = item.id === view.id;
                    return (
                      <button
                        type="button"
                        role="tab"
                        key={item.id}
                        aria-selected={active}
                        tabIndex={active ? 0 : -1}
                        data-offline-db-tab={staticMultiView ? item.id : undefined}
                        className={`view-tab ${active ? "is-active" : ""}`}
                        onClick={() => setSelectedViewId(item.id)}
                        onKeyDown={onTabKeyDown(index)}
                      >
                        <ViewIcon kind={item.kind} />
                        <span className="view-tab__name">{item.name || viewKindLabel(item.kind)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : <div className="db__tabs" />}
            {interactive ? (
              <div className="db__tools">
                <input
                  ref={searchRef}
                  className={`db__search ${searchOpen ? "is-open" : ""}`}
                  value={query}
                  aria-label="Search this database"
                  placeholder="Search…"
                  tabIndex={searchOpen ? 0 : -1}
                  onChange={(event) => setQuery(event.target.value)}
                  onBlur={() => { if (!query) setSearchOpen(false); }}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape" || imeComposing(event)) return;
                    setQuery("");
                    setSearchOpen(false);
                  }}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Search this database"
                  title="Search"
                  onClick={() => {
                    setSearchOpen((open) => !open);
                    window.setTimeout(() => searchRef.current?.focus(), 60);
                  }}
                >
                  <Search size={16} />
                </button>
                {mobile && view.kind === "table" && !view.minimal ? (
                  <button
                    type="button"
                    className={`db__tool ${mobileGrid ? "is-on" : ""}`}
                    aria-label={mobileGrid ? "切换为条目流" : "切换为表格视图"}
                    aria-pressed={mobileGrid}
                    title={mobileGrid ? "切换为条目流" : "切换为表格视图"}
                    onClick={() => setMobileGrid((current) => !current)}
                  >
                    {mobileGrid ? <List size={15} /> : <Table2 size={15} />}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {staticMultiView ? (
          views.map((item) => (
            <div
              key={item.id}
              className="db__view-panel"
              data-offline-db-panel={item.id}
              hidden={item.id !== view.id}
            >
              {renderViewLayout(item)}
            </div>
          ))
        ) : (
          renderViewLayout(view)
        )}
      </div>
    </div>
  );
}
