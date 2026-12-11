import type { Block, InlineContent, NotePage, StoredFile } from "../src/core/types.ts";
import { MENTION_CHAR } from "../src/core/inline-content.ts";
import { fail, type Store } from "./store.ts";

export type SharePresentation = "share" | "site";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const RESERVED_SLUGS = new Set([
  "api",
  "assets",
  "brand",
  "login",
  "logout",
  "register",
  "admin",
  "oauth",
  "mcp",
  "s",
  "sw",
  "manifest",
  "health",
  "files",
  "public",
  "share-target",
  "llms",
]);

export function normalizeSharePresentation(raw: unknown): SharePresentation {
  return raw === "site" ? "site" : "share";
}

/** Validates and normalizes an optional custom short slug for `/s/<slug>`.
 *  Returns `null` when cleared (`null` or empty string). Throws 400 on invalid input. */
export function normalizeShareSlug(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") fail(400, "短链必须是字符串。", "bad_request");
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.length < 2 || normalized.length > 48 || !SLUG_RE.test(normalized) || normalized.includes("--")) {
    fail(400, "短链需为 2–48 位小写字母、数字或单个连字符，且不能以连字符开头或结尾。", "bad_request");
  }
  if (RESERVED_SLUGS.has(normalized)) {
    fail(400, `短链 "${normalized}" 为系统保留名称，请换一个。`, "bad_request");
  }
  return normalized;
}

export function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function inlinePlainText(content: InlineContent | undefined, pagesById: Map<string, { title?: string }>): string {
  if (!Array.isArray(content) || !content.length) return "";
  let out = "";
  for (const run of content) {
    if (!run) continue;
    if (run.mention) {
      if (run.mention.kind === "page") {
        const linked = pagesById.get(run.mention.page_id)?.title?.trim();
        if (linked) out += linked;
      } else if (run.mention.kind === "date") {
        out += run.mention.date;
      } else if (run.mention.kind === "equation") {
        out += run.mention.expression;
      }
      continue;
    }
    const piece = typeof run.text === "string" ? run.text.replaceAll(MENTION_CHAR, "") : "";
    out += piece;
  }
  return out;
}

function orderedBlocks(page: Pick<NotePage, "block_tree">): Block[] {
  const byId = page.block_tree?.by_id;
  if (!byId || typeof byId !== "object") return [];
  const children = new Map<string | null, Block[]>();
  for (const block of Object.values(byId)) {
    if (!block) continue;
    const parent = block.parent_id && byId[block.parent_id] ? block.parent_id : null;
    const list = children.get(parent);
    if (list) list.push(block);
    else children.set(parent, [block]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id));
  }
  const result: Block[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null) => {
    for (const block of children.get(parentId) ?? []) {
      if (visited.has(block.id)) continue;
      visited.add(block.id);
      result.push(block);
      walk(block.id);
    }
  };
  walk(null);
  return result;
}

