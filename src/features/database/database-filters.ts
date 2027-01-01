import { isPurging } from "../../core/page-tree";
import type {
  DatabaseProperty,
  DatabaseView,
  FilterCondition,
  NotePage,
  PropertyType,
  ViewFilter,
  ViewSort,
} from "../../core/types";
import {
  dateRange,
  groupProperty,
  isDay,
  multiValues,
  propertyOptions,
  propertyValue,
  relationIds,
  sortable,
  TITLE_COLUMN,
  toMultiValue,
} from "./database-values";

/* ── Sorts ─────────────────────────────────────────────────────────────── */

/** A view's sorts, first key first: those by the row name or by a property
 *  the database still has and can sort by. */
export function viewSorts(view: Pick<DatabaseView, "sorts">, properties: readonly DatabaseProperty[]): ViewSort[] {
  return (view.sorts ?? []).filter((sort) => sort.property_id === TITLE_COLUMN
    || properties.some((property) => property.id === sort.property_id && sortable(property)));
}

/** The view ordered by `sorts` (none: in the order rows were added). */
export function withSorts(view: DatabaseView, sorts: readonly ViewSort[]): DatabaseView {
  const next: DatabaseView = { ...view };
  if (sorts.length) next.sorts = sorts.map((sort) => ({ property_id: sort.property_id, direction: sort.direction }));
  else delete next.sorts;
  return next;
}

/** A column's own Sort ascending / descending, from its head. */
export function sortByColumn(
  view: DatabaseView,
  properties: readonly DatabaseProperty[],
  column: string,
  direction: ViewSort["direction"] | null,
): DatabaseView {
  if (direction) return withSorts(view, [{ property_id: column, direction }]);
  return withSorts(view, viewSorts(view, properties).filter((sort) => sort.property_id !== column));
}

/* ── Filters ───────────────────────────────────────────────────────────── */

const TEXT_OPS = ["contains", "not_contains", "is", "is_not", "is_empty", "is_not_empty"] as const;
const NUMBER_OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"] as const;
const DATE_OPS = ["before", "after", "on_or_before", "on_or_after", "is", "is_empty", "is_not_empty"] as const;
const CHECKBOX_OPS = ["is"] as const;
const OPTION_OPS = ["is", "is_not", "is_empty", "is_not_empty"] as const;
const MULTI_OPS = ["contains", "not_contains", "is_empty", "is_not_empty"] as const;

export const FILTER_OPS: Record<PropertyType, readonly string[]> = {
  text: TEXT_OPS, url: TEXT_OPS, email: TEXT_OPS, phone: TEXT_OPS,
  person: TEXT_OPS, created_by: TEXT_OPS, last_edited_by: TEXT_OPS, id: TEXT_OPS,
  formula: TEXT_OPS,
  number: NUMBER_OPS,
  date: DATE_OPS, created_time: DATE_OPS, last_edited_time: DATE_OPS,
  checkbox: CHECKBOX_OPS,
  select: OPTION_OPS, status: OPTION_OPS,
  multi_select: MULTI_OPS,
  relation: MULTI_OPS,
  image: [],
};

export const FILTER_OP_LABELS: Record<string, string> = {
  contains: "Contains", not_contains: "Does not contain",
  is: "Is", is_not: "Is not",
  is_empty: "Is empty", is_not_empty: "Is not empty",
  eq: "=", neq: "≠", gt: ">", gte: "≥", lt: "<", lte: "≤",
  before: "Before", after: "After", on_or_before: "On or before", on_or_after: "On or after",
};

export function filterNeedsValue(op: string): boolean {
  return op !== "is_empty" && op !== "is_not_empty";
}

export function defaultFilterOp(type: PropertyType): string {
  return FILTER_OPS[type][0];
}

export function filterable(property: Pick<DatabaseProperty, "type">): boolean {
  return FILTER_OPS[property.type].length > 0;
}

function filterItems(view: Pick<DatabaseView, "filter" | "filters">): ViewFilter[] {
  const items: unknown = view.filters;
  if (Array.isArray(items) && items.length) {
    return items.filter((item): item is ViewFilter => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const record = item as { property_id?: unknown; logic?: unknown; conditions?: unknown };
      if (typeof record.property_id === "string") return true;
      return (record.logic === "and" || record.logic === "or") && Array.isArray(record.conditions);
    });
  }
  if (view.filter && typeof view.filter.property_id === "string") {
    return [{ property_id: view.filter.property_id, op: "is", value: view.filter.value }];
  }
  return [];
}

