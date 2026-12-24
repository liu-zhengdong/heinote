import { describe, expect, it } from "vitest";
import { createBlock } from "./block-tree";
import { buildSlidesPptx } from "./export-pptx";
import { inlineFromText } from "./inline-content";
import {
  buildSlideBlocksFromSpec,
  computeRelayoutPatches,
  createDefaultDeckBlocks,
  orderedSlides,
  resolveSlideEdgeGeometry,
  SLIDE_ORDER_STEP,
} from "./slides";
import { lintSlideGeometry, renderSlideSvg, serializeSlidesForAgent, slidesPageToMarkdown } from "./slides-agent";
import type { Block, LoadedNotePage } from "./types";
import { zipEntries } from "./zip";

function makePage(byId: Record<string, Block>): LoadedNotePage {
  return {
    id: "pg_slides_1",
    title: "架构复盘",
    icon: "",
    kind: "slides",
    parent_id: null,
    slides: { theme: "paper", ratio: "16:9", transition: "fade" },
    block_tree: { by_id: byId },
    created_at: "2026-12-22T00:00:00.000Z",
    updated_at: "2026-12-22T00:00:00.000Z",
    created_by: "u1",
    updated_by: "u1",
  };
}

describe("core/slides", () => {
  it("creates a default cover slide and serializes cleanly for Agents", () => {
    const byId = createDefaultDeckBlocks("sld_1", "零依赖共编复盘");
    const page = makePage(byId);
    const slides = orderedSlides(page.block_tree);
    expect(slides).toHaveLength(1);

    const deck = serializeSlidesForAgent(page);
    expect(deck.slideCount).toBe(1);
    expect(deck.slides[0].layout).toBe("cover");
    expect(deck.slides[0].warnings).toEqual([]);
    expect(deck.slides[0].notes.length).toBeGreaterThan(0);
  });

  it("anchors arrows to normalized target interior coordinates and stays attached when target moves", () => {
    const img = createBlock("img_1", "file", {
      parent_id: "sld_1",
      order: SLIDE_ORDER_STEP,
      frame: { x: 100, y: 200, w: 800, h: 500, z: 2 },
    });
    const note = createBlock("note_1", "canvas_card", {
      parent_id: "sld_1",
      order: SLIDE_ORDER_STEP * 2,
      frame: { x: 1000, y: 250, w: 480, h: 200, z: 3 },
    });
    const edge = { from: "note_1", from_side: "left" as const, to: "img_1", to_point: [0.75, 0.4] };

    const g1 = resolveSlideEdgeGeometry({ img_1: img, note_1: note }, edge);
    expect(g1).not.toBeNull();
    expect(g1!.toX).toBe(100 + 800 * 0.75);
    expect(g1!.toY).toBe(200 + 500 * 0.4);

    const movedImg = { ...img, frame: { ...img.frame!, x: 220, y: 260 } };
    const g2 = resolveSlideEdgeGeometry({ img_1: movedImg, note_1: note }, edge);
    expect(g2).not.toBeNull();
    expect(g2!.toX).toBe(g1!.toX + 120);
    expect(g2!.toY).toBe(g1!.toY + 60);
  });

  it("detects overlap and out_of_bounds warnings and fixes them via semantic relayout", () => {
    const { slideId, blocks } = buildSlideBlocksFromSpec({
      id: "sld_2",
      title: "双栏对比",
      layout: "two-col",
      body: "左侧要点\n---\n右侧要点",
    });
    const byId: Record<string, Block> = {};
    for (const b of blocks) byId[b.id] = b;

    const cards = Object.values(byId).filter((b) => b.parent_id === slideId && b.kind === "canvas_card");
    expect(cards.length).toBeGreaterThanOrEqual(3);
    byId[cards[2].id] = { ...cards[2], frame: { x: -20, y: 196, w: 696, h: 580, z: 4 } };
    const warns = lintSlideGeometry({ by_id: byId }, slideId);
    expect(warns.some((w) => w.code === "out_of_bounds")).toBe(true);
    expect(warns.some((w) => w.code === "overlap")).toBe(true);

    const { framePatches } = computeRelayoutPatches({ by_id: byId }, slideId, "two-col");
    for (const p of framePatches) byId[p.blockId] = { ...byId[p.blockId], frame: p.frame };
    expect(lintSlideGeometry({ by_id: byId }, slideId)).toEqual([]);
  });

  it("renders standalone vector SVG and structured Markdown with speaker notes", () => {
    const { blocks } = buildSlideBlocksFromSpec({
      id: "sld_tbl",
      title: "压测数据对比",
      layout: "table",
      columns: ["维度", "Yjs", "语义 OT"],
      rows: [["体积", "68 KB", "7.9 KB"], ["延迟", "41 ms", "3.8 ms"]],
      notes: "重点强调体积与延迟收益。",
    });
    const byId: Record<string, Block> = {};
    for (const b of blocks) byId[b.id] = b;
    byId.sld_tbl = { ...byId.sld_tbl, content: inlineFromText("压测数据对比") };
    const page = makePage(byId);

    const svg = renderSlideSvg(page, 1);
    expect(svg).not.toBeNull();
    expect(svg!.startsWith("<svg ")).toBe(true);
    expect(svg!).toContain("压测数据对比");
    expect(svg!).toContain("7.9 KB");

    const md = slidesPageToMarkdown(page);
    expect(md).toContain("## 第 1 页 · 压测数据对比 (table)");
    expect(md).toContain("| 维度 | Yjs | 语义 OT |");
    expect(md).toContain("演讲者备注：重点强调体积与延迟收益。");
  });

  it("supports brief theme, rich inline colored runs, alignment, and layered backdrop without false overlap warnings", () => {
    const { slideId, blocks } = buildSlideBlocksFromSpec({
      id: "sld_brief",
      title: "咨询汇报样板",
      layout: "blank",
      background: "brief",
      elements: [
        {
          id: "bg_band",
          kind: "shape",
          shape: "rect",
          color: "gray_background",
          frame: { x: 60, y: 150, w: 1480, h: 80, z: 1 },
        },
        {
          id: "kpi_1",
          kind: "card",
          frame: { x: 80, y: 162, w: 420, h: 56, z: 3 },
          blocks: [
            {
              kind: "heading4",
              align: "center",
              runs: [
                { text: "80% ", marks: { bold: true, color: "red" } },
                { text: "受访者自报个人生产率提高", marks: { bold: true } },
              ],
            },
          ],
        },
        {
          id: "svg_base",
          kind: "image",
          frame: { x: 80, y: 600, w: 1440, h: 200, z: 1 },
          file: { path: "files/agent/demo/base.svg", owner: "u1", name: "base.svg", size: 512, type: "image/svg+xml" },
        },
        {
          id: "col_1",
          kind: "card",
          frame: { x: 120, y: 630, w: 300, h: 140, z: 3 },
          blocks: [
            { kind: "heading4", align: "center", text: "聚焦少数高价值业务域" },
            { kind: "heading5", align: "center", text: "业务负责人与跨职能团队共同重构流程" },
          ],
        },
      ],
    });
    const byId: Record<string, Block> = {};
    for (const b of blocks) byId[b.id] = b;
    const page: LoadedNotePage = { ...makePage(byId), slides: { theme: "brief", ratio: "16:9", transition: "none" } };

    // Backdrop shapes & frameless SVG at z=1 beneath text at z=3 should not trigger false overlap warnings
    expect(lintSlideGeometry(page.block_tree, slideId)).toEqual([]);

    const svg = renderSlideSvg(page, 1, {
      resolveFileDataUri: (file) => (file.name === "base.svg" ? "data:image/svg+xml;base64,PHN2Zy8+" : null),
    });
    expect(svg).not.toBeNull();
    expect(svg!).toContain("#b81d24");
    expect(svg!).toContain('text-anchor="middle"');
    expect(svg!).toContain('href="data:image/svg+xml;base64,PHN2Zy8+"');
  });

  it("generates zero-warning consulting skeleton layouts (kpi-strip, brief-case, pillars)", () => {
    for (const layout of ["kpi-strip", "brief-case", "pillars"] as const) {
      const { slideId, blocks } = buildSlideBlocksFromSpec({
        id: `sld_${layout}`,
        title: `咨询骨架 ${layout}`,
        layout,
        background: "brief",
      });
      const byId: Record<string, Block> = {};
      for (const b of blocks) byId[b.id] = b;
      expect(lintSlideGeometry({ by_id: byId }, slideId)).toEqual([]);

      const relayout = computeRelayoutPatches({ by_id: byId }, slideId, layout);
      expect(relayout.framePatches.length).toBeGreaterThan(0);
    }
  });

  it("exports native editable .pptx with rich runs, table, connector, notes, and dual-track SVG + PNG media", async () => {
    const s1 = buildSlideBlocksFromSpec({
      id: "sld_1",
      title: "咨询封面",
      layout: "blank",
      background: "brief",
      notes: "第一页演讲备注\n强调 80% 提效",
      elements: [
        {
          id: "card_kpi",
          kind: "card",
          frame: { x: 60, y: 60, w: 720, h: 120, z: 3 },
          blocks: [
            {
              kind: "heading2",
              align: "center",
              runs: [
                { text: "80% ", marks: { bold: true, color: "red" } },
                { text: "受访者提效", marks: { bold: true } },
              ],
            },
          ],
        },
        {
          id: "svg_fig",
          kind: "image",
          frame: { x: 60, y: 240, w: 600, h: 300, z: 1 },
          file: { path: "files/u1/trapezoid.svg", owner: "u1", name: "trapezoid.svg", size: 120, type: "image/svg+xml" },
        },
        {
          id: "arrow_1",
          kind: "edge",
          edge: { from: "card_kpi", to: "svg_fig", to_point: [0.5, 0.2], arrow: "end", style: "dashed" },
          text: "映射",
        },
      ],
    }, SLIDE_ORDER_STEP);

    const s2 = buildSlideBlocksFromSpec({
      id: "sld_2",
      title: "对比表格",
      layout: "table",
      columns: ["维度", "旧方案", "新方案"],
      rows: [["延迟", "41 ms", "3.8 ms"]],
    }, SLIDE_ORDER_STEP * 2);

    const byId: Record<string, Block> = {};
    for (const b of [...s1.blocks, ...s2.blocks]) byId[b.id] = b;
    const page: LoadedNotePage = { ...makePage(byId), slides: { theme: "brief", ratio: "16:9", transition: "none" } };

    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300"><rect width="600" height="300" fill="#f1f2f4"/></svg>');
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02]);

    const built = await buildSlidesPptx(page, {
      loadFile: async (f) => (f.name === "trapezoid.svg" ? { bytes: svgBytes, mime: "image/svg+xml" } : null),
      rasterizeSvg: async () => fakePng,
      now: new Date("2026-12-24T12:00:00Z"),
    });

    expect(built.slideCount).toBe(2);
    expect(built.missing).toEqual([]);

    const entries = zipEntries(built.bytes);
    const byName = new Map(entries.map((e) => [e.name, e]));
    expect(byName.has("[Content_Types].xml")).toBe(true);
    expect(byName.has("ppt/presentation.xml")).toBe(true);
    expect(byName.has("ppt/slides/slide1.xml")).toBe(true);
    expect(byName.has("ppt/slides/slide2.xml")).toBe(true);
    expect(byName.has("ppt/notesSlides/notesSlide1.xml")).toBe(true);
    expect(byName.has("ppt/media/image1.svg")).toBe(true);
    expect(byName.has("ppt/media/image2.png")).toBe(true);
    // Strict OPC compliance: no data descriptor bit (0x0008) in stored zip entries
    for (const entry of entries) {
      expect(entry.flags & 0x0008).toBe(0);
    }

    const readText = (name: string) => {
      const info = byName.get(name)!;
      const dv = new DataView(built.bytes.buffer, built.bytes.byteOffset, built.bytes.byteLength);
      const nameLen = dv.getUint16(info.offset + 26, true);
      const extraLen = dv.getUint16(info.offset + 28, true);
      const start = info.offset + 30 + nameLen + extraLen;
      return new TextDecoder("utf-8").decode(built.bytes.subarray(start, start + info.size));
    };

    const slide1Xml = readText("ppt/slides/slide1.xml");
    expect(slide1Xml).toContain('val="B81D24"');
    expect(slide1Xml).toContain("80% ");
    expect(slide1Xml).toContain("受访者提效");
    expect(slide1Xml).toContain("asvg:svgBlip");
    expect(slide1Xml).toContain("straightConnector1");
    expect(readText("ppt/slides/slide2.xml")).toContain("<a:tbl>");
    expect(readText("ppt/slides/slide2.xml")).toContain("3.8 ms");
    expect(readText("ppt/notesSlides/notesSlide1.xml")).toContain("强调 80% 提效");
  });
});
