import { describe, expect, it } from "vitest";
import type { NotePage, PageVersion } from "./types";
import { versionWrites } from "./versions";
import { normalizeVersion } from "./workspace-state";
import { historyParts, versionOfParts } from "../platform/history-record";

function makePage(title: string): NotePage {
  return {
    id: "page-1",
    kind: "document",
    title,
    icon: "",
    parent_id: null,
    created_at: "2026-11-30T00:00:00.000Z",
    created_by: "user-1",
    updated_at: "2026-11-30T00:00:00.000Z",
    updated_by: "User 1",
    block_tree: {
      by_id: {
        "blk-1": {
          id: "blk-1",
          kind: "text",
          parent_id: null,
          order: 1000,
          content: [{ text: title }],
        },
      },
    },
  };
}

function makeVersion(overrides: Partial<PageVersion> = {}): PageVersion {
  return {
    id: "ver-1",
    page_id: "page-1",
    author_id: "user-1",
    author_name: "User 1",
    summary: "Edited page",
    created_at: "2026-11-30T01:00:00.000Z",
    snapshot: makePage("Hello"),
    ...overrides,
  };
}

describe("versions pinned behavior", () => {
  it("never coalesces pinned versions with auto versions and writes even when content is unchanged", () => {
    const auto = makeVersion({ id: "auto-1", created_at: "2026-11-30T01:00:00.000Z" });
    const pinnedSameContent = makeVersion({
      id: "pin-1",
      summary: "v1 定稿",
      created_at: "2026-11-30T01:01:00.000Z",
      pinned: true,
    });

    const writes1 = versionWrites("page-1", { [auto.id]: auto }, pinnedSameContent);
    expect(writes1).toHaveLength(1);
    expect(writes1?.[0]).toEqual({
      type: "set",
      path: ["versions", "page-1", "pin-1"],
      value: pinnedSameContent,
    });

    const nextAuto = makeVersion({
      id: "auto-2",
      created_at: "2026-11-30T01:02:00.000Z",
      snapshot: makePage("Changed"),
    });
    const writes2 = versionWrites("page-1", { [auto.id]: auto, [pinnedSameContent.id]: pinnedSameContent }, nextAuto);
    expect(writes2).toHaveLength(1);
    expect(writes2?.[0]).toEqual({
      type: "set",
      path: ["versions", "page-1", "auto-2"],
      value: nextAuto,
    });
  });

  it("round-trips pinned flag through historyParts, versionOfParts, and normalizeVersion", () => {
    const pinned = makeVersion({ id: "pin-1", summary: "里程碑", pinned: true });
    const parts = historyParts(pinned);
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      expect(part.value.pinned).toBe(true);
    }
    const reassembled = versionOfParts(parts.map((part) => [part.id, part.value] as const));
    expect(reassembled?.pinned).toBe(true);
    expect(reassembled?.summary).toBe("里程碑");

    const plain = makeVersion({ id: "auto-1" });
    const plainParts = historyParts(plain);
    for (const part of plainParts) {
      expect("pinned" in part.value).toBe(false);
    }
    const plainReassembled = versionOfParts(plainParts.map((part) => [part.id, part.value] as const));
    expect("pinned" in (plainReassembled ?? {})).toBe(false);

    const normalizedFalse = normalizeVersion({ ...plain, pinned: false });
    expect("pinned" in (normalizedFalse ?? {})).toBe(false);
  });
});
