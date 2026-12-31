import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { BLOCK_ORDER_STEP, createBlock, orderedBlocks } from "../../core/block-tree";
import { normalizeStoredFile } from "../../core/files";
import { inlinePlainText, insertToken, mentionAt, MENTION_CHAR, updateMentionAt } from "../../core/inline-content";
import { updateBlockContent } from "./editor-commands";
import { fileCategory } from "../../core/files";
import { createId } from "../../core/ids";
import type { Block, BlockMutation, InlineContent, StoredFile } from "../../core/types";
import { blockDefinition } from "./block-registry";
import { composeTree } from "./composite";
import { homeFile, isImageType, refuseFiles, stageFile, type StagedFile } from "./file-store";
import type { UploadState } from "./MediaBlocks";
import { spaceOfPage } from "../../core/page-tree";
import type { Editor } from "./editor-state";

export type MediaInsertKind = "image" | "file";

/** Where files land: among a line's words, in place of `start` to `end`; on
 *  lines of their own, before or after a line, or in place of an empty one
 *  ("fill"); or replacing one existing image mention in place. */
export type Landing =
  | { kind: "words"; blockId: string; start: number; end: number }
  | { kind: "line"; blockId: string; edge: "before" | "after" | "fill"; inside?: boolean }
  | { kind: "replace-picture"; blockId: string; offset: number }
  | { kind: "replace-file"; blockId: string; offset: number };

/** Where newly picked images or files land relative to `block`:
 *  - an empty text/list/heading/quote/callout/file block is filled in place;
 *  - images and files picked inside a non-empty editable line go inline at the
 *    caret so multiple files and text sit side by side;
 *  - code/file/non-editable blocks place them on a new line after. */
export function mediaLanding(
  block: Block,
  _kind: MediaInsertKind,
  content: InlineContent = block.content,
  range?: { start: number; end: number } | null,
): Landing {
  const text = inlinePlainText(content);
  const editable = blockDefinition(block.kind).editable;
  const canFill = !text && (block.kind === "file" ? !block.file : block.kind !== "code" && editable);
  if (canFill) return { kind: "line", blockId: block.id, edge: "fill" };
  if (block.kind !== "code" && block.kind !== "file" && editable) {
    const length = text.length;
    const start = range ? Math.min(Math.max(0, range.start), length) : length;
    const end = range ? Math.min(Math.max(start, range.end), length) : start;
    return { kind: "words", blockId: block.id, start, end };
  }
  return { kind: "line", blockId: block.id, edge: "after" };
}

/** Images and files in a page: dropped, pasted or picked in, drawn at once
 *  from the bytes in hand and saved behind them — each upload's state, a
 *  retry for one that failed, the picture being looked at — and files the
 *  page's readers cannot reach moved to where they can. */
