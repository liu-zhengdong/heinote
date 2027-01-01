import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRecovery,
  buildRecoverySections,
  clearRecentlyRecovered,
  clearRecovery,
  extractRecoverySegments,
  formatRecoveryMarkdown,
  formatRecoveryPlainText,
  getRecentlyRecovered,
  getRecovery,
  markRecovered,
  recoverySegmentFingerprint,
  removeRecoveryEntries,
} from "./recovery";

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => {} });
  clearRecovery("user");
});

describe("recovery draft iron rule, dedupe & formatting", () => {
  it("rejects empty, metadata-only, settings, delete, unchanged, and non-text structural drafts", () => {
    expect(addRecovery("user", { message: "empty", writes: [] })).toBeNull();
    expect(addRecovery("user", {
      message: "pref",
      writes: [{ scope: "personal", collection: "workspace_settings", id: "preferences", action: "patch", patch: { theme: "dark" } }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "page meta",
      writes: [{ scope: "personal", collection: "pages", id: "p1", action: "patch", patch: { full_width: true, icon: "🔥", cover: "slate" }, base: { id: "p1" } }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "unchanged text",
      writes: [{
        scope: "personal", collection: "blocks", id: "2_p1_b1", action: "patch",
        patch: { content: [{ text: "原话" }] }, base: { content: [{ text: "原话" }] },
      }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "structural only",
      batches: [{
        requestId: "r1",
        writes: [],
        pageOps: [{ scope: "team", pageId: "p1", epoch: "e1", baseSeq: 0, ops: [{ type: "split_block", blockId: "b1", offset: 0, newBlockId: "b2" }] }],
      }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "whitespace doc",
      documents: [{ pageId: "p1", fields: { "blocks/2_p1_b1/content": [{ text: "   \n  " }] } }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "format only",
      batches: [{
        requestId: "r-fmt",
        writes: [],
        pageOps: [{
          scope: "team", pageId: "p1", epoch: "e1", baseSeq: 0,
          ops: [{ type: "text", field: "blocks/2_p1_b1/content", ops: [{ retain: 4, marks: { bold: true } }] }],
          fallbackFields: {
            "blocks/2_p1_b1/content": { base: [{ text: "仅仅加粗未改字" }], next: [{ text: "仅仅加粗未改字", marks: { bold: true } }] },
          },
        }],
      }],
    })).toBeNull();
    expect(addRecovery("user", {
      message: "checkbox only",
      writes: [{ scope: "team", collection: "pages", id: "r1", action: "patch", patch: { properties: { done: "true" } }, base: { properties: { done: "" } } }],
    })).toBeNull();
    expect(getRecovery("user")).toEqual([]);
  });

  it("extracts changed database row properties and preserves literal numbered lines verbatim", () => {
    const propEntry = addRecovery("user", {
      message: "没有此空间的访问权限。",
      writes: [{
        scope: "team", collection: "pages", id: "row1", action: "patch",
        patch: { properties: { remark: "这是新输入的研究记录", keep: "旧值" } },
        base: { properties: { remark: "旧文字", keep: "旧值" } },
      }],
    })!;
    expect(extractRecoverySegments(propEntry)).toEqual([{ pageId: "row1", label: "属性", text: "这是新输入的研究记录" }]);

    const literalEntry = addRecovery("user", {
      message: "访问权限已撤销。",
      writes: [{ scope: "team", collection: "blocks", id: "2_p1_b1", action: "put", value: { page: "p1", content: [{ text: "2027. 项目预算" }] } }],
    })!;
    const sections = buildRecoverySections([propEntry, literalEntry], (id) => (id === "row1" ? "记录1" : "预算页"));
    expect(formatRecoveryPlainText(sections)).toContain("属性：这是新输入的研究记录");
    expect(formatRecoveryPlainText(sections)).toContain("2027. 项目预算");
  });

  it("stores irreversible SHA-256 digests with 60s expiry, clears on logout, and never resurrects removed entries", () => {
    const a = addRecovery("user", { message: "a", writes: [{ text: "甲" }] })!;
    expect(getRecovery("user").map((e) => e.id)).toEqual([a.id]);
    // Simulate another tab removing the entry from localStorage directly.
    storage.delete("notes:recovery:user");
    expect(getRecovery("user")).toEqual([]);

    const fp = recoverySegmentFingerprint({ pageId: "p1", text: "秘密预算2027" });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    markRecovered("user", [fp], 1_000);
    expect(storage.get("notes:recovery-seen:user")).not.toContain("秘密预算2027");
    expect(getRecentlyRecovered("user", 30_000).has(fp)).toBe(true);
    expect(getRecentlyRecovered("user", 62_000).has(fp)).toBe(false);
    expect(storage.has("notes:recovery-seen:user")).toBe(false);

    markRecovered("user", [fp], 1_000);
    clearRecentlyRecovered("user");
    expect(storage.has("notes:recovery-seen:user")).toBe(false);
  });

  it("auto-prunes legacy empty recovery entries persisted in localStorage", () => {
    storage.set("notes:recovery:user", JSON.stringify([
      { id: "old-empty", message: "checkpoint failed", writes: [], createdAt: "2026-12-01T00:00:00.000Z", persisted: true },
    ]));
    expect(getRecovery("user")).toEqual([]);
    expect(storage.has("notes:recovery:user")).toBe(false);
  });

  it("merges same-key refusals, deduplicates duplicate text, and formats Markdown with page title", () => {
    const first = addRecovery("user", {
      message: "此范围已不可写入。",
      dedupe: "denied:A",
      writes: [{ scope: "A", collection: "blocks", id: "2_p1_b1", action: "put", value: { page: "p1", content: [{ text: "第一段" }] } }],
    })!;
    const second = addRecovery("user", {
      message: "此范围已不可写入。",
      dedupe: "denied:A",
      batches: [{
        requestId: "r2",
        writes: [{ scope: "A", collection: "blocks", id: "2_p1_b1", action: "put", value: { page: "p1", content: [{ text: "第一段" }] } }],
        pageOps: [{
          scope: "A", pageId: "p1", epoch: "e1", baseSeq: 0,
          ops: [{ type: "text", field: "blocks/2_p1_b2/content", ops: [{ insert: "第二段" }] }],
          fallbackFields: { "blocks/2_p1_b2/content": { base: [], next: [{ text: "第二段" }] } },
        }],
      }],
    })!;
    expect(second.id).toBe(first.id);
    const entries = getRecovery("user");
    expect(entries).toHaveLength(1);
    const segments = extractRecoverySegments(entries);
    expect(segments).toEqual([
      { pageId: "p1", label: "正文", text: "第一段" },
      { pageId: "p1", label: "正文", text: "第二段" },
    ]);
    const md = formatRecoveryMarkdown(entries, (id) => (id === "p1" ? "项目周报" : undefined));
    expect(md).toContain("### 项目周报 · ");
    expect(md).toContain("> 此范围已不可写入。");
    expect(md).toContain("第一段");
    expect(md).toContain("第二段");
  });

  it("removes only processed entry ids while preserving newly arrived entries", () => {
    const a = addRecovery("user", { message: "a", dedupe: "denied:A", writes: [{ text: "甲" }] })!;
    const b = addRecovery("user", { message: "b", dedupe: "denied:B", writes: [{ text: "乙" }] })!;
    removeRecoveryEntries("user", [a.id]);
    expect(getRecovery("user").map((e) => e.id)).toEqual([b.id]);
  });
});
