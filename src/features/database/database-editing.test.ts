import { describe, expect, it, vi } from "vitest";
import type { DatabaseConfig, DatabaseProperty, DatabaseView as View, NotePage } from "../../core/types";
import type { WorkspaceMutation } from "../../platform/workspace-document";
import {
  buildRelationEditing,
  buildSelectEditing,
  computeReorderedProperty,
  computeRowReorderMutations,
  computeSeededRowValues,
  dropRelationMirror,
  saveConfigWithPeer,
  type DatabaseEditContext,
} from "./database-editing";

function makeDb(id: string, title: string, properties: DatabaseProperty[]): NotePage {
  return {
    id,
    kind: "database",
    title,
    parent_id: "root",
    database: { properties, views: [{ id: "v1", name: "Table", kind: "table" }] },
  } as unknown as NotePage;
}

function makeRow(id: string, rowOrder: number, properties: Record<string, string> = {}): NotePage {
  return {
    id,
    kind: "document",
    title: id,
    parent_id: "db_1",
    row_order: rowOrder,
    properties,
  } as unknown as NotePage;
}

describe("database-editing", () => {
  it("reorders data columns across hidden columns without crossing meta boundaries", () => {
    const config: DatabaseConfig = {
      properties: [
        { id: "p1", name: "A", type: "text" },
        { id: "p2", name: "B", type: "text" },
        { id: "p3", name: "C", type: "text" },
        { id: "m1", name: "Created", type: "created_time" },
      ],
      views: [{ id: "v1", name: "Table", kind: "table", hidden: ["p2"] }],
    };

    const moved = computeReorderedProperty(config, "p1", "p3", "after");
    expect(moved?.properties.map((p) => p.id)).toEqual(["p2", "p3", "p1", "m1"]);
    expect(computeReorderedProperty(config, "p1", "m1", "before")).toBeNull();
  });

  it("seeds new rows from single-condition filters and calendar view dates without overriding explicit values", () => {
    const props: DatabaseProperty[] = [
      { id: "p_status", name: "Status", type: "status" },
      { id: "p_tags", name: "Tags", type: "multi_select" },
      { id: "p_date", name: "Due", type: "date" },
    ];
    const filtered: View = {
      id: "v1",
      name: "Filtered",
      kind: "table",
      filters: [{ property_id: "p_tags", op: "contains", value: "Urgent" }],
    };
    expect(computeSeededRowValues(filtered, props)).toEqual({ p_tags: JSON.stringify(["Urgent"]) });
    expect(computeSeededRowValues(filtered, props, { p_tags: JSON.stringify(["Other"]) })).toEqual({ p_tags: JSON.stringify(["Other"]) });

    const cal: View = { id: "v2", name: "Calendar", kind: "calendar", date_by: "p_date" };
    expect(computeSeededRowValues(cal, props, {}, new Date(2026, 4, 10))).toEqual({ p_date: "2026-05-10" });
  });

  it("computes atomic row reorder + group reseed mutations", () => {
    const r1 = makeRow("r1", 1000, { p_status: "Todo" });
    const r2 = makeRow("r2", 2000, { p_status: "Done" });
    const pages: Record<string, NotePage> = { r1, r2 };
    const mutations = computeRowReorderMutations(pages, [r1, r2], "Alice", "r1", "r2", "after", { propertyId: "p_status", value: "Done" });
    expect(mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.r1.row_order")).toBe(true);
    expect(mutations.some((m) => m.type === "set" && m.path.join(".") === "pages.r1.properties")).toBe(true);
  });

  it("pairs cross-database two-way relation mirror creation and cleanup in one commit", () => {
    const relProp: DatabaseProperty = { id: "p_rel", name: "Projects", type: "relation", relation_database: "db_2" };
    const db1 = makeDb("db_1", "Tasks", [relProp]);
    const db2 = makeDb("db_2", "Projects", []);
    const pages: Record<string, NotePage> = { db_1: db1, db_2: db2 };
    const commits: WorkspaceMutation[][] = [];
    const saveConfig = vi.fn();

    const ctx: DatabaseEditContext = {
      databaseId: "db_1",
      database: db1,
      config: db1.database!,
      allRows: [],
      getPages: () => pages,
      author: "Alice",
      readOnly: false,
      canEdit: () => true,
      saveConfig,
      commitWrites: (m) => commits.push(m),
      setProperty: vi.fn(),
      newPropertyId: () => "p_mirror",
    };

    const editing = buildRelationEditing(ctx, relProp);
    editing.onTwoWay(true);
    expect(commits).toHaveLength(1);
    expect(commits[0].some((m) => m.type === "set" && m.path.join(".") === "pages.db_1.database")).toBe(true);
    expect(commits[0].some((m) => m.type === "set" && m.path.join(".") === "pages.db_2.database")).toBe(true);

    // Simulate mirror present on db_2 and verify dropRelationMirror + saveConfigWithPeer emits peer cleanup.
    db2.database!.properties.push({ id: "p_mirror", name: "Tasks", type: "relation", relation_database: "db_1", relation_origin: "p_rel" });
    const dropped = dropRelationMirror(ctx, relProp, { ...db1.database!, properties: [] });
    expect(dropped.peer.some((m) => m.type === "set" && m.path.join(".") === "pages.db_2.database")).toBe(true);
    saveConfigWithPeer(ctx, dropped.next, dropped.peer);
    expect(commits).toHaveLength(2);
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it("updates select options and propagates option renames to matching rows", () => {
    const prop: DatabaseProperty = { id: "p_cat", name: "Category", type: "select", options: ["Old"] };
    const db1 = makeDb("db_1", "Items", [prop]);
    const row1 = makeRow("r1", 1000, { p_cat: "Old" });
    const saveConfig = vi.fn();
    const setProperty = vi.fn();
    const editing = buildSelectEditing({ config: db1.database!, allRows: [row1], readOnly: false, saveConfig, setProperty }, "p_cat");

    expect(editing.rename("Old", "New")).toBe(true);
    expect(saveConfig).toHaveBeenCalledTimes(1);
    expect(setProperty).toHaveBeenCalledWith(row1, "p_cat", "New");
  });
});
