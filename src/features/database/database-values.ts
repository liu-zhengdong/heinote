import { COLOR_NAMES, PROPERTY_TYPES as DECLARED_PROPERTY_TYPES } from "../../../schema";
import { normalizeStoredFile } from "../../core/files";
import type {
  DatabaseConfig,
  DatabaseProperty,
  DatabaseView,
  DatabaseViewKind,
  NotePage,
  OptionColor,
  PropertyType,
  StatusGroup,
  StatusOption,
  StoredFile,
} from "../../core/types";
import { capitalized } from "../../core/title";
import { evaluateFormula } from "./formula";

export const PROPERTY_LABELS: Record<PropertyType, string> = {
  text: "Text", number: "Number", status: "Status", person: "Person",
  select: "Select", multi_select: "Multi-select", date: "Date", image: "Image",
  checkbox: "Checkbox", url: "URL", email: "Email", phone: "Phone",
  relation: "Relation", formula: "Formula",
  created_time: "Created time", last_edited_time: "Last edited time",
  created_by: "Created by", last_edited_by: "Last edited by", id: "ID",
};

export const PROPERTY_TYPE_MENU_LABELS: Record<PropertyType, string> = {
  text: "文本", number: "数字", status: "状态", person: "人员",
  select: "单选", multi_select: "多选", date: "日期", image: "图片",
  checkbox: "复选框", url: "网址", email: "邮箱", phone: "电话",
  relation: "关联", formula: "公式",
  created_time: "创建时间", last_edited_time: "最后编辑时间",
  created_by: "创建人", last_edited_by: "最后编辑人", id: "ID",
};

export const VIEW_KIND_MENU_LABELS: Record<DatabaseViewKind, string> = {
  table: "表格",
  board: "看板",
  list: "列表",
  gallery: "画廊",
  calendar: "日历",
};

/** Every type a property can take, in the order Notion lists them (schema.ts). */
export const PROPERTY_TYPES: readonly PropertyType[] = DECLARED_PROPERTY_TYPES;

/** The id the row-name column goes by wherever a property id is expected. */
export const TITLE_COLUMN = "name";

/** The MIME a column reorder is carried under. */
export const COLUMN_DRAG = "text/x-notes-column";

/** What a property is called. A name typed away to nothing reads as its type. */
export function propertyName(property: Pick<DatabaseProperty, "name" | "type">): string {
  return property.name.trim() ? property.name : PROPERTY_LABELS[property.type];
}

/** What the row-name column is called: "Name" until someone names it. */
export function titleName(config: Pick<DatabaseConfig, "title_name">): string {
  return config.title_name?.trim() ? config.title_name : "Name";
}

/** What a layout is called: Table, Board, List, Gallery, Calendar. */
export function viewKindLabel(kind: DatabaseViewKind): string {
  return capitalized(kind);
}

export function availableName(taken: string[], base: string): string {
  const existing = new Set(taken.map((name) => name.toLowerCase()));
  if (!existing.has(base.toLowerCase())) return base;
  let suffix = 2;
  while (existing.has(`${base} ${suffix}`.toLowerCase())) suffix += 1;
  return `${base} ${suffix}`;
}

/** A new property of `type`. */
export function createDatabaseProperty(
  id: string,
  type: PropertyType,
  existing: DatabaseProperty[],
): DatabaseProperty {
  const name = availableName(existing.map((property) => property.name), PROPERTY_LABELS[type]);
  return {
    id,
    name,
    type,
    ...(type === "select" || type === "multi_select" ? { options: [] } : {}),
  };
}

/* ── Statuses & options (read) ─────────────────────────────────────────── */

export const STATUS_GROUPS: ReadonlyArray<{ group: StatusGroup; label: string; color: OptionColor }> = [
  { group: "todo", label: "To-do", color: "default" },
  { group: "progress", label: "In progress", color: "blue" },
  { group: "complete", label: "Complete", color: "green" },
];

export const OPTION_COLORS: readonly OptionColor[] = ["default", ...COLOR_NAMES];

export const DEFAULT_STATUS_OPTIONS: readonly StatusOption[] = [
  { id: "not-started", name: "Not started", color: "default", group: "todo" },
  { id: "in-progress", name: "In progress", color: "blue", group: "progress" },
  { id: "done", name: "Done", color: "green", group: "complete" },
];

