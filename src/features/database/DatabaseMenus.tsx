import { Plus, SlidersHorizontal, Table2, X } from "lucide-react";
import { useState } from "react";
import { VIEW_KINDS } from "../../../schema";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace, type PagePatch } from "../../workspace/workspace-context";
import { sameItems, useWorkspaceState } from "../../workspace/workspace-store";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { inTrash } from "../../core/page-tree";
import type {
  DatabaseConfig,
  DatabaseProperty,
  DatabaseView as View,
  DatabaseViewKind,
  NotePage,
  PropertyType,
  ViewFilter,
  ViewSort,
} from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { ColumnsPanel } from "./ColumnsPanel";
import { ConvertDatabaseToPageModal } from "./ConvertDatabaseModal";
import {
  buildRelationEditing,
  buildSelectEditing,
  buildStatusEditing,
  dropRelationMirror,
  saveConfigWithPeer,
  type DatabaseEditContext,
  type DatabaseMenuState,
} from "./database-editing";
import {
  calcKinds,
  changePropertyType,
  changeViewKind,
  columnWraps,
  copiedColumn,
  createView,
  duplicateProperty,
  insertProperty,
  PROPERTY_LABELS,
  PROPERTY_TYPE_MENU_LABELS,
  PROPERTY_TYPES,
  propertyName,
  removeProperty,
  renameProperty,
  setPropertyIcon,
  sortByColumn,
  TITLE_COLUMN,
  VIEW_KIND_MENU_LABELS,
  viewFilters,
  viewKindLabel,
  withCalc,
  withColumnWrap,
  withFilters,
  withSorts,
} from "./database-model";
import { FilterPanel, type FilterColumn } from "./FilterPanel";
import { PropertyIcon, TypeIcon } from "./properties";
import { PropertyMenu } from "./PropertyMenu";
import { RowContextMenu } from "./RowContextMenu";
import { SortPanel, type SortColumn } from "./SortPanel";
import { disableSubItems, enableSubItems } from "./sub-items";
import { ViewIcon } from "./view-icons";
import { ViewSettingsMenu } from "./ViewSettingsMenu";

export interface DatabaseMenusProps {
  databaseId: string;
  variant: "page" | "inline";
  database: NotePage;
  config: DatabaseConfig;
  view: View;
  allRows: readonly NotePage[];
  rows: readonly NotePage[];
  properties: DatabaseProperty[];
  filterable: DatabaseProperty[];
  groupable: DatabaseProperty[];
  groupedBy: DatabaseProperty | undefined;
  hiddenColumns: number;
  titleLabel: string;
  sortColumns: SortColumn[];
  sorts: ViewSort[];
  subItemsActive: boolean;
  readOnly: boolean;
  mobile: boolean;
  menu: DatabaseMenuState | null;
  onMenuChange(next: DatabaseMenuState | null): void;
  onSaveConfig(next: DatabaseConfig): void;
  onSaveView(next: View): void;
  onOpenView(viewId: string): void;
  onSetProperty(row: NotePage, propertyId: string, value: string): void;
  onReorderProperty(propertyId: string, boundaryId: string, place: "before" | "after"): void;
  onOpenRow(rowId: string, full?: boolean): void;
  onAddSubItem?: (parentRow: NotePage) => void;
}

/** Coordinates all popovers, column/row/view menus, and conversion modals for a
 *  database view, keeping configuration workflows out of the layout shell. */
