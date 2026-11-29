import { describe, expect, it } from "vitest";
import { createBlock, pageLine } from "../../core/block-tree";
import { inlineFromText } from "../../core/inline-content";
import type { Block, NotePage, WorkspaceState } from "../../core/types";
import { applyMutation, emptyWorkspace } from "../../core/workspace-state";
import type { WorkspaceMutation } from "../../platform/workspace-document";
import { newDatabaseConfig } from "./database-model";
import { partitionGroupIntoDatabase, planDatabaseToDocument, planDocumentToDatabase, planGroupIntoDatabase } from "./page-convert";

function applyMutations(state: WorkspaceState, mutations: readonly WorkspaceMutation[]): WorkspaceState {
  return mutations.reduce((acc, mutation) => applyMutation(acc, mutation), state);
}

const STAMP = { now: "2026-11-29T12:00:00.000Z", author: "Alice" };

function doc(id: string, options: Partial<NotePage> = {}, blocks: Block[] = []): NotePage {
  return {
    id,
    title: options.title ?? id,
    icon: "",
    kind: "document",
    parent_id: null,
    block_tree: { by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) },
    created_at: STAMP.now,
    updated_at: STAMP.now,
    created_by: STAMP.author,
    updated_by: STAMP.author,
    ...options,
  };
}

function makeIds() {
  let seq = 0;
  return {
    database: () => `database_${++seq}`,
    page: () => `page_${++seq}`,
    block: () => `block_${++seq}`,
    view: () => `view_${++seq}`,
    property: () => `prop_${++seq}`,
  };
}

function makeState(pages: NotePage[], roots: string[]): WorkspaceState {
  return {
    ...emptyWorkspace(),
    pages: Object.fromEntries(pages.map((page) => [page.id, page])),
    roots,
  };
}