export function filterConditions(view: Pick<DatabaseView, "filter" | "filters">): FilterCondition[] {
  return filterItems(view).flatMap((item) =>
    "conditions" in item && Array.isArray(item.conditions)
      ? item.conditions.filter((condition): condition is FilterCondition => Boolean(condition) && typeof condition.property_id === "string")
      : [item as FilterCondition]);
}

export function filterCount(view: Pick<DatabaseView, "filter" | "filters">): number {
  return filterConditions(view).length;
}

export function mapViewFilters(view: DatabaseView, map: (condition: FilterCondition) => FilterCondition | null): DatabaseView {
  const next: DatabaseView = { ...view };
  if (next.filter) {
    const mapped = map({ property_id: next.filter.property_id, op: "is", value: next.filter.value });
    if (mapped) next.filter = { property_id: mapped.property_id, value: mapped.value ?? "" };
    else delete next.filter;
  }
  if (Array.isArray(next.filters)) {
    const items = next.filters.flatMap((item): ViewFilter[] => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      if ("conditions" in item && Array.isArray(item.conditions)) {
        const conditions = item.conditions.flatMap((condition) => {
          const kept = condition && typeof condition.property_id === "string" ? map(condition) : null;
          return kept ? [kept] : [];
        });
        return conditions.length ? [{ ...item, conditions }] : [];
      }
      const kept = map(item as FilterCondition);
      return kept ? [kept] : [];
    });
    if (items.length) next.filters = items;
    else delete next.filters;
  }
  return next;
}

function dayOf(property: DatabaseProperty, value: string): string {
  if (property.type === "date") return dateRange(value)?.start ?? "";
  return value.slice(0, 10);
}

function conditionMatches(row: NotePage, condition: FilterCondition, properties: readonly DatabaseProperty[]): boolean {
  const property = properties.find((item) => item.id === condition.property_id);
  if (!property) return false;
  const op = condition.op ?? defaultFilterOp(property.type);
  if (!FILTER_OPS[property.type].includes(op)) return false;
  const cell = propertyValue(row, property, properties);
  const empty = property.type === "multi_select" ? !multiValues(cell).length
    : property.type === "relation" ? !relationIds(cell).length
    : property.type === "checkbox" ? false
    : !cell;
  if (op === "is_empty") return empty;
  if (op === "is_not_empty") return !empty;
  const operand = condition.value ?? "";
  if (!operand) return false;
  if (empty) return op === "is_not" || op === "not_contains" || op === "neq";
  switch (property.type) {
    case "number": {
      const left = Number(cell);
      const right = Number(operand);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      switch (op) {
        case "eq": return left === right;
        case "neq": return left !== right;
        case "gt": return left > right;
        case "gte": return left >= right;
        case "lt": return left < right;
        case "lte": return left <= right;
      }
      return false;
    }
    case "date":
    case "created_time":
    case "last_edited_time": {
      const left = dayOf(property, cell);
      const right = dayOf(property, operand);
      if (!isDay(left) || !isDay(right)) return false;
      switch (op) {
        case "before": return left < right;
        case "after": return left > right;
        case "on_or_before": return left <= right;
        case "on_or_after": return left >= right;
        case "is": return left === right;
      }
      return false;
    }
    case "checkbox":
      return op === "is" && (cell === "true" ? "true" : "false") === operand;
    case "select":
    case "status":
      return op === "is" ? cell === operand : cell !== operand;
    case "multi_select": {
      const held = multiValues(cell).includes(operand);
      return op === "contains" ? held : !held;
    }
    case "relation": {
      const held = relationIds(cell).includes(operand);
      return op === "contains" ? held : !held;
    }
    default: {
      const lower = cell.toLocaleLowerCase();
      const needle = operand.toLocaleLowerCase();
      switch (op) {
        case "contains": return lower.includes(needle);
        case "not_contains": return !lower.includes(needle);
        case "is": return cell === operand;
        case "is_not": return cell !== operand;
      }
      return false;
    }
  }
}

export function viewFilters(view: Pick<DatabaseView, "filter" | "filters">): ViewFilter[] {
  return filterItems(view);
}

export function filtersMatch(row: NotePage, view: Pick<DatabaseView, "filter" | "filters">, properties: readonly DatabaseProperty[]): boolean {
  return filterItems(view).every((item) =>
    "conditions" in item && Array.isArray(item.conditions)
      ? (item.logic === "or"
        ? item.conditions.some((condition) => conditionMatches(row, condition as FilterCondition, properties))
        : item.conditions.every((condition) => conditionMatches(row, condition as FilterCondition, properties)))
      : conditionMatches(row, item as FilterCondition, properties));
}

