import { describe, expect, it } from "vitest";
import { orderedBlocks } from "./block-tree";
import { inlinePlainText } from "./inline-content";
import {
  isMarkdownFileName,
  markdownTitleFromFileName,
  prepareMarkdownPage,
  stripYamlFrontmatter,
} from "./markdown-import";

describe("markdown-import", () => {
  it("recognizes .md and .markdown file names", () => {
    expect(isMarkdownFileName("note.md")).toBe(true);
    expect(isMarkdownFileName("README.MD")).toBe(true);
    expect(isMarkdownFileName("guide.markdown")).toBe(true);
    expect(isMarkdownFileName("image.png")).toBe(false);
    expect(isMarkdownFileName("archive.zip")).toBe(false);
  });

  it("derives title from filename and strips paths and extension", () => {
    expect(markdownTitleFromFileName("C:\\Users\\demo\\周报 2026.md")).toBe("周报 2026");
    expect(markdownTitleFromFileName("/tmp/architecture.markdown")).toBe("architecture");
    expect(markdownTitleFromFileName(".md")).toBe("未命名笔记");
  });

  it("strips BOM, YAML frontmatter, and duplicate leading H1 matching the title", () => {
    let seq = 0;
    const raw = "\uFEFF---\ntitle: ignored\ntags: [a, b]\n---\n\n# 设计笔记\n\n第一段 [官网](www.example.com) 和 [邮件](mailto:hi@example.com)。\n";
    const { title, blockTree } = prepareMarkdownPage("设计笔记.md", raw, () => `b${++seq}`);
    expect(title).toBe("设计笔记");
    const blocks = orderedBlocks(blockTree, null);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].kind).toBe("text");
    expect(blocks[0].content).toEqual([
      { text: "第一段 " },
      { text: "官网", marks: { link: "https://www.example.com" } },
      { text: " 和 " },
      { text: "邮件", marks: { link: "mailto:hi@example.com" } },
      { text: "。" },
    ]);
  });

  it("preserves a leading H1 when it differs from the filename", () => {
    let seq = 0;
    const { title, blockTree } = prepareMarkdownPage("draft.md", "# 实际章节\n\n正文内容", () => `b${++seq}`);
    expect(title).toBe("draft");
    const blocks = orderedBlocks(blockTree, null);
    expect(blocks.map((b) => [b.kind, inlinePlainText(b.content)])).toEqual([
      ["heading1", "实际章节"],
      ["text", "正文内容"],
    ]);
  });

  it("handles empty markdown files without producing an empty block tree", () => {
    let seq = 0;
    const { title, blockTree } = prepareMarkdownPage("empty.md", "---\nfoo: bar\n---\n", () => `b${++seq}`);
    expect(title).toBe("empty");
    expect(Object.keys(blockTree.by_id).length).toBeGreaterThan(0);
    expect(stripYamlFrontmatter("plain --- line")).toBe("plain --- line");
  });
});