export function DatabaseMenus({
  databaseId,
  variant,
  database,
  config,
  view,
  allRows,
  rows,
  properties,
  filterable,
  groupable,
  groupedBy,
  hiddenColumns,
  titleLabel,
  sortColumns,
  sorts,
  subItemsActive,
  readOnly,
  mobile,
  menu,
  onMenuChange,
  onSaveConfig,
  onSaveView,
  onOpenView,
  onSetProperty,
  onReorderProperty,
  onOpenRow,
  onAddSubItem,
}: DatabaseMenusProps) {
  const { document, updatePage: writePage, archivePage, canEdit, commitWrites, convertDatabaseToDocument, undo, platform } = useWorkspace();
  const { peekPageId, closePeek, toast } = useUi();
  const [convertDocOpen, setConvertDocOpen] = useState(false);

  /* The databases a relation may link to: every one this person can reach —
     itself included, a self-relation being as valid as Notion's. */
  const databaseChoices = useWorkspaceState((state) => Object.values(state.pages)
    .filter((page): page is NotePage => Boolean(page) && page.kind === "database" && !page.archived && !inTrash(state.pages, page.id))
    .sort((a, b) => pageName(a).localeCompare(pageName(b))), sameItems);

  const updatePage = (pageId: string, patch: PagePatch) => { if (!readOnly) writePage(pageId, patch); };
  const newPropertyId = () => createId("property");
  const author = platform?.bootstrap.user.displayName ?? "";
  const editCtx: DatabaseEditContext = {
    databaseId,
    database,
    config,
    allRows,
    getPages: () => document?.state.pages ?? {},
    author,
    readOnly,
    canEdit,
    saveConfig: onSaveConfig,
    commitWrites,
    setProperty: onSetProperty,
    newPropertyId,
  };

  const columnMenu = menu?.kind === "column" && menu.anchor ? { column: menu.column, anchor: menu.anchor } : null;
  const menuColumn = columnMenu?.column ?? null;
  const menuProperty = menuColumn && menuColumn !== TITLE_COLUMN ? properties.find((property) => property.id === menuColumn) : undefined;
  const menuView = menu?.kind === "view" ? config.views.find((item) => item.id === menu.viewId) : undefined;
  const menuRow = menu?.kind === "row" ? allRows.find((row) => row.id === menu.rowId) : undefined;
  const filterColumns: FilterColumn[] = filterable.map((property) => ({ id: property.id, label: propertyName(property), icon: <PropertyIcon property={property} /> }));

  const addView = (kind: DatabaseViewKind) => {
    const created = createView(createId("view"), kind, config, newPropertyId);
    onSaveConfig(created.config);
    onOpenView(created.view.id);
    onMenuChange(null);
  };

  const changeLayout = (target: View, kind: DatabaseViewKind) => {
    onSaveConfig(changeViewKind(target, kind, config, newPropertyId).config);
  };

  /* A column made — at the end, from "Add property", or beside another,
     from its menu — opens its own menu next, its name selected. */
  const addColumn = (type: PropertyType, index: number, anchor?: AnchorRect) => {
    if (readOnly) return;
    // A relation is made only with the database it links to — its target is
    // fixed for the column's life, so it is picked first.
    if (type === "relation" && anchor) {
      onMenuChange({ kind: "relation-target", anchor, index });
      return;
    }
    const made = insertProperty(config, newPropertyId(), type, index);
    onSaveConfig(made.config);
    onMenuChange({ kind: "column", column: made.property.id, anchor: null });
  };

  const addRelationColumn = (targetId: string, index: number) => {
    if (readOnly) return;
    const made = insertProperty(config, newPropertyId(), "relation", index);
    made.property.relation_database = targetId;
    onSaveConfig(made.config);
    onMenuChange({ kind: "column", column: made.property.id, anchor: null });
  };

  const insertColumn = (column: string, side: "left" | "right") => {
    const at = column === TITLE_COLUMN ? 0 : properties.findIndex((property) => property.id === column);
    if (at < 0) return;
    addColumn("text", column === TITLE_COLUMN || side === "left" ? at : at + 1);
  };

  /* A copy carries its column's values, as Notion's does: they live on the
     rows, so each row that has one is written — one step to undo. */
  const duplicateColumn = (propertyId: string) => {
    if (readOnly) return;
    const copied = duplicateProperty(config, propertyId, newPropertyId());
    if (!copied) return;
    onSaveConfig(copied.config);
    for (const { id, patch } of copiedColumn(allRows, propertyId, copied.property)) updatePage(id, patch);
  };

  const saveSorts = (next: ViewSort[]) => {
    onSaveView(withSorts(view, next));
    // The last key taken away, the panel has nothing left to show.
    if (!next.length) onMenuChange(null);
  };
  const saveFilters = (items: ViewFilter[]) => onSaveView(withFilters(view, items));
  const saveHidden = (ids: string[]) => onSaveView({ ...view, hidden: ids.length ? ids : undefined });
  const saveGroupBy = (id: string | null) => onSaveView({ ...view, group_by: id ?? undefined });
  const toggleSubItems = () => onSaveConfig(subItemsActive ? disableSubItems(config) : enableSubItems(config, databaseId, newPropertyId).config);

  return (
    <>
      {columnMenu && menuColumn && (menuColumn === TITLE_COLUMN || menuProperty) ? (
        <PropertyMenu
          key={menuColumn}
          anchor={columnMenu.anchor}
          databaseId={databaseId}
          property={menuProperty ?? null}
          name={menuProperty ? menuProperty.name : config.title_name ?? titleLabel}
          placeholder={menuProperty ? PROPERTY_LABELS[menuProperty.type] : "Name"}
          icon={menuProperty ? menuProperty.icon : config.title_icon}
          sort={sorts.find((sort) => sort.property_id === menuColumn)?.direction}
          wrap={menuColumn === TITLE_COLUMN || menuProperty?.type === "text" ? columnWraps(view, menuColumn) : undefined}
          calc={view.kind === "table" && !view.minimal && calcKinds(menuColumn, menuProperty).length ? {
            kind: view.calcs?.[menuColumn] ?? "",
            kinds: calcKinds(menuColumn, menuProperty),
            onChange: (kind) => onSaveView(withCalc(view, menuColumn, kind)),
          } : undefined}
          statusEditing={menuProperty?.type === "status" ? buildStatusEditing(editCtx, menuProperty.id) : undefined}
          selectEditing={menuProperty && (menuProperty.type === "select" || menuProperty.type === "multi_select") ? buildSelectEditing(editCtx, menuProperty.id) : undefined}
          relation={menuProperty?.type === "relation" ? buildRelationEditing(editCtx, menuProperty) : undefined}
          formulaEditing={menuProperty?.type === "formula" ? {
            properties,
            sampleRow: rows[0] ?? allRows[0],
            onSave: (expression) => onSaveConfig({ ...config, properties: config.properties.map((item) => (item.id === menuProperty.id ? { ...item, formula: expression || undefined } : item)) }),
          } : undefined}
          onRename={(name) => onSaveConfig(renameProperty(config, menuColumn, name))}
          onIcon={(icon) => onSaveConfig(setPropertyIcon(config, menuColumn, icon))}
          onChangeType={(type) => {
            const changed = changePropertyType(config, menuColumn, type, allRows);
            if (menuProperty?.type === "relation" && !menuProperty.relation_origin) {
              const dropped = dropRelationMirror(editCtx, menuProperty, changed);
              saveConfigWithPeer(editCtx, dropped.next, dropped.peer);
            } else {
              onSaveConfig(changed);
            }
          }}
          onSort={(direction) => onSaveView(sortByColumn(view, properties, menuColumn, direction))}
          onWrap={(wraps) => onSaveView(withColumnWrap(view, menuColumn, wraps))}
          onInsert={(side) => insertColumn(menuColumn, side)}
          onDuplicate={() => duplicateColumn(menuColumn)}
          onDelete={() => {
            if (menuProperty?.type === "relation" && !menuProperty.relation_origin) {
              const dropped = dropRelationMirror(editCtx, menuProperty, removeProperty(config, menuColumn));
              saveConfigWithPeer(editCtx, dropped.next, dropped.peer);
            } else {
              onSaveConfig(removeProperty(config, menuColumn));
            }
          }}
          onClose={() => onMenuChange(null)}
        />
      ) : null}

      <RowContextMenu
        row={menuRow}
        anchor={menu?.kind === "row" ? menu.anchor : null}
        onOpen={onOpenRow}
        onAddSubItem={onAddSubItem}
        onTrash={(rowId) => { if (peekPageId === rowId) closePeek(); archivePage(rowId); }}
        onClose={() => onMenuChange(null)}
      />

      <Popover
        open={menu?.kind === "view" && Boolean(menuView)}
        anchor={menu?.kind === "view" ? menu.anchor : null}
        placement="bottom-start"
        label="视图设置"
        mobileSheet={{ title: "视图设置" }}
        onDismiss={() => onMenuChange(null)}
      >
        {menuView && menu?.kind === "view" ? (
          <ViewSettingsMenu
            databaseId={databaseId}
            variant={variant}
            config={config}
            activeView={view}
            menuView={menuView}
            anchor={menu.anchor}
            properties={properties}
            groupable={groupable}
            groupedBy={groupedBy}
            hiddenColumns={hiddenColumns}
            subItemsActive={subItemsActive}
            readOnly={readOnly}
            mobile={mobile}
            onSaveConfig={onSaveConfig}
            onSaveView={onSaveView}
            onOpenView={onOpenView}
            onChangeLayout={changeLayout}
            onToggleSubItems={toggleSubItems}
            onOpenConvertDoc={() => setConvertDocOpen(true)}
            onSwitchMenu={onMenuChange}
          />
        ) : <div />}
      </Popover>

      <Popover
        open={menu?.kind === "views"}
        anchor={menu?.kind === "views" ? menu.anchor : null}
        placement="bottom-start"
        label="切换视图"
        mobileSheet={{ title: "切换视图" }}
        onDismiss={() => onMenuChange(null)}
      >
        <MenuList label="切换视图" autoFocus>
          <div className="menu__section-title">视图</div>
          {config.views.map((item) => (
            <MenuItem
              key={item.id}
              icon={<ViewIcon kind={item.kind} size={16} />}
              label={item.name || viewKindLabel(item.kind)}
              selected={item.id === view.id}
              onSelect={() => { onOpenView(item.id); onMenuChange(null); }}
            />
          ))}
          <MenuDivider />
          <MenuItem
            icon={<SlidersHorizontal size={16} />}
            label="编辑当前视图"
            onSelect={() => { if (menu?.anchor) onMenuChange({ kind: "view", viewId: view.id, anchor: menu.anchor }); }}
          />
          <MenuItem
            icon={<Plus size={16} />}
            label="新建视图"
            onSelect={() => { if (menu?.anchor) onMenuChange({ kind: "add-view", anchor: menu.anchor }); }}
          />
        </MenuList>
      </Popover>

      <Popover
        open={menu?.kind === "add-view"}
        anchor={menu?.kind === "add-view" ? menu.anchor : null}
        placement="bottom-start"
        label="新建视图"
        mobileSheet={{ title: "新建视图" }}
        onDismiss={() => onMenuChange(null)}
      >
        <MenuList label="新建视图" autoFocus>
          <div className="menu__section-title">新建视图</div>
          {VIEW_KINDS.map((kind) => (
            <MenuItem
              key={kind}
              icon={<ViewIcon kind={kind} size={16} />}
              label={VIEW_KIND_MENU_LABELS[kind]}
              onSelect={() => addView(kind)}
            />
          ))}
        </MenuList>
      </Popover>

      <Popover
        open={menu?.kind === "filter"}
        anchor={menu?.kind === "filter" ? menu.anchor : null}
        placement="bottom-end"
        label="Filter"
        mobileSheet={{ title: "筛选" }}
        onDismiss={() => onMenuChange(null)}
      >
        <FilterPanel
          items={viewFilters(view)}
          columns={filterColumns}
          properties={filterable}
          onChange={saveFilters}
        />
      </Popover>

      <Popover
        open={menu?.kind === "group"}
        anchor={menu?.kind === "group" ? menu.anchor : null}
        placement="bottom-end"
        label="Group"
        mobileSheet={{ title: "分组" }}
        onDismiss={() => onMenuChange(null)}
      >
        <MenuList label="Group by" autoFocus>
          <div className="menu__section-title">Group by</div>
          {groupable.map((property) => (
            <MenuItem
              key={property.id}
              icon={<PropertyIcon property={property} size={16} />}
              label={propertyName(property)}
              selected={groupedBy?.id === property.id}
              onSelect={() => { saveGroupBy(property.id); onMenuChange(null); }}
            />
          ))}
          <MenuDivider />
          <MenuItem
            icon={<X size={16} />}
            label="No grouping"
            disabled={!groupedBy}
            onSelect={() => { saveGroupBy(null); onMenuChange(null); }}
          />
        </MenuList>
      </Popover>

      <Popover
        open={menu?.kind === "columns"}
        anchor={menu?.kind === "columns" ? menu.anchor : null}
        placement="bottom-end"
        label="Columns"
        mobileSheet={{ title: "列与属性" }}
        onDismiss={() => onMenuChange(null)}
      >
        <ColumnsPanel
          hidden={view.hidden ?? []}
          titleLabel={titleLabel}
          titleIcon={config.title_icon}
          properties={properties}
          readOnly={readOnly}
          onChange={saveHidden}
          onReorder={onReorderProperty}
        />
      </Popover>

      <Popover
        open={menu?.kind === "sort"}
        anchor={menu?.kind === "sort" ? menu.anchor : null}
        placement="bottom-end"
        label="Sort"
        mobileSheet={{ title: "排序" }}
        onDismiss={() => onMenuChange(null)}
      >
        {/* Unsorted, Sort is the list of what to sort by; sorted, it is the
            view's sorts, as Notion's panel. */}
        {sorts.length ? (
          <SortPanel sorts={sorts} columns={sortColumns} onChange={saveSorts} />
        ) : (
          <MenuList label="Sort by" autoFocus>
            <div className="menu__section-title">Sort by</div>
            {sortColumns.map((column) => (
              <MenuItem
                key={column.id}
                icon={column.icon}
                label={column.label}
                onSelect={() => onSaveView(withSorts(view, [{ property_id: column.id, direction: "asc" }]))}
              />
            ))}
          </MenuList>
        )}
      </Popover>

      <Popover
        open={menu?.kind === "property"}
        anchor={menu?.kind === "property" ? menu.anchor : null}
        placement="bottom-start"
        label="属性类型"
        mobileSheet={{ title: "添加属性" }}
        onDismiss={() => onMenuChange(null)}
      >
        <MenuList label="属性类型" autoFocus>
          <div className="menu__section-title">属性类型</div>
          {PROPERTY_TYPES.map((type) => (
            <MenuItem
              key={type}
              icon={<TypeIcon type={type} />}
              label={PROPERTY_TYPE_MENU_LABELS[type]}
              onSelect={() => addColumn(type, properties.length, menu?.kind === "property" ? menu.anchor : undefined)}
            />
          ))}
        </MenuList>
      </Popover>

      {/* A relation's target: the database its values link to, picked
          before the column exists — it never changes afterwards. */}
      <Popover
        open={menu?.kind === "relation-target"}
        anchor={menu?.kind === "relation-target" ? menu.anchor : null}
        placement="bottom-start"
        label="Link to database"
        mobileSheet={{ title: "关联数据库" }}
        onDismiss={() => onMenuChange(null)}
      >
        <MenuList label="Databases" autoFocus>
          {databaseChoices.length ? databaseChoices.map((page) => (
            <MenuItem
              key={page.id}
              icon={<Table2 size={16} />}
              label={pageName(page) || "Untitled"}
              onSelect={() => addRelationColumn(page.id, menu?.kind === "relation-target" ? menu.index : properties.length)}
            />
          )) : <div className="menu__section-title">No database to link to</div>}
        </MenuList>
      </Popover>

      <ConvertDatabaseToPageModal
        database={convertDocOpen ? database : null}
        rowCount={allRows.length}
        onCancel={() => setConvertDocOpen(false)}
        onConfirm={() => {
          setConvertDocOpen(false);
          const res = convertDatabaseToDocument(databaseId);
          if ("refusal" in res) {
            toast(res.refusal, "error");
            return;
          }
          toast(
            res.rowCount > 0 ? `已转为普通页面，保留 ${res.rowCount} 个子页面` : "已转为普通页面",
            "success",
            { action: { label: "撤销", onClick: () => { undo(); } } },
          );
        }}
      />
    </>
  );
}