export function useMedia(editor: Editor, resolveFile: (file: StoredFile) => StoredFile) {
  const {
    page, pages, pagesRef, tree, readOnly, platform, workspace, showInPlace, ownerOf, write, execute, selectBlocks,
    toast,
  } = editor;
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  /** Pictures and inline files on their way up, by their file's path. */
  const [pictureUploads, setPictureUploads] = useState<Record<string, UploadState>>({});
  /** Live percentage progress (0..100) keyed by blockId (legacy) or file.path (inline). */
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  const retries = useRef(new Map<string, () => void>());
  const controllers = useRef(new Map<string, AbortController>());
  const fileInput = useRef<HTMLInputElement | null>(null);
  const pickLanding = useRef<Landing | null>(null);

  /* ── Images and files ───────────────────────────────────────────────── */

  /** The body as it is this moment: after an await, the `tree` of the render
   *  that started it may be behind. */
  const latestTree = useCallback(() => {
    const live = workspace?.state.pages;
    if (live && live[page.id]) return composeTree(live, live[page.id], showInPlace, editor.subtreeRootId).tree;
    return editor.latestTree?.current ?? tree;
  }, [editor.latestTree, editor.subtreeRootId, page, showInPlace, tree, workspace]);

  /** Swaps in a block's file as stored — its page copy made, or its bytes
   *  moved to a shared space — unless the block has moved on: deleted,
   *  undone, given another file. Bookkeeping, so it is not a step of undo. */
  const settleFile = useCallback((blockId: string, path: string, stored: StoredFile) => {
    const block = latestTree().by_id[blockId];
    if (!block || normalizeStoredFile(block.file)?.path !== path) return;
    write({ mutations: [{ action: "put", block: { ...block, file: stored } }] }, { record: false });
  }, [latestTree, write]);

  const upload = useCallback((blockId: string, staged: StagedFile) => {
    const run = () => {
      const controller = new AbortController();
      controllers.current.set(blockId, controller);
      setUploads((current) => ({ ...current, [blockId]: "uploading" }));
      setUploadProgress((current) => ({ ...current, [blockId]: 0 }));
      staged.transfer({
        signal: controller.signal,
        onProgress: (loaded, total) => {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
          setUploadProgress((current) => (current[blockId] === pct ? current : { ...current, [blockId]: pct }));
        },
      })
        .then((stored) => {
          controllers.current.delete(blockId);
          retries.current.delete(blockId);
          setUploads(({ [blockId]: _done, ...rest }) => rest);
          setUploadProgress(({ [blockId]: _done, ...rest }) => rest);
          if (stored.preview) settleFile(blockId, staged.file.path, stored);
        })
        .catch((error: unknown) => {
          controllers.current.delete(blockId);
          setUploadProgress(({ [blockId]: _done, ...rest }) => rest);
          if (controller.signal.aborted) {
            retries.current.delete(blockId);
            setUploads(({ [blockId]: _done, ...rest }) => rest);
            toast("已取消上传", "info");
            return;
          }
          retries.current.set(blockId, run);
          setUploads((current) => ({ ...current, [blockId]: "failed" }));
          if (error instanceof Error && error.message) toast(error.message, "error");
        });
    };
    run();
  }, [settleFile, toast]);

  /** A picture's or inline file's record as stored — its page copy made, or its
   *  bytes moved to a shared space — in every line that holds it. Bookkeeping,
   *  so it is not a step of undo. */
  const settlePicture = useCallback((path: string, stored: StoredFile) => {
    const current = latestTree();
    for (const block of Object.values(current.by_id)) {
      if (!block.content.some((run) => (run.mention?.kind === "image" || run.mention?.kind === "file") && run.mention.file.path === path)) continue;
      const settled = block.content.map((run) => (
        (run.mention?.kind === "image" || run.mention?.kind === "file") && run.mention.file.path === path
          ? { ...run, mention: { ...run.mention, file: stored } }
          : run
      ));
      const change = updateBlockContent(current, block.id, settled);
      if (change) write(change, { record: false });
    }
  }, [latestTree, write]);

  /** A picture's or inline file's bytes written behind it; one that fails waits,
   *  drawn from the bytes in hand, to be tried again (a click on it). */
  const sendPicture = useCallback((staged: StagedFile) => {
    const { path } = staged.file;
    const run = () => {
      const controller = new AbortController();
      controllers.current.set(path, controller);
      setPictureUploads((current) => ({ ...current, [path]: "uploading" }));
      setUploadProgress((current) => ({ ...current, [path]: 0 }));
      staged.transfer({
        signal: controller.signal,
        onProgress: (loaded, total) => {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
          setUploadProgress((current) => (current[path] === pct ? current : { ...current, [path]: pct }));
        },
      })
        .then((stored) => {
          controllers.current.delete(path);
          retries.current.delete(path);
          setPictureUploads(({ [path]: _done, ...rest }) => rest);
          setUploadProgress(({ [path]: _done, ...rest }) => rest);
          if (stored.preview) settlePicture(path, stored);
        })
        .catch((error: unknown) => {
          controllers.current.delete(path);
          setUploadProgress(({ [path]: _done, ...rest }) => rest);
          if (controller.signal.aborted) {
            retries.current.delete(path);
            setPictureUploads(({ [path]: _done, ...rest }) => rest);
            toast("已取消上传", "info");
            return;
          }
          retries.current.set(path, run);
          setPictureUploads((current) => ({ ...current, [path]: "failed" }));
          if (error instanceof Error && error.message) toast(error.message, "error");
        });
    };
    run();
  }, [settlePicture, toast]);

  const cancelUpload = useCallback((key: string) => {
    controllers.current.get(key)?.abort();
  }, []);

  /** Files into the page, where they were put: pictures among a line's words
   *  stand in them; anywhere else — beside a line, in place of an empty one —
   *  each is a line of its own, a picture's a line holding nothing but it.
   *  Every one is drawn at once from the bytes in hand and saved behind it. */
  const placeFiles = useCallback(async (files: File[], landing: Landing) => {
    if (!platform || readOnly || !files.length) return;
    if (landing.kind === "replace-picture") {
      const replacement = files[0];
      if (!replacement || !isImageType(replacement.type)) {
        toast("请选择图片文件", "error");
        return;
      }
      const singleRefusal = refuseFiles([replacement]);
      if (singleRefusal) {
        toast(singleRefusal, "error");
        return;
      }
      const holder = ownerOf(landing.blockId);
      const place = { pageId: holder, owner: platform.bootstrap.user.id, space: spaceOfPage(pagesRef.current, holder) };
      let stagedOne: StagedFile;
      try {
        stagedOne = await stageFile(platform.files, replacement, place);
      } catch {
        toast("Could not read that file", "error");
        return;
      }
      const current = latestTree();
      const anchor = current.by_id[landing.blockId];
      if (!anchor || mentionAt(anchor.content, landing.offset)?.kind !== "image") return;
      const next = updateMentionAt(anchor.content, landing.offset, () => ({ kind: "image", file: stagedOne.file }));
      execute(updateBlockContent(current, anchor.id, next));
      sendPicture(stagedOne);
      return;
    }
    if (landing.kind === "replace-file") {
      const replacement = files[0];
      if (!replacement) return;
      const singleRefusal = refuseFiles([replacement]);
      if (singleRefusal) {
        toast(singleRefusal, "error");
        return;
      }
      const holder = ownerOf(landing.blockId);
      const place = { pageId: holder, owner: platform.bootstrap.user.id, space: spaceOfPage(pagesRef.current, holder) };
      let stagedOne: StagedFile;
      try {
        stagedOne = await stageFile(platform.files, replacement, place);
      } catch {
        toast("无法读取该文件", "error");
        return;
      }
      const current = latestTree();
      const anchor = current.by_id[landing.blockId];
      const existing = anchor ? mentionAt(anchor.content, landing.offset) : undefined;
      if (!anchor || existing?.kind !== "file") return;
      const next = updateMentionAt(anchor.content, landing.offset, () => (
        isImageType(stagedOne.file.type)
          ? { kind: "image", file: stagedOne.file }
          : { kind: "file", file: stagedOne.file, ...(existing.display ? { display: existing.display } : {}) }
      ));
      execute(updateBlockContent(current, anchor.id, next));
      sendPicture(stagedOne);
      return;
    }
    const refusal = refuseFiles(files);
    if (refusal) {
      toast(refusal, "error");
      return;
    }
    // Stored with the page holding the line — a block may be shared apart.
    const holder = ownerOf(landing.blockId);
    const place = { pageId: holder, owner: platform.bootstrap.user.id, space: spaceOfPage(pagesRef.current, holder) };
    let staged: StagedFile[];
    try {
      staged = await Promise.all(files.map((file) => stageFile(platform.files, file, place)));
    } catch {
      toast("无法读取该文件", "error");
      return;
    }
    const current = latestTree();
    const anchor = current.by_id[landing.blockId];
    if (!anchor) return;
    const picture = (item: StagedFile) => isImageType(item.file.type);
    const tokenOf = (item: StagedFile) => (picture(item)
      ? ({ kind: "image", file: item.file } as const)
      : ({ kind: "file", file: item.file } as const));

    if (landing.kind === "words") {
      const length = inlinePlainText(anchor.content).length;
      let content = anchor.content;
      let caret = Math.min(landing.start, length);
      let to = Math.min(Math.max(landing.end, caret), length);
      for (const item of staged) {
        const placed = insertToken(content, caret, to, tokenOf(item));
        content = placed.content;
        caret = placed.caret;
        to = caret;
      }
      execute(updateBlockContent(current, anchor.id, content), { id: anchor.id, start: caret, force: true });
      for (const item of staged) sendPicture(item);
      return;
    }

    // Legacy empty file block: fill it directly with the first file, and place
    // any remaining files on a new inline line after it.
    const edge = landing.kind === "line" ? landing.edge : inlinePlainText(anchor.content) ? "after" : "fill";
    if (anchor.kind === "file" && edge === "fill") {
      const [first, ...others] = staged;
      const mutations: BlockMutation[] = [{
        action: "put",
        block: {
          ...anchor,
          kind: picture(first) ? "text" : "file",
          ...(picture(first)
            ? { file: undefined, content: [{ text: MENTION_CHAR, mention: { kind: "image", file: first.file } }] }
            : { file: first.file, content: [] }),
          language: undefined,
          width: undefined,
        },
      }];
      const placed: Array<{ id: string; staged: StagedFile; inline: boolean }> = [
        { id: anchor.id, staged: first, inline: picture(first) },
      ];
      if (others.length) {
        const siblings = orderedBlocks(current, anchor.parent_id);
        const index = siblings.findIndex((item) => item.id === anchor.id);
        const after = siblings[index + 1];
        const id = createId("block");
        const order = after ? (anchor.order + after.order) / 2 : anchor.order + BLOCK_ORDER_STEP;
        const inlineRuns: InlineContent = [];
        others.forEach((item, idx) => {
          if (idx > 0) inlineRuns.push({ text: " " });
          inlineRuns.push({ text: MENTION_CHAR, mention: tokenOf(item) });
        });
        mutations.push({ action: "put", block: createBlock(id, "text", { content: inlineRuns, parent_id: anchor.parent_id, order }) });
        others.forEach((item) => placed.push({ id, staged: item, inline: true }));
      }
      execute({ mutations });
      for (const item of placed) {
        if (item.inline) sendPicture(item.staged);
        else upload(item.id, item.staged);
      }
      return;
    }

    // Standalone audio files dropped/inserted onto an empty line or between
    // lines land as dedicated `file` blocks so they render immediately as
    // interactive inline audio players in both documents and memos.
    if (staged.every((item) => fileCategory(item.file) === "audio")) {
      const mutations: BlockMutation[] = [];
      const placed: Array<{ id: string; staged: StagedFile }> = [];
      let firstId = anchor.id;
      const insertAfter = (parent: string | null, startOrder: number, step: number, items: StagedFile[]) => {
        items.forEach((item, idx) => {
          const blockId = createId("block");
          const order = startOrder + step * (idx + 1);
          mutations.push({ action: "put", block: createBlock(blockId, "file", { file: item.file, content: [], parent_id: parent, order }) });
          placed.push({ id: blockId, staged: item });
        });
      };

      if (edge === "fill") {
        const [first, ...others] = staged;
        mutations.push({
          action: "put",
          block: {
            ...anchor,
            kind: "file",
            file: first.file,
            content: [],
            checked: undefined,
            language: undefined,
            width: undefined,
          },
        });
        placed.push({ id: anchor.id, staged: first });
        if (others.length) {
          const siblings = orderedBlocks(current, anchor.parent_id);
          const index = siblings.findIndex((item) => item.id === anchor.id);
          const nextSibling = siblings[index + 1];
          const step = nextSibling ? (nextSibling.order - anchor.order) / (others.length + 1) : BLOCK_ORDER_STEP;
          insertAfter(anchor.parent_id, anchor.order, step, others);
        }
      } else {
        const inside = landing.kind === "line" && landing.inside;
        const parent = inside ? anchor.id : anchor.parent_id;
        const siblings = orderedBlocks(current, parent);
        const index = siblings.findIndex((item) => item.id === anchor.id);
        const before = inside ? undefined : edge === "before" ? siblings[index - 1] : anchor;
        const after = inside ? siblings[0] : edge === "before" ? anchor : siblings[index + 1];
        const baseOrder = before
          ? before.order
          : after
            ? after.order - BLOCK_ORDER_STEP * (staged.length + 1)
            : 0;
        const step = before && after
          ? (after.order - before.order) / (staged.length + 1)
          : BLOCK_ORDER_STEP;
        insertAfter(parent, baseOrder, step, staged);
        firstId = placed[0]?.id ?? anchor.id;
      }
      execute({ mutations });
      selectBlocks(firstId, firstId);
      for (const item of placed) upload(item.id, item.staged);
      return;
    }

    // New files & images dropped/pasted onto an empty line or between lines
    // become inline mentions on one shared line so multiple files sit side by
    // side automatically, while a single file alone gets `data-alone` card look.
    const inlineRuns: InlineContent = [];
    staged.forEach((item, idx) => {
      if (idx > 0) inlineRuns.push({ text: " " });
      inlineRuns.push({ text: MENTION_CHAR, mention: tokenOf(item) });
    });
    const mutations: BlockMutation[] = [];
    let targetId = anchor.id;
    if (edge === "fill") {
      mutations.push({
        action: "put",
        block: {
          ...anchor,
          kind: anchor.kind === "file" ? "text" : anchor.kind,
          content: inlineRuns,
          file: undefined,
          checked: anchor.kind === "todo" ? anchor.checked : undefined,
          language: undefined,
          width: undefined,
        },
      });
    } else {
      const inside = landing.kind === "line" && landing.inside;
      const parent = inside ? anchor.id : anchor.parent_id;
      const siblings = orderedBlocks(current, parent);
      const index = siblings.findIndex((item) => item.id === anchor.id);
      const before = inside ? undefined : edge === "before" ? siblings[index - 1] : anchor;
      const after = inside ? siblings[0] : edge === "before" ? anchor : siblings[index + 1];
      const order = before && after
        ? (before.order + after.order) / 2
        : before
          ? before.order + BLOCK_ORDER_STEP
          : after
            ? after.order - BLOCK_ORDER_STEP
            : BLOCK_ORDER_STEP;
      targetId = createId("block");
      mutations.push({ action: "put", block: createBlock(targetId, "text", { content: inlineRuns, parent_id: parent, order }) });
    }
    execute({ mutations });
    selectBlocks(targetId, targetId);
    for (const item of staged) sendPicture(item);
  }, [execute, latestTree, ownerOf, pagesRef, platform, readOnly, selectBlocks, sendPicture, toast, upload]);

  /** Opens the native file picker and places whatever is chosen at `landing`. */
  const pickMedia = useCallback((landing: Landing, options?: { accept?: string; multiple?: boolean }) => {
    const input = fileInput.current;
    if (!input || readOnly) return;
    pickLanding.current = landing;
    input.value = "";
    input.accept = options?.accept ?? "";
    input.multiple = options?.multiple ?? true;
    input.click();
  }, [readOnly]);

  /** Opens the file picker for a file block: to fill it, or to replace what
   *  it holds. */
  const pickFile = useCallback((block: Block) => {
    pickMedia({ kind: "line", blockId: block.id, edge: "fill" }, { accept: "", multiple: !block.file });
  }, [pickMedia]);

  /** Opens the file picker to replace an existing image mention in place. */
  const pickPictureReplacement = useCallback((blockId: string, offset: number) => {
    pickMedia({ kind: "replace-picture", blockId, offset }, { accept: "image/*", multiple: false });
  }, [pickMedia]);

  /** Opens the file picker to replace an existing inline file mention in place. */
  const pickFileReplacement = useCallback((blockId: string, offset: number) => {
    pickMedia({ kind: "replace-file", blockId, offset }, { accept: "", multiple: false });
  }, [pickMedia]);

  const onFileInputChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.currentTarget.files ?? [])];
    event.currentTarget.value = "";
    const landing = pickLanding.current;
    pickLanding.current = null;
    if (landing && files.length) void placeFiles(files, landing);
  }, [placeFiles]);

  /* A page shared after its pictures went in — or a block pasted in from
     another page — can hold files its readers cannot reach: written to the
     writer's own store, or another space's. Whoever can read them copies them
     to where this page's readers can, once. */
  useEffect(() => {
    if (readOnly || !platform) return;
    for (const block of Object.values(tree.by_id)) {
      const space = spaceOfPage(pages, ownerOf(block.id));
      for (const run of block.content) {
        if ((run.mention?.kind !== "image" && run.mention?.kind !== "file") || pictureUploads[run.mention.file.path]) continue;
        const { path } = run.mention.file;
        homeFile(platform.files, platform.bootstrap.user.id, resolveFile(run.mention.file), space, `media ${block.id} ${path}`, (copy) => settlePicture(path, copy));
      }
      const file = normalizeStoredFile(block.file);
      if (block.kind !== "file" || uploads[block.id] || !file) continue;
      homeFile(platform.files, platform.bootstrap.user.id, resolveFile(file), space, `block ${block.id}`, (copy) => settleFile(block.id, file.path, copy));
    }
  }, [ownerOf, pages, pictureUploads, platform, readOnly, resolveFile, settleFile, settlePicture, tree, uploads]);

  /* Files dragged in from the desktop must never be opened by the browser in
     place of the app when they miss a block. */
  useEffect(() => {
    const keep = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    window.addEventListener("dragover", keep);
    window.addEventListener("drop", keep);
    return () => {
      window.removeEventListener("dragover", keep);
      window.removeEventListener("drop", keep);
    };
  }, []);

  return {
    uploads,
    pictureUploads,
    uploadProgress,
    retries,
    fileInput,
    placeFiles,
    pickMedia,
    pickFile,
    pickPictureReplacement,
    pickFileReplacement,
    cancelUpload,
    onFileInputChange,
  };
}
