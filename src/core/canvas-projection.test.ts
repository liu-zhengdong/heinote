import { describe, expect, it, vi } from "vitest";
import { createBlock, newPage } from "./block-tree";
import { normalizeCanvasConfig, normalizeCanvasExcerpt, normalizeCanvasProjection } from "./canvas";
import {
  buildCanvasPresentSteps,
  buildProjectedGraph,
  getActiveCanvasHostId,
  projectedNodeId,
  projectedPageId,
  registerActiveCanvasHost,
  sendExcerptToActiveCanvas,
  suggestExcerptFrame,
} from "./canvas-projection";
import type { BlockTree, NotePage } from "./types";

function makePage(id: string, title: string, extra: Partial<NotePage> = {}): NotePage {
  return {
    ...newPage(id, extra.kind ?? "document", extra.parent_id ?? null, { now: "2026-12-01T00:00:00.000Z", author: "me" }, `${id}-b1`),
    title,
    created_at: "2026-12-01T00:00:00.000Z",
    updated_at: "2026-12-20T00:00:00.000Z",
    ...extra,
  };
}

describe("canvas projection & excerpt normalization", () => {
  it("normalizes canvas projection and excerpt payloads cleanly", () => {
    expect(normalizeCanvasProjection({
      root_page_id: "p-root",
      origin_x: 120.456,
      collapsed_ids: ["b1", "b1", "", "b2"],
      timeline_ids: ["b2"],
      annotations: { l1: "  弃用旧版  ", empty: "   " },
    })).toEqual({
      root_page_id: "p-root",
      origin_x: 120.46,
      collapsed_ids: ["b1", "b2"],
      timeline_ids: ["b2"],
      annotations: { l1: "弃用旧版" },
    });

    expect(normalizeCanvasConfig({ background: "grid", projection: { root_page_id: "p1" } })).toEqual({
      background: "grid",
      projection: { root_page_id: "p1" },
    });

    expect(normalizeCanvasExcerpt({ page_id: "p1", block_id: "b1", source_title: "规范", quote: "关键条款" })).toEqual({
      page_id: "p1",
      block_id: "b1",
      source_title: "规范",
      quote: "关键条款",
    });
    expect(normalizeCanvasExcerpt({ page_id: "   " })).toBeUndefined();
  });

  it("projects page tree into non-overlapping mindmap, supports folding and single-branch timeline", () => {
    const pages: Record<string, NotePage> = {
      root: makePage("root", "v0.2 架构"),
      br1: makePage("br1", "规范", { parent_id: "root", sidebar_order: 1 }),
      br2: makePage("br2", "演进", { parent_id: "root", sidebar_order: 2 }),
      l1: makePage("l1", "ADR-004", { parent_id: "br1", sidebar_order: 1 }),
      v1: makePage("v1", "v1 快照", { parent_id: "br2", created_at: "2026-11-12T00:00:00.000Z" }),
      v2: makePage("v2", "v2 窗口", { parent_id: "br2", created_at: "2026-12-20T00:00:00.000Z" }),
      trashed: makePage("trashed", "已删", { parent_id: "root", archived: true }),
    };

    const graph = buildProjectedGraph(pages, {
      root_page_id: "root",
      collapsed_ids: ["br1"],
      timeline_ids: ["br2"],
      annotations: { v1: "并发易覆盖 -> 升级" },
    });
    expect(graph).not.toBeNull();
    expect(graph!.nodes.some((n) => n.pageId === "trashed")).toBe(false);
    // br1 is collapsed so l1 is hidden while br1 displays childCount=1
    expect(graph!.nodes.some((n) => n.pageId === "l1")).toBe(false);
    expect(graph!.nodes.find((n) => n.pageId === "br1")?.collapsed).toBe(true);
    // br2 is in timeline mode with 1 vertical track + inline decision node
    expect(graph!.tracks).toHaveLength(1);
    expect(graph!.tracks[0].dots.map((d) => d.dateLabel)).toEqual(["11/12", "12/20"]);
    expect(graph!.nodes.some((n) => n.role === "decision" && n.title === "并发易覆盖 -> 升级")).toBe(true);
    expect(projectedPageId(projectedNodeId("br2"))).toBe("br2");

    // Cross-space canvas cannot project a root from another space
    const teamCanvas = makePage("team-c", "团队画布", { kind: "canvas", share_space_id: "space-team" });
    expect(buildProjectedGraph({ ...pages, [teamCanvas.id]: teamCanvas }, { root_page_id: "root" }, teamCanvas.id)).toBeNull();
  });

  it("builds presentation steps including linked excerpt cards and freeform fallback", () => {
    const pages: Record<string, NotePage> = {
      root: makePage("root", "总览"),
      br1: makePage("br1", "证据", { parent_id: "root" }),
      pdf: makePage("pdf", "压测报告", { parent_id: "br1" }),
    };
    const projected = buildProjectedGraph(pages, { root_page_id: "root" })!;
    const excerptCard = createBlock("ex1", "canvas_card", {
      parent_id: null,
      order: 1,
      frame: { x: 1000, y: 120, w: 260, h: 130 },
      excerpt: { page_id: "pdf", block_id: "blk1", source_title: "压测报告", quote: "P99 6.4ms" },
    });
    const edge = createBlock("ed1", "canvas_edge", {
      parent_id: null,
      order: 2,
      edge: { from: projectedNodeId("pdf"), to: "ex1", style: "dashed", arrow: "end" },
    });
    const tree: BlockTree = { by_id: { ex1: excerptCard, ed1: edge } };
    const allFrames = new Map(projected.frameMap);
    allFrames.set("ex1", excerptCard.frame!);

    const steps = buildCanvasPresentSteps(tree, projected, allFrames);
    expect(steps).toHaveLength(2);
    expect(steps[1].focusIds).toContain("ex1");
    expect(steps[1].focusIds).toContain("ed1");

    const suggestion = suggestExcerptFrame("pdf", allFrames, [excerptCard], { x: 500, y: 300 });
    expect(suggestion.anchorNodeId).toBe(projectedNodeId("pdf"));
    expect(suggestion.frame.x).toBeGreaterThan(allFrames.get(projectedNodeId("pdf"))!.x);

    const freeSteps = buildCanvasPresentSteps(tree, null, allFrames);
    expect(freeSteps).toHaveLength(1);
  });

  it("dispatches excerpts to the most recent active canvas host", () => {
    const received = vi.fn();
    expect(getActiveCanvasHostId()).toBeNull();
    const unregister = registerActiveCanvasHost("canvas-1", received);
    expect(getActiveCanvasHostId()).toBe("canvas-1");
    expect(sendExcerptToActiveCanvas({ sourcePageId: "p1", sourceTitle: "文档", quote: "摘录正文" })).toBe(true);
    expect(received).toHaveBeenCalledTimes(1);
    unregister();
    expect(getActiveCanvasHostId()).toBeNull();
    expect(sendExcerptToActiveCanvas({ sourcePageId: "p1", sourceTitle: "文档", quote: "摘录正文" })).toBe(false);
  });
});
