import { renderToStaticMarkup } from "react-dom/server";
import { canvasNodeLabel, denormalizeStrokePoints, linearizeCanvasBlocks, strokeToSvgPath } from "../../core/canvas";
import { inTrash } from "../../core/page-tree";
import type { NotePage, StoredFile } from "../../core/types";
import contentRichCss from "../../styles/content-rich.css?raw";
import contentTokensCss from "../../styles/content-tokens.css?raw";
import { codeLanguage, ensureHighlighterReady } from "../editor/code-highlight";
import { ensureMathReady } from "../editor/math-render";
import { renderMermaidSvg } from "../editor/MermaidDiagram";
import { pageCover, pageIcon } from "../editor/page-decoration";
import { PublicDatabase } from "../share/PublicDatabase";
import { ReaderBlocks, ReaderInline, ReaderPageIcon, titleOf, type ReaderContext } from "../share/reader";
import { attachmentZipPath, relative, type Entry, type ExportPage } from "./export-model";
import exportReaderCss from "./export-reader.css?raw";

/* A page tree as static HTML — the same read-only reader the public share
   shows, rendered off the DOM into files. Links resolve inside the zip:
   a page to its .html, a file to attachments/. Styles come directly from the
   app's shared CSS files via Vite `?inline` — no hand-copied token subset. */

