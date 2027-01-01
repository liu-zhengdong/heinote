import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { blockFieldKey } from "../../collaboration/ot/page";
import type { SemanticLocalOpInput } from "../../collaboration/client";
import type { JsonRecord } from "../../collaboration/protocol";
import { createBlock } from "../../core/block-tree";
import type { CanvasPoint } from "../../core/canvas";
import { embedFromUrl } from "../../core/embeds";
import { downloadFileName, fileCategory, normalizeStoredFile } from "../../core/files";
import { createId } from "../../core/ids";
import { spaceOfPage } from "../../core/page-tree";
import { storedRuns } from "../../core/stored-runs";
import type { Block, CanvasFrame, LoadedNotePage, NotePage, StoredFile } from "../../core/types";
import type { PlatformClient } from "../../platform/client";
import { downloadHrefFile } from "../../platform/download";
import { storedBlock } from "../../platform/records";
import { readEmbedDetails } from "../editor/embed-details";
import { homeFile, isImageType, notShown, refuseFiles, showFile, stageFile } from "../editor/file-store";
import type { MediaActions, UploadState } from "../editor/MediaBlocks";
import type { ReaderContext } from "../share/reader";

interface CanvasMediaDeps {
  page: LoadedNotePage;
  pages: Record<string, NotePage>;
  rootNodes: Block[];
  readOnly: boolean;
  shareToken?: string;
  platform: PlatformClient | null;
  stageRef: React.RefObject<HTMLDivElement | null>;
  screenToWorld(clientX: number, clientY: number): CanvasPoint;
  applyOps(ops: readonly SemanticLocalOpInput[], record?: boolean): void;
  commitPageOps(pageId: string, ops: readonly SemanticLocalOpInput[], options?: { record?: boolean; fold?: boolean }): boolean;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}

function useCanvasFileHoming({
  pageId,
  rootNodes,
  readOnly,
  shareToken,
  platform,
  space,
  commitPageOps,
}: {
  pageId: string;
  rootNodes: Block[];
  readOnly: boolean;
  shareToken?: string;
  platform: PlatformClient | null;
  space: string | undefined;
  commitPageOps: CanvasMediaDeps["commitPageOps"];
}) {
  const myId = platform?.bootstrap.user.id;
  useEffect(() => {
    if (readOnly || shareToken || !platform || !myId) return;
    for (const block of rootNodes) {
      if (block.kind === "file" && block.file) {
        const f = normalizeStoredFile(block.file);
        if (f && (f.space ?? "") !== (space ?? "")) {
          homeFile(platform.files, myId, f, space, `${pageId}:${block.id}`, (copied) => {
            commitPageOps(pageId, [{ op: { type: "set_block_fields", blockId: block.id, patch: { file: copied as unknown as JsonRecord } } }], { record: false });
          });
        }
      }
      if (block.kind === "text") {
        const img = block.content.find((r) => r.mention?.kind === "image")?.mention;
        if (img?.kind === "image" && (img.file.space ?? "") !== (space ?? "")) {
          homeFile(platform.files, myId, img.file, space, `${pageId}:${block.id}`, (copied) => {
            commitPageOps(pageId, [{
              textTarget: {
                field: blockFieldKey(pageId, block.id),
                content: storedRuns(block.content.map((r) => (r.mention?.kind === "image" ? { ...r, mention: { ...r.mention, file: copied } } : r))),
              },
            }], { record: false });
          });
        }
      }
    }
  }, [commitPageOps, myId, pageId, platform, readOnly, rootNodes, shareToken, space]);
}

