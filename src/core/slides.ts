import { createId } from "./ids";
import { inlineFromText, inlinePlainText, normalizeInlineContent } from "./inline-content";
import { markdownToBlockTree } from "./markdown-blocks";
import { newSimpleTable } from "./simple-table";
import type {
  Block,
  BlockKind,
  BlockTree,
  CanvasEdge,
  CanvasFrame,
  CanvasShapeKind,
  ContentColor,
  InlineMarks,
  SimpleTable,
  SlideBackground,
  SlideLayout,
  SlideMeta,
  SlidePageTransition,
  SlidesConfig,
  SlideTheme,
  SlideTransition,
  StoredFile,
} from "./types";

export const SLIDE_WIDTH = 1600;
export const SLIDE_HEIGHT = 900;
export const SLIDE_SAFE_MARGIN = 36;
export const SLIDE_ORDER_STEP = 1024;

export const SLIDE_THEMES: readonly SlideTheme[] = ["paper", "sand", "ink", "brief"];
export const SLIDE_TRANSITIONS: readonly SlideTransition[] = ["none", "fade", "slide", "zoom"];
export const SLIDE_LAYOUTS: readonly SlideLayout[] = [
  "cover",
  "title-body",
  "split-left",
  "split-right",
  "big-media",
  "two-col",
  "table",
  "kpi-strip",
  "brief-case",
  "pillars",
  "blank",
];

const THEME_SET = new Set<string>(SLIDE_THEMES);
const TRANSITION_SET = new Set<string>(SLIDE_TRANSITIONS);
const LAYOUT_SET = new Set<string>(SLIDE_LAYOUTS);
const BG_SET = new Set<string>(["inherit", "paper", "sand", "ink", "brief"]);
const PAGE_TRANSITION_SET = new Set<string>(["inherit", "none", "fade", "slide", "zoom"]);

export const SLIDE_TEXT_BLOCK_KINDS = [
  "text",
  "heading1",
  "heading2",
  "heading3",
  "heading4",
  "heading5",
  "bullet",
  "numbered",
  "quote",
  "callout",
  "divider",
] as const;

export type SlideTextBlockKind = typeof SLIDE_TEXT_BLOCK_KINDS[number];

export interface SlideTextRunSpec {
  text: string;
  marks?: InlineMarks;
}

export interface SlideTextBlockSpec {
  kind?: SlideTextBlockKind;
  text?: string;
  runs?: SlideTextRunSpec[];
  align?: "center" | "right";
  color?: ContentColor;
}

export interface SlideElementSpec {
  id?: string;
  kind: "card" | "image" | "table" | "shape" | "edge";
  frame?: Partial<CanvasFrame>;
  title?: string;
  markdown?: string;
  text?: string;
  blocks?: SlideTextBlockSpec[];
  color?: ContentColor;
  shape?: CanvasShapeKind;
  file?: StoredFile;
  caption?: string;
  columns?: string[];
  rows?: string[][];
  edge?: CanvasEdge;
}

export interface SlideSpec {
  id?: string;
  title?: string;
  layout?: SlideLayout;
  background?: SlideBackground;
  transition?: SlidePageTransition;
  notes?: string;
  subtitle?: string;
  body?: string;
  columns?: string[];
  rows?: string[][];
  file?: StoredFile;
  caption?: string;
  elements?: SlideElementSpec[];
}

export function normalizeSlidesConfig(raw: unknown): SlidesConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const theme = typeof input.theme === "string" && THEME_SET.has(input.theme) ? (input.theme as SlideTheme) : undefined;
  const ratio = input.ratio === "16:9" ? "16:9" : undefined;
  const transition = typeof input.transition === "string" && TRANSITION_SET.has(input.transition)
    ? (input.transition as SlideTransition)
    : undefined;
  const show_public_notes = typeof input.show_public_notes === "boolean" ? input.show_public_notes : undefined;
  return {
    ...(theme !== undefined ? { theme } : {}),
    ...(ratio !== undefined ? { ratio } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(show_public_notes !== undefined ? { show_public_notes } : {}),
  };
}