export const MAX_STATUS_OPTIONS = 100;
export const OPTION_COLOR_SET: ReadonlySet<string> = new Set(OPTION_COLORS);
export const GROUP_RANK: ReadonlyMap<string, number> = new Map(STATUS_GROUPS.map((entry, index) => [entry.group, index]));

export function inGroupOrder(options: readonly StatusOption[]): StatusOption[] {
  return options.toSorted((left, right) => GROUP_RANK.get(left.group)! - GROUP_RANK.get(right.group)!);
}

export function statusOptions(property: Pick<DatabaseProperty, "status_options">): readonly StatusOption[] {
  return property.status_options?.length ? property.status_options : DEFAULT_STATUS_OPTIONS;
}

export function defaultStatus(property: Pick<DatabaseProperty, "status_options" | "default_status">): StatusOption {
  const options = statusOptions(property);
  return options.find((option) => option.id === property.default_status)
    ?? options.find((option) => option.group === "todo")
    ?? options[0];
}

export function statusNamesMatch(option: StatusOption, value: unknown): boolean {
  return typeof value === "string" && (value === option.name || value.trim() === option.name);
}

export function statusOf(property: Pick<DatabaseProperty, "status_options" | "default_status">, value: unknown): StatusOption {
  const options = statusOptions(property);
  return options.find((option) => option.name === value)
    ?? options.find((option) => statusNamesMatch(option, value))
    ?? defaultStatus(property);
}

export function statusNameTaken(property: Pick<DatabaseProperty, "status_options">, name: string, exceptId?: string): boolean {
  const wanted = name.trim().toLocaleLowerCase();
  return statusOptions(property).some((option) => option.id !== exceptId && option.name.trim().toLocaleLowerCase() === wanted);
}

export function optionNameTaken(property: Pick<DatabaseProperty, "options">, name: string, except?: string): boolean {
  const wanted = name.trim().toLocaleLowerCase();
  return (property.options ?? []).some((option) => option !== except && option.trim().toLocaleLowerCase() === wanted);
}

/** A value written onto rows: which row, and what it now holds. */
export interface RowWrite {
  rowId: string;
  value: string;
}

/* ── Column widths & wrapping ──────────────────────────────────────────── */

export const COLUMN_WIDTH = { min: 64, max: 1200, property: 180, addProperty: 180 } as const;

export function clampColumnWidth(width: number): number {
  return Math.round(Math.min(COLUMN_WIDTH.max, Math.max(COLUMN_WIDTH.min, width)));
}

export function columnWidth(view: Pick<DatabaseView, "widths">, column: string): number | undefined {
  const widths: unknown = view.widths;
  if (!widths || typeof widths !== "object" || Array.isArray(widths) || !Object.hasOwn(widths, column)) return undefined;
  const width = (widths as Record<string, unknown>)[column];
  return typeof width === "number" && Number.isFinite(width) ? clampColumnWidth(width) : undefined;
}

export function withColumnWidth(view: DatabaseView, column: string, width: number): DatabaseView {
  const widths: Record<string, number> = {};
  const stored: unknown = view.widths;
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    for (const key of Object.keys(stored)) {
      const kept = columnWidth(view, key);
      if (kept !== undefined) widths[key] = kept;
    }
  }
  widths[column] = clampColumnWidth(width);
  return { ...view, widths };
}

export function columnWraps(view: Pick<DatabaseView, "wrap">, column: string): boolean {
  const wrap: unknown = view.wrap;
  if (!wrap || typeof wrap !== "object" || Array.isArray(wrap) || !Object.hasOwn(wrap, column)) return true;
  return (wrap as Record<string, unknown>)[column] !== false;
}

export function withColumnWrap(view: DatabaseView, column: string, wraps: boolean): DatabaseView {
  const oneLine: Record<string, boolean> = {};
  const stored: unknown = view.wrap;
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    for (const key of Object.keys(stored)) {
      if (!columnWraps(view, key)) oneLine[key] = false;
    }
  }
  if (wraps) delete oneLine[column];
  else oneLine[column] = false;
  const next: DatabaseView = { ...view };
  if (Object.keys(oneLine).length) next.wrap = oneLine;
  else delete next.wrap;
  return next;
}

