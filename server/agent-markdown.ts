import { isImageType, validStoredFilePath } from "../src/core/files.ts";
import { MENTION_CHAR } from "../src/core/inline-content.ts";
import { markdownInlineToContent } from "../src/core/inline-markdown.ts";
import { markdownToBlockTree, type ResolveFileLine } from "../src/core/markdown-blocks.ts";
import type { BlockTree, InlineContent, StoredFile } from "../src/core/types.ts";
import { fail, type Actor, type Store } from "./store.ts";

const FILE_API_PREFIX = "/api/v1/files/";
const STANDALONE_IMAGE_LINE = /^!\[([^\]\n]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)\s*$/;
const STANDALONE_FILE_LINE = /^\[([^\]\n]+)\]\(([^\s)]+)\)(?:\s+(.*))?$/;

/** Resolves an attachment reference written in Agent Markdown (`/api/v1/files/<scope>?path=...`
 *  or `files/...`) against `store.files` in `scope`. Returns `undefined` for external URLs. */
export function resolveAgentFileHref(
  store: Store,
  who: Actor,
  scope: string,
  rawHref: string,
  altName: string,
): StoredFile | undefined {
  let filePath: string | undefined;
  if (rawHref.startsWith(FILE_API_PREFIX)) {
    let parsed: URL;
    try {
      parsed = new URL(rawHref, "http://local");
    } catch {
      fail(400, "附件路径无效。", "bad_request");
    }
    const rawScope = parsed.pathname.slice(FILE_API_PREFIX.length);
    if (!rawScope || rawScope.includes("/")) fail(400, "附件路径无效。", "bad_request");
    let urlScope: string;
    try {
      urlScope = decodeURIComponent(rawScope);
    } catch {
      fail(400, "附件路径无效。", "bad_request");
    }
    const resolvedScope = store.scope(who, urlScope);
    if (resolvedScope !== scope) fail(400, "附件必须属于目标空间。", "bad_request");
    filePath = parsed.searchParams.get("path") ?? "";
  } else if (rawHref.startsWith("files/")) {
    try {
      filePath = decodeURIComponent(rawHref);
    } catch {
      filePath = rawHref;
    }
  } else {
    return undefined;
  }

  if (!filePath || !validStoredFilePath(filePath)) {
    fail(400, "附件路径无效。", "bad_request");
  }
  const known = store.one("SELECT type,size FROM files WHERE scope=? AND path=?", scope, filePath);
  if (!known) fail(400, "附件不存在，或附件元数据不匹配。", "bad_request");
  const name = (altName.trim() || filePath.split("/").at(-1) || "file").slice(0, 255);
  return {
    path: filePath,
    owner: who.user.id,
    ...(scope.startsWith("user:") ? {} : { space: scope }),
    name,
    size: Number(known.size),
    type: String(known.type),
  };
}

/** Parses Agent-supplied Markdown into a HeiNote `BlockTree`, turning references to
 *  uploaded space attachments into inline image mentions or standalone file blocks. */
export function agentMarkdownToBlockTree(
  store: Store,
  who: Actor,
  scope: string,
  markdown: string,
  idFactory: () => string,
): BlockTree {
  const inline = (text: string): InlineContent =>
    markdownInlineToContent(text, {
      resolveImage(alt, href) {
        const file = resolveAgentFileHref(store, who, scope, href, alt);
        if (!file) return null;
        if (!isImageType(file.type)) {
          fail(400, "行内图片语法仅支持图片附件；非图片附件请独占一行或使用 [名称](链接)。", "bad_request");
        }
        return [{ text: MENTION_CHAR, mention: { kind: "image", file } }];
      },
      resolveLink(label, href) {
        const file = resolveAgentFileHref(store, who, scope, href, label);
        if (!file) return null;
        return [{ text: MENTION_CHAR, mention: { kind: "file", file } }];
      },
    });

  const resolveFileLine: ResolveFileLine = (line) => {
    const imgMatch = STANDALONE_IMAGE_LINE.exec(line);
    if (imgMatch) {
      const file = resolveAgentFileHref(store, who, scope, imgMatch[2], imgMatch[1]);
      if (file && !isImageType(file.type)) return { file, caption: "" };
      return null;
    }
    const linkMatch = STANDALONE_FILE_LINE.exec(line);
    if (linkMatch) {
      const file = resolveAgentFileHref(store, who, scope, linkMatch[2], linkMatch[1]);
      if (file) return { file, caption: (linkMatch[3] ?? "").trim() };
    }
    return null;
  };

  return markdownToBlockTree(markdown, idFactory, inline, resolveFileLine);
}