const EXPORT_CSS = [contentTokensCss, contentRichCss, exportReaderCss].join("\n");

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function CanvasStaticView({ page, context }: { page: NotePage; context: ReaderContext }) {
  const tree = page.block_tree;
  if (!tree) return null;
  const { sections, edges } = linearizeCanvasBlocks(tree);
  return (
    <div className="public-reader__canvas">
      {sections.map((section, idx) => (
        <section key={section.group?.id ?? `loose-${idx}`} className={section.group ? "public-reader__canvas-group" : undefined}>
          {section.group ? <h2>{canvasNodeLabel(section.group, tree)}</h2> : null}
          {section.nodes.length ? (
            <div className="public-reader__canvas-grid">
              {section.nodes.map((node) => (
                <div key={node.id} className="public-reader__canvas-card">
                  {node.kind === "canvas_card" ? (
                    <>
                      {node.content.length ? <h3><ReaderInline content={node.content} context={context} /></h3> : null}
                      <ReaderBlocks tree={tree} parentId={node.id} context={context} />
                    </>
                  ) : (
                    <ReaderBlocks tree={{ by_id: { [node.id]: { ...node, parent_id: null } } }} context={context} />
                  )}
                </div>
              ))}
            </div>
          ) : null}
          {section.inks.map((inkBlock) => {
            if (!inkBlock.frame || !inkBlock.ink?.strokes.length) return null;
            const w = Math.max(1, inkBlock.frame.w);
            const h = Math.max(1, inkBlock.frame.h);
            return (
              <svg key={inkBlock.id} viewBox={`0 0 ${w} ${h}`} width={Math.min(480, w)} style={{ maxWidth: "100%", height: "auto", marginTop: 12 }}>
                {inkBlock.ink.strokes.map((stroke) => {
                  const pts = denormalizeStrokePoints({ x: 0, y: 0, w, h }, stroke);
                  const d = strokeToSvgPath(pts);
                  return d ? (
                    <path key={stroke.id} d={d} fill="none" stroke={stroke.color} strokeWidth={stroke.width} strokeOpacity={stroke.opacity ?? 1} strokeLinecap="round" strokeLinejoin="round" />
                  ) : null;
                })}
              </svg>
            );
          })}
        </section>
      ))}
      {edges.length ? (
        <section>
          <h2>连线关系</h2>
          <ul>
            {edges.map((edgeBlock) => {
              const edge = edgeBlock.edge;
              if (!edge) return null;
              const fromBlock = tree.by_id[edge.from];
              const toBlock = tree.by_id[edge.to];
              if (!fromBlock || !toBlock) return null;
              return (
                <li key={edgeBlock.id}>
                  {canvasNodeLabel(fromBlock, tree)} {edge.arrow === "both" ? "↔" : edge.arrow === "none" ? "—" : "→"} {canvasNodeLabel(toBlock, tree)}
                  {edgeBlock.content.length ? <>（<ReaderInline content={edgeBlock.content} context={context} />）</> : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** The document's own read-only face: cover, icon, title and blocks — the
 *  same surface the public reader's <article> shows. */
function ReaderArticle({ page, context, children }: { page: NotePage; context: ReaderContext; children?: React.ReactNode }) {
  /* A database's children are its rows: the table already links to every
     one, so the page keeps no children list — as the public reader draws
     it. A document's children, the table cannot show, still get the nav. */
  const childPages = page.kind === "database" || page.kind === "canvas" ? []
    : [...context.pages.values()].filter((item) => item.parent_id === page.id && !inTrash(context.pages, item.id));
  const cover = pageCover(page);
  return (
    <article className={`public-reader__document${page.full_width || page.kind === "database" || page.kind === "canvas" ? " public-reader__document--wide" : ""}`} aria-label={titleOf(page)}>
      {cover?.kind === "image" ? (
        <img className="public-reader__cover" src={context.fileHref(cover.file)} alt="" />
      ) : cover?.kind === "gradient" ? (
        <div className="public-reader__cover" style={{ background: cover.background }} aria-hidden="true" />
      ) : null}
      <div className={`public-reader__content public-reader__content--${page.font ?? "default"}`}>
        {pageIcon(page) ? <div className="public-reader__icon" aria-hidden="true"><ReaderPageIcon page={page} context={context} size={72} /></div> : null}
        <h1>{page.title_content?.length ? <ReaderInline content={page.title_content} context={context} /> : titleOf(page)}</h1>
        {page.kind === "database" && page.database ? (
          <PublicDatabase interactive={false} database={page} pages={[...context.pages.values()]} context={{
            pages: context.pages,
            pageHref: (id) => context.pageHref(id),
            pageTitle: titleOf,
            fileHref: (path) => context.fileHref({ path, owner: "", name: "", size: 0, type: "" } as StoredFile),
            pageIcon: (item) => <ReaderPageIcon page={item} context={context} size={16} />,
          }} />
        ) : page.kind === "canvas" ? (
          <CanvasStaticView page={page} context={context} />
        ) : (
          page.block_tree ? <ReaderBlocks tree={page.block_tree} context={context} /> : null
        )}
        {children}
        {childPages.length ? <nav className="public-reader__children" aria-label="子页面">{childPages.map((item) =>
          <a key={item.id} href={context.pageHref(item.id)}><ReaderPageIcon page={item} context={context} size={16} />{titleOf(item)}</a>)}</nav> : null}
      </div>
    </article>
  );
}

/** Pre-warm lazy renderers (syntax highlighting, KaTeX) and pre-render every
 *  Mermaid block on `page` into standalone SVG so static HTML exports work
 *  completely offline with zero client JavaScript. */
async function prepareStaticAssets(page: NotePage): Promise<Map<string, string>> {
  const svgs = new Map<string, string>();
  const blocks = Object.values(page.block_tree?.by_id ?? {});
  let needsHighlight = false;
  let needsMath = Boolean(page.title_content?.some((run) => run.mention?.kind === "equation"));
  const mermaidBlocks: Array<{ id: string; source: string }> = [];

  for (const block of blocks) {
    if (block.kind === "code") {
      const lang = codeLanguage(block.language);
      if (lang.id === "mermaid") {
        mermaidBlocks.push({ id: block.id, source: block.content.map((run) => run.text).join("") });
      } else if (lang.grammar) {
        needsHighlight = true;
      }
    } else if (block.kind === "equation") {
      needsMath = true;
    }
    if (!needsMath && block.content?.some((run) => run.mention?.kind === "equation")) {
      needsMath = true;
    }
    if (!needsMath && block.table?.rows) {
      for (const row of Object.values(block.table.rows)) {
        for (const cell of Object.values(row.cells ?? {})) {
          if (cell?.some((run) => run.mention?.kind === "equation")) {
            needsMath = true;
            break;
          }
        }
        if (needsMath) break;
      }
    }
  }

  const warmups: Promise<unknown>[] = [];
  if (needsHighlight) warmups.push(ensureHighlighterReady());
  if (needsMath) warmups.push(ensureMathReady());
  if (warmups.length) await Promise.all(warmups);

  let index = 0;
  for (const item of mermaidBlocks) {
    const svg = await renderMermaidSvg(item.source, `pele-exp-${++index}-`);
    if (svg) svgs.set(item.id, svg);
  }
  return svgs;
}

/** The page's one reader context: pages named by their .html, files by
 *  their attachment path — everything relative to where this file lands. */
function exportContext(exportPage: ExportPage, entry: Entry, mermaidSvgs: Map<string, string>): ReaderContext {
  const entryOf = new Map(exportPage.entries.map((item) => [item.page.id, item]));
  return {
    pages: exportPage.pages,
    fileHref: (file) => {
      const zipPath = attachmentZipPath(file);
      return zipPath ? relative(entry.dir, zipPath) : "#";
    },
    pageHref: (pageId) => {
      const target = entryOf.get(pageId);
      return target ? relative(entry.dir, `${target.dir}${target.base}.html`) : undefined;
    },
    unresolvedPageLabel: "未导出页面",
    mermaidSvg: (blockId) => mermaidSvgs.get(blockId),
    staticExport: true,
  };
}

/** Every entry's static HTML — index by page id. */
export async function buildHtml(exportPage: ExportPage): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of exportPage.entries) {
    const { page } = entry;
    const mermaidSvgs = await prepareStaticAssets(page);
    const context = exportContext(exportPage, entry, mermaidSvgs);
    const body = renderToStaticMarkup(<ReaderArticle page={page} context={context} />);
    const title = escapeAttr(titleOf(page));
    out.set(page.id, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${EXPORT_CSS}</style></head><body class="public-reader"><main>${body}</main></body></html>`);
  }
  return out;
}
