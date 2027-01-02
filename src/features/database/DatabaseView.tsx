import "./database.css";
import { Table2 } from "lucide-react";
import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace, type PagePatch } from "../../workspace/workspace-context";
import { sameItems, usePage, useWorkspaceState } from "../../workspace/workspace-store";
import { isBareRow, isPurging, spaceOfPage } from "../../core/page-tree";
import { titleFields } from "../../core/title";
import type { DatabaseConfig, DatabaseView as View, InlineContent, NotePage } from "../../core/types";
import { pointRect, rectOf } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";
import { useHomedCovers } from "../editor/CoverImage";
import { useHomedIcons } from "../editor/PageIcon";
import { RemoteCarets } from "../editor/RemoteCarets";
import {
  computeRelationPropertyMutations,
  computeReorderedProperty,
  computeRowReorderMutations,
  computeSeededRowMutations,
  computeSeededRowValues,
  type DatabaseMenuState,
} from "./database-editing";
import {
  activeView,
  boardProperty,
  calendarProperty,
  cardPreview,
  cardProperties,
  databaseRows,
  filterable as columnFilterable,
  filterCount,
  groupableProperties,
  groupProperty,
  propertyName,
  rowValues,
  sortable,
  TITLE_COLUMN,
  titleName,
  toMultiValue,
  viewGroups,
  viewRows,
  viewSorts,
  visibleProperties,
  withCalc,
  withColumnWidth,
  withView,
} from "./database-model";
import { DatabaseMenus } from "./DatabaseMenus";
import { DatabaseToolbar } from "./DatabaseToolbar";
import { useHomedImages } from "./ImageProperty";
import { useInlineDatabaseLayout } from "./inline-wide";
import { PropertyIcon, TitleIcon } from "./properties";
import { provideIcons } from "./property-icon-store";
import * as columnIcons from "./property-icons";
import type { SortColumn } from "./SortPanel";
import { resolveSubItems } from "./sub-items";
import { BoardLayout } from "./views/BoardLayout";
import { CalendarLayout } from "./views/CalendarLayout";
import { GalleryLayout } from "./views/GalleryLayout";
import { ListLayout } from "./views/ListLayout";
import { MobileFeedLayout } from "./views/MobileFeedLayout";
import type { CardEditing, LayoutProps, RenameCaret, RowRenaming } from "./views/shared";
import { TableLayout } from "./views/TableLayout";

// The marks columns can wear come with the database, drawn from its first table.
provideIcons(columnIcons);

/* The view marks live in a module of their own, so a menu that only names
   views does not pull this file into its chunk; re-exported for the places
   that found them here. */
import { ViewIcon } from "./view-icons";
export { ViewIcon };

/** Scrolls the table sideways, when it must, so a column's head is in full
 *  view beside the name column that stays put — a column put at the far end
 *  of a wide table is opened where it can be seen. The table only: never the
 *  page around it. */
function revealColumn(head: HTMLElement): void {
  const wrap = head.closest<HTMLElement>(".db__table-wrap");
  if (!wrap) return;
  const pinned = wrap.querySelector<HTMLElement>("th.db__name")?.offsetWidth ?? 0;
  const left = head.offsetLeft;
  const right = left + head.offsetWidth;
  if (left < wrap.scrollLeft + pinned) wrap.scrollLeft = Math.max(0, left - pinned);
  else if (right > wrap.scrollLeft + wrap.clientWidth) wrap.scrollLeft = right - wrap.clientWidth;
}

/** A database, drawn the same way wherever it appears: as a page of its own,
 *  or inline inside a document. Everything below the title is this component,
 *  so the two can never drift into two different databases.
 *
 *  Views are the database's (shared); which one is open is the reader's
 *  (personal, remembered per database); the search box is this instance's. */
