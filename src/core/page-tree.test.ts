import { describe, expect, it } from "vitest";
import {
  canConvertDatabaseToDocument,
  canConvertDocumentToDatabase,
  canDeletePage,
  canMovePage,
  canOrderPage,
  canRestorePage,
  canShelvePage,
  canTrashPage,
  descendantCount,
  inTrash,
  isHomed,
  isPurging,
  isShelved,
  normalizeMovedPageIds,
  pageHolders,
  shelvedRoot,
  subtreeDescendantCounts,
  withoutUnhomed,
} from "./page-tree";
import type { NotePage, WorkspaceState } from "./types";
import { emptyWorkspace } from "./workspace-state";

function page(id: string, options: Partial<NotePage> = {}): NotePage {
  return {
    id, title: id, icon: "", kind: "document", parent_id: null, block_tree: { by_id: {} },
    created_at: "2026-09-21T00:00:00Z", updated_at: "2026-09-21T00:00:00Z", created_by: "a", updated_by: "a",
    ...options,
  };
}

function workspace(...pages: NotePage[]): WorkspaceState {
  return { ...emptyWorkspace(), pages: Object.fromEntries(pages.map((item) => [item.id, item])), roots: ["mine"] };
}

const state = workspace(
  page("mine"),
  page("shared", { share_space_id: "space_a" }),
  page("child", { parent_id: "shared" }),
  page("grandchild", { parent_id: "child" }),
  page("other", { share_space_id: "space_b" }),
);

describe("which space a page lives in", () => {
  it("is somewhere this member can read — or nowhere, for a page that led into a space they left", () => {
    const pages = workspace(
      page("mine"),
      page("mine_child", { parent_id: "mine" }),
      // Shared from under someone else's private page: its parent is theirs.
      page("shared", { share_space_id: "space_a", parent_id: "their_private" }),
      page("shared_child", { parent_id: "shared" }),
      // Moved into a shared page that has gone with its space.
      page("moved", { parent_id: "gone" }),
      page("moved_child", { parent_id: "moved" }),
      page("loop_a", { parent_id: "loop_b" }),
      page("loop_b", { parent_id: "loop_a" }),
    );
    // Fields written to a page that is not here: no page at all.
    pages.pages.partial = { block_tree: { by_id: {} } } as unknown as NotePage;
    for (const id of ["mine", "mine_child", "shared", "shared_child"]) expect(isHomed(pages.pages, id)).toBe(true);
    for (const id of ["moved", "moved_child", "loop_a", "partial", "missing"]) expect(isHomed(pages.pages, id)).toBe(false);
    expect(Object.keys(withoutUnhomed(pages).pages).sort()).toEqual(["mine", "mine_child", "shared", "shared_child"]);
    // Nothing to leave out: the very same workspace.
    expect(withoutUnhomed(state)).toBe(state);
  });
});

