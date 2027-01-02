import { useCallback, type Dispatch, type SetStateAction } from "react";
import { createBlock, descendantsOf } from "../../../core/block-tree";
import { createId } from "../../../core/ids";
import { inlineFromText } from "../../../core/inline-content";
import { spaceOfPage } from "../../../core/page-tree";
import { newSimpleTable } from "../../../core/simple-table";
import {
  buildSlideBlocksFromSpec,
  computeRelayoutPatches,
  normalizeSlideMeta,
  SLIDE_ORDER_STEP,
  slideVisualElements,
} from "../../../core/slides";
import type {
  Block,
  BlockMutation,
  BlockTree,
  CanvasFrame,
  ContentColor,
  LoadedNotePage,
  NotePage,
  SlideLayout,
} from "../../../core/types";
import type { PlatformClient } from "../../../platform/client";
import { isImageType, refuseFiles, stageFile } from "../file-store";

function cloneSubtreeMutations(
  tree: BlockTree,
  rootBlock: Block,
  opts: { rootOrder?: number; offsetFrame?: number },
): { newRootId: string; mutations: BlockMutation[] } {
  const subtree = [rootBlock, ...descendantsOf(tree, rootBlock.id)];
  const map = new Map<string, string>();
  for (const blk of subtree) map.set(blk.id, createId(blk.kind === "slide" ? "sld" : "blk"));
  const mutations: BlockMutation[] = subtree.map((blk) => {
    const cloned: Block = structuredClone(blk);
    cloned.id = map.get(blk.id)!;
    cloned.parent_id = blk.id === rootBlock.id
      ? rootBlock.parent_id
      : (blk.parent_id ? (map.get(blk.parent_id) ?? null) : null);
    if (blk.id === rootBlock.id) {
      if (opts.rootOrder !== undefined) cloned.order = opts.rootOrder;
      if (opts.offsetFrame && cloned.frame) {
        cloned.frame = { ...cloned.frame, x: cloned.frame.x + opts.offsetFrame, y: cloned.frame.y + opts.offsetFrame };
      }
    }
    if (cloned.edge) {
      cloned.edge = {
        ...cloned.edge,
        from: map.get(cloned.edge.from) ?? cloned.edge.from,
        to: map.get(cloned.edge.to) ?? cloned.edge.to,
      };
    }
    return { action: "put", block: cloned };
  });
  return { newRootId: map.get(rootBlock.id)!, mutations };
}

function buildInsertElementMutations(
  tree: BlockTree,
  slideId: string,
  kind: "card" | "table" | "shape" | "arrow",
  selectedElId: string | null,
): { createdId?: string; mutations: BlockMutation[]; toastMsg?: string } {
  const visuals = slideVisualElements(tree, slideId);
  const maxZ = visuals.reduce((m, b) => Math.max(m, b.frame?.z ?? 2), 2);
  const order = (visuals.length + 1) * SLIDE_ORDER_STEP;

  if (kind === "arrow") {
    if (visuals.length < 2) return { mutations: [], toastMsg: "请先在当前页放置至少两个元素再连线" };
    const fromEl = visuals.find((v) => v.id === selectedElId) ?? visuals[visuals.length - 1];
    const toEl = visuals.find((v) => v.id !== fromEl.id && v.kind === "file") ?? visuals.find((v) => v.id !== fromEl.id)!;
    const edgeBlk = createBlock(createId("blk"), "canvas_edge", {
      parent_id: slideId,
      order,
      edge: { from: fromEl.id, to: toEl.id, to_point: [0.5, 0.5], arrow: "end", style: "solid" },
    });
    return { mutations: [{ action: "put", block: edgeBlk }], toastMsg: "已添加锚定指图箭头" };
  }

  const elId = createId("blk");
  if (kind === "card") {
    const card = createBlock(elId, "canvas_card", {
      parent_id: slideId,
      order,
      color: "gray_background",
      frame: { x: 460, y: 260, w: 560, h: 240, z: maxZ + 1 },
    });
    const child = createBlock(createId("blk"), "text", {
      parent_id: elId,
      order: SLIDE_ORDER_STEP,
      content: inlineFromText("双击编辑卡片内容"),
    });
    return { createdId: elId, mutations: [{ action: "put", block: card }, { action: "put", block: child }] };
  }
  if (kind === "table") {
    const tbl = newSimpleTable(3, 3, (part) => createId(part === "column" ? "col" : "row"));
    tbl.header_row = true;
    const block = createBlock(elId, "table", {
      parent_id: slideId,
      order,
      frame: { x: 260, y: 240, w: 1080, h: 360, z: maxZ + 1 },
      table: tbl,
    });
    return { createdId: elId, mutations: [{ action: "put", block }] };
  }
  const block = createBlock(elId, "canvas_shape", {
    parent_id: slideId,
    order,
    content: inlineFromText("重点标注说明"),
    color: "yellow_background",
    shape: { kind: "rect" },
    frame: { x: 460, y: 660, w: 680, h: 104, z: maxZ + 1 },
  });
  return { createdId: elId, mutations: [{ action: "put", block }] };
}

