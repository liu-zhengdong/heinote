import { VIEW_KINDS } from "../../../schema";
import type {
  DatabaseConfig,
  DatabaseProperty,
  DatabaseView,
  DatabaseViewKind,
  FilterCondition,
  NotePage,
  OptionColor,
  PropertyType,
  StatusGroup,
  StatusOption,
} from "../../core/types";
import {
  availableName,
  boardGroupableProperties,
  columnWidth,
  columnWraps,
  createDatabaseProperty,
  GROUP_RANK,
  inGroupOrder,
  isMetaType,
  MAX_STATUS_OPTIONS,
  multiValues,
  OPTION_COLOR_SET,
  optionNameTaken,
  PROPERTY_LABELS,
  propertyName,
  STATUS_GROUPS,
  statusNamesMatch,
  statusNameTaken,
  statusOptions,
  TITLE_COLUMN,
  toMultiValue,
  viewKindLabel,
  withColumnWidth,
  withColumnWrap,
  type RowWrite,
} from "./database-values";
import { defaultFilterOp, FILTER_OPS, filterNeedsValue, mapViewFilters } from "./database-filters";

function withProperties(config: DatabaseConfig, properties: DatabaseProperty[]): DatabaseConfig {
  return { ...config, properties };
}

/* ── Status option mutations ───────────────────────────────────────────── */

function statusProperty(config: DatabaseConfig, propertyId: string): DatabaseProperty | undefined {
  return config.properties.find((property) => property.id === propertyId && property.type === "status");
}

function withStatus(config: DatabaseConfig, property: DatabaseProperty, patch: Partial<DatabaseProperty>): DatabaseConfig {
  return withProperties(config, config.properties.map((item) => (item.id === property.id ? { ...property, ...patch } : item)));
}

export function addStatusOption(
  config: DatabaseConfig,
  propertyId: string,
  group: StatusGroup,
  name: string,
  id: string,
): { config: DatabaseConfig; option: StatusOption } | null {
  const property = statusProperty(config, propertyId);
  const clean = name.trim();
  if (!property || !clean || statusNameTaken(property, clean)) return null;
  const options = statusOptions(property);
  if (options.length >= MAX_STATUS_OPTIONS || options.some((option) => option.id === id)) return null;
  const color = STATUS_GROUPS.find((entry) => entry.group === group)?.color ?? "default";
  const option: StatusOption = { id, name: clean, color, group };
  return { config: withStatus(config, property, { status_options: inGroupOrder([...options, option]) }), option };
}

export function renameStatusOption(
  config: DatabaseConfig,
  propertyId: string,
  optionId: string,
  name: string,
  rows: readonly NotePage[],
): { config: DatabaseConfig; writes: RowWrite[] } | null {
  const property = statusProperty(config, propertyId);
  const options = property ? statusOptions(property) : [];
  const option = options.find((item) => item.id === optionId);
  const clean = name.trim();
  if (!property || !option || !clean || statusNameTaken(property, clean, optionId)) return null;
  if (clean === option.name) return { config, writes: [] };
  const next = withStatus(config, property, {
    status_options: options.map((item) => (item.id === optionId ? { ...item, name: clean } : item)),
  });
  return {
    config: {
      ...next,
      views: next.views.map((view) => mapViewFilters(view, (condition) =>
        condition.property_id === propertyId && condition.value === option.name
          ? { ...condition, value: clean }
          : condition)),
    },
    writes: rows.filter((row) => statusNamesMatch(option, row.properties?.[propertyId])).map((row) => ({ rowId: row.id, value: clean })),
  };
}

export function recolorStatusOption(config: DatabaseConfig, propertyId: string, optionId: string, color: OptionColor): DatabaseConfig {
  const property = statusProperty(config, propertyId);
  if (!property || !OPTION_COLOR_SET.has(color)) return config;
  return withStatus(config, property, {
    status_options: statusOptions(property).map((option) => (option.id === optionId ? { ...option, color } : option)),
  });
}

