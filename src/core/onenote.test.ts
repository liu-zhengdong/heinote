import { describe, expect, it } from "vitest";
import { MENTION_CHAR } from "./inline-content";
import {
  classifyOneNotePage,
  cleanOneNoteText,
  convertOneNoteSection,
  createOneNoteLinkIndex,
  INTERNAL_ONENOTE_LINK_PREFIX,
  onenoteInkColorHex,
  onenoteStrokeWidthPx,
  resolveOneNoteInternalLinks,
  type OneNoteInkStrokeIr,
  type OneNotePageIr,
  type OneNoteSectionIr,
} from "./onenote";
import type { StoredFile } from "./types";

function makeIdFactory() {
  let seq = 0;
  return () => `id_${++seq}`;
}

function makeRichText(text: string, overrides: Partial<Extract<import("./onenote").OneNoteContentIr, { kind: "rich_text" }>> = {}) {
  return {
    kind: "rich_text" as const,
    text,
    runs: [{ text }],
    alignment: "left" as const,
    note_tags: [],
    math_objects: [],
    embedded_inks: [],
    ...overrides,
  };
}

function makePage(overrides: Partial<OneNotePageIr> = {}): OneNotePageIr {
  return {
    id: "{11111111-1111-1111-1111-111111111111}",
    title: "Test Page",
    level: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    contents: [],
    ...overrides,
  };
}