describe("where a page may be moved", () => {
  const pages = workspace(
    page("mine"),
    page("note", { parent_id: "mine" }),
    page("deep", { parent_id: "note" }),
    page("table", { kind: "database" }),
    page("secondTable", { kind: "database" }),
    page("app", { kind: "app" }),
    page("binned", { archived: true }),
    page("underBin", { parent_id: "binned" }),
    page("shared", { share_space_id: "space_a" }),
    page("child", { parent_id: "shared" }),
    page("sibling", { parent_id: "shared" }),
    page("readOnly", { share_space_id: "space_v" }),
    page("readOnlyChild", { parent_id: "readOnly" }),
  ).pages;
  const editor = { space_a: { role: "editor" }, space_v: { role: "viewer" } };
  const admin = { space_a: { role: "admin" }, space_v: { role: "viewer" } };

  it("allows document pages into a database, and refuses cycles, apps, trash, and non-document into database", () => {
    expect(canMovePage(pages, editor, "note", "note")).toBe(false);
    expect(canMovePage(pages, editor, "mine", "deep")).toBe(false);
    expect(canMovePage(pages, editor, "note", "mine")).toBe(false);
    expect(canMovePage(pages, editor, "mine", null)).toBe(false);
    expect(canMovePage(pages, editor, "note", "table")).toBe(true);
    expect(canMovePage(pages, editor, "secondTable", "table")).toBe(false);
    expect(canMovePage(pages, editor, "app", "table")).toBe(false);
    expect(canMovePage(pages, editor, "note", "app")).toBe(false);
    expect(canMovePage(pages, editor, "note", "binned")).toBe(false);
    expect(canMovePage(pages, editor, "note", "underBin")).toBe(false);
    expect(canMovePage(pages, editor, "note", "missing")).toBe(false);
  });

  it("moves nothing a viewer can only read, and nothing into it", () => {
    expect(canMovePage(pages, admin, "readOnlyChild", null)).toBe(false);
    expect(canMovePage(pages, admin, "note", "readOnly")).toBe(false);
  });

  it("allows cross-space moves only between spaces the member owns, while permitting intra-space moves", () => {
    const withSpaces = {
      ...pages,
      shared2: page("shared2", { share_space_id: "space_b" }),
      kbHome: page("kbHome", { share_space_id: "space_kb" }),
      kbChild: page("kbChild", { parent_id: "kbHome" }),
    };
    const owner = {
      space_a: { role: "owner" },
      space_b: { role: "owner" },
      space_kb: { role: "owner", knowledgeBase: { homePageId: "kbHome", archived: false } },
    };
    const adminMap = { space_a: { role: "admin" }, space_b: { role: "owner" } };
    const editorMap = { space_a: { role: "editor" }, space_b: { role: "owner" } };

    // Non-owners (both editor and admin) cannot move personal pages into someone else's shared space
    // or carry child pages out of someone else's shared space.
    for (const spaces of [editorMap, adminMap]) {
      expect(canMovePage(withSpaces, spaces, "mine", "shared")).toBe(false);
      expect(canMovePage(withSpaces, spaces, "note", "child")).toBe(false);
      expect(canMovePage(withSpaces, spaces, "child", null)).toBe(false);
      expect(canMovePage(withSpaces, spaces, "child", "mine")).toBe(false);
      expect(canMovePage(withSpaces, spaces, "child", "shared2")).toBe(false);
      // Reorganizing within the same shared space remains allowed.
      expect(canMovePage(withSpaces, spaces, "child", "sibling")).toBe(true);
    }

    // Owners can move freely between their personal space and shared spaces they own.
    expect(canMovePage(withSpaces, owner, "mine", "shared")).toBe(true);
    expect(canMovePage(withSpaces, owner, "note", "child")).toBe(true);
    expect(canMovePage(withSpaces, owner, "child", null)).toBe(true);
    expect(canMovePage(withSpaces, owner, "child", "mine")).toBe(true);
    expect(canMovePage(withSpaces, owner, "child", "shared2")).toBe(true);
    expect(canMovePage(withSpaces, owner, "child", "sibling")).toBe(true);

    // Knowledge base boundary still blocks moves even for its owner.
    expect(canMovePage(withSpaces, owner, "mine", "kbHome")).toBe(false);
    expect(canMovePage(withSpaces, owner, "kbChild", null)).toBe(false);
    expect(canMovePage(withSpaces, owner, "kbChild", "shared")).toBe(false);

    // Ordinary shared root: owner can move it inside their personal private tree
    // (preserving its share), while collaborators, databases, and other spaces remain blocked.
    expect(canMovePage(withSpaces, owner, "shared", undefined)).toBe(true);
    expect(canMovePage(withSpaces, owner, "shared", "mine")).toBe(true);
    expect(canMovePage(withSpaces, owner, "shared", "note")).toBe(true);
    expect(canMovePage(withSpaces, owner, "shared", "table")).toBe(false);
    expect(canMovePage(withSpaces, owner, "shared", "app")).toBe(false);
    expect(canMovePage(withSpaces, owner, "shared", "shared2")).toBe(false);
    expect(canMovePage(withSpaces, owner, "shared", "kbHome")).toBe(false);
    expect(canMovePage(withSpaces, adminMap, "shared", undefined)).toBe(false);
    expect(canMovePage(withSpaces, editorMap, "shared", "mine")).toBe(false);
    expect(canMovePage(withSpaces, owner, "kbHome", "mine")).toBe(false);

    // Private folder containing a shared root descendant can move within personal space,
    // but cannot move into another shared space (prevents nested share spaces).
    const nested = { ...withSpaces, sharedUnderNote: page("sharedUnderNote", { parent_id: "note", share_space_id: "space_a" }) };
    expect(canMovePage(nested, owner, "sharedUnderNote", null)).toBe(true);
    expect(canMovePage(nested, owner, "note", null)).toBe(true);
    expect(canMovePage(nested, owner, "note", "shared2")).toBe(false);
  });
});