function useRevealRenamingRow(rootRef: { current: HTMLDivElement | null }, renaming: { id: string; reveal?: boolean } | null) {
  useEffect(() => {
    if (!renaming?.reveal) return;
    const rowEl = rootRef.current?.querySelector<HTMLElement>(`[data-page-id="${CSS.escape(renaming.id)}"]`);
    rowEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [renaming, rootRef]);
}

export function DatabaseView({
  databaseId,
  variant,
  readOnly: heldReadOnly = false,
  title,
  pinnedViewId,
}: {
  databaseId: string;
  variant: "page" | "inline";
  /** Nothing changed from here, even for someone who may change it: shown
   *  "Read only here", or in an old version of the page. */
  readOnly?: boolean;
  /** An inline database's name, drawn at the start of its toolbar's row; on
   *  its own page the name is the page's. */
  title?: ReactNode;
  /** A linked view's one view, by id: drawn always, pinned on the link —
   *  no tabs to switch with, and nothing here is changed. */
  pinnedViewId?: string;
}) {
  const { document, preferences, setPreference, updatePage: writePage, createPage, selectPage, canEdit, commitWrites, platform, loadPages } = useWorkspace();
  const { peekPageId, openPeek, closePeek } = useUi();
  /* Someone who can only view a shared database reads it, switches between
     its views (which view is open is theirs), filters nothing and changes
     nothing: every write it would send would be refused. A database shown
     "Read only here" is read the same way, whoever reads it. A linked view
     is drawn read-only for everyone — the link shows the database, it does
     not offer it for editing. */
  const readOnly = heldReadOnly || Boolean(pinnedViewId) || !canEdit(databaseId);
  const updatePage = (pageId: string, patch: PagePatch) => { if (!readOnly) writePage(pageId, patch); };
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [menu, setMenu] = useState<DatabaseMenuState | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const mobile = useFold();
  const [mobileGrid, setMobileGrid] = useState(false);
  // The row whose name is being typed — a table's or a list's row, or a card.
  const [renaming, setRenaming] = useState<{ id: string; caret: RenameCaret; reveal?: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useRevealRenamingRow(rootRef, renaming);

  /* The database and its rows, each redrawn only when it changes: typing in
     a page elsewhere leaves every database as it is. */
  const database = usePage(databaseId);
  const allRows = useWorkspaceState((state) => databaseRows(state.pages, databaseId), sameItems);
  /* A database's visible rows load immediately; deeper slices pull on demand
     when opened, peeked, or exported (UC-56). */
  useEffect(() => { if (allRows.length) loadPages(allRows.slice(0, 40).map((row) => row.id)); }, [allRows, loadPages]);
  // The rows that are their values alone, which show no page mark.
  const bareIds = useWorkspaceState((state) => databaseRows(state.pages, databaseId).filter((row) => isBareRow(state.pages, row)).map((row) => row.id), sameItems);
  const bare = useMemo(() => new Set(bareIds), [bareIds]);
  // The row open in the side peek, when it is one of these.
  const peeked = useWorkspaceState((state) => {
    const row = peekPageId ? state.pages[peekPageId] : undefined;
    return row && row.parent_id === databaseId && !row.archived && !isPurging(state.pages, row.id) ? row.id : null;
  });
  const config = database?.database;
  /* A linked view pins its view on the link — which it is belongs to the
     page that carries it, never to the reader's remembered view. */
  const view = config
    ? (pinnedViewId ? config.views.find((item) => item.id === pinnedViewId) ?? null
      : activeView(config, preferences.database_views[databaseId]))
    : null;
  const properties = useMemo(() => config?.properties ?? [], [config]);
  /* Every row's pictures are where the database's readers can reach them,
     whichever view is open: shared from here or from any page above, the
     database's space changes, and the pictures follow. */
  const space = useWorkspaceState((state) => spaceOfPage(state.pages, databaseId));
  useHomedImages(allRows, properties, space);
  useHomedCovers(allRows, space);
  useHomedIcons(allRows, space);

  const rows = useMemo(() => {
    if (!config || !view) return [];
    // A relation's sort key is the first linked page's title.
    return viewRows(allRows, view, properties, deferredQuery, (pageId) => document?.state.pages[pageId]?.title);
  }, [allRows, config, deferredQuery, document, properties, view]);

  // What the view hides: the columns table, list and gallery never draw.
  const shown = useMemo(() => (view ? visibleProperties(view, properties) : properties), [view, properties]);
  /* The groups a table or list draws — one unnamed group when it groups by
     nothing, so the layouts draw plainly either way. */
  const groupedBy = view ? groupProperty(view, properties) : undefined;
  const groups = useMemo(() => (view ? viewGroups(rows, view, properties) : []), [rows, view, properties]);

  /* A column just made — added, or put in beside another — opens its menu
     with its name ready to type over, as Notion's does. Its head is drawn
     only once the write that made it has come back as state, so the menu is
     anchored here, after that render, rather than where it was asked for. */
  const pendingColumn = menu?.kind === "column" && !menu.anchor ? menu.column : null;
  useLayoutEffect(() => {
    if (!pendingColumn) return;
    const head = rootRef.current?.querySelector<HTMLElement>(`th[data-column="${CSS.escape(pendingColumn)}"]`);
    if (head) {
      revealColumn(head);
      setMenu({ kind: "column", column: pendingColumn, anchor: rectOf(head) });
    } else if (properties.some((property) => property.id === pendingColumn)) {
      // Made, but not drawn as a column here (not a table): nothing to open under.
      setMenu(null);
    }
  }, [pendingColumn, properties]);

  /* A column's menu stays only as long as its column: one someone else
     deleted, or that undo took back, closes. */
  const menuColumn = menu?.kind === "column" && menu.anchor ? menu.column : null;
  const columnGone = Boolean(menuColumn && menuColumn !== TITLE_COLUMN && !properties.some((property) => property.id === menuColumn));
  useEffect(() => {
    if (columnGone) setMenu(null);
  }, [columnGone]);

  const { wide: inlineWide, tall: inlineTall } = useInlineDatabaseLayout({
    enabled: variant === "inline",
    databaseId,
    rootRef,
    view,
    shownProperties: shown,
    minimal: view?.kind === "table" && Boolean(view.minimal),
    readOnly,
    mobile,
    mobileGrid,
    boardLaneCount: view?.kind === "board" ? (boardProperty(view, properties)?.options?.length ?? 0) : 0,
    rowCount: rows.length,
  });

  /* A linked view's view gone (deleted since the link named it) keeps its
     place as a named absence, where the view was drawn — the database's own
     "no view" stays silent, as before. */
  if (!database || !config) return null;
  if (!view) {
    return pinnedViewId ? (
      <div className="dbv dbv--inline dbv--readonly">
        <div className="dbv-missing"><Table2 size={15} />This view no longer exists</div>
      </div>
    ) : null;
  }

  const filterable = properties.filter(columnFilterable);
  const filters = filterCount(view);
  const hiddenColumns = Array.isArray(view.hidden) ? view.hidden.length : 0;
  const groupable = groupableProperties(properties);
  const titleLabel = titleName(config);
  /* The columns a view can be sorted by — the row names first, as in its
     table — and the keys it is sorted by now, first key first. */
  const sortColumns: SortColumn[] = [
    { id: TITLE_COLUMN, label: titleLabel, icon: <TitleIcon icon={config.title_icon} /> },
    ...properties.filter(sortable).map((property) => ({ id: property.id, label: propertyName(property), icon: <PropertyIcon property={property} /> })),
  ];
  const sorts = viewSorts(view, properties);
  const sortNames = sorts.map((sort) => sortColumns.find((column) => column.id === sort.property_id)?.label ?? "");
  // One key names its column, as Notion's chip does; several say how many.
  const sortLabel = sorts.length > 1 ? `${sorts.length} sorts` : sortNames[0];
  const sortTitle = sorts.length ? `Sorted by ${sortNames.join(", then ")}` : "Sort";
  /* Minimal is a table's way of being drawn; the same view turned into a
     board keeps the setting for when it is a table again. */
  const minimal = view.kind === "table" && Boolean(view.minimal);
  /* Inline in a document, a minimal table's toolbar keeps to the view's name
     until the table is approached, so at rest the page reads as words and a
     table. It stays up while anything in it is in use — a menu, a search — or
     while a filter hides rows, which nothing else on screen would say. */
  const quiet = minimal && variant === "inline" && !menu && !searchOpen && !query && !filters && !inlineWide.active && !inlineTall.active;

  const author = platform?.bootstrap.user.displayName ?? "";
  const currentPages = () => document?.state.pages ?? {};
  const saveConfig = (next: DatabaseConfig) => updatePage(databaseId, { database: next });
  const saveView = (next: View) => saveConfig(withView(config, next));
  const openView = (nextViewId: string) => setPreference("database_views", { ...preferences.database_views, [databaseId]: nextViewId });

  const reorderProperty = (propertyId: string, boundaryId: string, place: "before" | "after") => {
    const next = computeReorderedProperty(config, propertyId, boundaryId, place);
    if (next) saveConfig(next);
  };

  const reorderRow = (rowId: string, boundaryId: string | null, place: "before" | "after", seed?: { propertyId: string; value: string }) => {
    if (readOnly) return;
    const mutations = computeRowReorderMutations(currentPages(), allRows, author, rowId, boundaryId, place, seed);
    if (mutations.length) commitWrites(mutations);
  };
  /* A row may be dragged into order only while the view draws them all in
     their own order: no sort to overrule it, no filter or search to hide
     part of the sequence it would be dropped into. */
  const reorderable = !readOnly && sorts.length === 0 && filters === 0 && !deferredQuery;

  const setProperty = (row: NotePage, propertyId: string, value: string) => {
    if (readOnly) return;
    const property = properties.find((item) => item.id === propertyId);
    if (property?.type !== "relation") {
      updatePage(row.id, rowValues(row, { [propertyId]: value }));
      return;
    }
    commitWrites(computeRelationPropertyMutations(currentPages(), databaseId, author, canEdit, property, row, value));
  };

  /* A new row is born matching the view it was made in: inside a filter it
     takes the filtered value, so it does not vanish the moment it exists; in a
     calendar it lands on today; in a board column, in that column. A table
     or a list gives you the new row's name to type where it stands; a board,
     a gallery or a calendar opens it beside, in the side peek, name first. */
  const addRow = (values: Record<string, string> = {}, open: "peek" | "cell" | "card" = view.kind === "table" || view.kind === "list" ? "cell" : "peek") => {
    if (readOnly) return;
    const id = createPage(databaseId, "document", { select: false });
    if (!id) return;
    const seeded = computeSeededRowValues(view, properties, values);
    const livePages = currentPages();
    const created = livePages[id];
    if (created && Object.keys(seeded).length) {
      commitWrites(computeSeededRowMutations(livePages, databaseId, author, canEdit, properties, created, seeded));
    }
    if (open === "cell" || open === "card") setRenaming({ id, caret: "end", reveal: true });
    else openPeek(id);
  };

  const board = view.kind === "board" ? boardProperty(view, properties) : undefined;
  const dates = view.kind === "calendar" ? calendarProperty(view, properties) : undefined;
  const subItems = resolveSubItems(config, databaseId);
  const addSubItem = subItems && !readOnly ? (parentRow: NotePage) => addRow({ [subItems.parentProp.id]: toMultiValue([parentRow.id]) }, "cell") : undefined;

  // A row opens beside, in the side peek; asked for whole (⌘/Ctrl), it is
  // the page, as the peek's own "Open as full page" makes it.
  const openRow = (id: string, full?: boolean) => {
    if (!full) {
      openPeek(id);
      return;
    }
    selectPage(id);
    closePeek();
  };
  const layoutProps: LayoutProps = { rows, properties, bare, peekId: peeked, onOpen: openRow, onAdd: addRow, readOnly, reorderable, onReorderRow: reorderRow };

  /* A row's own menu, from a right-click on it in any view: Open — the row
     as the page it is — and Delete. */
  const rowMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    // Words being typed keep the browser's own menu: copy, paste, spelling.
    if (readOnly || target.closest("input, textarea, [contenteditable='true']")) return;
    const rowId = target.closest<HTMLElement>("[data-page-id]")?.dataset.pageId;
    if (!rowId || !allRows.some((row) => row.id === rowId)) return;
    event.preventDefault();
    setRenaming(null);
    setMenu({ kind: "row", rowId, anchor: pointRect(event.clientX, event.clientY) });
  };
  const rename = (row: NotePage, name: InlineContent) => updatePage(row.id, titleFields(name));
  const cardEditing: CardEditing = {
    renamingId: renaming?.id ?? null,
    onStartRename: (id) => setRenaming({ id, caret: "all" }),
    onStopRename: () => setRenaming(null),
    onRename: rename,
    onAddInline: (values) => addRow(values, "card"),
  };
  const rowRenaming: RowRenaming = {
    renamingId: renaming?.id ?? null,
    renameCaret: renaming?.caret ?? "end",
    onStartRename: (id, caret = "all") => {
      if (!readOnly) setRenaming({ id, caret });
    },
    onStopRename: () => setRenaming(null),
    onRename: rename,
  };

  let layout;
  if (view.kind === "board" && board) {
    layout = (
      <BoardLayout
        {...layoutProps}
        {...cardEditing}
        property={board}
      />
    );
  } else if (view.kind === "list") {
    layout = (
      <ListLayout
        {...layoutProps}
        {...rowRenaming}
        properties={shown}
        groups={groups}
        groupedBy={groupedBy}
        onAddInline={(values) => addRow(values ?? {}, "cell")}
        titleLabel={titleLabel}
      />
    );
  } else if (view.kind === "gallery") {
    layout = (
      <GalleryLayout
        {...layoutProps}
        {...cardEditing}
        properties={cardProperties(view, properties).filter((property) => !view.hidden?.includes(property.id))}
        preview={cardPreview(view, properties)}
      />
    );
  } else if (view.kind === "calendar" && dates) {
    layout = <CalendarLayout {...layoutProps} property={dates} />;
  } else if (mobile && !minimal && !mobileGrid) {
    layout = (
      <MobileFeedLayout
        rows={rows}
        properties={shown}
        peekId={peeked}
        onOpen={openRow}
        onAddInline={(values) => addRow(values ?? {}, "peek")}
        readOnly={readOnly}
        groups={groups}
        groupedBy={groupedBy}
        subItemsParentId={subItems?.parentProp.id}
      />
    );
  } else {
    layout = (
      <TableLayout
        {...layoutProps}
        {...rowRenaming}
        properties={shown}
        groups={groups}
        groupedBy={groupedBy}
        onAddInline={(values) => addRow(values ?? {}, mobile ? "peek" : "cell")}
        onSetProperty={setProperty}
        onAddProperty={(anchor) => setMenu({ kind: "property", anchor })}
        onCalc={(column, kind) => saveView(withCalc(view, column, kind))}
        minimal={minimal}
        mobile={mobile}
        view={view}
        titleLabel={titleLabel}
        titleIcon={config.title_icon}
        menuColumn={menuColumn}
        onColumnMenu={(column, anchor) => setMenu({ kind: "column", column, anchor })}
        onResize={(column, width) => saveView(withColumnWidth(view, column, width))}
        onReorder={reorderProperty}
        onReorderRow={reorderRow}
        reorderable={reorderable}
        allProperties={properties}
        subItemsParentId={subItems?.parentProp.id}
        onAddSubItem={addSubItem}
      />
    );
  }

  return (
    <div
      ref={rootRef}
      className={`dbv dbv--${variant} ${readOnly ? "dbv--readonly" : ""} ${minimal ? "dbv--minimal" : ""} ${quiet ? "dbv--quiet" : ""} ${inlineTall.active ? "dbv--inline-tall" : ""} ${inlineTall.capped ? "dbv--inline-capped" : ""}`}
      onContextMenu={rowMenu}
    >
      {/* The others on this database: their caret in a name being typed
          (RemoteCarets). */}
      <RemoteCarets root={rootRef} />
      <DatabaseToolbar
        databaseId={databaseId}
        variant={variant}
        title={title}
        pinnedViewId={pinnedViewId}
        config={config}
        view={view}
        readOnly={readOnly}
        mobile={mobile}
        minimal={minimal}
        mobileGrid={mobileGrid}
        onToggleMobileGrid={() => setMobileGrid((current) => !current)}
        menu={menu}
        onOpenMenu={setMenu}
        onOpenView={openView}
        onOpenFullPage={() => selectPage(databaseId)}
        rootRef={rootRef}
        query={query}
        onQueryChange={setQuery}
        searchOpen={searchOpen}
        onSearchOpenChange={setSearchOpen}
        filterableCount={filterable.length}
        filters={filters}
        sorts={sorts}
        sortLabel={sortLabel}
        sortTitle={sortTitle}
        groupableCount={groupable.length}
        groupedBy={groupedBy}
        propertyCount={properties.length}
        hiddenColumns={hiddenColumns}
        inlineWide={inlineWide}
        inlineTall={inlineTall}
        onAddRow={() => addRow({}, view.kind === "table" || view.kind === "list" ? (mobile ? "peek" : "cell") : view.kind === "gallery" ? "card" : "peek")}
      />

      {layout}

      <DatabaseMenus
        databaseId={databaseId}
        variant={variant}
        database={database}
        config={config}
        view={view}
        allRows={allRows}
        rows={rows}
        properties={properties}
        filterable={filterable}
        groupable={groupable}
        groupedBy={groupedBy}
        hiddenColumns={hiddenColumns}
        titleLabel={titleLabel}
        sortColumns={sortColumns}
        sorts={sorts}
        subItemsActive={Boolean(subItems)}
        readOnly={readOnly}
        mobile={mobile}
        menu={menu}
        onMenuChange={setMenu}
        onSaveConfig={saveConfig}
        onSaveView={saveView}
        onOpenView={openView}
        onSetProperty={setProperty}
        onReorderProperty={reorderProperty}
        onOpenRow={openRow}
        onAddSubItem={addSubItem}
      />
    </div>
  );
}
