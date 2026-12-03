import { describe, expect, it } from "vitest";
import { inlineFromText } from "../../core/inline-content";
import type { NotePage } from "../../core/types";
import { tableFromCells } from "../../core/simple-table";
import { buildTree } from "../sidebar/tree";
import { buildSearchExcerpt, searchPublicPages } from "./public-search";

function makePage(id: string, options: Partial<NotePage> = {}): NotePage {
  return {
    id,
    title: id,
    icon: "",
    kind: "document",
    parent_id: null,
    block_tree: { by_id: {} },
    created_at: "2026-12-03T00:00:00Z",
    updated_at: "2026-12-03T00:00:00Z",
    created_by: "u1",
    updated_by: "u1",
    ...options,
  };
}

describe("buildSearchExcerpt", () => {
  it("returns short text unchanged and centers long excerpts around NFKC/case-folded matches", () => {
    expect(buildSearchExcerpt("  hello   world  ", "hello")).toBe("hello world");

    const prefix = "前面铺垫了很多背景说明与历史变更细节，目的是把关键词推到非常靠后的位置，";
    const middle = "这里包含一个关键锚点Token987用来测试居中截断效果，";
    const suffix = "后面也有同样很长一段收尾阐述用来验证首尾省略号逻辑是否准确触发。";
    const longText = prefix + middle + suffix;

    const excerpt = buildSearchExcerpt(longText, "token987", 48);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).toContain("Token987");
    expect(excerpt.length).toBeLessThanOrEqual(52);

    expect(buildSearchExcerpt(longText, "missing", 30)).toMatch(/^.{1,30}…$/);
  });
});

describe("searchPublicPages", () => {
  it("lists tree-ordered pages on empty query and ranks title, body, table, mention, and database properties", () => {
    const root = makePage("root", { title: "公开手册" });
    const titlePrefix = makePage("prefix", {
      title: "部署与回滚指南",
      parent_id: "root",
      block_tree: {
        by_id: {
          b1: { id: "b1", kind: "text", parent_id: null, order: 1000, content: [{ text: "介绍部署前提" }] },
        },
      },
    });
    const titleContains = makePage("contains", {
      title: "灰度环境部署记录",
      parent_id: "root",
    });
    const bodyMatch = makePage("body", {
      title: "运维值班表",
      parent_id: "prefix",
      block_tree: {
        by_id: {
          b1: { id: "b1", kind: "text", parent_id: null, order: 1000, content: [{ text: "第一段：执行部署脚本" }] },
          b2: { id: "b2", kind: "text", parent_id: null, order: 2000, content: [{ text: "第二段：核对部署日志" }] },
          b3: {
            id: "b3",
            kind: "table",
            parent_id: null,
            order: 3000,
            content: [],
            table: (() => {
              let n = 0;
              return tableFromCells(
                [[inlineFromText("步骤"), inlineFromText("命令")], [inlineFromText("检查"), inlineFromText("deploy-check")]],
                () => `tbl_${++n}`,
              );
            })(),
          },
        },
      },
    });

    const mentionMatch = makePage("mention", {
      title: "关联索引",
      parent_id: "root",
      block_tree: {
        by_id: {
          bm: {
            id: "bm",
            kind: "text",
            parent_id: null,
            order: 1000,
            content: [
              { text: "请参考 " },
              { text: "\u2063", mention: { kind: "page", page_id: "prefix" } },
            ],
          },
        },
      },
    });

    const db = makePage("db", {
      title: "任务台账",
      kind: "database",
      parent_id: "root",
    });
    const dbRow = makePage("row1", {
      title: "工单 42",
      parent_id: "db",
      properties: { status: "待部署验收" },
    });

    const publicPages = [root, titleContains, titlePrefix, bodyMatch, mentionMatch, db, dbRow];
    const tree = buildTree(Object.fromEntries(publicPages.map((p) => [p.id, p])), "name");

    // Empty query keeps tree order and skips database rows
    const emptyHits = searchPublicPages(publicPages, tree, "");
    expect(emptyHits.map((h) => h.page.id)).not.toContain("row1");
    expect(emptyHits.every((h) => h.matchCount === 0)).toBe(true);

    // Ranked search: prefix -> titleContains -> mentionMatch/bodyMatch (tree order) -> dbRow property
    const hits = searchPublicPages(publicPages, tree, "部署");
    expect(hits.map((h) => h.page.id)).toEqual(["prefix", "contains", "mention", "body", "row1"]);

    expect(hits[0].blockId).toBeUndefined();
    expect(hits[0].matchCount).toBe(2);

    expect(hits[2].blockId).toBe("bm");
    expect(hits[2].excerpt).toContain("部署与回滚指南");

    expect(hits[3].blockId).toBe("b1");
    expect(hits[3].crumb).toBe("公开手册 / 部署与回滚指南");
    expect(hits[3].excerpt).toContain("部署");
    expect(hits[3].matchCount).toBe(2);

    expect(hits[4].blockId).toBeUndefined();
    expect(hits[4].excerpt).toBe("待部署验收");

    // Table cell search
    const tableHits = searchPublicPages(publicPages, tree, "DEPLOY-CHECK");
    expect(tableHits).toHaveLength(1);
    expect(tableHits[0].page.id).toBe("body");
    expect(tableHits[0].blockId).toBe("b3");

    // Missing term returns empty
    expect(searchPublicPages(publicPages, tree, "nonexistent-xyz")).toEqual([]);
  });
});
