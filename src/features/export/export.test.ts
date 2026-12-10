import { describe, expect, it } from "vitest";
import { COLOR_NAMES } from "../../../schema";
import type { Block, BlockKind, InlineRun, Mention, NotePage, StoredFile } from "../../core/types";
import { databaseCsv, pageMarkdown, buildExport } from "./export";
import type { ExportSource } from "./export-model";
import { exportPages } from "./export-model";

/* UC-54: the export builders, checked off the DOM — CSV text, Markdown
   layout, the zip's entries, missing-attachment flow. */

let ids = 0;
const id = () => `block_${++ids}`;

function textBlock(text: string, parent: string | null = null, order = 1024): Block {
  return { id: id(), kind: "text", parent_id: parent, order, content: [{ text }] } as Block;
}

function page(partial: Partial<NotePage> & { id: string }): NotePage {
  return {
    kind: "document",
    title: "",
    parent_id: null,
    archived: false,
    sort_order: 0,
    created_time: "2026-11-20T00:00:00Z",
    edited_time: "2026-11-20T00:00:00Z",
    ...partial,
  } as NotePage;
}

const blockTree = (...blocks: Block[]) => ({ by_id: Object.fromEntries(blocks.map((block) => [block.id, block])) });

/* A zip written by ZipStream parses as local headers + data descriptors;
   read names and bytes straight off the local records. */
function zipEntries(buffer: ArrayBuffer): Map<string, string> {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const out = new Map<string, string>();
  let at = 0;
  while (at + 30 < bytes.length && view.getUint32(at, true) === 0x04034b50) {
    const nameLength = view.getUint16(at + 26, true);
    const extra = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 30, at + 30 + nameLength));
    const dataStart = at + 30 + nameLength + extra;
    // Stored entries: next local header, or the end-of-directory, bounds the bytes.
    let end = dataStart;
    while (end + 4 < bytes.length && view.getUint32(end, true) !== 0x04034b50 && view.getUint32(end, true) !== 0x08074b50 && view.getUint32(end, true) !== 0x02014b50) end += 1;
    out.set(name, new TextDecoder().decode(bytes.subarray(dataStart, end)).replace(/\x00+$/, ""));
    at = end;
    // Skip the 16-byte data descriptor that follows the content.
    if (view.getUint32(at, true) === 0x08074b50) at += 16;
    else at += 16;
  }
  return out;
}

describe("databaseCsv", () => {
  const db = page({ id: "db1", kind: "database", title: "清单", database: {
    title_name: "名称",
    properties: [
      { id: "status", name: "状态", type: "status", status_options: [{ id: "s1", name: "进行中", group: "progress", color: "default" }] },
      { id: "tags", name: "标签", type: "multi_select", options: ["红", "绿"] },
      { id: "when", name: "日期", type: "date" },
      { id: "hidden", name: "内部备注", type: "text" },
    ],
    views: [{ id: "v1", name: "默认", kind: "table", hidden: ["hidden"] }],
  } } as NotePage);
  const rowA = page({ id: "r1", parent_id: "db1", title: "甲,项", properties: { status: "进行中", tags: '["红","绿"]', when: "2026-11-20", hidden: "不导出" } });
  const rowB = page({ id: "r2", parent_id: "db1", title: '乙"项', properties: { status: "进行中", when: "" } });
  const pages = new Map([[db.id, db], [rowA.id, rowA], [rowB.id, rowB]]);

  it("writes the title column and visible properties, rows in view order", () => {
    const csv = databaseCsv(db, pages)!;
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("\uFEFF名称,状态,标签,日期");
    expect(lines[1]).toBe('"甲,项",进行中,红; 绿,2026-11-20');
    expect(lines[2]).toBe('"乙""项",进行中,,');
  });
});

describe("pageMarkdown", () => {
  it("writes title plus body, files linking into attachments/", () => {
    const file = { path: "files/p1/f1/a.png", owner: "u", name: "a.png", size: 3, type: "image/png" } as StoredFile;
    const b = { ...textBlock("看附件"), file } as Block;
    b.kind = "file";
    const p = page({ id: "p1", title: "导出页", block_tree: blockTree(b) });
    const md = pageMarkdown(p, "", new Map([[p.id, p]]));
    expect(md.startsWith("# 导出页")).toBe(true);
    expect(md).toContain("attachments/files/p1/f1/a.png");
  });
});

