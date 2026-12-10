import { describe, expect, it } from "vitest";
import { linkTypedAddress } from "./autolink";
import { orderedBlocks } from "./block-tree";
import { blockTreeToMarkdown } from "./export-markdown";
import { createId } from "./ids";
import { inlinePlainText, MENTION_CHAR } from "./inline-content";
import { collapseInlineMarkdown, markdownInlineToContent, mentionQueryAt, slashQueryAt } from "./inline-markdown";
import { markdownToBlockTree } from "./markdown-blocks";

describe("markdownInlineToContent", () => {
  it("decodes entities as a renderer shows them", () => {
    const content = markdownInlineToContent("&emsp;&emsp;段落正文 &amp; 附注");
    expect(inlinePlainText(content)).toBe("  段落正文 & 附注");
  });

  it("keeps entities literal inside code, as Markdown does", () => {
    const content = markdownInlineToContent("`&emsp;` 与 &emsp;");
    expect(content.find((run) => run.marks?.code)?.text).toBe("&emsp;");
    expect(inlinePlainText(content)).toBe("&emsp; 与  ");
  });

  it("decodes a link's words and address", () => {
    const content = markdownInlineToContent("[A &amp; B](https://x.test/?a&amp;b)");
    expect(content).toEqual([{ text: "A & B", marks: { link: "https://x.test/?a&b" } }]);
  });

  it("reads &emsp; paragraphs in pasted multi-line Markdown", () => {
    const tree = markdownToBlockTree("标题\n\n&emsp;&emsp;第一段正文。\n\n&emsp;&emsp;第二段正文。", () => createId("block"));
    const texts = Object.values(tree.by_id).map((block) => inlinePlainText(block.content));
    expect(texts).toContain("标题");
    expect(texts).toContain("  第一段正文。");
    expect(texts).toContain("  第二段正文。");
  });

  it("keeps entities literal inside a fenced code block", () => {
    const tree = markdownToBlockTree("```\n&amp;\n```", () => createId("block"));
    expect(inlinePlainText(Object.values(tree.by_id)[0].content)).toBe("&amp;");
  });

  it("round-trips Markdown headings H1 through H5", () => {
    const source = "# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five";
    const tree = markdownToBlockTree(source, () => createId("block"));
    const blocks = orderedBlocks(tree, null);
    expect(blocks.map((block) => [block.kind, inlinePlainText(block.content)])).toEqual([
      ["heading1", "One"],
      ["heading2", "Two"],
      ["heading3", "Three"],
      ["heading4", "Four"],
      ["heading5", "Five"],
    ]);
    expect(blockTreeToMarkdown(tree, () => "")).toBe("# One\n## Two\n### Three\n#### Four\n##### Five");
  });
});

describe("mentionQueryAt", () => {
  it("reads a [[ query up to the caret", () => {
    expect(mentionQueryAt("see [[tar", 9)).toEqual({ from: 4, query: "tar", trigger: "[[" });
    expect(mentionQueryAt("see [[", 6)).toEqual({ from: 4, query: "", trigger: "[[" });
  });

  it("reads a 【【 query — the auto-closed 【【】 a Chinese keyboard types", () => {
    expect(mentionQueryAt("see 【【tar】", 9)).toEqual({ from: 4, query: "tar", trigger: "[[" });
    expect(mentionQueryAt("【【】", 2)).toEqual({ from: 0, query: "", trigger: "[[" });
  });

  it("rejects a query holding a closer", () => {
    expect(mentionQueryAt("see [[ta]r", 10)).toBeNull();
    expect(mentionQueryAt("see 【【ta】r", 11)).toBeNull();
    expect(mentionQueryAt("see [[a]a", 9)).toBeNull();
  });

  it("keeps single-bracket text literal", () => {
    expect(mentionQueryAt("see 【note】", 11)).toBeNull();
    expect(mentionQueryAt("see [link]", 10)).toBeNull();
  });

  it("recovers enclosed words when the caret sits after [[ / 【【 or mid-word", () => {
    expect(mentionQueryAt("【【Softmax】", 2)).toEqual({ from: 0, query: "Softmax", trigger: "[[" });
    expect(mentionQueryAt("【【Softmax】", 6)).toEqual({ from: 0, query: "Softmax", trigger: "[[" });
    expect(mentionQueryAt("see 【【Softmax】", 6)).toEqual({ from: 4, query: "Softmax", trigger: "[[" });
    expect(mentionQueryAt("[[Softmax]]", 2)).toEqual({ from: 0, query: "Softmax", trigger: "[[" });
    expect(mentionQueryAt("see 【【 Softmax】", 6)).toEqual({ from: 4, query: "", trigger: "[[" });
    expect(mentionQueryAt("see 【【hello [tag]", 6)).toEqual({ from: 4, query: "", trigger: "[[" });
  });

  it("supports fullwidth ＠, Chinese prose before @, and mixed/fullwidth brackets", () => {
    expect(mentionQueryAt("参考@架构设计", 7)).toEqual({ from: 2, query: "架构设计", trigger: "@" });
    expect(mentionQueryAt("（＠今天", 4)).toEqual({ from: 1, query: "今天", trigger: "@" });
    expect(mentionQueryAt("alice@example.com", 17)).toBeNull();
    expect(mentionQueryAt("user.name@test", 14)).toBeNull();
    expect(mentionQueryAt("看 [【笔记", 6)).toEqual({ from: 2, query: "笔记", trigger: "[[" });
    expect(mentionQueryAt("看 ［［笔记］", 6)).toEqual({ from: 2, query: "笔记", trigger: "[[" });
  });
});