/* ── Pictures & gallery cards ──────────────────────────────────────────── */

export const MAX_ROW_IMAGES = 50;

export function rowImages(row: Pick<NotePage, "property_files"> | undefined, propertyId: string): StoredFile[] {
  const stored = row?.property_files?.[propertyId];
  if (!Array.isArray(stored)) return [];
  const files: StoredFile[] = [];
  for (const item of stored.slice(0, MAX_ROW_IMAGES)) {
    const file = normalizeStoredFile(item);
    if (file) files.push(file);
  }
  return files;
}

export function sortable(property: Pick<DatabaseProperty, "type">): boolean {
  return property.type !== "image";
}

export type CardPreview =
  | { kind: "image"; property: DatabaseProperty }
  | { kind: "cover" | "content" | "none" };

export function cardPreview(view: DatabaseView, properties: DatabaseProperty[]): CardPreview {
  const chosen = view.card_preview;
  if (chosen === "cover" || chosen === "content" || chosen === "none") return { kind: chosen };
  const images = properties.filter((property) => property.type === "image");
  const image = images.find((property) => property.id === chosen) ?? images[0];
  return image ? { kind: "image", property: image } : { kind: "content" };
}

export function cardProperties(view: DatabaseView, properties: DatabaseProperty[]): DatabaseProperty[] {
  const shown = view.card_properties;
  return shown ? properties.filter((property) => shown.includes(property.id)) : properties;
}

export function toggleCardProperty(view: DatabaseView, properties: DatabaseProperty[], propertyId: string): DatabaseView {
  const shown = new Set(cardProperties(view, properties).map((property) => property.id));
  if (shown.has(propertyId)) shown.delete(propertyId);
  else shown.add(propertyId);
  return { ...view, card_properties: properties.map((property) => property.id).filter((id) => shown.has(id)) };
}

/* ── Dates, multi-select, relations, meta & values ─────────────────────── */

export const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(value: string): boolean {
  if (!ISO_DAY.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

export function dateRange(value: string): { start: string; end: string } | null {
  if (ISO_DAY.test(value)) return { start: value, end: "" };
  const split = value.indexOf("/");
  if (split < 0) return null;
  const start = value.slice(0, split);
  const end = value.slice(split + 1);
  return ISO_DAY.test(start) && ISO_DAY.test(end) ? { start, end } : null;
}

export function multiValues(value: string): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.filter((name): name is string => typeof name === "string" && Boolean(name));
  } catch {
    // Not JSON: one stored name.
  }
  return [value];
}

export function toMultiValue(names: readonly string[]): string {
  return names.length ? JSON.stringify(names) : "";
}

export function relationTarget(property: Pick<DatabaseProperty, "relation_database">): string {
  return property.relation_database ?? "";
}

export function relationIds(value: string): string[] {
  return multiValues(value).filter((id) => id.trim());
}

export function relationPeer(property: DatabaseProperty, other: DatabaseConfig | undefined): DatabaseProperty | undefined {
  if (!other) return undefined;
  if (property.relation_origin) {
    const peer = other.properties.find((item) => item.id === property.relation_origin);
    return peer?.type === "relation" ? peer : undefined;
  }
  if (!property.relation_two_way) return undefined;
  return other.properties.find((item) => item.type === "relation" && item.relation_origin === property.id);
}

export function relationPeerWrites(
  property: DatabaseProperty,
  other: DatabaseConfig | undefined,
  otherRows: readonly NotePage[],
  rowId: string,
  previous: readonly string[],
  next: readonly string[],
): { peerId: string; writes: RowWrite[] } | null {
  const peer = relationPeer(property, other);
  if (!peer) return null;
  const writes: RowWrite[] = [];
  const linked = new Set(next);
  for (const id of new Set([...previous, ...next])) {
    const row = otherRows.find((item) => item.id === id);
    if (!row) continue;
    const held = relationIds(row.properties?.[peer.id] ?? "");
    const has = held.includes(rowId);
    if (linked.has(id) && !has) writes.push({ rowId: id, value: toMultiValue([...held, rowId]) });
    else if (!linked.has(id) && has) writes.push({ rowId: id, value: toMultiValue(held.filter((item) => item !== rowId)) });
  }
  return { peerId: peer.id, writes };
}