export function moveStatusOption(
  config: DatabaseConfig,
  propertyId: string,
  optionId: string,
  group: StatusGroup,
  index: number,
): DatabaseConfig {
  const property = statusProperty(config, propertyId);
  const options = property ? statusOptions(property) : [];
  const moving = options.find((option) => option.id === optionId);
  if (!property || !moving || !GROUP_RANK.has(group)) return config;
  const rest = options.filter((option) => option.id !== optionId);
  const inGroup = rest.filter((option) => option.group === group);
  const at = Math.max(0, Math.min(Math.trunc(index) || 0, inGroup.length));
  const before = inGroup[at];
  const position = before ? rest.indexOf(before) : (inGroup.length ? rest.indexOf(inGroup[inGroup.length - 1]) + 1 : rest.length);
  const next = [...rest];
  next.splice(position, 0, { ...moving, group });
  return withStatus(config, property, { status_options: inGroupOrder(next) });
}

export function setDefaultStatus(config: DatabaseConfig, propertyId: string, optionId: string): DatabaseConfig {
  const property = statusProperty(config, propertyId);
  if (!property || !statusOptions(property).some((option) => option.id === optionId)) return config;
  return withStatus(config, property, { status_options: [...statusOptions(property)], default_status: optionId });
}

export function removeStatusOption(
  config: DatabaseConfig,
  propertyId: string,
  optionId: string,
  rows: readonly NotePage[],
): { config: DatabaseConfig; writes: RowWrite[] } | null {
  const property = statusProperty(config, propertyId);
  const options = property ? statusOptions(property) : [];
  const option = options.find((item) => item.id === optionId);
  if (!property || !option || options.length <= 1) return null;
  const kept: DatabaseProperty = { ...property, status_options: options.filter((item) => item.id !== optionId) };
  if (kept.default_status === optionId) delete kept.default_status;
  const next = withProperties(config, config.properties.map((item) => (item.id === propertyId ? kept : item)));
  return {
    config: {
      ...next,
      views: next.views.map((view) => mapViewFilters(view, (condition) =>
        condition.property_id === propertyId && condition.value === option.name ? null : condition)),
    },
    writes: rows.filter((row) => statusNamesMatch(option, row.properties?.[propertyId])).map((row) => ({ rowId: row.id, value: "" })),
  };
}

/* ── Select & multi-select option mutations ────────────────────────────── */

function optionsProperty(config: DatabaseConfig, propertyId: string): DatabaseProperty | undefined {
  return config.properties.find((property) => property.id === propertyId
    && (property.type === "select" || property.type === "multi_select"));
}

export function addSelectOption(
  config: DatabaseConfig,
  propertyId: string,
  name: string,
): { config: DatabaseConfig; option: string } | null {
  const property = optionsProperty(config, propertyId);
  const clean = name.trim();
  if (!property || !clean || optionNameTaken(property, clean)) return null;
  return {
    config: withProperties(config, config.properties.map((item) => (item.id === propertyId ? { ...item, options: [...(item.options ?? []), clean] } : item))),
    option: clean,
  };
}

export function recolorSelectOption(config: DatabaseConfig, propertyId: string, option: string, color: OptionColor): DatabaseConfig {
  const property = optionsProperty(config, propertyId);
  if (!property || !OPTION_COLOR_SET.has(color)) return config;
  const colors = { ...property.option_colors };
  if (color === "default") delete colors[option];
  else colors[option] = color;
  return withProperties(config, config.properties.map((item) => (item.id === propertyId ? { ...item, option_colors: colors } : item)));
}

function renamedRows(rows: readonly NotePage[], propertyId: string, multi: boolean, from: string, to: string | null): RowWrite[] {
  const writes: RowWrite[] = [];
  for (const row of rows) {
    const value = row.properties?.[propertyId];
    if (typeof value !== "string" || !value) continue;
    if (!multi) {
      if (value === from) writes.push({ rowId: row.id, value: to ?? "" });
      continue;
    }
    const held = multiValues(value);
    if (!held.includes(from)) continue;
    writes.push({ rowId: row.id, value: toMultiValue(held.map((name) => (name === from ? to : name)).filter((name): name is string => Boolean(name))) });
  }
  return writes;
}

