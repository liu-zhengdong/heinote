import {
  ArrowUpRight,
  Copy,
  CornerDownRight,
  Eye,
  FileText,
  Layers,
  List,
  Minimize2,
  Plus,
  Table,
  Trash2,
} from "lucide-react";
import { VIEW_KINDS } from "../../../schema";
import { useUi } from "../../workspace/ui-context";
import { useWorkspace } from "../../workspace/workspace-context";
import { ImeInput } from "../../components/ImeInput";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { createId, createPageId } from "../../core/ids";
import { imeComposing } from "../../core/keyboard";
import { canConvertDatabaseToDocument } from "../../core/page-tree";
import type { DatabaseConfig, DatabaseProperty, DatabaseView as View, DatabaseViewKind } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import { ordersBetween } from "../editor/editor-commands";
import { databaseConvertible, databaseToBlocks } from "./convert";
import type { DatabaseMenuState } from "./database-editing";
import {
  boardGroupableProperties,
  boardProperty,
  calendarProperty,
  duplicateView,
  propertyName,
  removeView,
  VIEW_KIND_MENU_LABELS,
  viewKindLabel,
} from "./database-model";
import { PropertyIcon } from "./properties";
import { ViewIcon } from "./view-icons";
import { GallerySettings } from "./views/GalleryLayout";

export interface ViewSettingsMenuProps {
  databaseId: string;
  variant: "page" | "inline";
  config: DatabaseConfig;
  activeView: View;
  menuView: View;
  anchor: AnchorRect;
  properties: DatabaseProperty[];
  groupable: DatabaseProperty[];
  groupedBy: DatabaseProperty | undefined;
  hiddenColumns: number;
  subItemsActive: boolean;
  readOnly: boolean;
  mobile: boolean;
  onSaveConfig(next: DatabaseConfig): void;
  onSaveView(next: View): void;
  onOpenView(viewId: string): void;
  onChangeLayout(target: View, kind: DatabaseViewKind): void;
  onToggleSubItems(): void;
  onOpenConvertDoc(): void;
  onSwitchMenu(next: DatabaseMenuState | null): void;
}

/** View and database settings menu: rename view, switch layout (and board/
 *  calendar/gallery options), toggle minimal table & sub-items, convert the
 *  database into blocks or a document page, and duplicate/add/delete views. */