describe("collapseInlineMarkdown (Chinese IME & fullwidth)", () => {
  it("collapses Chinese middot ·, fullwidth ｀, and mixed backtick delimiters into inline code", () => {
    for (const typed of ["`code`", "·code·", "｀code｀", "·npm test`", "`配置文件·"]) {
      const collapsed = collapseInlineMarkdown([{ text: typed }], typed.length);
      expect(collapsed).not.toBeNull();
      expect(collapsed!.content).toEqual([{ text: typed.slice(1, -1), marks: { code: true } }]);
      expect(collapsed!.caret).toBe(typed.length - 2);
    }
  });

  it("avoids collapsing middot separators with surrounding spaces, empty pairs, or pasted middots", () => {
    expect(collapseInlineMarkdown([{ text: "2026 · 标签 ·" }], "2026 · 标签 ·".length)).toBeNull();
    expect(collapseInlineMarkdown([{ text: "··" }], 2)).toBeNull();
    expect(collapseInlineMarkdown([{ text: "``" }], 2)).toBeNull();
    // Pasting/importing keeps prose middots literal.
    expect(markdownInlineToContent("列奥纳多·达·芬奇 与 ·code·")).toEqual([
      { text: "列奥纳多·达·芬奇 与 ·code·" },
    ]);
  });

  it("eats an orphan auto-paired trailing delimiter while preserving a paired following span", () => {
    const autoPaired = collapseInlineMarkdown([{ text: "·foo··" }], 5);
    expect(autoPaired).not.toBeNull();
    expect(autoPaired!.content).toEqual([{ text: "foo", marks: { code: true } }]);
    expect(autoPaired!.caret).toBe(3);

    const pairedNext = collapseInlineMarkdown([{ text: "·foo··bar·" }], 5);
    expect(pairedNext).not.toBeNull();
    expect(pairedNext!.content).toEqual([
      { text: "foo", marks: { code: true } },
      { text: "·bar·" },
    ]);
  });

  it("collapses fullwidth bold, italic, bold-italic, and strikethrough without touching Chinese dashes", () => {
    expect(collapseInlineMarkdown([{ text: "＊＊重点＊＊" }], 6)?.content).toEqual([
      { text: "重点", marks: { bold: true } },
    ]);
    expect(collapseInlineMarkdown([{ text: "*＊混输＊*" }], 6)?.content).toEqual([
      { text: "混输", marks: { bold: true } },
    ]);
    expect(collapseInlineMarkdown([{ text: "＿＿强调＿＿" }], 6)?.content).toEqual([
      { text: "强调", marks: { bold: true } },
    ]);
    expect(collapseInlineMarkdown([{ text: "～～过时～～" }], 6)?.content).toEqual([
      { text: "过时", marks: { strike: true } },
    ]);
    expect(collapseInlineMarkdown([{ text: "＊斜体＊" }], 4)?.content).toEqual([
      { text: "斜体", marks: { italic: true } },
    ]);
    expect(collapseInlineMarkdown([{ text: "＊＊＊强斜＊＊＊" }], 8)?.content).toEqual([
      { text: "强斜", marks: { bold: true, italic: true } },
    ]);
    // Normal Chinese em-dash pairs must never turn into bold/italic.
    expect(collapseInlineMarkdown([{ text: "这是——注释——说明" }], 8)).toBeNull();
  });

  it("skips ranges that already contain code or mentions, and respects equation: false", () => {
    expect(collapseInlineMarkdown([{ text: "*a*", marks: { code: true } }], 3)).toBeNull();
    expect(
      collapseInlineMarkdown(
        [
          { text: "*" },
          { text: MENTION_CHAR, mention: { kind: "date", date: "2026-12-08" } },
          { text: "*" },
        ],
        3,
      ),
    ).toBeNull();
    expect(collapseInlineMarkdown([{ text: "$x+1$" }], 5, { equation: false })).toBeNull();
    expect(collapseInlineMarkdown([{ text: "·x+1·" }], 5, { equation: false })?.content).toEqual([
      { text: "x+1", marks: { code: true } },
    ]);
  });
});

describe("slashQueryAt (Chinese IME)", () => {
  it("opens on /, Chinese ideographic comma 、, and fullwidth ／ at line start or after space", () => {
    expect(slashQueryAt("、表格", 3)).toEqual({ from: 0, query: "表格" });
    expect(slashQueryAt("／待办", 3)).toEqual({ from: 0, query: "待办" });
    expect(slashQueryAt("插入 、公式", 6)).toEqual({ from: 3, query: "公式" });
    expect(slashQueryAt("苹果、香蕉", 5)).toBeNull();
    expect(slashQueryAt("1、", 2)).toBeNull();
  });
});