export function relationMirrorProperty(
  forward: DatabaseProperty,
  sourceDatabaseId: string,
  sourceTitle: string,
  id: string,
  taken: string[],
): DatabaseProperty {
  const name = availableName(taken, forward.relation_backlink_name?.trim() || sourceTitle.trim() || "Relation");
  return { id, name, type: "relation", relation_database: sourceDatabaseId, relation_origin: forward.id };
}

export const META_PROPERTY_FIELDS = {
  created_time: "created_at",
  last_edited_time: "updated_at",
  created_by: "created_by",
  last_edited_by: "updated_by",
  id: "id",
} as const;

export type MetaPropertyType = keyof typeof META_PROPERTY_FIELDS;

export function isMetaType(type: string): type is MetaPropertyType {
  return Object.hasOwn(META_PROPERTY_FIELDS, type);
}

export function isMetaProperty(property: Pick<DatabaseProperty, "type">): boolean {
  return isMetaType(property.type);
}

function metaValue(row: NotePage, type: MetaPropertyType): string {
  const raw: unknown = row[META_PROPERTY_FIELDS[type]];
  return typeof raw === "string" ? raw : "";
}

export function propertyOptions(property: DatabaseProperty): string[] {
  return property.type === "status" ? statusOptions(property).map((option) => option.name) : property.options ?? [];
}

export function propertyValue(row: NotePage, property: DatabaseProperty, allProperties?: readonly DatabaseProperty[]): string {
  if (isMetaType(property.type)) return metaValue(row, property.type);
  if (property.type === "formula") return evaluateFormula(row, property, allProperties ?? [property]).text;
  const raw = row.properties?.[property.id];
  const value = typeof raw === "string" ? raw : "";
  return property.type === "status" ? statusOf(property, value).name : value;
}

/* ── Choosing what a layout hangs on ───────────────────────────────────── */

export function boardGroupableProperties(properties: DatabaseProperty[]): DatabaseProperty[] {
  return properties.filter(
    (property) => property.type === "status" || (property.type === "select" && (property.options?.length ?? 0) > 0),
  );
}

export function groupableProperties(properties: DatabaseProperty[]): DatabaseProperty[] {
  return properties.filter((property) => {
    switch (property.type) {
      case "status": return true;
      case "select":
      case "multi_select": return (property.options?.length ?? 0) > 0;
      case "person":
      case "checkbox":
      case "date": return true;
      default: return false;
    }
  });
}

export function boardProperty(view: DatabaseView, properties: DatabaseProperty[]): DatabaseProperty | undefined {
  const groupable = boardGroupableProperties(properties);
  return groupable.find((property) => property.id === view.group_by) ?? groupable[0];
}

export function groupProperty(view: DatabaseView, properties: DatabaseProperty[]): DatabaseProperty | undefined {
  if (view.kind !== "table" && view.kind !== "list") return undefined;
  const property = properties.find((item) => item.id === view.group_by);
  return property && groupableProperties(properties).includes(property) ? property : undefined;
}

export function calendarProperty(view: DatabaseView, properties: DatabaseProperty[]): DatabaseProperty | undefined {
  const dates = properties.filter((property) => property.type === "date");
  return dates.find((property) => property.id === view.date_by) ?? dates[0];
}

export function rowValues(row: Pick<NotePage, "properties">, values: Record<string, string>): Pick<NotePage, "properties"> {
  return { properties: { ...row.properties, ...values } };
}

export function copiedColumn(rows: readonly NotePage[], sourceId: string, copy: DatabaseProperty): Array<{ id: string; patch: Partial<Pick<NotePage, "properties" | "property_files">> }> {
  if (isMetaProperty(copy)) return [];
  return rows.flatMap((row): Array<{ id: string; patch: Partial<Pick<NotePage, "properties" | "property_files">> }> => {
    if (copy.type === "image") {
      const files = row.property_files?.[sourceId];
      return files?.length ? [{ id: row.id, patch: { property_files: { ...row.property_files, [copy.id]: files } } }] : [];
    }
    const value = row.properties?.[sourceId];
    return value ? [{ id: row.id, patch: rowValues(row, { [copy.id]: value }) }] : [];
  });
}
