import { describe, expect, it } from "vitest";
import { buildLocalAssetPath, extractLocalAssetRef, parseLocalMarkdown, resolveLocalAssetHttpUrl, serializeLocalMarkdown } from "./local-markdown";

let seq = 0;
const nextId = () => `b_${++seq}`;

describe("local-markdown round-trip preservation", () => {
  it("preserves UTF-8 BOM, YAML frontmatter, CRLF line endings, leading H1, and relative image paths", () => {
    seq = 0;
    const raw = [
      "\uFEFF---",
      "title: 架构说明",
      "tags: [design, local]",
      "---",
      "",
      "# 架构说明",
      "",
      "这是一段正文。",
      "",
      "![示意图](./assets/diagram.png)",
      "",
    ].join("\r\n");

    const parsed = parseLocalMarkdown("lf_0123456789abcdef", "架构说明.md", raw, nextId);
    expect(parsed.meta.bom).toBe("\uFEFF");
    expect(parsed.meta.eol).toBe("\r\n");
    expect(parsed.meta.frontmatter).toContain("title: 架构说明");
    expect(parsed.meta.trailingNewline).toBe(true);

    const blocks = Object.values(parsed.page.block_tree!.by_id);
    // Leading H1 must stay intact inside the editable block tree rather than being stripped.
    expect(blocks.some((b) => b.kind === "heading1" && b.content.some((r) => r.text.includes("架构说明")))).toBe(true);

    // Relative local image resolves to the desktop local-asset endpoint.
    const imageRun = blocks
      .flatMap((b) => b.content)
      .find((run) => run.mention?.kind === "image");
    expect(imageRun?.mention?.kind).toBe("image");
    if (imageRun?.mention?.kind === "image") {
      expect(imageRun.mention.file.path).toBe(buildLocalAssetPath("lf_0123456789abcdef", "./assets/diagram.png"));
      expect(extractLocalAssetRef(imageRun.mention.file.path)).toBe("./assets/diagram.png");
      expect(resolveLocalAssetHttpUrl(imageRun.mention.file.path)).toBe("/api/desktop/local-files/lf_0123456789abcdef/asset?ref=.%2Fassets%2Fdiagram.png");
    }

    const roundTrip = serializeLocalMarkdown(parsed.page.block_tree!, parsed.meta);
    expect(roundTrip.startsWith("\uFEFF---\r\ntitle: 架构说明\r\n")).toBe(true);
    expect(roundTrip).toContain("# 架构说明");
    expect(roundTrip).toContain("![示意图](./assets/diagram.png)");
    expect(roundTrip).toContain("\r\n");
    expect(roundTrip.endsWith("\r\n")).toBe(true);
  });

  it("resolves Obsidian wiki-style relative images and preserves relative paths on serialize", () => {
    seq = 0;
    const raw = "# Demo\n\n![[images/flow.png]]\n";
    const parsed = parseLocalMarkdown("lf_abcdef0123456789", "demo.md", raw, nextId);
    const out = serializeLocalMarkdown(parsed.page.block_tree!, parsed.meta);
    expect(out).toContain("![flow.png](images/flow.png)");
    expect(out.includes("\r\n")).toBe(false);
  });
});
