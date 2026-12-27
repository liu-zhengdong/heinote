import { pageName } from "./block-tree";
import { canvasNodeLabel, linearizeCanvasBlocks } from "./canvas";
import { inTrash, isPurging, isShelved, spaceOfPage } from "./page-tree";
import type {
  Block,
  BlockTree,
  CanvasFrame,
  CanvasProjection,
  ColorName,
  NotePage,
} from "./types";

export const PROJ_NODE_PREFIX = "proj:";
export const PROJ_INFO_PREFIX = "proj-info:";

const BRANCH_COLORS: readonly ColorName[] = ["blue", "yellow", "green", "purple", "orange", "pink"];
const MAX_BRANCHES = 24;
const MAX_LEAVES_PER_BRANCH = 30;

export function projectedNodeId(pageId: string): string {
  return `${PROJ_NODE_PREFIX}${pageId}`;
}

export function projectedPageId(nodeId: string): string | null {
  return nodeId.startsWith(PROJ_NODE_PREFIX) ? nodeId.slice(PROJ_NODE_PREFIX.length) : null;
}

export interface ProjectedNode {
  id: string;
  role: "root" | "info" | "branch" | "leaf" | "decision";
  pageId?: string;
  branchId?: string;
  title: string;
  subtitle?: string;
  badge?: string;
  badgeColor?: ColorName;
  dotColor?: ColorName;
  kind?: NotePage["kind"];
  childCount?: number;
  collapsed?: boolean;
  timeline?: boolean;
  canTimeline?: boolean;
  dateLabel?: string;
  metrics?: Array<{ label: string; value: string }>;
  frame: CanvasFrame;
}

export interface ProjectedEdge {
  id: string;
  fromId: string;
  toId: string;
  path: string;
}

export interface ProjectedTrack {
  id: string;
  branchId: string;
  x: number;
  y: number;
  height: number;
  dots: Array<{ id: string; nodeId: string; y: number; dateLabel: string }>;
}

export interface CanvasPresentStep {
  id: string;
  title: string;
  description: string;
  focusIds: string[];
  bounds: CanvasFrame;
}

export interface ProjectedGraph {
  rootPageId: string;
  nodes: ProjectedNode[];
  edges: ProjectedEdge[];
  tracks: ProjectedTrack[];
  frameMap: Map<string, CanvasFrame>;
  branchPageIds: Map<string, string[]>;
}

function bezierH(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(36, Math.abs(x2 - x1) * 0.48);
  return `M ${Math.round(x1)} ${Math.round(y1)} C ${Math.round(x1 + dx)} ${Math.round(y1)}, ${Math.round(x2 - dx)} ${Math.round(y2)}, ${Math.round(x2)} ${Math.round(y2)}`;
}