describe("linkTypedAddress (Chinese punctuation)", () => {
  it("links a URL when terminated by Chinese sentence or closing punctuation", () => {
    const linked = linkTypedAddress([{ text: "参考https://example.com。" }], "参考https://example.com。".length);
    expect(linked).toEqual([
      { text: "参考" },
      { text: "https://example.com", marks: { link: "https://example.com" } },
      { text: "。" },
    ]);

    // A second URL on the same line after an already-linked URL still links.
    const second = linkTypedAddress(
      [
        { text: "https://a.test", marks: { link: "https://a.test" } },
        { text: "，再看https://b.test，" },
      ],
      "https://a.test，再看https://b.test，".length,
    );
    expect(second?.some((run) => run.text === "https://b.test" && run.marks?.link === "https://b.test")).toBe(true);
  });
});

describe("markdown links ([label](href)) and mailto:", () => {
  it("parses http(s), www., mailto:, balanced-paren URLs, and underscores inside URLs", () => {
    expect(markdownInlineToContent("[百度](www.baidu.com)")).toEqual([
      { text: "百度", marks: { link: "https://www.baidu.com" } },
    ]);
    expect(markdownInlineToContent("[联系我](mailto:alice@example.com)")).toEqual([
      { text: "联系我", marks: { link: "mailto:alice@example.com" } },
    ]);
    expect(markdownInlineToContent("[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
      { text: "Wiki", marks: { link: "https://en.wikipedia.org/wiki/Foo_(bar)" } },
    ]);
    expect(markdownInlineToContent("[Docs](https://example.com/_api_/v1)")).toEqual([
      { text: "Docs", marks: { link: "https://example.com/_api_/v1" } },
    ]);
    expect(markdownInlineToContent("[**粗体链接**](https://example.com)")).toEqual([
      { text: "粗体链接", marks: { bold: true, link: "https://example.com" } },
    ]);
    // Unsafe schemes remain literal text.
    expect(markdownInlineToContent("[xss](javascript:alert(1))")).toEqual([
      { text: "[xss](javascript:alert(1))" },
    ]);
  });

  it("collapses [label](href) while typing, including www., mailto:, fullwidth brackets, and pasted URLs", () => {
    const typed = "查看 [Google](https://google.com)";
    const collapsed = collapseInlineMarkdown([{ text: typed }], typed.length);
    expect(collapsed).not.toBeNull();
    expect(collapsed!.content).toEqual([
      { text: "查看 " },
      { text: "Google", marks: { link: "https://google.com" } },
    ]);
    expect(collapsed!.caret).toBe("查看 Google".length);
    expect(collapsed!.resume.marks).toBeUndefined();

    const wwwTyped = "[百度](www.baidu.com)";
    expect(collapseInlineMarkdown([{ text: wwwTyped }], wwwTyped.length)?.content).toEqual([
      { text: "百度", marks: { link: "https://www.baidu.com" } },
    ]);

    const mailTyped = "[发邮件](mailto:bob@example.com)";
    expect(collapseInlineMarkdown([{ text: mailTyped }], mailTyped.length)?.content).toEqual([
      { text: "发邮件", marks: { link: "mailto:bob@example.com" } },
    ]);

    const imeTyped = "【维基】（https://en.wikipedia.org/wiki/Foo_(bar)）";
    expect(collapseInlineMarkdown([{ text: imeTyped }], imeTyped.length)?.content).toEqual([
      { text: "维基", marks: { link: "https://en.wikipedia.org/wiki/Foo_(bar)" } },
    ]);

    // Pasting a URL inside `[label](` already linkifies the URL run; typing `)` still collapses.
    const pastedUrl = collapseInlineMarkdown(
      [
        { text: "[官网](" },
        { text: "https://example.com", marks: { link: "https://example.com" } },
        { text: ")" },
      ],
      "[官网](https://example.com)".length,
    );
    expect(pastedUrl?.content).toEqual([
      { text: "官网", marks: { link: "https://example.com" } },
    ]);

    // Eats an orphan auto-paired closing parenthesis right after the caret.
    const autoPaired = collapseInlineMarkdown([{ text: "[官网](https://example.com))" }], "[官网](https://example.com)".length);
    expect(autoPaired?.content).toEqual([
      { text: "官网", marks: { link: "https://example.com" } },
    ]);
  });

  it("never collapses plain notes, image syntax, double-bracket mentions, or unsafe schemes while typing", () => {
    expect(collapseInlineMarkdown([{ text: "[注](见下文)" }], "[注](见下文)".length)).toBeNull();
    expect(collapseInlineMarkdown([{ text: "![图](https://example.com/a.png)" }], "![图](https://example.com/a.png)".length)).toBeNull();
    expect(collapseInlineMarkdown([{ text: "[[页](https://example.com)" }], "[[页](https://example.com)".length)).toBeNull();
    expect(collapseInlineMarkdown([{ text: "[bad](javascript:alert(1))" }], "[bad](javascript:alert(1))".length)).toBeNull();
  });
});