export function ViewSettingsMenu({
  databaseId,
  variant,
  config,
  activeView,
  menuView,
  anchor,
  properties,
  groupable,
  groupedBy,
  hiddenColumns,
  subItemsActive,
  readOnly,
  mobile,
  onSaveConfig,
  onSaveView,
  onOpenView,
  onChangeLayout,
  onToggleSubItems,
  onOpenConvertDoc,
  onSwitchMenu,
}: ViewSettingsMenuProps) {
  const { document, spaces, selectPage, commitWrites, platform } = useWorkspace();
  const { toast } = useUi();

  const convertible = document ? databaseConvertible(document.state.pages, databaseId) : null;
  const docCheck = document ? canConvertDatabaseToDocument(document.state.pages, spaces, databaseId) : null;
  const hasTurnSection = Boolean(document && convertible && docCheck && !(convertible.table && convertible.list && (readOnly || !docCheck.ok)));
  const hasDisplayOrConvert = menuView.kind === "table" || variant === "inline" || hasTurnSection;

  const turn = (as: "table" | "list") => {
    onSwitchMenu(null);
    if (!platform || !document) return;
    const done = databaseToBlocks(document.state.pages, databaseId, as, activeView, {
      page: () => createPageId(document.state.pages),
      block: () => createId("block"),
      property: () => createId("property"),
      view: () => createId("view"),
      column: () => createId("col"),
      row: () => createId("row"),
    }, { now: new Date().toISOString(), author: platform.bootstrap.user.displayName }, ordersBetween);
    if ("refusal" in done) toast(done.refusal, "error");
    else commitWrites(done.mutations);
  };

  return (
    <div className="view-menu">
      {/* One view has no tab to name: the database's name is its name. */}
      {config.views.length > 1 ? (
        <ImeInput
          key={menuView.id}
          className="view-menu__name"
          value={menuView.name}
          aria-label="View name"
          data-history-field={`view:${menuView.id}`}
          data-page-id={databaseId}
          placeholder={viewKindLabel(menuView.kind)}
          onValueChange={(next) => onSaveView({ ...menuView, name: next })}
          onKeyDown={(event) => { if (event.key === "Enter" && !imeComposing(event)) onSwitchMenu(null); }}
        />
      ) : null}
      <MenuList label="视图设置" autoFocus={config.views.length <= 1}>
        {mobile && !readOnly && ((groupable.length && (menuView.kind === "table" || menuView.kind === "list")) || (properties.length && (menuView.kind === "table" || menuView.kind === "list" || menuView.kind === "gallery"))) ? (
          <>
            {groupable.length && (menuView.kind === "table" || menuView.kind === "list") ? (
              <MenuItem icon={<Layers size={16} />} label="分组" hint={groupedBy ? propertyName(groupedBy) : undefined} onSelect={() => onSwitchMenu({ kind: "group", anchor })} />
            ) : null}
            {properties.length && (menuView.kind === "table" || menuView.kind === "list" || menuView.kind === "gallery") ? (
              <MenuItem icon={<Eye size={16} />} label="列与属性" hint={hiddenColumns ? `${hiddenColumns} 隐藏` : undefined} onSelect={() => onSwitchMenu({ kind: "columns", anchor })} />
            ) : null}
            <MenuDivider />
          </>
        ) : null}
        <div className="menu__section-title">布局</div>
        {VIEW_KINDS.map((kind) => (
          <MenuItem
            key={kind}
            icon={<ViewIcon kind={kind} size={16} />}
            label={VIEW_KIND_MENU_LABELS[kind]}
            selected={menuView.kind === kind}
            onSelect={() => onChangeLayout(menuView, kind)}
          />
        ))}
        {menuView.kind === "board" && boardGroupableProperties(properties).length > 1 ? (
          <>
            <div className="menu__section-title">分组依据</div>
            {boardGroupableProperties(properties).map((property) => (
              <MenuItem
                key={property.id}
                icon={<PropertyIcon property={property} />}
                label={propertyName(property)}
                selected={boardProperty(menuView, properties)?.id === property.id}
                onSelect={() => onSaveView({ ...menuView, group_by: property.id })}
              />
            ))}
          </>
        ) : null}
        {menuView.kind === "calendar" && properties.filter((property) => property.type === "date").length > 1 ? (
          <>
            <div className="menu__section-title">日期依据</div>
            {properties.filter((property) => property.type === "date").map((property) => (
              <MenuItem
                key={property.id}
                icon={<PropertyIcon property={property} />}
                label={propertyName(property)}
                selected={calendarProperty(menuView, properties)?.id === property.id}
                onSelect={() => onSaveView({ ...menuView, date_by: property.id })}
              />
            ))}
          </>
        ) : null}
        {menuView.kind === "gallery" ? (
          <GallerySettings
            view={menuView}
            properties={properties}
            onChange={onSaveView}
          />
        ) : null}
        {hasDisplayOrConvert ? (
          <>
            <MenuDivider />
            {menuView.kind === "table" ? (
              <>
                <MenuItem
                  icon={<Minimize2 size={16} />}
                  label="精简表格"
                  selected={Boolean(menuView.minimal)}
                  onSelect={() => onSaveView({ ...menuView, minimal: !menuView.minimal })}
                />
                <MenuItem
                  icon={<CornerDownRight size={16} />}
                  label="子项目"
                  selected={subItemsActive}
                  onSelect={onToggleSubItems}
                />
              </>
            ) : null}
            {variant === "inline" ? (
              <MenuItem icon={<ArrowUpRight size={16} />} label="以整页打开" onSelect={() => { onSwitchMenu(null); selectPage(databaseId); }} />
            ) : null}
            {hasTurnSection && convertible && docCheck ? (
              <>
                <div className="menu__section-title">转换为</div>
                {convertible.table ? null : <MenuItem icon={<Table size={16} />} label="普通表格" onSelect={() => turn("table")} />}
                {convertible.list ? null : <MenuItem icon={<List size={16} />} label="列表" onSelect={() => turn("list")} />}
                {!readOnly && docCheck.ok ? (
                  <MenuItem
                    icon={<FileText size={16} />}
                    label="普通页面"
                    onSelect={() => {
                      onSwitchMenu(null);
                      onOpenConvertDoc();
                    }}
                  />
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
        <MenuDivider />
        <MenuItem
          icon={<Copy size={16} />}
          label="复制视图"
          onSelect={() => {
            const copied = duplicateView(config, menuView.id, createId("view"));
            if (!copied) return;
            onSaveConfig(copied.config);
            onOpenView(copied.view.id);
            onSwitchMenu(null);
          }}
        />
        {config.views.length <= 1 ? (
          <MenuItem
            icon={<Plus size={16} />}
            label="新建视图"
            onSelect={() => onSwitchMenu({ kind: "add-view", anchor })}
          />
        ) : null}
        {config.views.length > 1 ? (
          <>
            <MenuDivider />
            <MenuItem
              icon={<Trash2 size={16} />}
              label="删除视图"
              tone="danger"
              onSelect={() => {
                const next = removeView(config, menuView.id);
                if (!next) return;
                onSaveConfig(next);
                onSwitchMenu(null);
              }}
            />
          </>
        ) : null}
      </MenuList>
    </div>
  );
}
