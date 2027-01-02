import {
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  ArrowUpRight,
  ChevronDown,
  Eye,
  Filter,
  FoldHorizontal,
  FoldVertical,
  Layers,
  List,
  MoreHorizontal,
  Plus,
  Search,
  Table2,
  UnfoldHorizontal,
  UnfoldVertical,
} from "lucide-react";
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { isActiveFindHost, type PageFindOpenDetail } from "../../components/PageFindBar";
import { Tooltip } from "../../components/Tooltip";
import { imeComposing } from "../../core/keyboard";
import type { DatabaseConfig, DatabaseProperty, DatabaseView as View, ViewSort } from "../../core/types";
import { rectOf } from "../../hooks/useAnchoredPosition";
import { PAGE_FIND_EVENT } from "../../core/landing";
import type { DatabaseMenuState } from "./database-editing";
import { propertyName, viewKindLabel } from "./database-model";
import type { InlineHeightController, InlineWideController } from "./inline-wide";
import { ViewIcon } from "./view-icons";

export interface DatabaseToolbarProps {
  databaseId: string;
  variant: "page" | "inline";
  title?: ReactNode;
  pinnedViewId?: string;
  config: DatabaseConfig;
  view: View;
  readOnly: boolean;
  mobile: boolean;
  minimal: boolean;
  mobileGrid: boolean;
  onToggleMobileGrid(): void;
  menu: DatabaseMenuState | null;
  onOpenMenu(next: DatabaseMenuState): void;
  onOpenView(viewId: string): void;
  onOpenFullPage(): void;
  rootRef: RefObject<HTMLDivElement | null>;
  query: string;
  onQueryChange(next: string): void;
  searchOpen: boolean;
  onSearchOpenChange(next: boolean | ((open: boolean) => boolean)): void;
  filterableCount: number;
  filters: number;
  sorts: readonly ViewSort[];
  sortLabel: string;
  sortTitle: string;
  groupableCount: number;
  groupedBy: DatabaseProperty | undefined;
  propertyCount: number;
  hiddenColumns: number;
  inlineWide?: InlineWideController;
  inlineTall?: InlineHeightController;
  onAddRow(): void;
}

function DatabaseViewTabs({
  config,
  view,
  readOnly,
  onOpenView,
  onOpenMenu,
}: {
  config: DatabaseConfig;
  view: View;
  readOnly: boolean;
  onOpenView(viewId: string): void;
  onOpenMenu(next: DatabaseMenuState): void;
}) {
  const tabsRef = useRef<HTMLDivElement | null>(null);
  const viewId = view.id;
  useEffect(() => {
    // Scroll the strip by hand rather than `scrollIntoView`, which would also
    // scroll the document to bring an inline database into view — moving the
    // page under the reader because someone else switched a view.
    const strip = tabsRef.current;
    const tab = strip?.querySelector<HTMLElement>(".view-tab.is-active");
    if (!strip || !tab) return;
    const left = tab.offsetLeft - strip.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left - 8;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth + 8;
  }, [viewId, config.views.length]);

  return (
    <>
      <button
        type="button"
        className="db__view-switch"
        aria-haspopup="menu"
        aria-label={`View: ${view.name || viewKindLabel(view.kind)}`}
        onClick={(event) => onOpenMenu({ kind: "views", anchor: rectOf(event.currentTarget) })}
      >
        <ViewIcon kind={view.kind} />
        <span className="view-tab__name">{view.name || viewKindLabel(view.kind)}</span>
        <ChevronDown size={14} />
      </button>
      <div className="db__views" role="tablist" aria-label="Views" ref={tabsRef}>
        {config.views.map((item) => {
          const active = item.id === view.id;
          return (
            <button
              type="button"
              role="tab"
              key={item.id}
              aria-selected={active}
              aria-haspopup={active ? "menu" : undefined}
              className={`view-tab ${active ? "is-active" : ""}`}
              // Notion's grammar: a tab you are not on switches to it; the
              // tab you ARE on opens its settings. Right-click does the
              // latter from anywhere.
              onClick={(event) => {
                if (!active) onOpenView(item.id);
                else if (!readOnly) onOpenMenu({ kind: "view", viewId: item.id, anchor: rectOf(event.currentTarget) });
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (!readOnly) onOpenMenu({ kind: "view", viewId: item.id, anchor: rectOf(event.currentTarget) });
              }}
            >
              <ViewIcon kind={item.kind} />
              <span className="view-tab__name">{item.name || viewKindLabel(item.kind)}</span>
            </button>
          );
        })}
        <Tooltip label="Add a view">
          <button
            type="button"
            className="view-tab view-tab--add"
            aria-label="Add a view"
            onClick={(event) => onOpenMenu({ kind: "add-view", anchor: rectOf(event.currentTarget) })}
          >
            <Plus size={15} />
          </button>
        </Tooltip>
      </div>
    </>
  );
}