export function withFilters(view: DatabaseView, items: readonly ViewFilter[]): DatabaseView {
  const next: DatabaseView = { ...view };
  delete next.filter;
  if (items.length) next.filters = items.map((item) => "conditions" in item
    ? { logic: item.logic, conditions: item.conditions.map((condition) => ({ ...condition })) }
    : { ...item });
  else delete next.filters;
  return next;
}

/* ── Rows as a view sees them ──────────────────────────────────────────── */

const naturalTextCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Compare display text naturally: case-insensitive, with numeric runs ordered
 *  by value so `001-2` sorts before `001-10`. */
export function compareNaturalText(left: string, right: string): number {
  return naturalTextCollator.compare(left, right);
}

function compareValues(property: DatabaseProperty | undefined, left: string, right: string): number {
  if (property && (property.type === "status" || property.type === "select")) {
    const options = propertyOptions(property);
    const rank = (value: string) => {
      const index = options.indexOf(value);
      return index < 0 ? options.length : index;
    };
    return rank(left) - rank(right);
  }
  if (property?.type === "number") return Number(left) - Number(right);
  if (property?.type === "formula") {
    const a = Number(left);
    const b = Number(right);
    if (left.trim() !== "" && right.trim() !== "" && Number.isFinite(a) && Number.isFinite(b)) return a - b;
  }
  if (property?.type === "checkbox") return (left === "true" ? 1 : 0) - (right === "true" ? 1 : 0);
  if (property?.type === "multi_select") {
    left = multiValues(left)[0] ?? "";
    right = multiValues(right)[0] ?? "";
  } else if (property?.type === "date") {
    left = dateRange(left)?.start ?? left;
    right = dateRange(right)?.start ?? right;
  }
  return compareNaturalText(left, right);
}

/* ── Rows ──────────────────────────────────────────────────────────────── */

export function rowKey(page: Pick<NotePage, "row_order" | "created_at">): number {
  return page.row_order ?? (Date.parse(page.created_at) || 0);
}

const rowIndexes = new WeakMap<Record<string, NotePage>, Map<string, NotePage[]>>();