interface SlideMutationsOptions {
  page: LoadedNotePage;
  pages: Readonly<Record<string, NotePage>>;
  slides: Block[];
  currentSlide: Block | undefined;
  readOnly: boolean;
  platform: PlatformClient | null;
  selectedElId: string | null;
  applyBlockMutations(pageId: string, muts: BlockMutation[]): void;
  setActiveSlideId: Dispatch<SetStateAction<string>>;
  setSelectedElId: Dispatch<SetStateAction<string | null>>;
  setEditingElId: Dispatch<SetStateAction<string | null>>;
  setLayoutMenu: Dispatch<SetStateAction<{ mode: "add" | "relayout"; x: number; y: number } | null>>;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

function useSlideDeckOps(opts: SlideMutationsOptions) {
  const {
    page, slides, currentSlide, readOnly,
    applyBlockMutations, setActiveSlideId, setSelectedElId, setLayoutMenu, toast,
  } = opts;

  const handleAddSlide = useCallback((layout: SlideLayout) => {
    if (readOnly) return;
    const lastOrder = slides[slides.length - 1]?.order ?? 0;
    const { slideId, blocks } = buildSlideBlocksFromSpec({ title: `第 ${slides.length + 1} 页`, layout }, lastOrder + SLIDE_ORDER_STEP);
    applyBlockMutations(page.id, blocks.map((block) => ({ action: "put" as const, block })));
    setActiveSlideId(slideId);
    setSelectedElId(null);
    setLayoutMenu(null);
  }, [applyBlockMutations, page.id, readOnly, setActiveSlideId, setLayoutMenu, setSelectedElId, slides]);

  const handleRelayoutSlide = useCallback((layout: SlideLayout) => {
    if (readOnly || !currentSlide) return;
    const { framePatches, edgePatches } = computeRelayoutPatches(page.block_tree, currentSlide.id, layout);
    const muts: BlockMutation[] = [{ action: "put", block: { ...currentSlide, slide: normalizeSlideMeta({ ...currentSlide.slide, layout }) } }];
    for (const fp of framePatches) {
      const t = page.block_tree.by_id[fp.blockId];
      if (t) muts.push({ action: "put", block: { ...t, frame: fp.frame } });
    }
    for (const ep of edgePatches) {
      const t = page.block_tree.by_id[ep.blockId];
      if (t) muts.push({ action: "put", block: { ...t, edge: ep.edge } });
    }
    applyBlockMutations(page.id, muts);
    setLayoutMenu(null);
    toast("已按版式自动重排");
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, readOnly, setLayoutMenu, toast]);

  const handleDuplicateSlide = useCallback((slideId: string) => {
    if (readOnly) return;
    const src = page.block_tree.by_id[slideId];
    if (!src) return;
    const idx = slides.findIndex((s) => s.id === slideId);
    const next = slides[idx + 1];
    const rootOrder = next ? (src.order + next.order) / 2 : src.order + SLIDE_ORDER_STEP;
    const { newRootId, mutations } = cloneSubtreeMutations(page.block_tree, src, { rootOrder });
    applyBlockMutations(page.id, mutations);
    setActiveSlideId(newRootId);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, setActiveSlideId, slides]);

  const handleDeleteSlide = useCallback((slideId: string) => {
    if (readOnly || slides.length <= 1) return;
    const doomed = [slideId, ...descendantsOf(page.block_tree, slideId).map((b) => b.id)];
    const idx = slides.findIndex((s) => s.id === slideId);
    const fallback = slides[idx > 0 ? idx - 1 : 1];
    applyBlockMutations(page.id, doomed.map((blockId) => ({ action: "delete" as const, blockId })));
    if (fallback) setActiveSlideId(fallback.id);
    setSelectedElId(null);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, setActiveSlideId, setSelectedElId, slides]);

  const handleNotesChange = useCallback((notes: string) => {
    if (readOnly || !currentSlide) return;
    applyBlockMutations(page.id, [{ action: "put", block: { ...currentSlide, slide: normalizeSlideMeta({ ...currentSlide.slide, notes }) } }]);
  }, [applyBlockMutations, currentSlide, page.id, readOnly]);

  return { handleAddSlide, handleRelayoutSlide, handleDuplicateSlide, handleDeleteSlide, handleNotesChange };
}

function useSlideElementOps(opts: SlideMutationsOptions) {
  const {
    page, pages, currentSlide, readOnly, platform, selectedElId,
    applyBlockMutations, setSelectedElId, setEditingElId, toast,
  } = opts;

  const putBlock = useCallback((blockId: string, transform: (existing: Block) => Block | null) => {
    if (readOnly) return;
    const existing = page.block_tree.by_id[blockId];
    if (!existing) return;
    const next = transform(existing);
    if (next) applyBlockMutations(page.id, [{ action: "put", block: next }]);
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleInsertElement = useCallback((kind: "card" | "table" | "shape" | "arrow") => {
    if (readOnly || !currentSlide) return;
    const res = buildInsertElementMutations(page.block_tree, currentSlide.id, kind, selectedElId);
    if (res.mutations.length) applyBlockMutations(page.id, res.mutations);
    if (res.createdId) setSelectedElId(res.createdId);
    if (res.toastMsg) toast(res.toastMsg);
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, readOnly, selectedElId, setSelectedElId, toast]);

  const handleUploadImageFiles = useCallback(async (files: FileList | File[]) => {
    if (readOnly || !platform || !currentSlide) return;
    const list = Array.from(files).filter((f) => isImageType(f.type));
    if (!list.length) return;
    const refused = refuseFiles(list);
    if (refused) { toast(refused); return; }
    const place = { pageId: page.id, owner: platform.bootstrap.user.id, space: spaceOfPage(pages, page.id) };
    for (const file of list) {
      const staged = await stageFile(platform.files, file, place);
      const block = createBlock(createId("blk"), "file", {
        parent_id: currentSlide.id,
        order: (slideVisualElements(page.block_tree, currentSlide.id).length + 1) * SLIDE_ORDER_STEP,
        content: [],
        file: staged.file,
        frame: { x: 180, y: 200, w: 760, h: 480, z: 6 },
      });
      applyBlockMutations(page.id, [{ action: "put", block }]);
      setSelectedElId(block.id);
      void staged.transfer();
    }
  }, [applyBlockMutations, currentSlide, page.block_tree, page.id, pages, platform, readOnly, setSelectedElId, toast]);

  const handleMoveFrame = useCallback((blockId: string, frame: CanvasFrame) =>
    putBlock(blockId, (b) => ({ ...b, frame })), [putBlock]);

  const handleUpdateTableCell = useCallback((blockId: string, rowId: string, colId: string, text: string) =>
    putBlock(blockId, (b) => {
      if (!b.table?.rows[rowId]) return null;
      const nextTable = structuredClone(b.table);
      nextTable.rows[rowId].cells[colId] = inlineFromText(text);
      return { ...b, table: nextTable };
    }), [putBlock]);

  const handleUpdateShapeText = useCallback((blockId: string, text: string) =>
    putBlock(blockId, (b) => ({ ...b, content: inlineFromText(text) })), [putBlock]);

  const handleCycleCardColor = useCallback((blockId: string) =>
    putBlock(blockId, (b) => {
      const palette: Array<ContentColor | undefined> = [undefined, "gray_background", "blue_background", "yellow_background", "red_background"];
      const nextColor = palette[(palette.indexOf(b.color) + 1) % palette.length];
      const nextBlock: Block = { ...b };
      if (nextColor) nextBlock.color = nextColor; else delete nextBlock.color;
      return nextBlock;
    }), [putBlock]);

  const handleCycleCardAlign = useCallback((blockId: string) => {
    if (readOnly) return;
    const children = Object.values(page.block_tree.by_id).filter((b) => b.parent_id === blockId);
    if (!children.length) return;
    const order: Array<Block["align"]> = [undefined, "center", "right"];
    const nextAlign = order[(order.indexOf(children[0].align) + 1) % order.length];
    applyBlockMutations(page.id, children.map((child) => {
      const next: Block = { ...child };
      if (nextAlign) next.align = nextAlign; else delete next.align;
      return { action: "put" as const, block: next };
    }));
  }, [applyBlockMutations, page.block_tree.by_id, page.id, readOnly]);

  const handleToggleImageFrame = useCallback((blockId: string) =>
    putBlock(blockId, (b) => {
      const nextBlock: Block = { ...b };
      if (b.color) delete nextBlock.color; else nextBlock.color = "gray_background";
      return nextBlock;
    }), [putBlock]);

  const handleBringFront = useCallback((blockId: string) =>
    putBlock(blockId, (b) => {
      if (!b.frame || !currentSlide) return null;
      const maxZ = slideVisualElements(page.block_tree, currentSlide.id).reduce((m, x) => Math.max(m, x.frame?.z ?? 2), 2);
      return { ...b, frame: { ...b.frame, z: maxZ + 1 } };
    }), [currentSlide, page.block_tree, putBlock]);

  const handleSendBack = useCallback((blockId: string) =>
    putBlock(blockId, (b) => (b.frame ? { ...b, frame: { ...b.frame, z: 1 } } : null)), [putBlock]);

  const handleDuplicateEl = useCallback((blockId: string) => {
    if (readOnly) return;
    const src = page.block_tree.by_id[blockId];
    if (!src?.frame) return;
    const { newRootId, mutations } = cloneSubtreeMutations(page.block_tree, src, { offsetFrame: 36 });
    applyBlockMutations(page.id, mutations);
    setSelectedElId(newRootId);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, setSelectedElId]);

  const handleDeleteEl = useCallback((blockId: string) => {
    if (readOnly) return;
    const doomed = new Set<string>([blockId, ...descendantsOf(page.block_tree, blockId).map((b) => b.id)]);
    for (const blk of Object.values(page.block_tree.by_id)) {
      if (blk.kind === "canvas_edge" && blk.edge && (doomed.has(blk.edge.from) || doomed.has(blk.edge.to))) doomed.add(blk.id);
    }
    applyBlockMutations(page.id, Array.from(doomed).map((id) => ({ action: "delete" as const, blockId: id })));
    setSelectedElId(null);
    setEditingElId(null);
  }, [applyBlockMutations, page.block_tree, page.id, readOnly, setEditingElId, setSelectedElId]);

  return {
    handleInsertElement, handleUploadImageFiles, handleMoveFrame, handleUpdateTableCell,
    handleUpdateShapeText, handleCycleCardColor, handleCycleCardAlign, handleToggleImageFrame,
    handleBringFront, handleSendBack, handleDuplicateEl, handleDeleteEl,
  };
}

export function useSlideMutations(opts: SlideMutationsOptions) {
  return { ...useSlideDeckOps(opts), ...useSlideElementOps(opts) };
}