export function renameSelectOption(
  config: DatabaseConfig,
  propertyId: string,
  from: string,
  name: string,
  rows: readonly NotePage[],
): { config: DatabaseConfig; writes: RowWrite[] } | null {
  const property = optionsProperty(config, propertyId);
  const clean = name.trim();
  if (!property || !(property.options ?? []).includes(from) || !clean || optionNameTaken(property, clean, from)) return null;
  if (clean === from) return { config, writes: [] };
  const colors = { ...property.option_colors };
  if (Object.hasOwn(colors, from)) {
    colors[clean] = colors[from];
    delete colors[from];
  }
  const renamed: DatabaseProperty = {
    ...property,
    options: (property.options ?? []).map((option) => (option === from ? clean : option)),
    option_colors: colors,
  };
  const next = withProperties(config, config.properties.map((item) => (item.id === propertyId ? renamed : item)));
  return {
    config: {
      ...next,
      views: next.views.map((view) => mapViewFilters(view, (condition) =>
        condition.property_id === propertyId && condition.value === from
          ? { ...condition, value: clean }
          : condition)),
    },
    writes: renamedRows(rows, propertyId, property.type === "multi_select", from, clean),
  };
}

export function removeSelectOption(
  config: DatabaseConfig,
  propertyId: string,
  name: string,
  rows: readonly NotePage[],
): { config: DatabaseConfig; writes: RowWrite[] } | null {
  const property = optionsProperty(config, propertyId);
  if (!property || !(property.options ?? []).includes(name)) return null;
  const colors = { ...property.option_colors };
  delete colors[name];
  const next = withProperties(config, config.properties.map((item) => (item.id === propertyId ? { ...item, options: (item.options ?? []).filter((option) => option !== name), option_colors: colors } : item)));
  return {
    config: {
      ...next,
      views: next.views.map((view) => mapViewFilters(view, (condition) =>
        condition.property_id === propertyId && condition.value === name ? null : condition)),
    },
    writes: renamedRows(rows, propertyId, property.type === "multi_select", name, null),
  };
}

/* ── Property structure mutations ──────────────────────────────────────── */

export function setPropertyIcon(config: DatabaseConfig, column: string, icon: string | null): DatabaseConfig {
  if (column === TITLE_COLUMN) {
    const next = { ...config };
    if (icon) next.title_icon = icon;
    else delete next.title_icon;
    return next;
  }
  return withProperties(config, config.properties.map((property) => {
    if (property.id !== column) return property;
    const next = { ...property };
    if (icon) next.icon = icon;
    else delete next.icon;
    return next;
  }));
}

export function insertProperty(
  config: DatabaseConfig,
  id: string,
  type: PropertyType,
  index: number,
): { config: DatabaseConfig; property: DatabaseProperty } {
  const property = createDatabaseProperty(id, type, config.properties);
  const properties = [...config.properties];
  properties.splice(Math.max(0, Math.min(index, properties.length)), 0, property);
  return { config: withProperties(config, properties), property };
}

export function renameProperty(config: DatabaseConfig, propertyId: string, name: string): DatabaseConfig {
  if (propertyId === TITLE_COLUMN) return { ...config, title_name: name };
  return withProperties(config, config.properties.map((property) => (property.id === propertyId ? { ...property, name } : property)));
}

function isTypeDefault(name: string, type: PropertyType): boolean {
  const label = PROPERTY_LABELS[type];
  return name === label || new RegExp(`^${label} \\d+$`).test(name);
}