describe("UC-71: page <-> database conversion planners", () => {
  it("partitions mixed batch selections, normalizes subtrees, climbs out of existing database parent, and checks space ownership", () => {
    const db = doc("db1", {
      kind: "database",
      database: newDatabaseConfig("table", "v1", () => "p1"),
    });
    const row1 = doc("row1", { parent_id: "db1" });
    const row2 = doc("row2", { parent_id: "db1" });
    const parent = doc("parent");
    const child = doc("child", { parent_id: "parent" });
    const kbHome = doc("kbHome", { share_space_id: "kb1" });
    const kbChild = doc("kbChild", { parent_id: "kbHome" });
    const ownedShare = doc("ownedShare", { share_space_id: "sh_own" });
    const ownedChild = doc("ownedChild", { parent_id: "ownedShare" });
    const foreignShare = doc("foreignShare", { share_space_id: "sh_other" });
    const foreignChild = doc("foreignChild", { parent_id: "foreignShare" });

    const pages = makeState([db, row1, row2, parent, child, kbHome, kbChild, ownedShare, ownedChild, foreignShare, foreignChild], ["db1", "parent"]).pages;
    const spaces = {
      kb1: { role: "owner", knowledgeBase: { homePageId: "kbHome", archived: false } },
      sh_own: { role: "owner" },
      sh_other: { role: "editor" },
    };

    const part = partitionGroupIntoDatabase(pages, spaces, ["db1", "kbHome", "parent", "child", "ownedChild", "foreignChild"]);
    expect(part.destParentId).toBeNull();
    expect(part.localIds).toEqual(["parent"]);
    expect(part.crossingIds).toEqual(["ownedChild"]);
    expect(part.eligible).toEqual(["parent", "ownedChild"]);
    expect(part.skipped).toEqual(["db1", "kbHome", "foreignChild"]);
    expect(part.eligibleAffected).toBe(3); // parent + child + ownedChild

    // Selecting rows inside a database climbs above the database so we don't nest databases.
    const fromRows = partitionGroupIntoDatabase(pages, spaces, ["row1", "row2"]);
    expect(fromRows.destParentId).toBeNull();
    expect(fromRows.localIds).toEqual(["row1", "row2"]);

    // Inside a knowledge base, ineligible cross-space docs are skipped instead of crossing KB boundary.
    const kbPart = partitionGroupIntoDatabase(pages, spaces, ["kbChild", "parent"]);
    expect(kbPart.destParentId).toBe("kbHome");
    expect(kbPart.localIds).toEqual(["kbChild"]);
    expect(kbPart.crossingIds).toEqual([]);
    expect(kbPart.skipped).toEqual(["parent"]);
  });

  it("plans grouping selected root documents into a new database and updates roots in place", () => {
    const p1 = doc("p1", { title: "第一篇", sidebar_order: 100 });
    const p2 = doc("p2", { title: "第二篇", sidebar_order: 200 });
    const p3 = doc("p3", { title: "保持原位", sidebar_order: 300 });
    const state = makeState([p1, p2, p3], ["p1", "p2", "p3"]);

    const plan = planGroupIntoDatabase(state.pages, {}, state.roots, ["p1", "p2"], makeIds(), STAMP, 5000);
    expect("refusal" in plan).toBe(false);
    if ("refusal" in plan) return;

    const next = applyMutations(state, plan.mutations);
    const createdDb = next.pages[plan.databaseId];
    expect(createdDb?.kind).toBe("database");
    expect(createdDb?.parent_id).toBeNull();
    expect(createdDb?.database?.views[0]?.kind).toBe("table");
    expect(next.pages.p1.parent_id).toBe(plan.databaseId);
    expect(next.pages.p2.parent_id).toBe(plan.databaseId);
    expect(next.pages.p1.row_order).toBe(5000);
    expect(next.pages.p2.row_order).toBe(5001);
    expect(next.roots).toEqual([plan.databaseId, "p3"]);
  });

  it("converts a document page with body + direct children into a database, preserving body as first row without duplicating child links", () => {
    const bodyBlock = createBlock("b_body", "text", { content: inlineFromText("这是父页面自己的正文"), order: 1000 });
    const childLinkBlock = { ...pageLine("b_link", "c1"), order: 2000 };
    const parent = doc("parent", { title: "项目总览" }, [bodyBlock, childLinkBlock]);
    const c1 = doc("c1", { title: "子任务一", parent_id: "parent", sidebar_order: 10 });
    const c2 = doc("c2", { title: "子任务二", parent_id: "parent", sidebar_order: 20 });
    const state = makeState([parent, c1, c2], ["parent"]);

    const plan = planDocumentToDatabase(state.pages, {}, "parent", makeIds(), STAMP, 8000);
    expect("refusal" in plan).toBe(false);
    if ("refusal" in plan) return;

    expect(plan.rowCount).toBe(3);
    expect(plan.preservedBodyRowId).toBeDefined();

    const next = applyMutations(state, plan.mutations);
    expect(next.pages.parent.kind).toBe("database");
    expect(next.pages.parent.database?.views.length).toBe(1);

    const bodyRow = next.pages[plan.preservedBodyRowId!];
    expect(bodyRow.parent_id).toBe("parent");
    expect(bodyRow.title).toBe("项目总览（原正文）");
    expect(bodyRow.row_order).toBe(8000);
    // Re-identified block ID avoids collision with deleted parent block IDs and drops stripped direct child links.
    const bodyBlocks = Object.values(bodyRow.block_tree?.by_id ?? {});
    expect(bodyBlocks).toHaveLength(1);
    expect(bodyBlocks[0].id).not.toBe("b_body");
    expect(bodyBlocks[0].content[0]?.text).toBe("这是父页面自己的正文");

    expect(next.pages.c1.row_order).toBe(8001);
    expect(next.pages.c2.row_order).toBe(8002);
  });

  it("converts a parent document holding only direct child link lines without inventing an empty body row", () => {
    const linkOnly = { ...pageLine("b_link", "c1"), order: 1000 };
    const blank = createBlock("b_blank", "text", { order: 2000 });
    const parent = doc("parent", { title: "纯容器父页" }, [linkOnly, blank]);
    const c1 = doc("c1", { title: "子页", parent_id: "parent", sidebar_order: 10 });
    const state = makeState([parent, c1], ["parent"]);

    const plan = planDocumentToDatabase(state.pages, {}, "parent", makeIds(), STAMP, 9000);
    expect("refusal" in plan).toBe(false);
    if ("refusal" in plan) return;
    expect(plan.preservedBodyRowId).toBeUndefined();
    expect(plan.rowCount).toBe(1);

    const next = applyMutations(state, plan.mutations);
    expect(next.pages.parent.kind).toBe("database");
    expect(Object.values(next.pages).filter((p) => p.parent_id === "parent")).toHaveLength(1);
  });

  it("refuses converting unloaded document, row, KB home, or document containing a child database", () => {
    const unloaded: NotePage = {
      id: "unloaded",
      title: "unloaded",
      icon: "",
      kind: "document",
      parent_id: null,
      created_at: STAMP.now,
      updated_at: STAMP.now,
      created_by: STAMP.author,
      updated_by: STAMP.author,
    };
    const db = doc("db", { kind: "database", parent_id: "withSub" });
    const withSub = doc("withSub");
    const row = doc("row", { parent_id: "db" });
    const pages = { unloaded, db, withSub, row };

    expect("refusal" in planDocumentToDatabase(pages, {}, "unloaded", makeIds(), STAMP)).toBe(true);
    expect("refusal" in planDocumentToDatabase(pages, {}, "withSub", makeIds(), STAMP)).toBe(true);
    expect("refusal" in planDocumentToDatabase(pages, {}, "row", makeIds(), STAMP)).toBe(true);
  });

  it("converts a database back into a document while preserving row order and row properties for lossless Undo", () => {
    const config = newDatabaseConfig("table", "v1", () => "p_status");
    const db = doc("db", { kind: "database", title: "需求池", database: config }, []);
    const r2 = doc("r2", { parent_id: "db", row_order: 200, properties: { p_status: "Done" } });
    const r1 = doc("r1", { parent_id: "db", row_order: 100, properties: { p_status: "In progress" } });
    const state = makeState([db, r1, r2], ["db"]);

    const plan = planDatabaseToDocument(state.pages, {}, "db", makeIds(), STAMP, 7000);
    expect("refusal" in plan).toBe(false);
    if ("refusal" in plan) return;
    expect(plan.rowCount).toBe(2);

    const next = applyMutations(state, plan.mutations);
    expect(next.pages.db.kind).toBe("document");
    expect(next.pages.db.database).toBeUndefined();
    expect(Object.keys(next.pages.db.block_tree?.by_id ?? {}).length).toBe(1);
    expect(next.pages.r1.parent_id).toBe("db");
    expect(next.pages.r2.parent_id).toBe("db");
    expect(next.pages.r1.sidebar_order).toBeLessThan(next.pages.r2.sidebar_order ?? 0);
    // Underlying row properties remain intact so Undo restores column values cleanly.
    expect(next.pages.r1.properties?.p_status).toBe("In progress");
    expect(next.pages.r2.properties?.p_status).toBe("Done");
  });
});