describe("exportPages + buildExport", () => {
  const child = page({ id: "c1", parent_id: "p1", title: "子页", block_tree: blockTree(textBlock("子页内容")) });
  const root = page({ id: "p1", title: "父页", block_tree: blockTree(textBlock("父页内容")) });
  const pages = { p1: root, c1: child };
  const source: ExportSource = {
    pages,
    files: { read: async () => { throw new Error("no files"); } } as unknown as ExportSource["files"],
    loadPages: async () => {},
  };

  it("a single page downloads as one .md, a subtree as a zip", async () => {
    const single = await buildExport(source, await exportPages(source, "c1"), "markdown");
    expect(single.name).toBe("子页.md");
    const zipped = await buildExport(source, await exportPages(source, "p1"), "markdown");
    expect(zipped.name).toBe("父页.zip");
    const entries = zipEntries(await zipped.body.arrayBuffer());
    expect(entries.get("父页.md")).toContain("父页内容");
    expect(entries.get("父页/子页.md")).toContain("子页内容");
  });

  it("an html export carries no react server-render error", async () => {
    // A store read through useSyncExternalStore without getServerSnapshot
    // makes react-dom/server embed "Missing getServerSnapshot" in the file.
    const db = page({ id: "db1", kind: "database", title: "清单", database: {
      title_name: "名称",
      properties: [{ id: "status", name: "状态", type: "status" }],
      views: [{ id: "v1", name: "全部", kind: "table", hidden: [] }],
    } });
    const row = page({ id: "d1", parent_id: "db1", title: "甲项",
      block_tree: blockTree(textBlock("正文")), properties: { status: "In progress" } });
    const dbSource: ExportSource = { ...source, pages: { db1: db, d1: row } };
    const zipped = await buildExport(dbSource, await exportPages(dbSource, "db1"), "html", { viewId: "v1" });
    const entries = zipEntries(await zipped.body.arrayBuffer());
    for (const [name, html] of entries) {
      expect(html, name).not.toMatch(/Missing getServerSnapshot|revert to client rendering|data-msg=/);
    }
    expect(entries.get("清单.html")).toContain("甲项");
    expect(entries.get("清单/甲项.html")).toContain("正文");
    // The table already links to every row: no children nav under it.
    expect(entries.get("清单.html")).not.toContain('<nav class="public-reader__children"');
  });

  it("a missing attachment is listed, not fatal", async () => {
    const file = { path: "files/p1/f1/a.png", owner: "u", name: "a.png", size: 3, type: "image/png" } as StoredFile;
    const withImage = page({ id: "p2", title: "带图", block_tree: blockTree({ ...textBlock("x"), id: "b_img", kind: "file", file } as Block) });
    const loaded = await exportPages({ ...source, pages: { ...pages, p2: withImage } }, "p2");
    const result = await buildExport({ ...source, pages: { ...pages, p2: withImage } }, loaded, "markdown");
    expect(result.missing).toEqual(["attachments/files/p1/f1/a.png"]);
    const entries = zipEntries(await result.body.arrayBuffer());
    expect(entries.get("missing.txt")).toContain("a.png");
  });

  it("excludes multi-level trashed subpages and relation targets in CSV, Markdown, and HTML exports (UC-59)", async () => {
    const trashedRoot = page({ id: "t_root", title: "已删父目录", archived: true, archived_at: "2026-11-23T00:00:00Z" });
    const trashedGrand = page({ id: "t_grand", parent_id: "t_root", title: "回收站孙子页" });
    const liveTarget = page({ id: "live_t", title: "存活目标页" });
    const db = page({
      id: "db_rel",
      kind: "database",
      title: "关联表",
      database: {
        title_name: "名称",
        properties: [{ id: "rel", name: "关联", type: "relation", relation_database: "other" }],
        views: [{ id: "v1", name: "全部", kind: "table", hidden: [] }],
      },
    });
    const row = page({
      id: "row_rel",
      parent_id: "db_rel",
      title: "记录一",
      properties: { rel: JSON.stringify(["live_t", "t_grand"]) },
      block_tree: blockTree({
        id: "b_ref",
        kind: "text",
        parent_id: null,
        order: 1024,
        content: [
          { text: "看 " },
          { text: "", mention: { kind: "page", page_id: "live_t" } },
          { text: " 与 " },
          { text: "", mention: { kind: "page", page_id: "t_grand" } },
        ],
      } as Block),
    });
    const map = new Map([trashedRoot, trashedGrand, liveTarget, db, row].map((p) => [p.id, p]));
    const csv = databaseCsv(db, map, "v1") ?? "";
    expect(csv).toContain("存活目标页");
    expect(csv).not.toContain("回收站孙子页");

    const md = pageMarkdown(row, "", map);
    expect(md).toContain("存活目标页");
    expect(md).not.toContain("回收站孙子页");

    const htmlRoot = page({ id: "h_root", title: "导出根", block_tree: blockTree(textBlock("根内容")) });
    const htmlDb = { ...db, parent_id: "h_root" };
    const htmlLive = { ...liveTarget, parent_id: "h_root" };
    const htmlTrashedRoot = { ...trashedRoot, parent_id: "h_root" };
    const htmlSource: ExportSource = {
      ...source,
      pages: { h_root: htmlRoot, db_rel: htmlDb, row_rel: row, live_t: htmlLive, t_root: htmlTrashedRoot, t_grand: trashedGrand },
    };
    const htmlZip = await buildExport(htmlSource, await exportPages(htmlSource, "h_root"), "html", { viewId: "v1" });
    const htmlEntries = zipEntries(await htmlZip.body.arrayBuffer());
    expect(htmlEntries.get("导出根/关联表.html")).toContain("存活目标页");
    expect(htmlEntries.get("导出根/关联表.html")).not.toContain("回收站孙子页");
    expect(htmlEntries.get("导出根.html")).toContain("存活目标页");
    expect(htmlEntries.get("导出根.html")).not.toContain("回收站孙子页");
  });

  it("renders Mermaid diagrams as standalone inline SVG in HTML exports and falls back cleanly on invalid syntax", async () => {
    const flowBlock = {
      id: "m_flow",
      kind: "code",
      language: "mermaid",
      parent_id: null,
      order: 1024,
      content: [{ text: "graph TD\n  A[请求入口] --> B[结果返回]" }],
    } as Block;
    const seqBlock = {
      id: "m_seq",
      kind: "code",
      language: "mermaid",
      parent_id: null,
      order: 2048,
      content: [{ text: "sequenceDiagram\n  Client->>Server: Ping" }],
    } as Block;
    const brokenBlock = {
      id: "m_bad",
      kind: "code",
      language: "mermaid",
      parent_id: null,
      order: 3072,
      content: [{ text: "graph TD\n  --> ???" }],
    } as Block;
    const mermaidPage = page({
      id: "p_mermaid",
      title: "Mermaid 导出",
      block_tree: blockTree(flowBlock, seqBlock, brokenBlock),
    });
    const mermaidSource: ExportSource = { ...source, pages: { p_mermaid: mermaidPage } };
    const result = await buildExport(mermaidSource, await exportPages(mermaidSource, "p_mermaid"), "html");
    expect(result.name).toBe("Mermaid 导出.html");
    const html = await result.body.text();

    // Both valid diagrams render standalone SVG with Pele CSS variables and collapsible source.
    const svgMatches = html.match(/<svg\b[^>]*class="pele\b/g) ?? [];
    expect(svgMatches).toHaveLength(2);
    expect(html).toContain("pele-flowchart");
    expect(html).toContain("pele-sequence");
    expect(html).toContain("请求入口");
    expect(html).toContain("结果返回");
    expect(html).toContain("--pele-bg:");
    expect((html.match(/<details class="mermaid__source">/g) ?? [])).toHaveLength(2);
    // Source code remains preserved, and the invalid diagram emits no empty placeholder wrapper.
    expect(html).toContain("graph TD");
    expect(html).toContain("--&gt; ???");
    expect((html.match(/class="mermaid__host"/g) ?? [])).toHaveLength(2);
  });

  it("kitchen-sink static HTML guard: covers every BlockKind, Mention, color token, and zero-JS static contract", async () => {
    // Exhaustive maps enforced by TypeScript: adding a new BlockKind or Mention kind
    // in schema.ts / types.ts fails `tsc --noEmit` until added here and verified.
    const imgFile: StoredFile = { path: "files/ks/img.png", owner: "u", name: "img.png", size: 120, type: "image/png" };
    const pdfFile: StoredFile = { path: "files/ks/spec.pdf", owner: "u", name: "spec.pdf", size: 2048, type: "application/pdf" };
    const audioFile: StoredFile = { path: "files/ks/voice.mp3", owner: "u", name: "voice.mp3", size: 4096, type: "audio/mpeg", duration: 12 };
    const targetPage = page({ id: "ks_target", title: "关联目标页" });

    const mentionSamples: Record<Mention["kind"], InlineRun> = {
      page: { text: "", mention: { kind: "page", page_id: targetPage.id } },
      date: { text: "", mention: { kind: "date", date: "2026-12-10" } },
      equation: { text: "", mention: { kind: "equation", expression: "E = mc^2" } },
      image: { text: "", mention: { kind: "image", file: imgFile } },
      file: { text: "", mention: { kind: "file", file: pdfFile, display: "inline" } },
    };

    const colorRuns: InlineRun[] = COLOR_NAMES.flatMap((name) => [
      { text: `${name} `, marks: { color: name } },
      { text: `${name}_bg `, marks: { color: `${name}_background` } },
    ]);

    let order = 0;
    const nextOrder = () => { order += 1024; return order; };

    const blockSamples: Record<BlockKind, Block> = {
      text: { id: "ks_text", kind: "text", parent_id: null, order: nextOrder(), content: [...Object.values(mentionSamples), ...colorRuns] },
      heading1: { id: "ks_h1", kind: "heading1", parent_id: null, order: nextOrder(), content: [{ text: "一级标题" }] },
      heading2: { id: "ks_h2", kind: "heading2", parent_id: null, order: nextOrder(), content: [{ text: "二级标题" }] },
      heading3: { id: "ks_h3", kind: "heading3", parent_id: null, order: nextOrder(), content: [{ text: "三级标题" }] },
      heading4: { id: "ks_h4", kind: "heading4", parent_id: null, order: nextOrder(), content: [{ text: "四级标题" }] },
      heading5: { id: "ks_h5", kind: "heading5", parent_id: null, order: nextOrder(), content: [{ text: "五级标题" }] },
      todo: { id: "ks_todo", kind: "todo", parent_id: null, order: nextOrder(), checked: true, content: [{ text: "已完成待办" }] },
      bullet: { id: "ks_bullet", kind: "bullet", parent_id: null, order: nextOrder(), content: [{ text: "无序列表项" }] },
      numbered: { id: "ks_num", kind: "numbered", parent_id: null, order: nextOrder(), content: [{ text: "有序列表项" }] },
      quote: { id: "ks_quote", kind: "quote", parent_id: null, order: nextOrder(), content: [{ text: "引用内容" }] },
      callout: { id: "ks_callout", kind: "callout", parent_id: null, order: nextOrder(), icon: "📌", content: [{ text: "提示框内容" }] },
      divider: { id: "ks_div", kind: "divider", parent_id: null, order: nextOrder(), content: [] },
      code: { id: "ks_code", kind: "code", parent_id: null, order: nextOrder(), language: "typescript", content: [{ text: "export const answer: number = 42;" }] },
      equation: { id: "ks_eq", kind: "equation", parent_id: null, order: nextOrder(), content: [{ text: "\\frac{a+b}{2} = \\sqrt{c}" }] },
      file: { id: "ks_audio", kind: "file", parent_id: null, order: nextOrder(), file: audioFile, content: [{ text: "音频说明" }] },
      table: {
        id: "ks_table",
        kind: "table",
        parent_id: null,
        order: nextOrder(),
        content: [],
        table: {
          header_row: true,
          columns: [{ id: "c1", width: 160 }, { id: "c2", width: 200 }],
          rows: {
            r1: { order: 1024, cells: { c1: [{ text: "列一" }], c2: [{ text: "列二" }] } },
            r2: { order: 2048, cells: { c1: [{ text: "值一" }], c2: [{ text: "值二" }] } },
          },
        },
      },
      embed: { id: "ks_embed", kind: "embed", parent_id: null, order: nextOrder(), embed: { provider: "youtube", video_id: "dQw4w9WgXcQ", url: "https://example.com/watch", title: "示例视频" }, content: [] },
      page: { id: "ks_page", kind: "page", parent_id: null, order: nextOrder(), name: "子页引用", content: [{ text: "", mention: { kind: "page", page_id: targetPage.id } }] },
      canvas_card: { id: "ks_card", kind: "canvas_card", parent_id: null, order: nextOrder(), frame: { x: 0, y: 0, w: 280, h: 160, z: 2 }, content: [{ text: "画布卡片标题" }] },
      canvas_group: { id: "ks_group", kind: "canvas_group", parent_id: null, order: nextOrder(), frame: { x: 0, y: 0, w: 460, h: 300, z: -10 }, content: [{ text: "画布分组" }] },
      canvas_shape: { id: "ks_shape", kind: "canvas_shape", parent_id: null, order: nextOrder(), frame: { x: 320, y: 20, w: 200, h: 120, z: 2 }, shape: { kind: "sticky" }, content: [{ text: "便签内容" }] },
      canvas_edge: { id: "ks_edge", kind: "canvas_edge", parent_id: null, order: nextOrder(), edge: { from: "ks_card", to: "ks_shape", arrow: "end", style: "solid" }, content: [{ text: "关联" }] },
      canvas_ink: { id: "ks_ink", kind: "canvas_ink", parent_id: null, order: nextOrder(), frame: { x: 40, y: 200, w: 160, h: 60, z: 20 }, ink: { strokes: [{ id: "s1", points: [[0.1, 0.2], [0.9, 0.8]], width: 3, color: "#111110" }] }, content: [] },
    };

    const mermaidExtra: Block = {
      id: "ks_mermaid",
      kind: "code",
      parent_id: null,
      order: nextOrder(),
      language: "mermaid",
      content: [{ text: "graph LR\n  A[输入] --> B[输出]" }],
    };

    const ksPage = page({
      id: "ks_root",
      title: "全块厨房水槽",
      cover: "dawn",
      block_tree: blockTree(...Object.values(blockSamples), mermaidExtra),
    });

    const ksSource: ExportSource = {
      pages: { ks_root: ksPage, ks_target: targetPage },
      files: { read: async () => new Blob(["stub"]) } as unknown as ExportSource["files"],
      loadPages: async () => {},
    };
    const zipped = await buildExport(ksSource, await exportPages(ksSource, "ks_root"), "html");
    const entries = zipEntries(await zipped.body.arrayBuffer());
    const html = entries.get("全块厨房水槽.html")!;
    expect(html).toBeTruthy();

    // 1. No React SSR error markers.
    expect(html).not.toMatch(/Missing getServerSnapshot|revert to client rendering|data-msg=/);
    // 2. Gradient cover rendered.
    expect(html).toMatch(/class="public-reader__cover"[^>]*linear-gradient/);
    // 3. Mermaid rendered to inline SVG (no empty host).
    expect(html).toContain("<svg");
    expect(html).not.toMatch(/<div class="mermaid__host">\s*<\/div>/);
    // 4. Math rendered to native MathML (both inline & block), zero raw fallback.
    expect((html.match(/<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML"/g) ?? [])).toHaveLength(2);
    expect(html).not.toContain('class="math-fallback');
    // 5. Code syntax highlighted with hljs tokens + styles present.
    expect(html).toContain('class="hljs-keyword"');
    expect(html).toContain(".hljs-keyword");
    // 6. Audio uses native zero-JS <audio controls>, no broken React <button> inside <main>.
    expect(html).toMatch(/<audio\b[^>]*\bcontrols\b/);
    const mainMatch = html.match(/<main>([\s\S]*?)<\/main>/);
    expect(mainMatch).not.toBeNull();
    expect(mainMatch![1]).not.toMatch(/<button\b/);
    // 7. Every `var(--token)` without a fallback used anywhere in the exported HTML
    //    (inline styles or `<style>`) is defined in `<style>` (prevents CSS drift).
    const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
    expect(styleMatch).not.toBeNull();
    const css = styleMatch![1];
    const definedVars = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
    const bareUsedVars = new Set([...html.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)].map((m) => m[1]));
    const missingVars = [...bareUsedVars].filter((name) => !definedVars.has(name));
    expect(missingVars).toEqual([]);
  });
});