export function changePropertyType(
  config: DatabaseConfig,
  propertyId: string,
  type: PropertyType,
  rows: readonly NotePage[],
): DatabaseConfig {
  const current = config.properties.find((property) => property.id === propertyId);
  if (!current || current.type === type) return config;
  const others = config.properties.filter((property) => property.id !== propertyId);
  const name = isTypeDefault(current.name, current.type)
    ? availableName(others.map((property) => property.name), PROPERTY_LABELS[type])
    : current.name;
  const next: DatabaseProperty = { id: current.id, name, type };
  if (current.icon !== undefined) next.icon = current.icon;
  if (current.status_options !== undefined) next.status_options = current.status_options;
  if (current.default_status !== undefined) next.default_status = current.default_status;
  const held = rows.flatMap((row) => {
    const value = row.properties?.[propertyId];
    if (typeof value !== "string" || !value.trim()) return [];
    const names = current.type === "multi_select" ? multiValues(value) : [value];
    return names.map((item) => item.trim()).filter(Boolean);
  });
  if (type === "select" || type === "multi_select") {
    const options = [...(current.type === "status" ? statusOptions(current).map((option) => option.name) : current.options ?? [])];
    for (const value of held) {
      if (!options.includes(value)) options.push(value);
    }
    next.options = options;
    if (current.option_colors !== undefined) next.option_colors = current.option_colors;
  }
  if (type === "status") {
    const options = [...statusOptions(current)];
    const ids = new Set(options.map((option) => option.id));
    for (const value of [...(current.type === "select" || current.type === "multi_select" ? current.options ?? [] : []), ...held]) {
      if (options.length >= MAX_STATUS_OPTIONS) break;
      if (typeof value !== "string" || !value.trim() || options.some((option) => option.name === value)) continue;
      let id = `status-${options.length}`;
      for (let suffix = 2; ids.has(id); suffix += 1) id = `status-${options.length}-${suffix}`;
      ids.add(id);
      options.push({ id, name: value, color: "default", group: "todo" });
    }
    if (options.length !== statusOptions(current).length) next.status_options = inGroupOrder(options);
  }
  return {
    ...config,
    properties: config.properties.map((property) => (property.id === propertyId ? next : property)),
    views: config.views.map((view) => {
      const mapped = mapViewFilters(view, (condition) => {
        if (condition.property_id !== propertyId) return condition;
        const ops = FILTER_OPS[type];
        if (!ops.length) return null;
        const op = condition.op && ops.includes(condition.op) ? condition.op : defaultFilterOp(type);
        const kept: FilterCondition = { property_id: propertyId, op };
        if (filterNeedsValue(op)) kept.value = condition.value ?? "";
        return kept;
      });
      if (mapped.filter && type !== "select" && type !== "status") {
        const moved: DatabaseView = { ...mapped };
        delete moved.filter;
        return moved;
      }
      return mapped;
    }),
  };
}

export function duplicateProperty(
  config: DatabaseConfig,
  propertyId: string,
  newId: string,
): { config: DatabaseConfig; property: DatabaseProperty } | null {
  const index = config.properties.findIndex((property) => property.id === propertyId);
  if (index < 0) return null;
  const source = config.properties[index];
  const property: DatabaseProperty = {
    ...structuredClone(source),
    id: newId,
    name: availableName(config.properties.map((item) => item.name), propertyName(source)),
  };
  const properties = [...config.properties];
  properties.splice(index + 1, 0, property);
  return {
    config: {
      ...withProperties(config, properties),
      views: config.views.map((view) => {
        const width = columnWidth(view, propertyId);
        const sized = width === undefined ? view : withColumnWidth(view, newId, width);
        return columnWraps(view, propertyId) ? sized : withColumnWrap(sized, newId, false);
      }),
    },
    property,
  };
}

export function moveProperty(config: DatabaseConfig, propertyId: string, index: number): DatabaseConfig {
  const moving = config.properties.find((property) => property.id === propertyId);
  if (!moving) return config;
  const meta = isMetaType(moving.type);
  const rest = config.properties.filter((property) => property.id !== propertyId);
  const segment = rest.filter((property) => isMetaType(property.type) === meta);
  const at = Math.max(0, Math.min(Math.trunc(index) || 0, segment.length));
  const before = segment[at];
  const position = before ? rest.indexOf(before) : (segment.length ? rest.indexOf(segment[segment.length - 1]) + 1 : rest.length);
  const next = [...rest];
  next.splice(position, 0, moving);
  const own = next.filter((property) => !isMetaType(property.type));
  const system = next.filter((property) => isMetaType(property.type));
  return withProperties(config, [...own, ...system]);
}