function shortDate(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${m}/${day}`;
}

function kindLabel(kind: NotePage["kind"]): string {
  switch (kind) {
    case "database": return "数据库";
    case "canvas": return "画布";
    case "slides": return "演示";
    case "app": return "小应用";
    case "typst": return "排版";
    default: return "文档";
  }
}

function sortChildPages(children: NotePage[], parent: NotePage): NotePage[] {
  const isDb = parent.kind === "database";
  return children.slice().sort((a, b) => {
    if (isDb) {
      return (a.row_order ?? 0) - (b.row_order ?? 0) || a.created_at.localeCompare(b.created_at);
    }
    const oa = a.sidebar_order ?? Number.MAX_SAFE_INTEGER;
    const ob = b.sidebar_order ?? Number.MAX_SAFE_INTEGER;
    return oa - ob || a.created_at.localeCompare(b.created_at);
  });
}

function activeChildrenByParent(
  pages: Record<string, NotePage>,
  rootSpace: string | null,
  excludeCanvasId?: string,
): Map<string, NotePage[]> {
  const map = new Map<string, NotePage[]>();
  for (const page of Object.values(pages)) {
    if (!page.parent_id) continue;
    if (page.id === excludeCanvasId) continue;
    if (page.kind === "memo" || page.kind === "todo") continue;
    if (inTrash(pages, page.id) || isPurging(pages, page.id) || isShelved(pages, page.id)) continue;
    if ((spaceOfPage(pages, page.id) ?? null) !== rootSpace) continue;
    const list = map.get(page.parent_id) ?? [];
    list.push(page);
    map.set(page.parent_id, list);
  }
  return map;
}

function primaryStatusPill(page: NotePage, parent: NotePage | undefined): { label: string; color?: ColorName } | null {
  if (!parent?.database?.properties.length || !page.properties) return null;
  for (const prop of parent.database.properties) {
    if (prop.type !== "status" && prop.type !== "select") continue;
    const raw = page.properties[prop.id];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) continue;
    const colorRaw = prop.status_options?.find((s) => s.name === value)?.color ?? prop.option_colors?.[value];
    const color = colorRaw && colorRaw !== "default" ? (colorRaw as ColorName) : undefined;
    return { label: value, color };
  }
  return null;
}

function readAnnotations(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

interface BranchLayoutContext {
  childrenMap: Map<string, NotePage[]>;
  annotations: Record<string, string>;
  leafX: number;
  leafW: number;
}

function layoutTimelineLeaves(
  branch: NotePage,
  leaves: NotePage[],
  startY: number,
  ctx: BranchLayoutContext,
): { nodes: ProjectedNode[]; track: ProjectedTrack; ownedIds: string[]; height: number } {
  const sorted = leaves.slice().sort((a, b) => a.created_at.localeCompare(b.created_at));
  const tlX = ctx.leafX + 26;
  let ly = startY;
  const nodes: ProjectedNode[] = [];
  const ownedIds: string[] = [];
  const dots: ProjectedTrack["dots"] = [];
  const firstDotY = ly + 30;
  let lastDotY = firstDotY;

  for (const leaf of sorted) {
    const leafId = projectedNodeId(leaf.id);
    const leafPill = primaryStatusPill(leaf, branch);
    const leafSubs = ctx.childrenMap.get(leaf.id)?.length ?? 0;
    const dateLabel = shortDate(leaf.created_at) || shortDate(leaf.updated_at);
    nodes.push({
      id: leafId,
      role: "leaf",
      pageId: leaf.id,
      branchId: branch.id,
      title: pageName(leaf) || "未命名",
      subtitle: leafSubs ? `${kindLabel(leaf.kind)} · ${leafSubs} 项子页` : `更新于 ${shortDate(leaf.updated_at)}`,
      badge: leafPill?.label ?? (leaf.kind !== "document" ? kindLabel(leaf.kind) : undefined),
      badgeColor: leafPill?.color,
      kind: leaf.kind,
      childCount: leafSubs,
      dateLabel,
      frame: { x: tlX + 16, y: ly, w: ctx.leafW, h: 60 },
    });
    ownedIds.push(leafId);
    lastDotY = ly + 30;
    dots.push({ id: `dot:${leaf.id}`, nodeId: leafId, y: lastDotY, dateLabel });
    ly += 70;

    const note = ctx.annotations[leaf.id];
    if (note) {
      const noteId = `proj-note:${leaf.id}`;
      nodes.push({
        id: noteId,
        role: "decision",
        pageId: leaf.id,
        branchId: branch.id,
        title: note,
        frame: { x: tlX + 16, y: ly - 4, w: ctx.leafW, h: 32 },
      });
      ownedIds.push(noteId);
      ly += 38;
    }
  }
  return {
    nodes,
    ownedIds,
    track: { id: `track:${branch.id}`, branchId: branch.id, x: tlX, y: firstDotY, height: Math.max(12, lastDotY - firstDotY), dots },
    height: ly - startY - 6,
  };
}

function layoutMindmapLeaves(
  branch: NotePage,
  leaves: NotePage[],
  startY: number,
  ctx: BranchLayoutContext,
): { nodes: ProjectedNode[]; ownedIds: string[]; height: number } {
  let ly = startY;
  const nodes: ProjectedNode[] = [];
  const ownedIds: string[] = [];
  for (const leaf of leaves) {
    const leafId = projectedNodeId(leaf.id);
    const leafPill = primaryStatusPill(leaf, branch);
    const leafSubs = ctx.childrenMap.get(leaf.id)?.length ?? 0;
    nodes.push({
      id: leafId,
      role: "leaf",
      pageId: leaf.id,
      branchId: branch.id,
      title: pageName(leaf) || "未命名",
      subtitle: leafSubs ? `${kindLabel(leaf.kind)} · ${leafSubs} 项子页` : `更新于 ${shortDate(leaf.updated_at)}`,
      badge: leafPill?.label ?? (leaf.kind !== "document" ? kindLabel(leaf.kind) : undefined),
      badgeColor: leafPill?.color,
      kind: leaf.kind,
      childCount: leafSubs,
      frame: { x: ctx.leafX, y: ly, w: ctx.leafW, h: 60 },
    });
    ownedIds.push(leafId);
    ly += 70;
  }
  return { nodes, ownedIds, height: ly - startY - 10 };
}

function buildRootAndInfoNodes(
  root: NotePage,
  branchNodes: readonly ProjectedNode[],
  totalDescendantCount: number,
  originX: number,
  originY: number,
): { rootNode: ProjectedNode; infoNode: ProjectedNode; edges: ProjectedEdge[] } {
  const rootW = 216;
  const rootH = 92;
  const rootY = branchNodes.length
    ? Math.round(((branchNodes[0].frame.y + branchNodes[branchNodes.length - 1].frame.y + branchNodes[branchNodes.length - 1].frame.h) / 2) - rootH / 2)
    : originY;
  const rootId = projectedNodeId(root.id);
  const rootNode: ProjectedNode = {
    id: rootId,
    role: "root",
    pageId: root.id,
    title: pageName(root) || "未命名",
    subtitle: `活投影 · ${totalDescendantCount} 项`,
    badge: kindLabel(root.kind),
    badgeColor: "blue",
    kind: root.kind,
    childCount: branchNodes.length,
    frame: { x: originX, y: rootY, w: rootW, h: rootH },
  };
  const infoW = 192;
  const infoH = 112;
  const infoNode: ProjectedNode = {
    id: `${PROJ_INFO_PREFIX}${root.id}`,
    role: "info",
    pageId: root.id,
    title: root.kind === "database" ? "数据库概览" : "页面树概览",
    badge: "实时同步",
    metrics: [
      { label: "分支", value: `${branchNodes.length} 组` },
      { label: "总计", value: `${totalDescendantCount} 篇` },
      { label: "更新", value: shortDate(root.updated_at) || "刚刚" },
    ],
    frame: { x: originX - infoW - 44, y: Math.round(rootY - (infoH - rootH) / 2), w: infoW, h: infoH },
  };
  const edges: ProjectedEdge[] = [{
    id: `pe-info:${root.id}`,
    fromId: infoNode.id,
    toId: rootId,
    path: bezierH(infoNode.frame.x + infoNode.frame.w, infoNode.frame.y + infoNode.frame.h / 2, rootNode.frame.x, rootNode.frame.y + rootNode.frame.h / 2),
  }];
  for (const br of branchNodes) {
    edges.push({
      id: `pe-root:${br.pageId}`,
      fromId: rootId,
      toId: br.id,
      path: bezierH(rootNode.frame.x + rootNode.frame.w, rootNode.frame.y + rootNode.frame.h / 2, br.frame.x, br.frame.y + br.frame.h / 2),
    });
  }
  return { rootNode, infoNode, edges };
}

export function buildProjectedGraph(
  pages: Record<string, NotePage>,
  projection: CanvasProjection | undefined,
  excludeCanvasId?: string,
): ProjectedGraph | null {
  if (!projection?.root_page_id) return null;
  const root = pages[projection.root_page_id];
  if (!root || inTrash(pages, root.id) || isPurging(pages, root.id)) return null;

  const rootSpace = spaceOfPage(pages, root.id) ?? null;
  if (excludeCanvasId && pages[excludeCanvasId] && (spaceOfPage(pages, excludeCanvasId) ?? null) !== rootSpace) {
    return null;
  }
  const childrenMap = activeChildrenByParent(pages, rootSpace, excludeCanvasId);
  const collapsedSet = new Set(projection.collapsed_ids ?? []);
  const timelineSet = new Set(projection.timeline_ids ?? []);
  const originX = projection.origin_x ?? 260;
  const originY = projection.origin_y ?? 260;
  const branchX = originX + 268;
  const branchW = 196;
  const leafX = branchX + branchW + 48;
  const ctx: BranchLayoutContext = { childrenMap, annotations: readAnnotations(projection.annotations), leafX, leafW: 224 };

  const nodes: ProjectedNode[] = [];
  const edges: ProjectedEdge[] = [];
  const tracks: ProjectedTrack[] = [];
  const branchNodes: ProjectedNode[] = [];
  const branchPageIds = new Map<string, string[]>();

  const directChildren = sortChildPages(childrenMap.get(root.id) ?? [], root).slice(0, MAX_BRANCHES);
  const totalDescendantCount = directChildren.reduce((sum, c) => sum + 1 + (childrenMap.get(c.id)?.length ?? 0), 0);

  let cursorY = originY - 120;
  directChildren.forEach((child, idx) => {
    const grandRaw = sortChildPages(childrenMap.get(child.id) ?? [], child).slice(0, MAX_LEAVES_PER_BRANCH);
    const hasLeaves = grandRaw.length > 0;
    const isCollapsed = hasLeaves && collapsedSet.has(child.id);
    const isTimeline = hasLeaves && !isCollapsed && timelineSet.has(child.id);
    const branchNodeId = projectedNodeId(child.id);
    const childPill = primaryStatusPill(child, root);
    const startY = cursorY;
    let groupH = 60;
    const ownedNodeIds: string[] = [branchNodeId];
    let leafNodes: ProjectedNode[] = [];

    if (hasLeaves && !isCollapsed) {
      if (isTimeline) {
        const res = layoutTimelineLeaves(child, grandRaw, startY, ctx);
        leafNodes = res.nodes;
        nodes.push(...res.nodes);
        tracks.push(res.track);
        ownedNodeIds.push(...res.ownedIds);
        groupH = res.height;
      } else {
        const res = layoutMindmapLeaves(child, grandRaw, startY, ctx);
        leafNodes = res.nodes;
        nodes.push(...res.nodes);
        ownedNodeIds.push(...res.ownedIds);
        groupH = res.height;
      }
    }

    const brH = hasLeaves ? 64 : 58;
    const brNode: ProjectedNode = {
      id: branchNodeId,
      role: "branch",
      pageId: child.id,
      branchId: child.id,
      title: pageName(child) || "未命名",
      subtitle: hasLeaves
        ? (isCollapsed ? `已收起 · ${grandRaw.length} 项` : (isTimeline ? `时间线 · ${grandRaw.length} 项` : `${grandRaw.length} 项子页`))
        : `更新于 ${shortDate(child.updated_at)}`,
      badge: childPill?.label,
      badgeColor: childPill?.color,
      dotColor: BRANCH_COLORS[idx % BRANCH_COLORS.length],
      kind: child.kind,
      childCount: grandRaw.length,
      collapsed: isCollapsed,
      timeline: isTimeline,
      canTimeline: grandRaw.length >= 2,
      frame: { x: branchX, y: Math.round(startY + Math.max(0, (groupH - brH) / 2)), w: branchW, h: brH },
    };
    branchNodes.push(brNode);
    nodes.push(brNode);
    branchPageIds.set(child.id, ownedNodeIds);

    if (hasLeaves && !isCollapsed) {
      if (isTimeline) {
        edges.push({
          id: `pe-tl:${child.id}`,
          fromId: branchNodeId,
          toId: projectedNodeId(grandRaw[0].id),
          path: bezierH(brNode.frame.x + brNode.frame.w, brNode.frame.y + brNode.frame.h / 2, leafX + 26, startY + 30),
        });
      } else {
        for (const lf of leafNodes) {
          edges.push({
            id: `pe:${child.id}:${lf.pageId}`,
            fromId: branchNodeId,
            toId: lf.id,
            path: bezierH(brNode.frame.x + brNode.frame.w, brNode.frame.y + brNode.frame.h / 2, lf.frame.x, lf.frame.y + lf.frame.h / 2),
          });
        }
      }
    }
    cursorY = startY + Math.max(brH, groupH) + 30;
  });

  const { rootNode, infoNode, edges: rootEdges } = buildRootAndInfoNodes(root, branchNodes, totalDescendantCount, originX, originY);
  nodes.unshift(infoNode, rootNode);
  edges.unshift(...rootEdges);

  const frameMap = new Map<string, CanvasFrame>();
  for (const node of nodes) frameMap.set(node.id, node.frame);
  return { rootPageId: root.id, nodes, edges, tracks, frameMap, branchPageIds };
}

function unionFrames(frames: readonly CanvasFrame[]): CanvasFrame {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of frames) {
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.w);
    maxY = Math.max(maxY, f.y + f.h);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 400, h: 300 };
  return { x: minX, y: minY, w: Math.max(120, maxX - minX), h: Math.max(80, maxY - minY) };
}

export function buildCanvasPresentSteps(
  tree: BlockTree,
  projected: ProjectedGraph | null,
  allFrames: ReadonlyMap<string, CanvasFrame>,
): CanvasPresentStep[] {
  const steps: CanvasPresentStep[] = [];
  const edgeBlocks = Object.values(tree.by_id).filter(
    (b) => b.parent_id === null && b.kind === "canvas_edge" && b.edge,
  );

  if (projected) {
    const rootId = projectedNodeId(projected.rootPageId);
    const infoId = `${PROJ_INFO_PREFIX}${projected.rootPageId}`;
    const rootNode = projected.nodes.find((n) => n.id === rootId);
    const overviewIds = [rootId, infoId].filter((id) => allFrames.has(id));
    if (rootNode && overviewIds.length) {
      steps.push({
        id: "step-overview",
        title: rootNode.title,
        description: rootNode.subtitle || "画布全局概览",
        focusIds: overviewIds,
        bounds: unionFrames(overviewIds.map((id) => allFrames.get(id)!)),
      });
    }

    const branches = projected.nodes.filter((n) => n.role === "branch" && n.pageId);
    for (const br of branches) {
      const owned = projected.branchPageIds.get(br.pageId!) ?? [br.id];
      const focus = new Set<string>([rootId, ...owned]);
      // Include free cards/excerpts linked to any node in this branch.
      for (const edge of edgeBlocks) {
        if (!edge.edge) continue;
        if (focus.has(edge.edge.from) && allFrames.has(edge.edge.to)) {
          focus.add(edge.edge.to);
          focus.add(edge.id);
        } else if (focus.has(edge.edge.to) && allFrames.has(edge.edge.from)) {
          focus.add(edge.edge.from);
          focus.add(edge.id);
        }
      }
      const focusIds = [...focus];
      const frames = focusIds.map((id) => allFrames.get(id)).filter((f): f is CanvasFrame => Boolean(f));
      steps.push({
        id: `step-branch-${br.pageId}`,
        title: br.title,
        description: br.subtitle || "分支聚焦讲解",
        focusIds,
        bounds: unionFrames(frames),
      });
    }
    if (steps.length) return steps;
  }

  // Fallback for pure freeform canvases: step through groups then loose clusters.
  const linearized = linearizeCanvasBlocks(tree);
  for (let i = 0; i < linearized.sections.length; i += 1) {
    const section = linearized.sections[i];
    const focus: string[] = [];
    if (section.group) focus.push(section.group.id);
    for (const n of section.nodes) focus.push(n.id);
    for (const ink of section.inks) focus.push(ink.id);
    const frames = focus.map((id) => allFrames.get(id)).filter((f): f is CanvasFrame => Boolean(f));
    if (!frames.length) continue;
    const title = section.group
      ? canvasNodeLabel(section.group, tree)
      : (section.nodes[0] ? canvasNodeLabel(section.nodes[0], tree) : `画布区域 ${i + 1}`);
    steps.push({
      id: `step-section-${i}`,
      title,
      description: `聚焦 ${section.nodes.length || 1} 项内容`,
      focusIds: focus,
      bounds: unionFrames(frames),
    });
  }
  return steps;
}

/* ── Decoupled SidePeek → Active Canvas Excerpt Event Bridge ──────────────── */

export interface CanvasExcerptDraft {
  sourcePageId: string;
  sourceBlockId?: string;
  sourceTitle: string;
  quote: string;
}

type ExcerptListener = (draft: CanvasExcerptDraft) => void;
type HostChangeListener = (activeCanvasPageId: string | null) => void;

const activeCanvasHosts: Array<{ pageId: string; onExcerpt: ExcerptListener }> = [];
const hostChangeListeners = new Set<HostChangeListener>();

function notifyHostChange(): void {
  const active = activeCanvasHosts.length ? activeCanvasHosts[activeCanvasHosts.length - 1].pageId : null;
  for (const listener of hostChangeListeners) listener(active);
}

export function getActiveCanvasHostId(): string | null {
  return activeCanvasHosts.length ? activeCanvasHosts[activeCanvasHosts.length - 1].pageId : null;
}

export function registerActiveCanvasHost(pageId: string, onExcerpt: ExcerptListener): () => void {
  const entry = { pageId, onExcerpt };
  activeCanvasHosts.push(entry);
  notifyHostChange();
  return () => {
    const idx = activeCanvasHosts.indexOf(entry);
    if (idx !== -1) activeCanvasHosts.splice(idx, 1);
    notifyHostChange();
  };
}

export function subscribeActiveCanvasHost(listener: HostChangeListener): () => void {
  hostChangeListeners.add(listener);
  return () => {
    hostChangeListeners.delete(listener);
  };
}

export function sendExcerptToActiveCanvas(draft: CanvasExcerptDraft): boolean {
  const host = activeCanvasHosts[activeCanvasHosts.length - 1];
  if (!host) return false;
  host.onExcerpt(draft);
  return true;
}

/** Suggest a non-overlapping world frame for a newly created excerpt card near its source node (if projected). */
export function suggestExcerptFrame(
  sourcePageId: string,
  allFrames: ReadonlyMap<string, CanvasFrame>,
  existingCards: readonly Block[],
  viewportCenter: { x: number; y: number },
): { frame: CanvasFrame; anchorNodeId: string | null } {
  const w = 264;
  const h = 136;
  const srcNodeId = projectedNodeId(sourcePageId);
  const srcFrame = allFrames.get(srcNodeId);
  const existingOnSameSource = existingCards.filter((b) => b.excerpt?.page_id === sourcePageId).length;
  if (srcFrame) {
    return {
      anchorNodeId: srcNodeId,
      frame: {
        x: Math.round(srcFrame.x + srcFrame.w + 56),
        y: Math.round(srcFrame.y + existingOnSameSource * (h + 18)),
        w,
        h,
      },
    };
  }
  return {
    anchorNodeId: null,
    frame: {
      x: Math.round(viewportCenter.x - w / 2 + existingOnSameSource * 22),
      y: Math.round(viewportCenter.y - h / 2 + existingOnSameSource * 22),
      w,
      h,
    },
  };
}