describe("onenote pure converter", () => {
  it("cleans math noncharacters, vertical tabs, and normalizes ink units & COLORREF", () => {
    expect(cleanOneNoteText("Line 1\u000bLine 2")).toBe("Line 1\nLine 2");
    expect(cleanOneNoteText("𝑓\ufdd0𝑥\ufdef = \ufdd0𝑎\ufdee𝑏\ufdef", true)).toBe("𝑓𝑥 = 𝑎 𝑏");
    // COLORREF 0x002512e7 -> r=0xe7, g=0x12, b=0x25
    expect(onenoteInkColorHex(0x002512e7)).toBe("#e71225");
    expect(onenoteInkColorHex(undefined)).toBe("#111110");
    expect(onenoteStrokeWidthPx(100)).toBeCloseTo(3.78, 2);
  });

  it("classifies pages in auto/canvas/document modes accurately", () => {
    const singleLinear = makePage({
      contents: [
        {
          kind: "outline",
          child_level: 1,
          offset_horizontal: 1,
          offset_vertical: 2,
          is_layout_size_set_by_user: false,
          indents: [],
          items: [{ kind: "element", child_level: 1, lists: [], contents: [makeRichText("Linear prose")], children: [] }],
        },
        {
          kind: "outline",
          child_level: 1,
          offset_horizontal: 1.1,
          offset_vertical: 12,
          is_layout_size_set_by_user: false,
          indents: [],
          items: [{ kind: "element", child_level: 1, lists: [], contents: [makeRichText("Stacked below")], children: [] }],
        },
      ],
    });
    expect(classifyOneNotePage(singleLinear, "auto")).toBe("document");
    expect(classifyOneNotePage(singleLinear, "canvas")).toBe("canvas");

    const sideBySide = makePage({
      contents: [
        {
          kind: "outline",
          child_level: 1,
          offset_horizontal: 1,
          offset_vertical: 2,
          is_layout_size_set_by_user: false,
          indents: [],
          items: [{ kind: "element", child_level: 1, lists: [], contents: [makeRichText("Left column")], children: [] }],
        },
        {
          kind: "outline",
          child_level: 1,
          offset_horizontal: 10,
          offset_vertical: 2,
          is_layout_size_set_by_user: false,
          indents: [],
          items: [{ kind: "element", child_level: 1, lists: [], contents: [makeRichText("Right column")], children: [] }],
        },
      ],
    });
    expect(classifyOneNotePage(sideBySide, "auto")).toBe("canvas");
    expect(classifyOneNotePage(sideBySide, "document")).toBe("document");

    const handwritten = makePage({
      contents: [
        {
          kind: "ink",
          offset_horizontal: 0,
          offset_vertical: 0,
          strokes: [{ points: [[1000, 1000], [2000, 2000]], width: 50, height: 50 }],
        },
      ],
    });
    expect(classifyOneNotePage(handwritten, "auto")).toBe("canvas");
    expect(classifyOneNotePage(handwritten, "document")).toBe("document");
  });

  it("converts headings, nested lists, todos, tables, images, and attachments in document mode", () => {
    const imgFile: StoredFile = { path: "files/img.png", name: "img.png", size: 100, type: "image/png", owner: "u1" };
    const docFile: StoredFile = { path: "files/spec.docx", name: "spec.docx", size: 200, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", owner: "u1" };
    const section: OneNoteSectionIr = {
      display_name: "Docs",
      file_identity: "sec1",
      warnings: [],
      pages: [
        makePage({
          title: "Specs",
          recognized_lines: ["Draft OCR"],
          contents: [
            {
              kind: "outline",
              child_level: 1,
              offset_horizontal: 1,
              offset_vertical: 2,
              is_layout_size_set_by_user: false,
              indents: [],
              items: [
                {
                  kind: "element",
                  child_level: 1,
                  lists: [],
                  contents: [makeRichText("Overview", { style_id: "h2" })],
                  children: [],
                },
                {
                  kind: "element",
                  child_level: 1,
                  lists: [{ list_format: "\ufffd\u0000.", bold: false, italic: false }],
                  contents: [makeRichText("Step one")],
                  children: [
                    {
                      kind: "element",
                      child_level: 2,
                      lists: [{ list_format: "•", bold: false, italic: false }],
                      contents: [makeRichText("Detail")],
                      children: [],
                    },
                  ],
                },
                {
                  kind: "element",
                  child_level: 1,
                  lists: [],
                  contents: [makeRichText("Done task", { note_tags: [{ shape: "BlueCheckBox", completed: true, disabled: false, task_tag: false }] })],
                  children: [],
                },
                {
                  kind: "element",
                  child_level: 1,
                  lists: [],
                  contents: [
                    {
                      kind: "table",
                      rows: 2,
                      cols: 2,
                      borders_visible: true,
                      col_widths: [2, 3],
                      note_tags: [],
                      contents: [
                        [
                          { background_color: "#e7f3f8", elements: [{ child_level: 1, lists: [], contents: [makeRichText("Col A")], children: [] }] },
                          { elements: [{ child_level: 1, lists: [], contents: [makeRichText("Col B")], children: [] }] },
                        ],
                        [
                          { elements: [{ child_level: 1, lists: [], contents: [makeRichText("1")], children: [] }] },
                          { elements: [{ child_level: 1, lists: [], contents: [makeRichText("2")], children: [] }] },
                        ],
                      ],
                    },
                    {
                      kind: "image",
                      blob_id: 1,
                      filename: "img.png",
                      extension: "png",
                      is_background: false,
                      note_tags: [],
                    },
                    {
                      kind: "embedded_file",
                      blob_id: 2,
                      filename: "spec.docx",
                      file_type: "unknown",
                      size: 200,
                      note_tags: [],
                    },
                  ],
                  children: [],
                },
              ],
            },
            {
              kind: "ink",
              strokes: [{ points: [[100, 100], [500, 500]], width: 35, height: 35 }],
            },
          ],
        }),
      ],
    };

    const res = convertOneNoteSection(section, {
      mode: "document",
      sectionPageId: "sec_page",
      idFactory: makeIdFactory(),
      resolveBlob: (id) => (id === 1 ? imgFile : id === 2 ? docFile : undefined),
    });

    expect(res.documentPages).toBe(1);
    expect(res.attachments).toBe(2);
    expect(res.warnings).toHaveLength(1);
    expect(res.warnings[0]).toContain("手写墨迹");

    const blocks = res.pages[0].blocks;
    expect(blocks.map((b) => b.kind)).toEqual(["heading2", "numbered", "bullet", "todo", "table", "text", "file", "quote"]);
    const numbered = blocks.find((b) => b.kind === "numbered")!;
    const nestedBullet = blocks.find((b) => b.kind === "bullet")!;
    expect(nestedBullet.parent_id).toBe(numbered.id);
    expect(blocks.find((b) => b.kind === "todo")?.checked).toBe(true);
    expect(blocks.find((b) => b.kind === "text")?.content[0]?.mention?.kind).toBe("image");
    expect(blocks.find((b) => b.kind === "file")?.file?.path).toBe("files/spec.docx");
    expect(blocks.find((b) => b.kind === "quote")?.content[0]?.text).toContain("Draft OCR");
  });

  it("packs > 64 ink strokes across multiple canvas_ink blocks and positions cards", () => {
    const strokes: OneNoteInkStrokeIr[] = Array.from({ length: 70 }, (_, idx) => ({
      points: [[1000 + idx * 100, 1000], [1100 + idx * 100, 1400]],
      width: 100,
      height: 100,
      color: 0x002512e7,
    }));
    const section: OneNoteSectionIr = {
      display_name: "Sketch",
      file_identity: "s2",
      warnings: [],
      pages: [
        makePage({
          contents: [
            {
              kind: "outline",
              child_level: 1,
              offset_horizontal: 2,
              offset_vertical: 4,
              layout_max_width: 6,
              is_layout_size_set_by_user: true,
              indents: [],
              items: [{ kind: "element", child_level: 1, lists: [], contents: [makeRichText("Note Card")], children: [] }],
            },
            {
              kind: "ink",
              offset_horizontal: 0,
              offset_vertical: 0,
              strokes,
            },
          ],
        }),
      ],
    };

    const res = convertOneNoteSection(section, {
      mode: "auto",
      sectionPageId: "sec_sketch",
      idFactory: makeIdFactory(),
      resolveBlob: () => undefined,
    });

    expect(res.canvasPages).toBe(1);
    const page = res.pages[0];
    expect(page.kind).toBe("canvas");
    expect(page.canvas).toEqual({ background: "dot" });

    const cards = page.blocks.filter((b) => b.kind === "canvas_card");
    const inks = page.blocks.filter((b) => b.kind === "canvas_ink");
    expect(cards).toHaveLength(1);
    expect(inks).toHaveLength(2);
    expect(inks[0].ink?.strokes).toHaveLength(64);
    expect(inks[1].ink?.strokes).toHaveLength(6);
    expect(inks[0].ink?.strokes[0].color).toBe("#e71225");
    expect(cards[0].frame?.x).toBeGreaterThanOrEqual(48);
    const childText = page.blocks.find((b) => b.parent_id === cards[0].id);
    expect(childText?.content[0].text).toBe("Note Card");
  });

  it("nests subpages by page.level and resolves onenote: internal links across sections", () => {
    const linkIndex = createOneNoteLinkIndex();
    const idFactory = makeIdFactory();
    const sec1: OneNoteSectionIr = {
      display_name: "Alpha",
      file_identity: "a",
      warnings: [],
      pages: [
        makePage({
          id: "{AAAA0000-0000-0000-0000-000000000001}",
          title: "Parent",
          level: 1,
          contents: [
            {
              kind: "outline",
              child_level: 1,
              is_layout_size_set_by_user: false,
              indents: [],
              items: [{
                kind: "element",
                child_level: 1,
                lists: [],
                contents: [makeRichText("Go Target Missing", {
                  runs: [
                    { text: "Go Target", link: "onenote:#Target&section-id={B}&page-id={bbbb0000-0000-0000-0000-000000000002}&end" },
                    { text: " " },
                    { text: "Missing", link: "onenote:#NoSuchPage&end" },
                  ],
                })],
                children: [],
              }],
            },
          ],
        }),
        makePage({ id: "{AAAA0000-0000-0000-0000-000000000002}", title: "Child", level: 2 }),
        makePage({ id: "{AAAA0000-0000-0000-0000-000000000003}", title: "Grandchild", level: 3 }),
        makePage({ id: "{AAAA0000-0000-0000-0000-000000000004}", title: "Sibling Root", level: 1 }),
      ],
    };
    const sec2: OneNoteSectionIr = {
      display_name: "Beta",
      file_identity: "b",
      warnings: [],
      pages: [
        makePage({ id: "{BBBB0000-0000-0000-0000-000000000002}", title: "Target", level: 1 }),
      ],
    };

    const r1 = convertOneNoteSection(sec1, { mode: "document", sectionPageId: "sec_a", idFactory, resolveBlob: () => undefined, linkIndex });
    const r2 = convertOneNoteSection(sec2, { mode: "document", sectionPageId: "sec_b", idFactory, resolveBlob: () => undefined, linkIndex });

    expect(r1.pages[0].parentId).toBe("sec_a");
    expect(r1.pages[1].parentId).toBe(r1.pages[0].id);
    expect(r1.pages[2].parentId).toBe(r1.pages[1].id);
    expect(r1.pages[3].parentId).toBe("sec_a");

    const allPages = [...r1.pages, ...r2.pages];
    const unresolved: string[] = [];
    const linkCount = resolveOneNoteInternalLinks(allPages, linkIndex, unresolved);
    expect(linkCount).toBe(1);
    expect(unresolved).toEqual(["Missing"]);

    const runs = r1.pages[0].blocks[0].content;
    expect(runs[0]).toEqual({ text: MENTION_CHAR, mention: { kind: "page", page_id: r2.pages[0].id } });
    expect(runs[1].text).toBe(" Missing");
    expect(runs.some((r) => r.marks?.link?.startsWith(INTERNAL_ONENOTE_LINK_PREFIX))).toBe(false);
  });
});