export function removeProperty(config: DatabaseConfig, propertyId: string): DatabaseConfig {
  return {
    ...config,
    properties: config.properties.filter((property) => property.id !== propertyId),
    views: config.views.map((view) => {
      const next: DatabaseView = mapViewFilters(view, (condition) =>
        condition.property_id === propertyId ? null : condition);
      if (Array.isArray(next.sorts) && next.sorts.some((sort) => sort?.property_id === propertyId)) {
        next.sorts = next.sorts.filter((sort) => sort?.property_id !== propertyId);
      }
      if (next.group_by === propertyId) delete next.group_by;
      if (next.date_by === propertyId) delete next.date_by;
      if (next.card_preview === propertyId) delete next.card_preview;
      if (next.card_properties) next.card_properties = next.card_properties.filter((id) => id !== propertyId);
      if (next.hidden) {
        next.hidden = next.hidden.filter((id) => id !== propertyId);
        if (!next.hidden.length) delete next.hidden;
      }
      if (next.calcs && Object.hasOwn(next.calcs, propertyId)) {
        const calcs = { ...next.calcs };
        delete calcs[propertyId];
        if (Object.keys(calcs).length) next.calcs = calcs;
        else delete next.calcs;
      }
      if (columnWidth(next, propertyId) !== undefined) {
        const widths = { ...next.widths };
        delete widths[propertyId];
        next.widths = widths;
      }
      return columnWraps(next, propertyId) ? next : withColumnWrap(next, propertyId, true);
    }),
  };
}

/* ── Views ─────────────────────────────────────────────────────────────── */

export function activeView(config: DatabaseConfig, preferredId?: string): DatabaseView {
  return config.views.find((view) => view.id === preferredId)
    ?? config.views[0]
    ?? { id: "table", name: "Table", kind: "table" };
}

export function createView(
  id: string,
  kind: DatabaseViewKind,
  config: DatabaseConfig,
  propertyId: () => string,
): { config: DatabaseConfig; view: DatabaseView } {
  let properties = config.properties;
  const view: DatabaseView = {
    id,
    name: availableName(config.views.map((item) => item.name), viewKindLabel(kind)),
    kind,
  };
  if (kind === "board") {
    let group = boardGroupableProperties(properties)[0];
    if (!group) {
      group = createDatabaseProperty(propertyId(), "status", properties);
      properties = [...properties, group];
    }
    view.group_by = group.id;
  }
  if (kind === "calendar") {
    let date = properties.find((property) => property.type === "date");
    if (!date) {
      date = createDatabaseProperty(propertyId(), "date", properties);
      properties = [...properties, date];
    }
    view.date_by = date.id;
  }
  return { config: { ...config, properties, views: [...config.views, view] }, view };
}

export function withView(config: DatabaseConfig, view: DatabaseView): DatabaseConfig {
  return { ...config, views: config.views.map((item) => (item.id === view.id ? view : item)) };
}

export function changeViewKind(
  view: DatabaseView,
  kind: DatabaseViewKind,
  config: DatabaseConfig,
  propertyId: () => string,
): { config: DatabaseConfig; view: DatabaseView } {
  const fresh = createView(view.id, kind, { ...config, views: config.views.filter((item) => item.id !== view.id) }, propertyId);
  const renamed = !VIEW_KINDS.map(viewKindLabel).some((label) => view.name === label || view.name.startsWith(`${label} `));
  const changed: DatabaseView = {
    ...view,
    kind,
    name: renamed ? view.name : fresh.view.name,
    group_by: fresh.view.group_by ?? view.group_by,
    date_by: fresh.view.date_by ?? view.date_by,
  };
  return { config: withView({ ...config, properties: fresh.config.properties }, changed), view: changed };
}

export function removeView(config: DatabaseConfig, viewId: string): DatabaseConfig | null {
  if (config.views.length <= 1) return null;
  return { ...config, views: config.views.filter((view) => view.id !== viewId) };
}

export function duplicateView(
  config: DatabaseConfig,
  viewId: string,
  newId: string,
): { config: DatabaseConfig; view: DatabaseView } | null {
  const index = config.views.findIndex((view) => view.id === viewId);
  if (index < 0) return null;
  const source = config.views[index];
  const view: DatabaseView = {
    ...structuredClone(source),
    id: newId,
    name: availableName(config.views.map((item) => item.name), source.name),
  };
  const views = [...config.views];
  views.splice(index + 1, 0, view);
  return { config: { ...config, views }, view };
}

export function newDatabaseConfig(
  kind: DatabaseViewKind,
  viewId: string,
  propertyId: () => string,
): DatabaseConfig {
  return createView(viewId, kind, { properties: [], views: [] }, propertyId).config;
}