export function normalizeSlideMeta(raw: unknown): SlideMeta | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const layout = typeof input.layout === "string" && LAYOUT_SET.has(input.layout) ? (input.layout as SlideLayout) : undefined;
  const background = typeof input.background === "string" && BG_SET.has(input.background)
    ? (input.background as SlideBackground)
    : undefined;
  const transition = typeof input.transition === "string" && PAGE_TRANSITION_SET.has(input.transition)
    ? (input.transition as SlidePageTransition)
    : undefined;
  const notes = typeof input.notes === "string" ? input.notes.slice(0, 16_000) : undefined;
  if (layout === undefined && background === undefined && transition === undefined && notes === undefined) {
    return undefined;
  }
  return {
    ...(layout !== undefined ? { layout } : {}),
    ...(background !== undefined ? { background } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}

export function effectiveSlideTheme(deckConfig: SlidesConfig | undefined, slideMeta: SlideMeta | undefined): SlideTheme {
  if (slideMeta?.background && slideMeta.background !== "inherit") return slideMeta.background;
  return deckConfig?.theme ?? "paper";
}

export function effectiveSlideTransition(deckConfig: SlidesConfig | undefined, slideMeta: SlideMeta | undefined): SlideTransition {
  if (slideMeta?.transition && slideMeta.transition !== "inherit") return slideMeta.transition;
  return deckConfig?.transition ?? "fade";
}

export function orderedSlides(tree: BlockTree): Block[] {
  return Object.values(tree.by_id)
    .filter((block) => block.parent_id === null && block.kind === "slide")
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function slideChildBlocks(tree: BlockTree, slideId: string): Block[] {
  return Object.values(tree.by_id)
    .filter((block) => block.parent_id === slideId)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

export function isSlideVisualElement(block: Block): boolean {
  if (block.kind === "canvas_edge") return false;
  return Boolean(block.frame);
}

export function slideVisualElements(tree: BlockTree, slideId: string): Block[] {
  return slideChildBlocks(tree, slideId)
    .filter(isSlideVisualElement)
    .sort((a, b) => (a.frame?.z ?? 2) - (b.frame?.z ?? 2) || a.order - b.order);
}

export function slideEdges(tree: BlockTree, slideId: string): Block[] {
  return slideChildBlocks(tree, slideId).filter((block) => block.kind === "canvas_edge" && Boolean(block.edge));
}

export function slideTitleText(slide: Block, index = 0): string {
  const plain = inlinePlainText(slide.content).trim();
  return plain || `第 ${index + 1} 页`;
}

export function findSlideOfBlock(tree: BlockTree, blockId: string): Block | null {
  let cursor: Block | undefined = tree.by_id[blockId];
  let guard = 0;
  while (cursor && guard < 16) {
    if (cursor.kind === "slide" && cursor.parent_id === null) return cursor;
    cursor = cursor.parent_id ? tree.by_id[cursor.parent_id] : undefined;
    guard++;
  }
  return null;
}

export interface ResolvedSlideEdge {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  path: string;
}

function resolveAnchorPoint(
  frame: CanvasFrame,
  side: CanvasEdge["from_side"] | undefined,
  point: readonly number[] | undefined,
  otherCenter: { x: number; y: number },
): { x: number; y: number; dirX: number; dirY: number } {
  if (point && point.length >= 2) {
    const x = frame.x + frame.w * Math.min(1, Math.max(0, point[0]));
    const y = frame.y + frame.h * Math.min(1, Math.max(0, point[1]));
    const dx = otherCenter.x - x;
    const dy = otherCenter.y - y;
    const mag = Math.hypot(dx, dy) || 1;
    return { x, y, dirX: dx / mag, dirY: dy / mag };
  }
  const cx = frame.x + frame.w / 2;
  const cy = frame.y + frame.h / 2;
  let resolved = side;
  if (!resolved || resolved === "auto") {
    const dx = otherCenter.x - cx;
    const dy = otherCenter.y - cy;
    resolved = Math.abs(dx) >= Math.abs(dy)
      ? (dx >= 0 ? "right" : "left")
      : (dy >= 0 ? "bottom" : "top");
  }
  if (resolved === "left") return { x: frame.x, y: cy, dirX: -1, dirY: 0 };
  if (resolved === "right") return { x: frame.x + frame.w, y: cy, dirX: 1, dirY: 0 };
  if (resolved === "top") return { x: cx, y: frame.y, dirX: 0, dirY: -1 };
  return { x: cx, y: frame.y + frame.h, dirX: 0, dirY: 1 };
}

export function resolveSlideEdgeGeometry(byId: Record<string, Block>, edge: CanvasEdge): ResolvedSlideEdge | null {
  const fromEl = byId[edge.from];
  const toEl = byId[edge.to];
  if (!fromEl?.frame || !toEl?.frame) return null;
  const fromCenter = { x: fromEl.frame.x + fromEl.frame.w / 2, y: fromEl.frame.y + fromEl.frame.h / 2 };
  const toCenter = { x: toEl.frame.x + toEl.frame.w / 2, y: toEl.frame.y + toEl.frame.h / 2 };
  const start = resolveAnchorPoint(fromEl.frame, edge.from_side, edge.from_point, toCenter);
  const end = resolveAnchorPoint(toEl.frame, edge.to_side, edge.to_point, fromCenter);
  const dist = Math.max(48, Math.min(260, Math.hypot(end.x - start.x, end.y - start.y) * 0.42));
  const c1x = start.x + start.dirX * dist;
  const c1y = start.y + start.dirY * dist;
  const c2x = end.x + (edge.to_point ? -start.dirX * dist * 0.45 : end.dirX * dist);
  const c2y = end.y + (edge.to_point ? 0 : end.dirY * dist);
  return {
    fromX: start.x,
    fromY: start.y,
    toX: end.x,
    toY: end.y,
    path: `M ${Math.round(start.x)} ${Math.round(start.y)} C ${Math.round(c1x)} ${Math.round(c1y)}, ${Math.round(c2x)} ${Math.round(c2y)}, ${Math.round(end.x)} ${Math.round(end.y)}`,
  };
}

function buildTableFromMatrix(columns: string[], rows: string[][]): SimpleTable {
  const colCount = Math.max(1, columns.length || rows[0]?.length || 2);
  const rowCount = Math.max(1, rows.length + (columns.length ? 1 : 0));
  const base = newSimpleTable(colCount, rowCount, (kind) => createId(kind === "column" ? "col" : "row"));
  base.header_row = columns.length > 0;
  const rowIds = Object.keys(base.rows).sort((a, b) => base.rows[a].order - base.rows[b].order);
  let rowIdx = 0;
  if (columns.length && rowIds[rowIdx]) {
    const headerCells = base.rows[rowIds[rowIdx]].cells;
    base.columns.forEach((col, ci) => {
      headerCells[col.id] = inlineFromText(columns[ci] ?? "");
    });
    rowIdx++;
  }
  for (const row of rows) {
    const rid = rowIds[rowIdx];
    if (!rid) break;
    const cells = base.rows[rid].cells;
    base.columns.forEach((col, ci) => {
      cells[col.id] = inlineFromText(row[ci] ?? "");
    });
    rowIdx++;
  }
  return base;
}

export function buildSlideTextBlocks(parentId: string, specs: readonly SlideTextBlockSpec[]): Block[] {
  return specs.map((spec, idx) => {
    const kind: BlockKind = spec.kind ?? "text";
    const content = kind === "divider"
      ? []
      : spec.runs?.length
        ? normalizeInlineContent(spec.runs)
        : inlineFromText(spec.text ?? "");
    return {
      id: createId("blk"),
      kind,
      parent_id: parentId,
      order: (idx + 1) * SLIDE_ORDER_STEP,
      content,
      ...(spec.align ? { align: spec.align } : {}),
      ...(spec.color ? { color: spec.color } : {}),
    };
  });
}

function makeCardWithMarkdown(
  id: string,
  slideId: string,
  order: number,
  frame: CanvasFrame,
  title: string,
  markdown: string,
  color?: ContentColor,
  blocks?: readonly SlideTextBlockSpec[],
): Block[] {
  const card: Block = {
    id,
    kind: "canvas_card",
    parent_id: slideId,
    order,
    content: inlineFromText(title),
    frame,
    ...(color ? { color } : {}),
  };
  if (blocks?.length) {
    return [card, ...buildSlideTextBlocks(id, blocks)];
  }
  const trimmed = markdown.trim();
  if (!trimmed) return [card];
  const parsed = Object.values(markdownToBlockTree(trimmed, () => createId("blk")).by_id);
  const children: Block[] = parsed.map((blk, idx) => ({
    ...blk,
    parent_id: blk.parent_id ?? id,
    order: blk.parent_id ? blk.order : (idx + 1) * SLIDE_ORDER_STEP,
  }));
  return [card, ...children];
}

function makeDefaultFrame(index: number): CanvasFrame {
  return { x: 100 + (index % 2) * 720, y: 200 + Math.floor(index / 2) * 310, w: 680, h: 280, z: 2 + index };
}

function buildExplicitSlideElements(slideId: string, elements: SlideElementSpec[]): Block[] {
  const out: Block[] = [];
  elements.forEach((el, idx) => {
    const elId = el.id?.trim() || createId("blk");
    const elOrder = (idx + 1) * SLIDE_ORDER_STEP;
    const fallback = makeDefaultFrame(idx);
    const frame: CanvasFrame = {
      x: el.frame?.x ?? fallback.x,
      y: el.frame?.y ?? fallback.y,
      w: el.frame?.w ?? fallback.w,
      h: el.frame?.h ?? fallback.h,
      z: el.frame?.z ?? (2 + idx),
    };
    if (el.kind === "edge" && el.edge) {
      out.push({ id: elId, kind: "canvas_edge", parent_id: slideId, order: elOrder, content: inlineFromText(el.text ?? ""), edge: el.edge, ...(el.color ? { color: el.color } : {}) });
    } else if (el.kind === "shape") {
      out.push({ id: elId, kind: "canvas_shape", parent_id: slideId, order: elOrder, content: inlineFromText(el.text ?? el.title ?? ""), frame, shape: { kind: el.shape ?? "rect" }, ...(el.color ? { color: el.color } : {}) });
    } else if (el.kind === "table") {
      out.push({ id: elId, kind: "table", parent_id: slideId, order: elOrder, content: [], frame, table: buildTableFromMatrix(el.columns ?? ["列 1", "列 2"], el.rows ?? [["", ""]]) });
    } else if (el.kind === "image" && el.file) {
      out.push({ id: elId, kind: "file", parent_id: slideId, order: elOrder, content: inlineFromText(el.caption ?? ""), frame, file: el.file, ...(el.color ? { color: el.color } : {}) });
    } else {
      out.push(...makeCardWithMarkdown(elId, slideId, elOrder, frame, el.title ?? "", el.markdown ?? el.text ?? "", el.color, el.blocks));
    }
  });
  return out;
}

function makeMediaOrPlaceholder(slideId: string, order: number, frame: CanvasFrame, spec: SlideSpec, placeholderTitle: string, placeholderText: string): Block[] {
  if (spec.file) {
    return [{ id: createId("blk"), kind: "file", parent_id: slideId, order, content: inlineFromText(spec.caption ?? ""), frame, file: spec.file }];
  }
  return makeCardWithMarkdown(createId("blk"), slideId, order, frame, placeholderTitle, spec.caption?.trim() || placeholderText, "gray_background");
}

function makeCardWithBlocks(
  slideId: string,
  order: number,
  frame: CanvasFrame,
  blocks: readonly SlideTextBlockSpec[],
  color?: ContentColor,
): Block[] {
  return makeCardWithMarkdown(createId("blk"), slideId, order, frame, "", "", color, blocks);
}

function buildBriefHeaderAndFootnote(slideId: string, title: string, subtitle: string, footnoteOrder: number): { header: Block[]; footnote: Block[] } {
  const header = makeCardWithBlocks(slideId, SLIDE_ORDER_STEP, { x: 60, y: 42, w: 1480, h: 98, z: 3 }, [
    { kind: "heading1", text: title, color: "red" },
    { kind: "heading4", text: subtitle, color: "gray" },
  ]);
  const footnote = makeCardWithBlocks(slideId, footnoteOrder, { x: 60, y: 810, w: 1480, h: 40, z: 3 }, [
    { kind: "heading5", text: "资料来源：内部调研与实测统计（双击编辑注脚）", color: "gray" },
  ]);
  return { header, footnote };
}

function buildConsultingLayoutElements(
  slideId: string,
  layout: "kpi-strip" | "brief-case" | "pillars",
  title: string,
  spec: SlideSpec,
): Block[] {
  if (layout === "kpi-strip") {
    const { header, footnote } = buildBriefHeaderAndFootnote(
      slideId,
      title || "用一句话给出核心结论",
      spec.subtitle?.trim() || "补充关键背景、观察范围与衡量口径",
      SLIDE_ORDER_STEP * 7,
    );
    const band: Block = {
      id: createId("blk"),
      kind: "canvas_shape",
      parent_id: slideId,
      order: SLIDE_ORDER_STEP * 2,
      content: [],
      frame: { x: 60, y: 162, w: 1480, h: 120, z: 1 },
      color: "gray_background",
      shape: { kind: "rect" },
    };
    const kpis: ReadonlyArray<[string, string]> = [
      ["80%", "核心指标一说明与同比变化"],
      ["3×", "核心指标二说明与标杆提升"],
      ["50%", "核心指标三说明与周期压缩"],
    ];
    const kpiCards = kpis.flatMap(([metric, desc], idx) =>
      makeCardWithBlocks(
        slideId,
        SLIDE_ORDER_STEP * (3 + idx),
        { x: 84 + idx * 494, y: 176, w: 444, h: 92, z: 3 },
        [
          { kind: "heading2", runs: [{ text: metric, marks: { bold: true, color: "red" } }] },
          { kind: "text", text: desc },
        ],
      ),
    );
    const body = makeCardWithMarkdown(
      createId("blk"),
      slideId,
      SLIDE_ORDER_STEP * 6,
      { x: 60, y: 314, w: 1480, h: 472, z: 2 },
      "核心洞察与推进路径",
      spec.body?.trim() || "- **关键发现**：拆解数据背后的结构性原因\n- **核心抓手**：明确重点切入域与改造方案\n- **下步动作**：责任人、时间节点与验收标准",
      "gray_background",
    );
    return [...header, band, ...kpiCards, ...body, ...footnote];
  }

  if (layout === "brief-case") {
    const { header, footnote } = buildBriefHeaderAndFootnote(
      slideId,
      title || "核心机制与标杆实践",
      spec.subtitle?.trim() || "左侧呈现方法论或编排图腾，右侧沉淀标杆案例数据",
      SLIDE_ORDER_STEP * 4,
    );
    const visual = makeMediaOrPlaceholder(
      slideId,
      SLIDE_ORDER_STEP * 2,
      { x: 60, y: 168, w: 940, h: 618, z: 2 },
      spec,
      "核心图解 / 矢量图腾区",
      "拖拽或粘贴透明底 SVG / 架构图到此处",
    );
    const caseCard = makeCardWithBlocks(
      slideId,
      SLIDE_ORDER_STEP * 3,
      { x: 1032, y: 168, w: 508, h: 618, z: 2 },
      [
        { kind: "heading4", text: "标杆案例" },
        {
          kind: "heading3",
          runs: [
            { text: "交付周期缩短 ", marks: { bold: true } },
            { text: "50%—80%", marks: { bold: true, color: "red" } },
          ],
        },
        { kind: "text", text: spec.body?.trim() || "标杆团队重构端到端协作链路后，核心环节自动化承接，人聚焦高价值决策与验收。" },
        { kind: "divider" },
        {
          kind: "heading3",
          runs: [
            { text: "跨团队复用提升 ", marks: { bold: true } },
            { text: "3×", marks: { bold: true, color: "red" } },
          ],
        },
        { kind: "text", text: "将关键流程沉淀为统一底座能力，新业务线可直接叠加复用。" },
      ],
      "gray_background",
    );
    return [...header, ...visual, ...caseCard, ...footnote];
  }

  const { header, footnote } = buildBriefHeaderAndFootnote(
    slideId,
    title || "四项核心落地支柱",
    spec.subtitle?.trim() || "上方承载主视觉图解或核心论断，下方四支柱承接落地抓手",
    SLIDE_ORDER_STEP * 8,
  );
  const stage = makeMediaOrPlaceholder(
    slideId,
    SLIDE_ORDER_STEP * 2,
    { x: 60, y: 164, w: 1480, h: 376, z: 2 },
    spec,
    "主视觉图解 / 论断区",
    spec.body?.trim() || "拖拽透明底 SVG 图腾或双击编辑顶部核心论断",
  );
  const deckBase: Block = {
    id: createId("blk"),
    kind: "canvas_shape",
    parent_id: slideId,
    order: SLIDE_ORDER_STEP * 3,
    content: [],
    frame: { x: 60, y: 568, w: 1480, h: 218, z: 1 },
    color: "gray_background",
    shape: { kind: "rect" },
  };
  const pillars: ReadonlyArray<[string, string]> = [
    ["聚焦高价值域", "优先切入核心瓶颈，先打透标杆样板"],
    ["重构协作流程", "拉通端到端链路，减少低效人工交接"],
    ["固化统一底座", "沉淀通用能力与自动化守卫机制"],
    ["明晰职责边界", "清晰界定人机分工与关键验收节点"],
  ];
  const pillarCards = pillars.flatMap(([head, desc], idx) =>
    makeCardWithBlocks(
      slideId,
      SLIDE_ORDER_STEP * (4 + idx),
      { x: 84 + idx * 360, y: 598, w: 330, h: 162, z: 3 },
      [
        { kind: "heading4", align: "center", text: head },
        { kind: "text", align: "center", text: desc },
      ],
    ),
  );
  return [...header, ...stage, deckBase, ...pillarCards, ...footnote];
}

function buildLayoutSlideElements(slideId: string, layout: SlideLayout, title: string, spec: SlideSpec): Block[] {
  if (layout === "blank") return [];
  if (layout === "kpi-strip" || layout === "brief-case" || layout === "pillars") {
    return buildConsultingLayoutElements(slideId, layout, title, spec);
  }
  if (layout === "cover") {
    return makeCardWithMarkdown(
      createId("blk"),
      slideId,
      SLIDE_ORDER_STEP,
      { x: 112, y: 210, w: 1376, h: 420, z: 2 },
      "",
      `# ${title || "演示文稿标题"}\n\n${spec.subtitle?.trim() || spec.body?.trim() || "双击编辑副标题、作者与日期"}`,
    );
  }
  const blocks: Block[] = makeCardWithMarkdown(
    createId("blk"),
    slideId,
    SLIDE_ORDER_STEP,
    { x: 80, y: 54, w: 1440, h: 116, z: 2 },
    "",
    `## ${title || "页面标题"}`,
  );
  if (layout === "table") {
    blocks.push({
      id: createId("blk"),
      kind: "table",
      parent_id: slideId,
      order: SLIDE_ORDER_STEP * 2,
      content: [],
      frame: { x: 80, y: 204, w: 1440, h: 520, z: 2 },
      table: buildTableFromMatrix(spec.columns ?? ["维度", "基线方案", "新方案", "收益"], spec.rows ?? [["核心指标", "—", "—", "—"], ["说明", "—", "—", "—"]]),
    });
    return blocks;
  }
  if (layout === "split-left" || layout === "split-right") {
    const mediaLeft = layout === "split-left";
    const mediaFrame: CanvasFrame = mediaLeft ? { x: 80, y: 196, w: 840, h: 580, z: 2 } : { x: 680, y: 196, w: 840, h: 580, z: 2 };
    const textFrame: CanvasFrame = mediaLeft ? { x: 968, y: 196, w: 552, h: 580, z: 3 } : { x: 80, y: 196, w: 552, h: 580, z: 3 };
    blocks.push(...makeMediaOrPlaceholder(slideId, SLIDE_ORDER_STEP * 2, mediaFrame, spec, "配图区", "拖拽或粘贴图片到此处"));
    blocks.push(...makeCardWithMarkdown(createId("blk"), slideId, SLIDE_ORDER_STEP * 3, textFrame, "要点说明", spec.body?.trim() || "- 第一条关键观察\n- 第二条补充说明", "gray_background"));
    return blocks;
  }
  if (layout === "big-media") {
    blocks.push(...makeMediaOrPlaceholder(slideId, SLIDE_ORDER_STEP * 2, { x: 120, y: 184, w: 1360, h: 496, z: 2 }, spec, "大图展示区", "拖拽或粘贴高分辨率图片"));
    blocks.push(...makeCardWithMarkdown(createId("blk"), slideId, SLIDE_ORDER_STEP * 3, { x: 120, y: 706, w: 1360, h: 134, z: 3 }, "", spec.body?.trim() || "在此补充一句话核心解读或图注。", "blue_background"));
    return blocks;
  }
  if (layout === "two-col") {
    const parts = (spec.body ?? "").split(/\n---\n/);
    blocks.push(...makeCardWithMarkdown(createId("blk"), slideId, SLIDE_ORDER_STEP * 2, { x: 80, y: 196, w: 696, h: 580, z: 2 }, "左栏", parts[0]?.trim() || "- 左栏要点一\n- 左栏要点二", "gray_background"));
    blocks.push(...makeCardWithMarkdown(createId("blk"), slideId, SLIDE_ORDER_STEP * 3, { x: 824, y: 196, w: 696, h: 580, z: 3 }, "右栏", parts[1]?.trim() || "- 右栏要点一\n- 右栏要点二", "blue_background"));
    return blocks;
  }
  blocks.push(...makeCardWithMarkdown(createId("blk"), slideId, SLIDE_ORDER_STEP * 2, { x: 80, y: 196, w: 1440, h: 580, z: 2 }, "", spec.body?.trim() || "- 在这里写核心观点\n- 可以直接拖入图片、表格或箭头标注", "gray_background"));
  return blocks;
}

export function buildSlideBlocksFromSpec(spec: SlideSpec, order = SLIDE_ORDER_STEP): { slideId: string; blocks: Block[] } {
  const slideId = spec.id?.trim() || createId("sld");
  const layout: SlideLayout = spec.layout ?? "title-body";
  const title = (spec.title ?? "").trim();
  const root: Block = {
    id: slideId,
    kind: "slide",
    parent_id: null,
    order,
    content: inlineFromText(title),
    slide: normalizeSlideMeta({
      layout,
      background: spec.background ?? "inherit",
      transition: spec.transition ?? "inherit",
      ...(spec.notes !== undefined ? { notes: spec.notes } : {}),
    }),
  };
  const body = spec.elements?.length
    ? buildExplicitSlideElements(slideId, spec.elements)
    : buildLayoutSlideElements(slideId, layout, title, spec);
  return { slideId, blocks: [root, ...body] };
}

export function createDefaultDeckBlocks(slideId: string, title = ""): Record<string, Block> {
  const { blocks } = buildSlideBlocksFromSpec({
    id: slideId,
    title: title || "未命名演示文稿",
    layout: "cover",
    subtitle: "按底部工具条添加文字、图片、表格或箭头标注；支持全屏放映与激光笔。",
    notes: "欢迎使用小黑笔记演示文稿。这里的演讲者备注支持轻 Markdown，在放映的演讲者视图中可见。",
  }, SLIDE_ORDER_STEP);
  const byId: Record<string, Block> = {};
  for (const block of blocks) byId[block.id] = block;
  return byId;
}

function applyConsultingRelayout(
  layout: "kpi-strip" | "brief-case" | "pillars",
  header: Block,
  media: Block | undefined,
  rest: Block[],
  nextFrames: Map<string, CanvasFrame>,
): void {
  nextFrames.set(header.id, { x: 60, y: 42, w: 1480, h: 98, z: 3 });
  if (layout === "brief-case") {
    const primary = media ?? rest[0];
    const sideItems = media ? rest : rest.slice(1);
    if (primary) nextFrames.set(primary.id, { x: 60, y: 168, w: 940, h: 618, z: 2 });
    const count = Math.max(1, sideItems.length);
    const gap = 20;
    const itemH = Math.max(120, Math.floor((618 - gap * (count - 1)) / count));
    sideItems.forEach((item, idx) => {
      nextFrames.set(item.id, { x: 1032, y: 168 + idx * (itemH + gap), w: 508, h: itemH, z: 2 + idx });
    });
    return;
  }
  const items = media ? [media, ...rest] : rest;
  if (layout === "kpi-strip") {
    const topCount = Math.min(3, Math.max(1, items.length > 1 ? items.length - 1 : items.length));
    const topItems = items.slice(0, topCount);
    const bottomItems = items.slice(topCount);
    const gap = 24;
    const topW = Math.floor((1480 - gap * (topCount - 1)) / topCount);
    topItems.forEach((item, idx) => {
      nextFrames.set(item.id, { x: 60 + idx * (topW + gap), y: 164, w: topW, h: 140, z: 2 + idx });
    });
    if (bottomItems.length) {
      const bGap = 20;
      const bH = Math.max(120, Math.floor((490 - bGap * (bottomItems.length - 1)) / bottomItems.length));
      bottomItems.forEach((item, idx) => {
        nextFrames.set(item.id, { x: 60, y: 332 + idx * (bH + bGap), w: 1480, h: bH, z: 2 + idx });
      });
    }
    return;
  }
  // pillars
  const primary = media ?? (items.length > 4 ? items[0] : undefined);
  const cols = primary ? items.filter((b) => b !== primary) : items;
  if (primary) nextFrames.set(primary.id, { x: 60, y: 164, w: 1480, h: 376, z: 2 });
  const colY = primary ? 568 : 188;
  const colH = primary ? 230 : 600;
  const count = Math.max(1, cols.length);
  const gap = 24;
  const colW = Math.floor((1480 - gap * (count - 1)) / count);
  cols.forEach((item, idx) => {
    nextFrames.set(item.id, { x: 60 + idx * (colW + gap), y: colY, w: colW, h: colH, z: 2 + idx });
  });
}

/** Deterministic relayout of existing visual elements inside a slide without losing content. */
export function computeRelayoutPatches(
  tree: BlockTree,
  slideId: string,
  layout: SlideLayout,
): { framePatches: Array<{ blockId: string; frame: CanvasFrame }>; edgePatches: Array<{ blockId: string; edge: CanvasEdge }> } {
  const visuals = slideVisualElements(tree, slideId);
  const edges = slideEdges(tree, slideId);
  if (!visuals.length || layout === "blank") return { framePatches: [], edgePatches: [] };

  const header = visuals.find((b) => b.kind === "canvas_card" && (b.frame?.y ?? 999) < 160 && (b.frame?.h ?? 999) <= 180)
    ?? visuals[0];
  const media = visuals.find((b) => b !== header && (b.kind === "file" || b.kind === "table"));
  const rest = visuals.filter((b) => b !== header && b !== media);

  const nextFrames = new Map<string, CanvasFrame>();
  if (layout === "kpi-strip" || layout === "brief-case" || layout === "pillars") {
    applyConsultingRelayout(layout, header, media, rest, nextFrames);
  } else if (layout === "cover") {
    visuals.forEach((b, idx) => {
      nextFrames.set(b.id, { x: 112, y: 200 + idx * 240, w: 1376, h: idx === 0 ? 220 : 180, z: 2 + idx });
    });
  } else if ((layout === "split-left" || layout === "split-right") && (media || rest.length >= 1)) {
    const primary = media ?? rest[0];
    const sideItems = media ? rest : rest.slice(1);
    const mediaLeft = layout === "split-left";
    nextFrames.set(header.id, { x: 80, y: 54, w: 1440, h: 112, z: 2 });
    nextFrames.set(primary.id, { x: mediaLeft ? 80 : 680, y: 196, w: 840, h: 580, z: 2 });
    const count = Math.max(1, sideItems.length);
    const gap = 28;
    const itemH = Math.max(140, Math.floor((580 - gap * (count - 1)) / count));
    sideItems.forEach((item, idx) => {
      nextFrames.set(item.id, {
        x: mediaLeft ? 968 : 80,
        y: 196 + idx * (itemH + gap),
        w: 552,
        h: itemH,
        z: 3 + idx,
      });
    });
  } else if (layout === "big-media" && (media || rest.length >= 1)) {
    const primary = media ?? rest[0];
    const notes = media ? rest : rest.slice(1);
    nextFrames.set(header.id, { x: 80, y: 46, w: 1440, h: 102, z: 2 });
    nextFrames.set(primary.id, { x: 120, y: 170, w: 1360, h: 510, z: 2 });
    const count = Math.max(1, notes.length);
    const gap = 24;
    const itemW = Math.floor((1360 - gap * (count - 1)) / count);
    notes.forEach((item, idx) => {
      nextFrames.set(item.id, { x: 120 + idx * (itemW + gap), y: 704, w: itemW, h: 148, z: 3 + idx });
    });
  } else if (layout === "two-col") {
    nextFrames.set(header.id, { x: 80, y: 54, w: 1440, h: 112, z: 2 });
    const body = visuals.filter((b) => b !== header);
    body.forEach((item, idx) => {
      const col = idx % 2;
      const row = Math.floor(idx / 2);
      const rows = Math.ceil(body.length / 2);
      const h = rows > 1 ? Math.floor((580 - 28 * (rows - 1)) / rows) : 580;
      nextFrames.set(item.id, { x: 80 + col * 744, y: 196 + row * (h + 28), w: 696, h, z: 2 + idx });
    });
  } else {
    nextFrames.set(header.id, { x: 80, y: 54, w: 1440, h: 112, z: 2 });
    const body = visuals.filter((b) => b !== header);
    const count = Math.max(1, body.length);
    const gap = 28;
    const itemH = Math.max(140, Math.floor((580 - gap * (count - 1)) / count));
    body.forEach((item, idx) => {
      nextFrames.set(item.id, { x: 80, y: 196 + idx * (itemH + gap), w: 1440, h: itemH, z: 2 + idx });
    });
  }

  const framePatches = Array.from(nextFrames.entries()).map(([blockId, frame]) => ({ blockId, frame }));
  const edgePatches: Array<{ blockId: string; edge: CanvasEdge }> = [];
  for (const edgeBlk of edges) {
    if (!edgeBlk.edge) continue;
    const fromF = nextFrames.get(edgeBlk.edge.from) ?? tree.by_id[edgeBlk.edge.from]?.frame;
    const toF = nextFrames.get(edgeBlk.edge.to) ?? tree.by_id[edgeBlk.edge.to]?.frame;
    if (!fromF || !toF) continue;
    const fromSide = fromF.x + fromF.w / 2 > toF.x + toF.w / 2 ? "left" : "right";
    if (edgeBlk.edge.from_side !== fromSide && !edgeBlk.edge.from_point) {
      edgePatches.push({ blockId: edgeBlk.id, edge: { ...edgeBlk.edge, from_side: fromSide } });
    }
  }
  return { framePatches, edgePatches };
}