export function databaseRows(pages: Record<string, NotePage>, databaseId: string): readonly NotePage[] {
  let index = rowIndexes.get(pages);
  if (!index) {
    index = new Map();
    for (const page of Object.values(pages)) {
      if (!page?.parent_id || page.kind !== "document" || page.archived || isPurging(pages, page.id) || pages[page.parent_id]?.kind !== "database") continue;
      const rows = index.get(page.parent_id);
      if (rows) rows.push(page);
      else index.set(page.parent_id, [page]);
    }
    for (const rows of index.values()) {
      rows.sort((left, right) => rowKey(left) - rowKey(right) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    }
    rowIndexes.set(pages, index);
  }
  return index.get(databaseId) ?? [];
}

export function rowOrderAfter(rows: readonly NotePage[], rowId: string, now: number): number {
  const at = rows.findIndex((row) => row.id === rowId);
  if (at < 0) return now;
  const next = rows[at + 1];
  const key = rowKey(rows[at]);
  return next ? (key + rowKey(next)) / 2 : Math.max(now, key + 1);
}

export interface RowOrderMove {
  row_order: number;
  rewrite?: Record<string, number>;
}

const ROW_ORDER_EPSILON = 0.001;

export function moveRowOrder(
  rows: readonly NotePage[],
  rowId: string,
  boundaryId: string | null,
  place: "before" | "after",
  now: number,
): RowOrderMove | null {
  const rest = rows.filter((row) => row.id !== rowId);
  if (rest.length === rows.length || boundaryId === rowId) return null;
  const at = boundaryId === null ? -1 : rest.findIndex((row) => row.id === boundaryId);
  if (boundaryId !== null && at < 0) return null;

  const before = boundaryId === null ? rest[rest.length - 1] : place === "after" ? rest[at] : rest[at - 1];
  const after = boundaryId === null ? undefined : place === "after" ? rest[at + 1] : rest[at];
  const lo = before ? rowKey(before) : undefined;
  const hi = after ? rowKey(after) : undefined;
  if (lo !== undefined && hi !== undefined && hi <= lo) return null;

  if (lo !== undefined && hi !== undefined && hi - lo < ROW_ORDER_EPSILON) {
    const sequence = [...rest];
    sequence.splice(boundaryId === null ? rest.length : place === "after" ? at + 1 : at, 0, rows.find((row) => row.id === rowId)!);
    const rewrite: Record<string, number> = {};
    sequence.forEach((row, index) => { rewrite[row.id] = (index + 1) * 1024; });
    return { row_order: rewrite[rowId], rewrite };
  }

  const row_order = lo === undefined && hi === undefined ? now
    : lo === undefined ? Math.min(hi! - 1, hi! / 2)
    : hi === undefined ? Math.max(now, lo + 1)
    : lo + (hi - lo) / 2;
  return { row_order };
}

export function viewRows(
  rows: readonly NotePage[],
  view: DatabaseView,
  properties: DatabaseProperty[],
  query: string,
  pageTitle?: (pageId: string) => string | undefined,
): NotePage[] {
  let next = [...rows];
  const needle = query.trim().toLowerCase();
  if (needle) next = next.filter((page) => page.title.toLowerCase().includes(needle));
  if (filterCount(view)) next = next.filter((page) => filtersMatch(page, view, properties));

  const keys = viewSorts(view, properties).map((sort) => {
    const property = properties.find((item) => item.id === sort.property_id);
    return {
      property,
      read: (page: NotePage) => {
        if (!property) return page.title;
        const value = propertyValue(page, property, properties);
        if (property.type === "relation") return pageTitle?.(relationIds(value)[0] ?? "") ?? "";
        return value;
      },
      sign: sort.direction === "desc" ? -1 : 1,
    };
  });

  if (keys.length) {
    next = next.toSorted((left, right) => {
      for (const { property, read, sign } of keys) {
        const a = read(left);
        const b = read(right);
        const empties = property?.type === "checkbox" ? () => false
          : property?.type === "number" ? (value: string) => !value.trim() || Number.isNaN(Number(value))
          : (value: string) => !value;
        if (empties(a) || empties(b)) {
          if (empties(a) !== empties(b)) return empties(a) ? 1 : -1;
          if (empties(a)) continue;
        }
        const order = sign * compareValues(property, a, b);
        if (order) return order;
      }
      return 0;
    });
  }
  return next;
}

/* ── Grouping ──────────────────────────────────────────────────────────── */

export interface ViewGroup {
  key: string;
  value: string;
  seed: string | null;
  rows: NotePage[];
}

export function viewGroups(rows: readonly NotePage[], view: DatabaseView, properties: DatabaseProperty[]): ViewGroup[] {
  const property = groupProperty(view, properties);
  if (!property) return [{ key: "", value: "", seed: null, rows: [...rows] }];

  const bucket = new Map<string, NotePage[]>();
  const add = (key: string, row: NotePage) => {
    const list = bucket.get(key);
    if (list) list.push(row);
    else bucket.set(key, [row]);
  };
  for (const row of rows) {
    const value = propertyValue(row, property);
    if (property.type === "multi_select") {
      const held = multiValues(value);
      if (held.length) for (const name of held) add(name, row);
      else add("", row);
    } else if (property.type === "checkbox") {
      add(value === "true" ? "true" : "false", row);
    } else if (property.type === "date") {
      add(dateRange(value)?.start ?? "", row);
    } else {
      add(value, row);
    }
  }

  const optioned = property.type === "select" || property.type === "status" || property.type === "multi_select";
  const order: string[] = [];
  if (property.type === "checkbox") order.push("false", "true");
  else if (optioned) order.push(...propertyOptions(property));
  else if (property.type === "date") order.push(...[...bucket.keys()].filter(isDay).sort());
  else order.push(...[...bucket.keys()].filter((key) => key !== "").sort(compareNaturalText));
  for (const key of bucket.keys()) if (key !== "" && !order.includes(key)) order.push(key);
  order.push("");

  return order.flatMap((key) => {
    const held = bucket.get(key) ?? [];
    if (!held.length && (key === "" || !optioned && property.type !== "checkbox")) return [];
    return [{
      key,
      value: key,
      seed: key === "" ? null : property.type === "multi_select" ? toMultiValue([key]) : key,
      rows: held,
    }];
  });
}

/* ── Footer calculations & calendar ────────────────────────────────────── */

const COUNT_OPS = ["count", "count_unique", "count_empty", "count_not_empty"] as const;

export function visibleProperties(view: Pick<DatabaseView, "hidden">, properties: DatabaseProperty[]): DatabaseProperty[] {
  const hidden = new Set(Array.isArray(view.hidden) ? view.hidden : []);
  return properties.filter((property) => !hidden.has(property.id));
}

export function withCalc(view: DatabaseView, column: string, kind: string | null): DatabaseView {
  const calcs: Record<string, string> = { ...view.calcs };
  if (kind) calcs[column] = kind;
  else delete calcs[column];
  const next: DatabaseView = { ...view };
  if (Object.keys(calcs).length) next.calcs = calcs;
  else delete next.calcs;
  return next;
}

export const CALC_LABELS: Record<string, string> = {
  count: "计数", count_unique: "唯一值", count_empty: "空值", count_not_empty: "非空",
  sum: "求和", avg: "平均", min: "最小", max: "最大",
  checked: "已勾选", unchecked: "未勾选", percent_checked: "勾选率",
  earliest: "最早", latest: "最晚",
};

export function calcKinds(column: string, property: DatabaseProperty | undefined): readonly string[] {
  if (column === TITLE_COLUMN || !property) return ["count"];
  switch (property.type) {
    case "number": return ["count", "sum", "avg", "min", "max"];
    case "formula": return ["count", "count_empty", "count_not_empty", "count_unique", "sum", "avg", "min", "max"];
    case "checkbox": return ["count", "checked", "unchecked", "percent_checked"];
    case "select":
    case "status":
    case "multi_select": return COUNT_OPS;
    case "relation": return ["count", "count_unique"];
    case "date":
    case "created_time":
    case "last_edited_time": return ["count", "earliest", "latest"];
    case "image": return [];
    default: return COUNT_OPS;
  }
}

export function calcValue(
  rows: readonly NotePage[],
  column: string,
  property: DatabaseProperty | undefined,
  kind: string,
  allProperties?: readonly DatabaseProperty[],
): string | null {
  const cells = rows.map((row) => column === TITLE_COLUMN ? row.title : property ? propertyValue(row, property, allProperties) : "");
  const empty = (value: string) => property?.type === "multi_select" ? !multiValues(value).length
    : property?.type === "checkbox" ? false
    : !value;
  switch (kind) {
    case "count": return String(rows.length);
    case "count_unique": {
      if (property?.type === "multi_select") {
        const names = new Set<string>();
        for (const cell of cells) for (const name of multiValues(cell)) names.add(name);
        return String(names.size);
      }
      if (property?.type === "relation") {
        const ids = new Set<string>();
        for (const cell of cells) for (const id of relationIds(cell)) ids.add(id);
        return String(ids.size);
      }
      return String(new Set(cells.filter((cell) => !empty(cell))).size);
    }
    case "count_empty": return String(cells.filter(empty).length);
    case "count_not_empty": return String(cells.filter((cell) => !empty(cell)).length);
    case "checked": return String(cells.filter((cell) => cell === "true").length);
    case "unchecked": return String(cells.filter((cell) => cell !== "true").length);
    case "percent_checked": {
      if (!rows.length) return null;
      const checked = cells.filter((cell) => cell === "true").length;
      return `${Math.round((checked / rows.length) * 100)}%`;
    }
    case "sum":
    case "avg":
    case "min":
    case "max": {
      const numbers = cells.map(Number).filter(Number.isFinite);
      if (!numbers.length) return null;
      const value = kind === "sum" ? numbers.reduce((a, b) => a + b, 0)
        : kind === "avg" ? numbers.reduce((a, b) => a + b, 0) / numbers.length
        : kind === "min" ? Math.min(...numbers)
        : Math.max(...numbers);
      return String(Number(value.toFixed(2)));
    }
    case "earliest":
    case "latest": {
      let best = "";
      for (const cell of cells) {
        if (empty(cell)) continue;
        const key = property?.type === "date" ? dateRange(cell)?.start ?? "" : cell;
        if (!key) continue;
        if (!best || (kind === "earliest" ? key < best : key > best)) best = key;
      }
      return best || null;
    }
  }
  return null;
}

export function monthGrid(year: number, month: number, weekStartsOn = 0): Date[] {
  const first = new Date(year, month, 1);
  const offset = (first.getDay() - weekStartsOn + 7) % 7;
  const days = new Date(year, month + 1, 0).getDate();
  const cells = Math.ceil((offset + days) / 7) * 7;
  return Array.from({ length: cells }, (_, index) => new Date(year, month, 1 - offset + index));
}

export function localeWeekStart(locale: string): number {
  try {
    const info = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const firstDay = info.getWeekInfo?.().firstDay ?? info.weekInfo?.firstDay;
    return typeof firstDay === "number" ? firstDay % 7 : 0;
  } catch {
    return 0;
  }
}
