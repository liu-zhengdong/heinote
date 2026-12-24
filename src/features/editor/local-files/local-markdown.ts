import { BLOCK_ORDER_STEP, createBlock, newPage } from "../../../core/block-tree";
import { blockTreeToMarkdown, readableDescriber } from "../../../core/export-markdown";
import { MENTION_CHAR } from "../../../core/inline-content";
import { markdownInlineToContent } from "../../../core/inline-markdown";
import { markdownToBlockTree } from "../../../core/markdown-blocks";
import type { BlockTree, InlineContent, NotePage, StoredFile } from "../../../core/types";

const FRONTMATTER_BLOCK = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/;
const WIKI_IMAGE_EMBED = /!\[\[([^\]|\n]+?)(?:\|([^\]\n]*))?\]\]/g;
const LOCAL_ASSET_PREFIX = "files/__local__/";

function encodeUtf8Base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeUtf8Base64Url(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

export interface LocalMarkdownMeta {
  bom: string;
  eol: "\r\n" | "\n";
  frontmatter: string;
  trailingNewline: boolean;
}

export interface ParsedLocalMarkdown {
  page: NotePage;
  meta: LocalMarkdownMeta;
  initialSerialized: string;
}

function isExternalHref(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return lower.startsWith("http://")
    || lower.startsWith("https://")
    || lower.startsWith("data:")
    || lower.startsWith("mailto:")
    || lower.startsWith("//")
    || lower.startsWith("#");
}

function imageMimeFromRef(ref: string): string | null {
  const cleaned = ref.trim().replace(/^<|>$/g, "").split(/[?#]/, 1)[0] ?? "";
  const dot = cleaned.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = cleaned.slice(dot).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

function baseNameOfRef(ref: string): string {
  const cleaned = ref.trim().replace(/^<|>$/g, "").split(/[?#]/, 1)[0] ?? "";
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || "image";
}

export function buildLocalAssetPath(fileId: string, rawRef: string): string {
  const encoded = encodeUtf8Base64Url(rawRef.trim());
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length; i += 80) chunks.push(encoded.slice(i, i + 80));
  return `${LOCAL_ASSET_PREFIX}${fileId}/${chunks.join("/")}`;
}

export function extractLocalAssetRef(storedPath: string): string | null {
  if (!storedPath.startsWith(LOCAL_ASSET_PREFIX)) return null;
  const rest = storedPath.slice(LOCAL_ASSET_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const encoded = rest.slice(slash + 1).replace(/\//g, "");
  return encoded ? decodeUtf8Base64Url(encoded) : null;
}

export function resolveLocalAssetHttpUrl(storedPath: string): string | null {
  if (!storedPath.startsWith(LOCAL_ASSET_PREFIX)) return null;
  const rest = storedPath.slice(LOCAL_ASSET_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const fileId = rest.slice(0, slash);
  const ref = decodeUtf8Base64Url(rest.slice(slash + 1).replace(/\//g, ""));
  if (!fileId || !ref) return null;
  return `/api/desktop/local-files/${encodeURIComponent(fileId)}/asset?ref=${encodeURIComponent(ref)}`;
}

export function parseLocalMarkdown(
  fileId: string,
  fileName: string,
  rawText: string,
  idFactory: () => string,
): ParsedLocalMarkdown {
  const bom = rawText.startsWith("\uFEFF") ? "\uFEFF" : "";
  const withoutBom = bom ? rawText.slice(1) : rawText;
  const eol: "\r\n" | "\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const normalized = withoutBom.replace(/\r\n?/g, "\n");
  const trailingNewline = normalized.endsWith("\n");

  const fmMatch = FRONTMATTER_BLOCK.exec(normalized);
  const frontmatter = fmMatch ? fmMatch[0] : "";
  const bodyRaw = frontmatter ? normalized.slice(frontmatter.length) : normalized;

  // Convert Obsidian-style `![[img.png]]` for local relative images into standard Markdown images.
  const bodyWithStdImages = bodyRaw.replace(WIKI_IMAGE_EMBED, (whole, target: string, alt?: string) => {
    const ref = target.trim();
    if (!ref || isExternalHref(ref) || !imageMimeFromRef(ref)) return whole;
    const label = (alt ?? "").trim() || baseNameOfRef(ref);
    return `![${label}](${ref})`;
  });

  const inline = (text: string): InlineContent =>
    markdownInlineToContent(text, {
      resolveImage(alt, href) {
        const ref = href.trim().replace(/^<|>$/g, "");
        if (!ref || isExternalHref(ref)) return null;
        const mime = imageMimeFromRef(ref);
        if (!mime) return null;
        const file: StoredFile = {
          path: buildLocalAssetPath(fileId, ref),
          owner: "local",
          name: alt.trim() || baseNameOfRef(ref),
          size: 0,
          type: mime,
        };
        return [{ text: MENTION_CHAR, mention: { kind: "image", file } }];
      },
    });

  let blockTree = markdownToBlockTree(bodyWithStdImages, idFactory, inline);
  if (!Object.keys(blockTree.by_id).length) {
    const emptyBlock = createBlock(idFactory(), "text", { parent_id: null, order: BLOCK_ORDER_STEP });
    blockTree = { by_id: { [emptyBlock.id]: emptyBlock } };
  }

  const page = newPage(`local:${fileId}`, "document", null, { author: "local", now: new Date().toISOString() }, idFactory());
  page.title = fileName;
  page.block_tree = blockTree;

  const meta: LocalMarkdownMeta = { bom, eol, frontmatter, trailingNewline };
  const initialSerialized = serializeLocalMarkdown(blockTree, meta);
  return { page, meta, initialSerialized };
}

export function serializeLocalMarkdown(blockTree: BlockTree, meta: LocalMarkdownMeta): string {
  const describe = readableDescriber(() => "");
  const body = blockTreeToMarkdown(
    blockTree,
    () => "",
    (file) => extractLocalAssetRef(file.path) ?? encodeURI(file.name || "file"),
    describe,
  );
  const combined = `${meta.frontmatter}${body}${meta.trailingNewline && !body.endsWith("\n") ? "\n" : ""}`;
  const withEol = meta.eol === "\r\n" ? combined.replace(/\n/g, "\r\n") : combined;
  return `${meta.bom}${withEol}`;
}
