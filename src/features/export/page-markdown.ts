import { pageName } from "../../core/block-tree";
import { blockTreeToMarkdown, canvasTreeToMarkdown, readableDescriber, type FileHref } from "../../core/export-markdown";
import { inTrash } from "../../core/page-tree";
import { markdownCell } from "../../core/simple-table";
import { typstPageToMarkdown } from "../../core/typst";
import type { DatabaseProperty, NotePage } from "../../core/types";
import {
  activeView,
  databaseRows,
  multiValues,
  propertyValue,
  relationIds,
  titleName,
  viewRows,
  visibleProperties,
} from "../database/database-model";

export interface PageMarkdownCopyOptions {
  /** Workspace or share pages used to resolve page mentions and database rows. */
  pages: Readonly<Record<string, NotePage>> | ReadonlyMap<string, NotePage>;
  /** Custom link target for stored attachments (e.g. public share URLs). */
  fileHref?: FileHref;
  /** Preferred database view id when copying a database page. */
  viewId?: string;
}

function asPageMap(pages: Readonly<Record<string, NotePage>> | ReadonlyMap<string, NotePage>): ReadonlyMap<string, NotePage> {
  return pages instanceof Map ? pages : new Map(Object.entries(pages));
}

function asPageRecord(pages: Readonly<Record<string, NotePage>> | ReadonlyMap<string, NotePage>): Record<string, NotePage> {
  return pages instanceof Map ? Object.fromEntries(pages.entries()) : (pages as Record<string, NotePage>);
}

/** What a database property value reads as outside HeiNote: dates stay ISO,
 *  multi-values join with `; `, relations resolve to live titles, files by name. */
export function databaseCellText(
  row: NotePage,
  property: DatabaseProperty,
  allProperties: readonly DatabaseProperty[],
  pages: ReadonlyMap<string, NotePage>,
): string {
  if (property.type === "formula") return propertyValue(row, property, allProperties);
  const raw = row.properties?.[property.id] ?? "";
  switch (property.type as string) {
    case "checkbox": return raw === "true" ? "TRUE" : "FALSE";
    case "multi_select": return multiValues(raw).join("; ");
    case "relation": return relationIds(raw).map((id) => {
      const target = pages.get(id);
      return target && !inTrash(pages, id) ? pageName(target) : "";
    }).filter(Boolean).join("; ");
    case "image":
    case "file": return (row.property_files?.[property.id] ?? []).map((file) => file.name).join("; ");
    default: return raw;
  }
}

function databaseMarkdownTable(
  database: NotePage,
  pages: Readonly<Record<string, NotePage>> | ReadonlyMap<string, NotePage>,
  pagesMap: ReadonlyMap<string, NotePage>,
  viewId?: string,
): string {
  const config = database.database;
  if (!config) return "";
  const view = activeView(config, viewId);
  const all = asPageRecord(pages);
  const rows = viewRows(databaseRows(all, database.id), view, config.properties, "", (id) => all[id]?.title);
  const properties = visibleProperties(view, config.properties);
  const headers = [titleName(config), ...properties.map((property) => property.name)];
  const lines = [
    `| ${headers.map((header) => markdownCell(header)).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => {
      const cells = [pageName(row), ...properties.map((property) => databaseCellText(row, property, config.properties, pagesMap))];
      return `| ${cells.map((cell) => markdownCell(cell)).join(" | ")} |`;
    }),
  ];
  return lines.join("\n");
}

function composePageMarkdown(page: NotePage, body: string): string {
  const explicitTitle = page.title.trim();
  const trimmedBody = body.trim();
  if (explicitTitle) return trimmedBody ? `# ${explicitTitle}\n\n${trimmedBody}` : `# ${explicitTitle}`;
  return trimmedBody || `# ${pageName(page)}`;
}

/** Formats any non-slides, non-app page into a standalone Markdown document
 *  synchronously (preserving browser clipboard user-gesture activation). */
export function formatPageMarkdownSync(page: NotePage, options: PageMarkdownCopyOptions): string | null {
  if (page.kind === "app" || page.kind === "slides") return null;
  const pagesMap = asPageMap(options.pages);
  const titleOf = (id: string) => {
    const target = pagesMap.get(id);
    return target && !inTrash(pagesMap, id) ? pageName(target) : "";
  };
  const describe = readableDescriber(titleOf);
  if (page.kind === "database") {
    const intro = page.block_tree ? blockTreeToMarkdown(page.block_tree, titleOf, options.fileHref, describe).trim() : "";
    const table = databaseMarkdownTable(page, options.pages, pagesMap, options.viewId);
    const body = [intro, table].filter(Boolean).join("\n\n");
    return composePageMarkdown(page, body);
  }
  const body = page.block_tree
    ? (page.kind === "canvas"
        ? canvasTreeToMarkdown(page.block_tree, titleOf, options.fileHref, describe)
        : page.kind === "typst"
          ? typstPageToMarkdown({ block_tree: page.block_tree })
          : blockTreeToMarkdown(page.block_tree, titleOf, options.fileHref, describe))
    : "";
  return composePageMarkdown(page, body);
}

/** Formats any non-app page (including lazily loaded `slides` decks) into a
 *  standalone Markdown document for clipboard copy. */
export async function formatPageMarkdown(page: NotePage, options: PageMarkdownCopyOptions): Promise<string | null> {
  if (page.kind === "app") return null;
  if (page.kind !== "slides") return formatPageMarkdownSync(page, options);
  const pagesMap = asPageMap(options.pages);
  const titleOf = (id: string) => {
    const target = pagesMap.get(id);
    return target && !inTrash(pagesMap, id) ? pageName(target) : "";
  };
  const describe = readableDescriber(titleOf);
  let body = "";
  if (page.block_tree) {
    const { slidesPageToMarkdown } = await import("../../core/slides-agent");
    body = slidesPageToMarkdown({ ...page, block_tree: page.block_tree }, titleOf, options.fileHref, describe);
  }
  return composePageMarkdown(page, body);
}
