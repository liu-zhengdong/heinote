import { describe, expect, it } from "vitest";
import { createBlock } from "./block-tree";
import {
  appendStrokeToInkBlock,
  CANVAS_INK_MAX_POINTS_PER_STROKE,
  CANVAS_INK_MAX_STROKES_PER_BLOCK,
  denormalizeStrokePoints,
  hitTestInkStrokes,
  linearizeCanvasBlocks,
  nodesInsideGroup,
  normalizeCanvasConfig,
  normalizeCanvasEdge,
  normalizeCanvasFrame,
  normalizeCanvasInk,
  normalizeCanvasShape,
  removeStrokesFromInkBlock,
  resolveEdgeAnchor,
  simplifyStrokeRdp,
  strokeToNormalizedInk,
  strokeToSvgPath,
} from "./canvas";
import { canvasTreeToMarkdown, readableDescriber } from "./export-markdown";
import type { BlockTree } from "./types";

describe("core canvas helpers", () => {
  it("normalizes frame, shape, edge, ink, and canvas page config cleanly without nulls", () => {
    expect(normalizeCanvasConfig({ background: "grid", locked: true })).toEqual({ background: "grid", locked: true });
    expect(normalizeCanvasConfig({ background: "invalid" })).toEqual({});
    expect(normalizeCanvasFrame({ x: 12.345, y: -40, w: 320, h: 0.4, z: 5 })).toEqual({ x: 12.35, y: -40, w: 320, h: 1, z: 5 });
    expect(normalizeCanvasFrame({ x: Number.NaN, y: 0, w: 100, h: 100 })).toBeUndefined();
    expect(normalizeCanvasShape({ kind: "diamond" })).toEqual({ kind: "diamond" });
    expect(normalizeCanvasShape({ kind: "star" })).toBeUndefined();
    expect(normalizeCanvasEdge({ from: "a", to: "b", arrow: "both", style: "dashed" })).toEqual({
      from: "a",
      to: "b",
      arrow: "both",
      style: "dashed",
    });
    expect(normalizeCanvasInk({ strokes: [{ id: "s1", points: [[1.4, -0.2], [0.5, 0.5]], width: 3, color: "#111", opacity: 0.8 }] })).toEqual({
      strokes: [{ id: "s1", points: [[1, 0], [0.5, 0.5]], width: 3, color: "#111", opacity: 0.8 }],
    });
  });

  it("picks auto edge anchor sides based on relative node centers and computes midpoint on curve", () => {
    const geom = resolveEdgeAnchor({ x: 0, y: 0, w: 200, h: 100 }, { x: 320, y: 20, w: 200, h: 100 });
    expect(geom.fromSide).toBe("right");
    expect(geom.toSide).toBe("left");
    expect(geom.start).toEqual({ x: 200, y: 50 });
    expect(geom.end).toEqual({ x: 320, y: 70 });
    expect(geom.mid.x).toBeGreaterThan(240);
    expect(geom.mid.x).toBeLessThan(280);
    expect(geom.path.startsWith("M ")).toBe(true);

    const vertical = resolveEdgeAnchor({ x: 0, y: 0, w: 200, h: 100 }, { x: 10, y: 240, w: 200, h: 100 });
    expect(vertical.fromSide).toBe("bottom");
    expect(vertical.toSide).toBe("top");
  });

  it("simplifies collinear ink strokes via RDP and enforces 500-point and 64-stroke caps", () => {
    const dense: Array<[number, number]> = Array.from({ length: 1200 }, (_, i) => [i, 10]);
    expect(simplifyStrokeRdp(dense, 1.5).length).toBe(2);

    const zigZag: Array<[number, number]> = Array.from({ length: 800 }, (_, i) => [i * 2, i % 2 === 0 ? 0 : 20]);
    const capped = simplifyStrokeRdp(zigZag, 0.5);
    expect(capped.length).toBeLessThanOrEqual(CANVAS_INK_MAX_POINTS_PER_STROKE);
    expect(capped[0]).toEqual(zigZag[0]);
    expect(capped[capped.length - 1]).toEqual(zigZag[zigZag.length - 1]);

    const first = strokeToNormalizedInk([[10, 10], [50, 40], [90, 20]], 3, "#2383e2", "s0");
    let frame = first.frame;
    let ink = first.ink;
    for (let i = 1; i < CANVAS_INK_MAX_STROKES_PER_BLOCK; i++) {
      const appended = appendStrokeToInkBlock(frame, ink, [[10 + i, 20], [50 + i, 50]], 3, "#2383e2", `s${i}`);
      expect(appended.ok).toBe(true);
      if (appended.ok) {
        frame = appended.frame;
        ink = appended.ink;
      }
    }
    const overflow = appendStrokeToInkBlock(frame, ink, [[100, 100], [120, 120]], 3, "#2383e2", "overflow");
    expect(overflow).toEqual({ ok: false, reason: "stroke_limit" });
  });

  it("hit-tests normalized ink strokes accurately and erases strokes cleanly", () => {
    const strokeA = strokeToNormalizedInk([[0, 0], [100, 0]], 3, "#111", "a");
    const merged = appendStrokeToInkBlock(strokeA.frame, strokeA.ink, [[0, 100], [100, 100]], 3, "#111", "b");
    expect(merged.ok).toBe(true);
    if (!merged.ok) return;

    const hitsTop = hitTestInkStrokes(merged.frame, merged.ink, [50, 2], 6);
    expect(hitsTop).toEqual(["a"]);
    const hitsMiss = hitTestInkStrokes(merged.frame, merged.ink, [50, 50], 6);
    expect(hitsMiss).toEqual([]);

    const afterErase = removeStrokesFromInkBlock(merged.frame, merged.ink, new Set(hitsTop));
    expect(afterErase).not.toBeNull();
    expect(afterErase!.ink.strokes.map((s) => s.id)).toEqual(["b"]);
    const pts = denormalizeStrokePoints(afterErase!.frame, afterErase!.ink.strokes[0]);
    expect(pts[0][1]).toBeCloseTo(100, 0);
    expect(strokeToSvgPath(pts)).toContain("M ");

    expect(removeStrokesFromInkBlock(afterErase!.frame, afterErase!.ink, new Set(["b"]))).toBeNull();
  });

  it("computes group containment and linearizes canvas elements into readable Markdown", () => {
    const group = createBlock("g1", "canvas_group", {
      content: [{ text: "研究区" }],
      frame: { x: 0, y: 0, w: 600, h: 400 },
      order: 1024,
    });
    const card = createBlock("c1", "canvas_card", {
      content: [{ text: "核心结论" }],
      frame: { x: 40, y: 60, w: 300, h: 200 },
      order: 2048,
    });
    const childHeading = createBlock("h1", "heading1", {
      parent_id: "c1",
      content: [{ text: "实验结果" }],
      order: 1024,
    });
    const childTodo = createBlock("t1", "todo", {
      parent_id: "c1",
      checked: true,
      content: [{ text: "完成验证" }],
      order: 2048,
    });
    const sticky = createBlock("s1", "canvas_shape", {
      content: [{ text: "别忘了截图" }],
      shape: { kind: "sticky" },
      frame: { x: 700, y: 80, w: 180, h: 120 },
      order: 3072,
    });
    const edge = createBlock("e1", "canvas_edge", {
      content: [{ text: "提醒" }],
      edge: { from: "c1", to: "s1", arrow: "end" },
      order: 4096,
    });
    const tree: BlockTree = {
      by_id: { g1: group, c1: card, h1: childHeading, t1: childTodo, s1: sticky, e1: edge },
    };
    expect(nodesInsideGroup(group.frame!, Object.values(tree.by_id), group.id).map((b) => b.id)).toEqual(["c1"]);
    const linearized = linearizeCanvasBlocks(tree);
    expect(linearized.sections).toHaveLength(2);
    expect(linearized.edges.map((b) => b.id)).toEqual(["e1"]);

    const md = canvasTreeToMarkdown(tree, () => "", (f) => f.name, readableDescriber(() => ""));
    expect(md).toContain("## 研究区");
    expect(md).toContain("### 核心结论");
    expect(md).toContain("# 实验结果");
    expect(md).toContain("- [x] 完成验证");
    expect(md).toContain("> 别忘了截图");
    expect(md).toContain("核心结论 → 别忘了截图（提醒）");
  });
});