function clipText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1).trimEnd()}…`;
}

export function extractPageDescription(
  page: Pick<NotePage, "kind" | "title" | "block_tree">,
  pagesById: Map<string, { title?: string }>,
  totalPages: number,
  maxChars = 160,
): string {
  const parts: string[] = [];
  let charCount = 0;
  for (const block of orderedBlocks(page)) {
    if (block.kind === "divider" || block.kind === "file" || block.kind === "table") continue;
    const text = inlinePlainText(block.content, pagesById).replace(/\s+/g, " ").trim();
    if (!text) continue;
    parts.push(text);
    charCount += text.length + 1;
    if (charCount >= maxChars + 24) break;
  }
  if (parts.length) return clipText(parts.join(" "), maxChars);

  const label = page.title?.trim() || "未命名页面";
  if (page.kind === "database") return clipText(`${label} · 多视图公开数据库`, maxChars);
  if (page.kind === "app") return clipText(`${label} · 交互式应用页面`, maxChars);
  if (page.kind === "canvas") return clipText(`${label} · 可视化画布`, maxChars);
  if (totalPages > 1) return clipText(`${label} · 包含 ${totalPages} 个公开页面`, maxChars);
  return clipText(`${label} · 公开页面`, maxChars);
}

function storedFileImagePath(file: StoredFile | undefined | null): string | null {
  if (!file || typeof file !== "object") return null;
  const candidate = typeof file.preview === "string" && file.preview ? file.preview
    : typeof file.path === "string" && file.path ? file.path
    : null;
  if (!candidate) return null;
  if (typeof file.type === "string" && file.type && !file.type.startsWith("image/") && !file.preview) return null;
  return candidate;
}

function firstImagePathInPage(page: Pick<NotePage, "cover_image" | "block_tree">): string | null {
  const cover = storedFileImagePath(page.cover_image);
  if (cover) return cover;
  for (const block of orderedBlocks(page)) {
    if (block.kind === "file") {
      const path = storedFileImagePath(block.file);
      if (path) return path;
    }
    if (Array.isArray(block.content)) {
      for (const run of block.content) {
        if (run?.mention?.kind === "image") {
          const path = storedFileImagePath(run.mention.file);
          if (path) return path;
        }
      }
    }
  }
  return null;
}

export interface PublicShareMetaPayload {
  title: string;
  description: string;
  siteName: string;
  canonicalUrl: string;
  imageUrl: string;
  twitterCard: "summary" | "summary_large_image";
}

export function buildPublicShareMeta(
  store: Store,
  shareKey: string,
  options: {
    pageId?: string;
    origin: string;
    canonicalPath: string;
  },
): PublicShareMetaPayload | null {
  const share = store.shareByKey(shareKey);
  if (!share) return null;
  let published;
  try {
    published = store.published(shareKey);
  } catch {
    return null;
  }
  const pagesById = new Map(published.pages.map((p) => [p.id, p]));
  const root = pagesById.get(String(share.page_id)) ?? published.pages[0];
  if (!root) return null;
  const active = options.pageId && pagesById.has(options.pageId) ? pagesById.get(options.pageId)! : root;

  const presentation = normalizeSharePresentation(share.presentation);
  const rootTitle = root.title?.trim() || "未命名页面";
  const activeTitle = active.title?.trim() || rootTitle;
  const isRoot = active.id === root.id;

  const title = presentation === "site"
    ? (isRoot ? rootTitle : `${activeTitle} · ${rootTitle}`)
    : `${activeTitle} · 小黑笔记`;
  const siteName = presentation === "site" ? rootTitle : "小黑笔记";

  const description = extractPageDescription(active, pagesById, published.pages.length);

  const normalizedOrigin = options.origin.replace(/\/+$/, "");
  const effectiveKey = share.slug ? String(share.slug) : String(share.token);
  const imagePath = firstImagePathInPage(active) ?? (isRoot ? null : firstImagePathInPage(root));
  const imageUrl = imagePath
    ? `${normalizedOrigin}/api/public/${encodeURIComponent(effectiveKey)}/files?path=${encodeURIComponent(imagePath)}`
    : `${normalizedOrigin}/brand/apple-touch-icon.png`;

  const canonicalUrl = `${normalizedOrigin}${options.canonicalPath}`;

  return {
    title,
    description,
    siteName,
    canonicalUrl,
    imageUrl,
    twitterCard: imagePath ? "summary_large_image" : "summary",
  };
}

export function injectPublicShareHead(
  html: string,
  meta: PublicShareMetaPayload,
  options: { bootShareKey?: string } = {},
): string {
  const escapedTitle = escapeHtmlText(meta.title);
  const escapedDesc = escapeHtmlAttr(meta.description);
  const escapedTitleAttr = escapeHtmlAttr(meta.title);
  const escapedSiteName = escapeHtmlAttr(meta.siteName);
  const escapedUrl = escapeHtmlAttr(meta.canonicalUrl);
  const escapedImage = escapeHtmlAttr(meta.imageUrl);

  const extraTags = [
    `<link rel="canonical" href="${escapedUrl}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${escapedSiteName}" />`,
    `<meta property="og:title" content="${escapedTitleAttr}" />`,
    `<meta property="og:description" content="${escapedDesc}" />`,
    `<meta property="og:url" content="${escapedUrl}" />`,
    `<meta property="og:image" content="${escapedImage}" />`,
    `<meta name="twitter:card" content="${meta.twitterCard}" />`,
    `<meta name="twitter:title" content="${escapedTitleAttr}" />`,
    `<meta name="twitter:description" content="${escapedDesc}" />`,
    `<meta name="twitter:image" content="${escapedImage}" />`,
    ...(options.bootShareKey
      ? [`<meta name="heinote-public-share" content="${escapeHtmlAttr(options.bootShareKey)}" />`]
      : []),
  ].join("\n    ");

  let result = html;
  if (/<title>[\s\S]*?<\/title>/i.test(result)) {
    result = result.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapedTitle}</title>`);
  }
  if (/<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i.test(result)) {
    result = result.replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${escapedDesc}" />`,
    );
  }
  if (/<\/head>/i.test(result)) {
    result = result.replace(/<\/head>/i, `    ${extraTags}\n  </head>`);
  }
  return result;
}