function useCanvasMediaActions({
  platform,
  shareToken,
  filePickerRef,
  filePickerAcceptRef,
  uploadControllers,
  uploadRetries,
  setUploads,
  setPreviewFile,
}: {
  platform: PlatformClient | null;
  shareToken?: string;
  filePickerRef: React.RefObject<HTMLInputElement | null>;
  filePickerAcceptRef: React.MutableRefObject<"image" | "file">;
  uploadControllers: React.MutableRefObject<Map<string, AbortController>>;
  uploadRetries: React.MutableRefObject<Map<string, () => void>>;
  setUploads: Dispatch<SetStateAction<Record<string, UploadState>>>;
  setPreviewFile: Dispatch<SetStateAction<StoredFile | null>>;
}): MediaActions {
  return useMemo<MediaActions>(() => {
    const fileHref = (file: StoredFile) => {
      if (shareToken) return `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`;
      const clean = normalizeStoredFile(file);
      if (!clean) return "";
      const scope = clean.space ?? "personal";
      return platform?.files.href?.(clean.path, { spaceId: clean.space }) ?? `/api/files/${encodeURIComponent(scope)}/${encodeURIComponent(clean.path)}`;
    };
    const fileStreamUrl: NonNullable<MediaActions["fileStreamUrl"]> = (file, options) => {
      const base = fileHref(file);
      if (!options?.download) return base;
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}download=1&name=${encodeURIComponent(downloadFileName(file))}`;
    };
    return {
      showFile: (file, which) => {
        if (shareToken) {
          const path = which === "page" && file.preview ? file.preview : file.path;
          const url = `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(path)}`;
          return { url, ready: Promise.resolve(url), release() {} };
        }
        return platform ? showFile(platform.files, file, which) : notShown();
      },
      fileStreamUrl,
      pickFile: () => {
        filePickerAcceptRef.current = "file";
        filePickerRef.current?.click();
      },
      downloadFile: (block) => {
        const file = normalizeStoredFile(block.file);
        if (!file) return;
        const href = fileStreamUrl(file, { download: true });
        if (!href) return;
        void downloadHrefFile(
          href,
          downloadFileName(file),
          shareToken ? undefined : { scope: file.space, path: file.path },
        ).catch(() => undefined);
      },
      previewFile: (file) => setPreviewFile(file),
      retryUpload: (block) => uploadRetries.current.get(block.id)?.(),
      cancelUpload: (block) => {
        uploadControllers.current.get(block.id)?.abort();
        uploadControllers.current.delete(block.id);
        setUploads(({ [block.id]: _u, ...rest }) => rest);
      },
    };
  }, [filePickerAcceptRef, filePickerRef, platform, setPreviewFile, setUploads, shareToken, uploadControllers, uploadRetries]);
}

export function useCanvasMedia(deps: CanvasMediaDeps) {
  const {
    page, pages, rootNodes, readOnly, shareToken, platform, stageRef,
    screenToWorld, applyOps, commitPageOps, setSelectedIds, toast,
  } = deps;

  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const filePickerAcceptRef = useRef<"image" | "file">("image");
  const [embedDialogOpen, setEmbedDialogOpen] = useState(false);
  const [embedUrlInput, setEmbedUrlInput] = useState("");
  const [previewImage, setPreviewImage] = useState<StoredFile | null>(null);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);
  const [uploads, setUploads] = useState<Record<string, UploadState>>({});
  const [uploadProgress, setUploadProgress] = useState<Record<string, number>>({});
  const uploadControllers = useRef(new Map<string, AbortController>());
  const uploadRetries = useRef(new Map<string, () => void>());

  const space = spaceOfPage(pages, page.id);
  useCanvasFileHoming({ pageId: page.id, rootNodes, readOnly, shareToken, platform, space, commitPageOps });

  const mediaActions = useCanvasMediaActions({
    platform, shareToken, filePickerRef, filePickerAcceptRef,
    uploadControllers, uploadRetries, setUploads, setPreviewFile,
  });

  const readerContext = useMemo<ReaderContext>(() => ({
    pages: new Map<string, NotePage>(Object.entries(pages)),
    fileHref: (file) => {
      if (shareToken) return `/api/public/${encodeURIComponent(shareToken)}/files?path=${encodeURIComponent(file.path)}`;
      return platform?.files.href?.(file.path, { spaceId: file.space }) ?? file.name;
    },
    pageHref: (id) => `#page=${encodeURIComponent(id)}`,
    unresolvedPageLabel: shareToken ? "未公开页面" : "No access",
    onImageClick: (file) => setPreviewImage(file),
    onFileClick: (file) => setPreviewFile(file),
  }), [pages, platform, shareToken]);

  const placeCanvasFiles = useCallback(async (filesList: File[], worldCenter?: CanvasPoint) => {
    if (readOnly || !platform) return;
    const refusal = refuseFiles(filesList);
    if (refusal) { toast(refusal, "error"); return; }
    const rect = stageRef.current?.getBoundingClientRect();
    const basePt = worldCenter ?? screenToWorld(
      (rect?.left ?? 0) + (stageRef.current?.clientWidth ?? 800) / 2,
      (rect?.top ?? 0) + (stageRef.current?.clientHeight ?? 600) / 2,
    );
    const place = { pageId: page.id, owner: platform.bootstrap.user.id, space };

    for (let i = 0; i < filesList.length; i++) {
      let staged;
      try { staged = await stageFile(platform.files, filesList[i], place); }
      catch { toast("无法读取该文件", "error"); continue; }
      const blockId = createId("block");
      const isImg = isImageType(staged.file.type);
      const ratio = isImg && staged.file.width && staged.file.height ? staged.file.height / staged.file.width : 0.75;
      const w = isImg ? Math.min(440, Math.max(180, staged.file.width ?? 320)) : 300;
      const h = isImg ? Math.max(100, Math.round(w * ratio)) : (fileCategory(staged.file) === "audio" ? 110 : 76);
      const frame: CanvasFrame = { x: Math.round(basePt.x - w / 2 + i * 28), y: Math.round(basePt.y - h / 2 + i * 28), w, h, z: 10 };
      const block = isImg
        ? createBlock(blockId, "text", { parent_id: null, order: Date.now() + i, frame, content: [{ text: "\u2063", mention: { kind: "image", file: staged.file } }] })
        : createBlock(blockId, "file", { parent_id: null, order: Date.now() + i, frame, file: staged.file });
      applyOps([{ op: { type: "create_block", block: { ...storedBlock(block), page: page.id } as JsonRecord, parentId: null } }]);
      setSelectedIds(new Set([blockId]));

      const controller = new AbortController();
      uploadControllers.current.set(blockId, controller);
      setUploads((prev) => ({ ...prev, [blockId]: "uploading" }));
      setUploadProgress((prev) => ({ ...prev, [blockId]: 0 }));

      const runUpload = () => {
        void staged.transfer({
          signal: controller.signal,
          onProgress: (loaded, total) => {
            const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
            setUploadProgress((prev) => (prev[blockId] === pct ? prev : { ...prev, [blockId]: pct }));
          },
        }).then((stored) => {
          uploadControllers.current.delete(blockId);
          uploadRetries.current.delete(blockId);
          setUploads(({ [blockId]: _done, ...rest }) => rest);
          setUploadProgress(({ [blockId]: _done, ...rest }) => rest);
          if (!stored.preview) return;
          if (isImg) {
            commitPageOps(page.id, [{ textTarget: { field: blockFieldKey(page.id, blockId), content: storedRuns([{ text: "\u2063", mention: { kind: "image", file: stored } }]) } }], { record: false });
          } else {
            commitPageOps(page.id, [{ op: { type: "set_block_fields", blockId, patch: { file: stored as unknown as JsonRecord } } }], { record: false });
          }
        }).catch(() => {
          uploadControllers.current.delete(blockId);
          if (controller.signal.aborted) return;
          uploadRetries.current.set(blockId, runUpload);
          setUploads((prev) => ({ ...prev, [blockId]: "failed" }));
        });
      };
      runUpload();
    }
  }, [applyOps, commitPageOps, page.id, platform, readOnly, screenToWorld, setSelectedIds, space, stageRef, toast]);

  const addEmbedNode = useCallback((rawUrl: string) => {
    if (readOnly) return;
    const parsed = embedFromUrl(rawUrl.trim());
    if (!parsed) { toast("仅支持 YouTube 或 X (Twitter) 链接", "error"); return; }
    const rect = stageRef.current?.getBoundingClientRect();
    const center = screenToWorld(
      (rect?.left ?? 0) + (stageRef.current?.clientWidth ?? 800) / 2,
      (rect?.top ?? 0) + (stageRef.current?.clientHeight ?? 600) / 2,
    );
    const blockId = createId("block");
    const block = createBlock(blockId, "embed", {
      parent_id: null, order: Date.now(), embed: parsed,
      frame: { x: Math.round(center.x - 160), y: Math.round(center.y - 115), w: 320, h: 230, z: 10 },
    });
    applyOps([{ op: { type: "create_block", block: { ...storedBlock(block), page: page.id } as JsonRecord, parentId: null } }]);
    setSelectedIds(new Set([blockId]));
    setEmbedDialogOpen(false);
    setEmbedUrlInput("");
    if (!parsed.read) {
      void readEmbedDetails(parsed).then((resolved) => {
        if (!resolved) return;
        commitPageOps(page.id, [{ op: { type: "set_block_fields", blockId, patch: { embed: resolved as unknown as JsonRecord } } }], { record: false });
      });
    }
  }, [applyOps, commitPageOps, page.id, readOnly, screenToWorld, setSelectedIds, stageRef, toast]);

  const pickMedia = useCallback((accept: "image" | "file") => {
    filePickerAcceptRef.current = accept;
    if (filePickerRef.current) {
      filePickerRef.current.accept = accept === "image" ? "image/*" : "";
      filePickerRef.current.click();
    }
  }, []);

  return {
    filePickerRef, embedDialogOpen, setEmbedDialogOpen, embedUrlInput, setEmbedUrlInput,
    previewImage, setPreviewImage, previewFile, setPreviewFile,
    uploads, uploadProgress, mediaActions, readerContext,
    placeCanvasFiles, addEmbedNode, pickMedia,
  };
}