describe("UC-57: multi-level trash, purging state, and descendant counts", () => {
  it("recognizes multi-level archived and purging descendants and protects against cycles", () => {
    const pages = workspace(
      page("liveRoot"),
      page("liveChild", { parent_id: "liveRoot" }),
      page("trashedRoot", { archived: true }),
      page("trashedChild", { parent_id: "trashedRoot" }),
      page("trashedGrand", { parent_id: "trashedChild" }),
      page("trashedGreat", { parent_id: "trashedGrand" }),
      page("purgingRoot", { archived: true, purging: true }),
      page("purgingChild", { parent_id: "purgingRoot" }),
      page("purgingGrand", { parent_id: "purgingChild" }),
      page("cycleA", { parent_id: "cycleB" }),
      page("cycleB", { parent_id: "cycleA" }),
      page("db", { kind: "database" }),
      page("dbRowArchived", { parent_id: "db", archived: true }),
      page("dbRowPurging", { parent_id: "db", archived: true, purging: true }),
      page("dbRowLive", { parent_id: "db" }),
    ).pages;

    expect(inTrash(pages, "liveRoot")).toBe(false);
    expect(inTrash(pages, "liveChild")).toBe(false);
    for (const id of ["trashedRoot", "trashedChild", "trashedGrand", "trashedGreat", "purgingRoot", "purgingChild", "purgingGrand"]) {
      expect(inTrash(pages, id)).toBe(true);
    }
    expect(isPurging(pages, "trashedGreat")).toBe(false);
    for (const id of ["purgingRoot", "purgingChild", "purgingGrand"]) {
      expect(isPurging(pages, id)).toBe(true);
    }
    expect(inTrash(pages, "cycleA")).toBe(false);
    expect(isPurging(pages, "cycleB")).toBe(false);

    const counts = subtreeDescendantCounts(pages);
    expect(counts.get("liveRoot")).toBe(1);
    expect(counts.get("trashedRoot")).toBe(3);
    expect(counts.get("trashedChild")).toBe(2);
    expect(counts.get("trashedGreat")).toBe(0);
    expect(descendantCount(pages, "purgingRoot")).toBe(0);
    expect(descendantCount(pages, "db")).toBe(2); // dbRowLive + dbRowArchived (excludes purging)
    expect(pageHolders(pages).has("trashedRoot")).toBe(false);
    expect(pageHolders(pages).has("liveRoot")).toBe(true);

    expect(canMovePage(pages, {}, "trashedGreat", "liveRoot")).toBe(false);
    expect(canTrashPage(pages, {}, "trashedGreat")).toBe(false);
    expect(canDeletePage(pages, {}, "trashedRoot")).toBe(true);
    expect(canDeletePage(pages, {}, "purgingRoot")).toBe(false);
    expect(canDeletePage(pages, {}, "purgingGrand")).toBe(false);
  });

  it("restricts trash, restore, and permanent deletion of ordinary shared root pages to owners", () => {
    const live = workspace(
      page("sharedRoot", { share_space_id: "space_s" }),
      page("sharedChild", { parent_id: "sharedRoot" }),
    ).pages;
    expect(canTrashPage(live, { space_s: { role: "owner" } }, "sharedRoot")).toBe(true);
    expect(canTrashPage(live, { space_s: { role: "admin" } }, "sharedRoot")).toBe(false);
    expect(canTrashPage(live, { space_s: { role: "editor" } }, "sharedRoot")).toBe(false);
    expect(canTrashPage(live, { space_s: { role: "admin" } }, "sharedChild")).toBe(true);
    expect(canTrashPage(live, { space_s: { role: "editor" } }, "sharedChild")).toBe(true);

    const trashedRoot = workspace(
      page("sharedRoot", { share_space_id: "space_s", archived: true }),
      page("sharedChild", { parent_id: "sharedRoot", archived: true }),
    ).pages;
    expect(canDeletePage(trashedRoot, { space_s: { role: "owner" } }, "sharedRoot")).toBe(true);
    expect(canDeletePage(trashedRoot, { space_s: { role: "admin" } }, "sharedRoot")).toBe(false);
    expect(canDeletePage(trashedRoot, { space_s: { role: "editor" } }, "sharedRoot")).toBe(false);
    expect(canDeletePage(trashedRoot, { space_s: { role: "editor" } }, "sharedChild")).toBe(true);

    expect(canRestorePage(trashedRoot, { space_s: { role: "owner" } }, "sharedRoot")).toBe(true);
    expect(canRestorePage(trashedRoot, { space_s: { role: "admin" } }, "sharedRoot")).toBe(false);
    expect(canRestorePage(trashedRoot, { space_s: { role: "editor" } }, "sharedRoot")).toBe(false);
    // Child cannot restore while parent root is trashed.
    expect(canRestorePage(trashedRoot, { space_s: { role: "owner" } }, "sharedChild")).toBe(false);

    const trashedChildOnly = workspace(
      page("sharedRoot", { share_space_id: "space_s" }),
      page("sharedChild", { parent_id: "sharedRoot", archived: true }),
    ).pages;
    expect(canRestorePage(trashedChildOnly, { space_s: { role: "editor" } }, "sharedChild")).toBe(true);
    expect(canRestorePage(trashedChildOnly, { space_s: { role: "viewer" } }, "sharedChild")).toBe(false);
  });

  it("checks sidebar sibling reorder permissions across personal, shared, and knowledge base scopes", () => {
    const pages = workspace(
      page("mine"),
      page("trashed", { archived: true }),
      page("sharedRoot", { share_space_id: "space_s" }),
      page("sharedChild", { parent_id: "sharedRoot" }),
      page("kbHome", { share_space_id: "space_kb" }),
      page("kbChild", { parent_id: "kbHome" }),
    ).pages;

    expect(canOrderPage(pages, {}, "mine")).toBe(true);
    expect(canOrderPage(pages, {}, "trashed")).toBe(false);

    expect(canOrderPage(pages, { space_s: { role: "owner" } }, "sharedRoot")).toBe(true);
    expect(canOrderPage(pages, { space_s: { role: "editor" } }, "sharedRoot")).toBe(false);
    expect(canOrderPage(pages, { space_s: { role: "viewer" } }, "sharedRoot")).toBe(false);
    expect(canOrderPage(pages, { space_s: { role: "owner" } }, "sharedChild")).toBe(true);
    expect(canOrderPage(pages, { space_s: { role: "editor" } }, "sharedChild")).toBe(true);
    expect(canOrderPage(pages, { space_s: { role: "viewer" } }, "sharedChild")).toBe(false);

    const activeKb = { space_kb: { role: "editor", knowledgeBase: { homePageId: "kbHome", archived: false } } };
    const viewerKb = { space_kb: { role: "viewer", knowledgeBase: { homePageId: "kbHome", archived: false } } };
    const archivedKb = { space_kb: { role: "owner", knowledgeBase: { homePageId: "kbHome", archived: true } } };
    expect(canOrderPage(pages, activeKb, "kbHome")).toBe(false);
    expect(canOrderPage(pages, activeKb, "kbChild")).toBe(true);
    expect(canOrderPage(pages, viewerKb, "kbChild")).toBe(false);
    expect(canOrderPage(pages, archivedKb, "kbChild")).toBe(false);
  });

  it("UC-63: inherits shelved state across subtrees and enforces shelve permissions", () => {
    const pages = workspace(
      page("liveRoot"),
      page("liveChild", { parent_id: "liveRoot" }),
      page("project", { shelved: true, shelved_at: "2026-11-27T00:00:00Z" }),
      page("uc1", { parent_id: "project" }),
      page("uc1Sub", { parent_id: "uc1", shelved: true }),
      page("trashedShelved", { shelved: true, archived: true }),
      page("sharedRoot", { share_space_id: "space_s" }),
      page("sharedChild", { parent_id: "sharedRoot" }),
      page("kbHome", { share_space_id: "space_kb" }),
      page("kbChild", { parent_id: "kbHome" }),
    ).pages;

    expect(isShelved(pages, "liveRoot")).toBe(false);
    expect(isShelved(pages, "liveChild")).toBe(false);
    expect(isShelved(pages, "project")).toBe(true);
    expect(isShelved(pages, "uc1")).toBe(true);
    expect(isShelved(pages, "uc1Sub")).toBe(true);
    expect(shelvedRoot(pages, "liveChild")).toBeNull();
    expect(shelvedRoot(pages, "project")?.id).toBe("project");
    expect(shelvedRoot(pages, "uc1")?.id).toBe("project");
    // Outermost shelved ancestor wins so unarchiving never leaves a child stuck under an archived parent.
    expect(shelvedRoot(pages, "uc1Sub")?.id).toBe("project");
    expect(shelvedRoot(pages, "trashedShelved")).toBeNull();

    expect(canShelvePage(pages, {}, "project")).toBe(true);
    expect(canShelvePage(pages, {}, "trashedShelved")).toBe(false);
    expect(canShelvePage(pages, { space_s: { role: "owner" } }, "sharedRoot")).toBe(true);
    expect(canShelvePage(pages, { space_s: { role: "editor" } }, "sharedRoot")).toBe(false);
    expect(canShelvePage(pages, { space_s: { role: "editor" } }, "sharedChild")).toBe(true);
    expect(canShelvePage(pages, { space_s: { role: "viewer" } }, "sharedChild")).toBe(false);

    const activeKb = { space_kb: { role: "editor", knowledgeBase: { homePageId: "kbHome", archived: false } } };
    const archivedKb = { space_kb: { role: "owner", knowledgeBase: { homePageId: "kbHome", archived: true } } };
    expect(canShelvePage(pages, activeKb, "kbHome")).toBe(false);
    expect(canShelvePage(pages, activeKb, "kbChild")).toBe(true);
    expect(canShelvePage(pages, archivedKb, "kbChild")).toBe(false);
  });

  it("normalizes batch-moved page IDs by deduplicating, skipping missing, and dropping descendants of selected ancestors", () => {
    const pages = workspace(
      page("rootA"),
      page("childA1", { parent_id: "rootA" }),
      page("grandA1", { parent_id: "childA1" }),
      page("rootB"),
      page("childB1", { parent_id: "rootB" }),
      page("rootC"),
    ).pages;

    expect(normalizeMovedPageIds(pages, [])).toEqual([]);
    expect(normalizeMovedPageIds(pages, ["missing", "rootA", "rootA", "childA1", "grandA1", "childB1", "rootC"])).toEqual([
      "rootA",
      "childB1",
      "rootC",
    ]);
    // Selecting child + grandchild without their root keeps child and drops grandchild.
    expect(normalizeMovedPageIds(pages, ["grandA1", "childA1"])).toEqual(["childA1"]);
  });

  it("UC-71: enforces conversion guards for document <-> database", () => {
    const pages = workspace(
      page("doc"),
      page("docChild", { parent_id: "doc" }),
      page("parentWithSubDb", { kind: "document" }),
      page("subDb", { kind: "database", parent_id: "parentWithSubDb" }),
      page("parentWithTrashedSubDb", { kind: "document" }),
      page("trashedSubDb", { kind: "database", parent_id: "parentWithTrashedSubDb", archived: true }),
      page("db", { kind: "database" }),
      page("dbRow", { parent_id: "db" }),
      page("kbHome", { share_space_id: "space_kb" }),
      page("kbDoc", { parent_id: "kbHome" }),
      page("viewerRoot", { share_space_id: "space_v" }),
      page("viewerDb", { kind: "database", parent_id: "viewerRoot" }),
    ).pages;
    const spaces = {
      space_kb: { role: "owner", knowledgeBase: { homePageId: "kbHome", archived: false } },
      space_v: { role: "viewer" },
    };

    expect(canConvertDocumentToDatabase(pages, spaces, "doc")).toEqual({ ok: true });
    expect(canConvertDocumentToDatabase(pages, spaces, "kbDoc")).toEqual({ ok: true });
    expect(canConvertDocumentToDatabase(pages, spaces, "parentWithTrashedSubDb")).toEqual({ ok: true });
    expect(canConvertDocumentToDatabase(pages, spaces, "kbHome")).toEqual({ ok: false, reason: "团队知识库首页不能直接转为数据库" });
    expect(canConvertDocumentToDatabase(pages, spaces, "dbRow")).toEqual({ ok: false, reason: "数据库中的行不能直接转为子数据库" });
    expect(canConvertDocumentToDatabase(pages, spaces, "parentWithSubDb")).toEqual({ ok: false, reason: "该页面下包含子数据库或小应用，无法直接转为数据库" });
    expect(canConvertDocumentToDatabase(pages, spaces, "viewerRoot")).toEqual({ ok: false, reason: "当前空间没有编辑权限" });

    expect(canConvertDatabaseToDocument(pages, spaces, "db")).toEqual({ ok: true });
    expect(canConvertDatabaseToDocument(pages, spaces, "doc")).toEqual({ ok: false, reason: "仅支持将数据库转为普通页面" });
    expect(canConvertDatabaseToDocument(pages, spaces, "viewerDb")).toEqual({ ok: false, reason: "当前空间没有编辑权限" });
  });
});