/** Header toolbar for a database view: view switcher/tabs strip, Filter/Sort/
 *  Group/Columns chips, mobile feed/table toggle, inline search box (with
 *  Cmd/Ctrl+F binding on page databases), and the settings trigger. */
export function DatabaseToolbar({
  databaseId,
  variant,
  title,
  pinnedViewId,
  config,
  view,
  readOnly,
  mobile,
  minimal,
  mobileGrid,
  onToggleMobileGrid,
  menu,
  onOpenMenu,
  onOpenView,
  onOpenFullPage,
  rootRef,
  query,
  onQueryChange,
  searchOpen,
  onSearchOpenChange,
  filterableCount,
  filters,
  sorts,
  sortLabel,
  sortTitle,
  groupableCount,
  groupedBy,
  propertyCount,
  hiddenColumns,
  inlineWide,
  inlineTall,
  onAddRow,
}: DatabaseToolbarProps) {
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (variant !== "page") return;
    const focusDbSearch = () => {
      onSearchOpenChange(true);
      window.setTimeout(() => {
        searchRef.current?.focus({ preventScroll: true });
        searchRef.current?.select();
      }, 60);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || imeComposing(event)) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      if (!isActiveFindHost(rootRef.current, searchRef.current)) return;
      event.preventDefault();
      focusDbSearch();
    };
    const onOpenEvent = (event: Event) => {
      const detail = event instanceof CustomEvent ? (event.detail as PageFindOpenDetail | undefined) : undefined;
      if (!rootRef.current?.isConnected) return;
      if (detail?.pageId) {
        if (detail.pageId !== databaseId) return;
        const inPeek = Boolean(rootRef.current.closest(".side-peek.is-shown"));
        if (detail.inPeek !== undefined && detail.inPeek !== inPeek) return;
        const pane = rootRef.current.closest(".workspace-pane");
        if (pane && !pane.classList.contains("is-focused") && !inPeek) return;
      } else if (!isActiveFindHost(rootRef.current, searchRef.current)) {
        return;
      }
      focusDbSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(PAGE_FIND_EVENT, onOpenEvent);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(PAGE_FIND_EVENT, onOpenEvent);
    };
  }, [databaseId, variant, rootRef, onSearchOpenChange]);

  /* The tabs — the narrow database's one switch, or the strip — only once
     there is a second view: one view needs no tab to say which it is. */
  const tabs = config.views.length > 1 ? (
    <DatabaseViewTabs config={config} view={view} readOnly={readOnly} onOpenView={onOpenView} onOpenMenu={onOpenMenu} />
  ) : null;

  // The tools stay in sight while one of them is in use — a filter hiding
  // rows, groups or columns taken away included.
  const toolsHeld = filters > 0 || sorts.length > 0 || Boolean(groupedBy) || hiddenColumns > 0 || searchOpen || Boolean(query) || menu !== null || Boolean(inlineWide?.active) || Boolean(inlineTall?.active);

  return (
    <>
      {/* One row: an inline database's name — on its own page, whose name is
          the page's, its views — then its tools: Filter, Sort, Search, ···,
          and the primary New button. In a document the tools come when the
          pointer does, and stay while one is in use. A second view brings the
          tabs, under the name. */}
      <div className={`db__toolbar ${toolsHeld ? "is-held" : ""}`}>
        {title ? <div className="db__title">{title}</div> : pinnedViewId ? (
          // A linked view has one view, named where the tabs would stand —
          // a label, not a tab: it does not switch.
          <div className="db__tabs">
            <span className="view-tab view-tab--pinned">
              <ViewIcon kind={view.kind} />
              <span className="view-tab__name">{view.name || viewKindLabel(view.kind)}</span>
            </span>
          </div>
        ) : <div className="db__tabs">{tabs}</div>}
        <div className="db__tools">
          {filterableCount && !readOnly ? (
            <Tooltip label={filters ? `${filters} filter${filters > 1 ? "s" : ""}` : "Filter"}>
              <button
                type="button"
                className={`db__tool ${filters ? "is-on" : ""}`}
                aria-label={filters ? `Filtered by ${filters} condition${filters > 1 ? "s" : ""}` : "Filter"}
                onClick={(event) => onOpenMenu({ kind: "filter", anchor: rectOf(event.currentTarget) })}
              >
                <Filter size={15} />
                {filters ? <span className="db__tool-label">{filters}</span> : null}
              </button>
            </Tooltip>
          ) : null}
          {readOnly ? null : (
            <Tooltip label={sortTitle}>
              <button
                type="button"
                className={`db__tool ${sorts.length ? "is-on" : ""}`}
                aria-label={sortTitle}
                onClick={(event) => onOpenMenu({ kind: "sort", anchor: rectOf(event.currentTarget) })}
              >
                {/* Sorted, the arrow is the first key's direction, as on
                    Notion's sort chip. */}
                {!sorts.length ? <ArrowDownAZ size={15} /> : sorts[0].direction === "desc" ? <ArrowDown size={15} /> : <ArrowUp size={15} />}
                {sorts.length ? <span className="db__tool-label">{sortLabel}</span> : null}
              </button>
            </Tooltip>
          )}
          {readOnly || mobile || !groupableCount || (view.kind !== "table" && view.kind !== "list") ? null : (
            <Tooltip label={groupedBy ? `Grouped by ${propertyName(groupedBy)}` : "Group"}>
              <button
                type="button"
                className={`db__tool ${groupedBy ? "is-on" : ""}`}
                aria-label={groupedBy ? `Grouped by ${propertyName(groupedBy)}` : "Group"}
                onClick={(event) => onOpenMenu({ kind: "group", anchor: rectOf(event.currentTarget) })}
              >
                <Layers size={15} />
                {groupedBy ? <span className="db__tool-label">{propertyName(groupedBy)}</span> : null}
              </button>
            </Tooltip>
          )}
          {readOnly || mobile || !propertyCount || (view.kind !== "table" && view.kind !== "list" && view.kind !== "gallery") ? null : (
            <Tooltip label={hiddenColumns ? `${hiddenColumns} column${hiddenColumns > 1 ? "s" : ""} hidden` : "Columns"}>
              <button
                type="button"
                className={`db__tool ${hiddenColumns ? "is-on" : ""}`}
                aria-label={hiddenColumns ? `${hiddenColumns} columns hidden` : "Columns"}
                onClick={(event) => onOpenMenu({ kind: "columns", anchor: rectOf(event.currentTarget) })}
              >
                <Eye size={15} />
                {hiddenColumns ? <span className="db__tool-label">{hiddenColumns} hidden</span> : null}
              </button>
            </Tooltip>
          )}
          {mobile && view.kind === "table" && !minimal ? (
            <button
              type="button"
              className={`db__tool ${mobileGrid ? "is-on" : ""}`}
              aria-label={mobileGrid ? "切换为条目流" : "切换为表格视图"}
              aria-pressed={mobileGrid}
              title={mobileGrid ? "切换为条目流" : "切换为表格视图"}
              onClick={onToggleMobileGrid}
            >
              {mobileGrid ? <List size={15} /> : <Table2 size={15} />}
            </button>
          ) : null}
          {/* Search sits right after Sort (Winston, round 60). The box opens
              out of the button. */}
          <input
            ref={searchRef}
            className={`db__search ${searchOpen ? "is-open" : ""}`}
            value={query}
            aria-label="Search this database"
            placeholder="Search…"
            tabIndex={searchOpen ? 0 : -1}
            onChange={(event) => onQueryChange(event.target.value)}
            onBlur={() => { if (!query) onSearchOpenChange(false); }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || imeComposing(event)) return;
              onQueryChange("");
              onSearchOpenChange(false);
            }}
          />
          <Tooltip label="Search">
            <button
              type="button"
              className="icon-btn"
              aria-label="Search this database"
              onClick={() => {
                onSearchOpenChange((open) => !open);
                window.setTimeout(() => searchRef.current?.focus(), 60);
              }}
            >
              <Search size={16} />
            </button>
          </Tooltip>
          {variant === "inline" && inlineWide?.canToggle ? (
            <Tooltip label={inlineWide.active ? "收齐正文" : "展宽显示"}>
              <button
                type="button"
                className={`db__tool ${inlineWide.active ? "is-on" : ""}`}
                data-inline-wide-toggle=""
                aria-label={inlineWide.active ? "收齐正文" : "展宽"}
                aria-pressed={inlineWide.active}
                onClick={inlineWide.toggle}
              >
                {inlineWide.active ? <FoldHorizontal size={15} /> : <UnfoldHorizontal size={15} />}
                <span className="db__tool-label">{inlineWide.active ? "收齐正文" : "展宽"}</span>
              </button>
            </Tooltip>
          ) : null}
          {variant === "inline" && inlineTall?.canToggle ? (
            <Tooltip label={inlineTall.active ? "限高滚动" : "铺开全部高度"}>
              <button
                type="button"
                className={`db__tool ${inlineTall.active ? "is-on" : ""}`}
                data-inline-tall-toggle=""
                aria-label={inlineTall.active ? "限高" : "铺开"}
                aria-pressed={inlineTall.active}
                onClick={inlineTall.toggle}
              >
                {inlineTall.active ? <FoldVertical size={15} /> : <UnfoldVertical size={15} />}
                <span className="db__tool-label">{inlineTall.active ? "限高" : "铺开"}</span>
              </button>
            </Tooltip>
          ) : null}
          {readOnly ? (
            variant === "inline" ? (
              <Tooltip label="Open as full page">
                <button type="button" className="db__tool" aria-label="Open as full page" onClick={onOpenFullPage}>
                  <ArrowUpRight size={16} />
                </button>
              </Tooltip>
            ) : null
          ) : (
            <Tooltip label="View and database settings">
              <button
                type="button"
                className={`db__tool ${menu?.kind === "view" && menu.viewId === view.id ? "is-open" : ""}`}
                aria-label="View and database settings"
                aria-haspopup="menu"
                onClick={(event) => onOpenMenu({ kind: "view", viewId: view.id, anchor: rectOf(event.currentTarget) })}
              >
                <MoreHorizontal size={16} />
              </button>
            </Tooltip>
          )}
          {readOnly ? null : (
            <button
              type="button"
              className="db__new-btn"
              aria-label="新建"
              onClick={onAddRow}
            >
              <Plus size={14} />
              <span className="db__new-btn-label">新建</span>
            </button>
          )}
        </div>
      </div>
      {title && tabs ? <div className="db__toolbar db__toolbar--tabs"><div className="db__tabs">{tabs}</div></div> : null}
    </>
  );
}
