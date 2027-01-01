import { pagePatchMutations } from "../../workspace/page-mutations";
import type { PagePatch } from "../../workspace/workspace-context";
import { pageName } from "../../core/block-tree";
import { createId } from "../../core/ids";
import { isoDate } from "../../core/inline-content";
import type { DatabaseConfig, DatabaseProperty, DatabaseView as View, NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import type { WorkspaceMutation } from "../../platform/workspace-document";
import {
  addSelectOption,
  addStatusOption,
  calendarProperty,
  filterConditions,
  isMetaType,
  moveProperty,
  moveRowOrder,
  moveStatusOption,
  recolorSelectOption,
  recolorStatusOption,
  relationMirrorProperty,
  removeProperty,
  removeSelectOption,
  removeStatusOption,
  renameSelectOption,
  renameStatusOption,
  rowValues,
  setDefaultStatus,
  toMultiValue,
  type RowWrite,
} from "./database-model";
import type { RelationEditing } from "./PropertyMenu";
import { relationPeerMutations } from "./relation";
import type { SelectEditing, StatusEditing } from "./StatusOptions";

export type DatabaseMenuState =
  | { kind: "filter" | "sort" | "group" | "columns" | "property" | "add-view" | "views"; anchor: AnchorRect }
  /* The database a new relation column links to, picked before it is made. */
  | { kind: "relation-target"; anchor: AnchorRect; index: number }
  | { kind: "view"; anchor: AnchorRect; viewId: string }
  /* A row's menu, opened where it was right-clicked in any view. */
  | { kind: "row"; anchor: AnchorRect; rowId: string }
  /* A column's menu: a property's id, or TITLE_COLUMN. With no anchor yet it
     is for a column just made, opened under its head once the head is drawn. */
  | { kind: "column"; column: string; anchor: AnchorRect | null };

export interface DatabaseEditContext {
  databaseId: string;
  database: NotePage;
  config: DatabaseConfig;
  allRows: readonly NotePage[];
  getPages(): Record<string, NotePage>;
  author: string;
  readOnly: boolean;
  canEdit(pageId: string): boolean;
  saveConfig(next: DatabaseConfig): void;
  commitWrites(mutations: WorkspaceMutation[]): void;
  setProperty(row: NotePage, propertyId: string, value: string): void;
  newPropertyId(): string;
}

/** A panel row and a table head both report a reorder as a column landing
 *  at a neighbour's side. The index moveProperty counts — inside the
 *  dragged column's own kind, the dragged column already out — follows
 *  from the boundary among what stays, so a hidden column a head never
 *  drew is found for it here, not by the layout that saw only the view. */
export function computeReorderedProperty(
  config: DatabaseConfig,
  propertyId: string,
  boundaryId: string,
  place: "before" | "after",
): DatabaseConfig | null {
  const moving = config.properties.find((property) => property.id === propertyId);
  const boundary = config.properties.find((property) => property.id === boundaryId);
  if (!moving || !boundary) return null;
  const meta = isMetaType(moving.type);
  const rest = config.properties.filter((property) => property.id !== propertyId && isMetaType(property.type) === meta);
  const at = rest.findIndex((property) => property.id === boundaryId);
  if (at < 0) return null;
  return moveProperty(config, propertyId, at + (place === "after" ? 1 : 0));
}

/** A dragged row lands between two neighbours: its `row_order` takes the
 *  gap's midpoint — the whole database's rows bound the gap, so a row the
 *  view hides still counts. A drop into a group — a board's column, or a
 *  table's or list's group — writes the group's value to the row in the
 *  same commit, so the move and the reseeding are one undo. */
export function computeRowReorderMutations(
  pages: Record<string, NotePage>,
  allRows: readonly NotePage[],
  author: string,
  rowId: string,
  boundaryId: string | null,
  place: "before" | "after",
  seed?: { propertyId: string; value: string },
  now = Date.now(),
): WorkspaceMutation[] {
  const moved = moveRowOrder(allRows, rowId, boundaryId, place, now);
  if (!moved && !seed) return [];
  const patch: PagePatch = {};
  if (seed) {
    const targetRow = allRows.find((row) => row.id === rowId);
    if (targetRow) Object.assign(patch, rowValues(targetRow, { [seed.propertyId]: seed.value }));
  }
  if (moved) patch.row_order = moved.row_order;
  const mutations = pagePatchMutations(pages, author, rowId, patch);
  if (moved?.rewrite) {
    for (const [id, order] of Object.entries(moved.rewrite)) {
      if (id !== rowId) mutations.push(...pagePatchMutations(pages, author, id, { row_order: order }));
    }
  }
  return mutations;
}

/** A relation cell's mirror writes on the target database, filtered to where
 *  this person may write. */
export function computeRelationPeerMutations(
  pages: Record<string, NotePage>,
  databaseId: string,
  author: string,
  canEdit: (pageId: string) => boolean,
  property: DatabaseProperty,
  rowId: string,
  previous: string,
  next: string,
): WorkspaceMutation[] {
  const peer = relationPeerMutations(pages, author, property, rowId, previous, next);
  return peer && (peer.target.id === databaseId || canEdit(peer.target.id)) ? peer.mutations : [];
}

/** Two-sided mutations for updating a relation property on a row. */
export function computeRelationPropertyMutations(
  pages: Record<string, NotePage>,
  databaseId: string,
  author: string,
  canEdit: (pageId: string) => boolean,
  property: DatabaseProperty,
  row: NotePage,
  value: string,
): WorkspaceMutation[] {
  const mutations = pagePatchMutations(pages, author, row.id, rowValues(row, { [property.id]: value }));
  mutations.push(...computeRelationPeerMutations(pages, databaseId, author, canEdit, property, row.id, row.properties?.[property.id] ?? "", value));
  return mutations;
}

/** A new row's seeded values, with the same two-sided write for a
 *  relation the filter seeded it with. */
export function computeSeededRowMutations(
  pages: Record<string, NotePage>,
  databaseId: string,
  author: string,
  canEdit: (pageId: string) => boolean,
  properties: readonly DatabaseProperty[],
  created: NotePage,
  seeded: Record<string, string>,
): WorkspaceMutation[] {
  const mutations = pagePatchMutations(pages, author, created.id, rowValues(created, seeded));
  for (const [propertyId, value] of Object.entries(seeded)) {
    const property = properties.find((item) => item.id === propertyId);
    if (property?.type === "relation") {
      mutations.push(...computeRelationPeerMutations(pages, databaseId, author, canEdit, property, created.id, "", value));
    }
  }
  return mutations;
}

/** A new row is born matching the view it was made in: inside a single plain
 *  filter condition it takes the filtered value so it does not vanish the
 *  moment it exists; in a calendar it lands on today. */
export function computeSeededRowValues(
  view: View,
  properties: DatabaseProperty[],
  values: Record<string, string> = {},
  today = new Date(),
): Record<string, string> {
  const seeded: Record<string, string> = { ...values };
  const conditions = filterConditions(view);
  const seed = conditions.length === 1 ? conditions[0] : undefined;
  const seedProperty = seed ? properties.find((property) => property.id === seed.property_id) : undefined;
  if (seed && seedProperty && seed.value !== undefined && !(seed.property_id in seeded)) {
    if ((seedProperty.type === "select" || seedProperty.type === "status") && seed.op === "is") {
      seeded[seed.property_id] = seed.value;
    } else if ((seedProperty.type === "multi_select" || seedProperty.type === "relation") && seed.op === "contains") {
      seeded[seed.property_id] = toMultiValue([seed.value]);
    } else if (seedProperty.type === "checkbox" && seed.op === "is") {
      seeded[seed.property_id] = seed.value;
    }
  }
  if (view.kind === "calendar") {
    const date = calendarProperty(view, properties);
    if (date && !(date.id in seeded)) seeded[date.id] = isoDate(today);
  }
  return seeded;
}

function findRelationMirror(pages: Record<string, NotePage>, property: DatabaseProperty) {
  const target = property.relation_database ? pages[property.relation_database] : undefined;
  const mirror = target?.database?.properties.find((item) => item.type === "relation" && item.relation_origin === property.id);
  return { target, mirror };
}

/** A relation's fields, written the way they pair: its limit and its
 *  mirror's name live on the column itself; the mirror the column owes its
 *  target is made, dropped or renamed in the same commit, so the two
 *  databases never disagree about the pairing. */
export function buildRelationEditing(ctx: DatabaseEditContext, property: DatabaseProperty): RelationEditing {
  const { databaseId, database, config, getPages, author, canEdit, saveConfig, commitWrites, newPropertyId } = ctx;
  const { target, mirror } = findRelationMirror(getPages(), property);
  const pairSave = (next: DatabaseConfig, edit?: (source: DatabaseConfig) => DatabaseConfig) => {
    const pages = getPages();
    const liveTarget = target ? pages[target.id] : undefined;
    if (edit && liveTarget?.database && liveTarget.id !== databaseId && canEdit(liveTarget.id)) {
      commitWrites([
        ...pagePatchMutations(pages, author, databaseId, { database: next }),
        ...pagePatchMutations(pages, author, liveTarget.id, { database: edit(liveTarget.database) }),
      ]);
    } else {
      saveConfig(next);
    }
  };
  return {
    targetName: target ? pageName(target) || "Untitled" : "?",
    mirror: Boolean(property.relation_origin),
    limit: property.relation_limit === "1" ? "1" : "unlimited",
    twoWay: Boolean(property.relation_two_way),
    backlinkName: property.relation_backlink_name ?? "",
    onLimit: (limit) => {
      const updated = { ...property };
      if (limit === "unlimited") delete updated.relation_limit;
      else updated.relation_limit = "1";
      saveConfig({ ...config, properties: config.properties.map((item) => (item.id === property.id ? updated : item)) });
    },
    onTwoWay: (twoWay) => {
      if (!target?.database) return;
      const updated = { ...property, relation_two_way: twoWay || undefined };
      let next: DatabaseConfig = { ...config, properties: config.properties.map((item) => (item.id === property.id ? updated : item)) };
      if (twoWay && !mirror) {
        const named = target.id === databaseId ? next : target.database;
        const made = relationMirrorProperty(updated, databaseId, pageName(database), newPropertyId(), named.properties.map((item) => item.name));
        if (target.id === databaseId) next = { ...next, properties: [...next.properties, made] };
        pairSave(next, (source) => ({ ...source, properties: [...source.properties, made] }));
      } else if (!twoWay && mirror) {
        if (target.id === databaseId) next = removeProperty(next, mirror.id);
        pairSave(next, (source) => removeProperty(source, mirror.id));
      } else {
        pairSave(next);
      }
    },
    onBacklinkName: (name) => {
      const updated = { ...property, relation_backlink_name: name.trim() || undefined };
      const next: DatabaseConfig = { ...config, properties: config.properties.map((item) => (item.id === property.id ? updated : item)) };
      if (!mirror || !target?.database) {
        saveConfig(next);
        return;
      }
      const mirrorName = name.trim() || pageName(database) || "Relation";
      if (target.id === databaseId) {
        saveConfig({ ...next, properties: next.properties.map((item) => (item.id === mirror.id ? { ...item, name: mirrorName } : item)) });
      } else {
        pairSave(next, (source) => ({ ...source, properties: source.properties.map((item) => (item.id === mirror.id ? { ...item, name: mirrorName } : item)) }));
      }
    },
  };
}

/** The mirror a column's deletion or type change takes with it: dropped
 *  from `next` itself on a self-relation, or as the mutations `peer` owes
 *  the other database — the caller commits both together. Skipped where
 *  the mirror lives past this person's write. */
export function dropRelationMirror(
  ctx: Pick<DatabaseEditContext, "databaseId" | "getPages" | "author" | "canEdit">,
  property: DatabaseProperty,
  next: DatabaseConfig,
): { next: DatabaseConfig; peer: WorkspaceMutation[] } {
  const pages = ctx.getPages();
  const { target, mirror } = findRelationMirror(pages, property);
  if (!mirror || !target?.database) return { next, peer: [] };
  if (target.id === ctx.databaseId) return { next: removeProperty(next, mirror.id), peer: [] };
  if (!ctx.canEdit(target.id)) return { next, peer: [] };
  return { next, peer: pagePatchMutations(pages, ctx.author, target.id, { database: removeProperty(target.database, mirror.id) }) };
}

/** A config write that may owe a second database's: both in one commit. */
export function saveConfigWithPeer(
  ctx: Pick<DatabaseEditContext, "databaseId" | "getPages" | "author" | "saveConfig" | "commitWrites">,
  next: DatabaseConfig,
  peer: WorkspaceMutation[],
): void {
  if (!peer.length) {
    ctx.saveConfig(next);
    return;
  }
  ctx.commitWrites([...pagePatchMutations(ctx.getPages(), ctx.author, ctx.databaseId, { database: next }), ...peer]);
}

function writeRows(
  allRows: readonly NotePage[],
  setProperty: (row: NotePage, propertyId: string, value: string) => void,
  propertyId: string,
  writes: RowWrite[],
): void {
  const byId = new Map(allRows.map((row) => [row.id, row]));
  for (const write of writes) {
    const row = byId.get(write.rowId);
    if (row) setProperty(row, propertyId, write.value);
  }
}

/** A status's options, edited from its column's menu. Rows hold an option's
 *  name, so a rename or a delete writes the rows holding it too — in the
 *  same step as the option, so one undo takes both back. */
export function buildStatusEditing(
  ctx: Pick<DatabaseEditContext, "config" | "allRows" | "readOnly" | "saveConfig" | "setProperty">,
  propertyId: string,
): StatusEditing {
  const { config, allRows, readOnly, saveConfig, setProperty } = ctx;
  return {
    add: (group, name) => {
      const made = readOnly ? null : addStatusOption(config, propertyId, group, name, createId("status"));
      if (made) saveConfig(made.config);
      return Boolean(made);
    },
    rename: (optionId, name) => {
      const renamed = readOnly ? null : renameStatusOption(config, propertyId, optionId, name, allRows);
      if (!renamed) return false;
      saveConfig(renamed.config);
      writeRows(allRows, setProperty, propertyId, renamed.writes);
      return true;
    },
    recolor: (optionId, color) => saveConfig(recolorStatusOption(config, propertyId, optionId, color)),
    move: (optionId, group, index) => saveConfig(moveStatusOption(config, propertyId, optionId, group, index)),
    makeDefault: (optionId) => saveConfig(setDefaultStatus(config, propertyId, optionId)),
    remove: (optionId) => {
      const removed = readOnly ? null : removeStatusOption(config, propertyId, optionId, allRows);
      if (!removed) return;
      saveConfig(removed.config);
      writeRows(allRows, setProperty, propertyId, removed.writes);
    },
  };
}

/** A select's or multi-select's options, edited the same way a status's are —
 *  by name; a rename or delete writes the rows holding it (inside a
 *  multi-select's lists too), in the same step. */
export function buildSelectEditing(
  ctx: Pick<DatabaseEditContext, "config" | "allRows" | "readOnly" | "saveConfig" | "setProperty">,
  propertyId: string,
): SelectEditing {
  const { config, allRows, readOnly, saveConfig, setProperty } = ctx;
  return {
    add: (name) => {
      const made = readOnly ? null : addSelectOption(config, propertyId, name);
      if (made) saveConfig(made.config);
      return Boolean(made);
    },
    rename: (option, name) => {
      const renamed = readOnly ? null : renameSelectOption(config, propertyId, option, name, allRows);
      if (!renamed) return false;
      saveConfig(renamed.config);
      writeRows(allRows, setProperty, propertyId, renamed.writes);
      return true;
    },
    recolor: (option, color) => saveConfig(recolorSelectOption(config, propertyId, option, color)),
    remove: (option) => {
      const removed = readOnly ? null : removeSelectOption(config, propertyId, option, allRows);
      if (!removed) return;
      saveConfig(removed.config);
      writeRows(allRows, setProperty, propertyId, removed.writes);
    },
  };
}
