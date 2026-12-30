import express, { type Express, type Request, type Response } from "express";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import schema from "../schema.ts";
import { normalizeBlockTree } from "../src/core/block-tree.ts";
import { isImageType, normalizeMediaType, normalizeStoredFile, validStoredFilePath } from "../src/core/files.ts";
import type { Block, BlockTree, StoredFile } from "../src/core/types.ts";
import {
  abortFileUploadSession,
  completeFileUploadSession,
  createFileUploadSession,
  generatedUploadPath,
  getFileUploadSession,
  listScopeFiles,
  serveStoredFile,
  streamDirectFileUpload,
  uploadFilePart,
} from "./file-uploads.ts";
import { fail, type Actor, type Store } from "./store.ts";

/* Agent attachment boundary: PUT writes bytes into the same FileStore the
   browser uses, GET reads them back, and checkedStoredFile is the single
   reference check every Agent surface shares (image properties, file
   paragraphs, image mentions). */

/* The stored-path rule lives in src/core/files.ts so the write endpoint and
   every reader (records, references, downloads) judge the same shape:
   `files/` plus portable segments, any script, no traversal. */
const pathSchema = z.string().min(1).max(320)
  .refine(validStoredFilePath, "附件路径无效：需以 files/ 开头；段内不能含 \\ : * ? \" < > | 或控制字符，不能以空格或点结尾，不能用 con、nul、com1 这类设备名。");
const scopeParam = z.string().min(1).max(256);
const nameParam = z.string().trim().min(1).max(255);

/** The record shape of a StoredFile, strict: unknown keys are rejected so a
 *  passed-in reference is exactly what the records keep. Shared by
 *  propertyFiles, file paragraphs and image mentions. */
export const storedFileSchema = schema.definition.collections.pages.fields.cover_image.unwrap().strict().extend({
  path: pathSchema,
  owner: z.string().min(1).max(256).refine((value) => !["__proto__", "prototype", "constructor"].includes(value), "标识无效。"),
  space: z.string().min(1).max(256).refine((value) => !["__proto__", "prototype", "constructor"].includes(value), "标识无效。").optional(),
  name: z.string().min(1).max(255), size: z.number().int().min(0), type: z.string().max(125),
  width: z.number().int().min(1).max(50000).optional(), height: z.number().int().min(1).max(50000).optional(),
  duration: z.number().positive().max(86400).optional(),
  preview: pathSchema.optional(),
});

/** A reference an Agent hands back must be one the server could have issued:
 *  normalize-clean and deep-equal to the input, owned by the target scope,
 *  and still indexed with the same type and size. `image` additionally
 *  requires a browser-drawable image type. `scope` is the resolved internal
 *  scope (`user:<id>` or the space id). */
export function checkedStoredFile(store: Store, who: Actor, scope: string, input: unknown, image = false): StoredFile {
  const normalized = normalizeStoredFile(input);
  if (!normalized || !isDeepStrictEqual(normalized, input)) fail(400, "附件引用无效。", "bad_request");
  if (scope.startsWith("user:") ? normalized.owner !== who.user.id || normalized.space !== undefined
                               : normalized.space !== scope) fail(400, "附件必须属于目标空间。", "bad_request");
  const known = store.one("SELECT type,size FROM files WHERE scope=? AND path=?", scope, normalized.path);
  if (!known || known.type !== normalized.type || Number(known.size) !== normalized.size)
    fail(400, "附件不存在，或附件元数据不匹配。", "bad_request");
  if (normalized.preview) {
    const preview = store.one("SELECT type FROM files WHERE scope=? AND path=?", scope, normalized.preview);
    if (!preview || !isImageType(String(preview.type))) fail(400, "图片预览不存在。", "bad_request");
  }
  if (image && !isImageType(normalized.type)) fail(400, "附件不是图片。", "bad_request");
  return normalized;
}

/** Normalizes a raw BlockTree and verifies every stored file block and inline
 *  image/file mention belongs to `scope` with matching file metadata. */
export function validateStoredBlockTree(
  store: Store,
  who: Actor,
  scope: string,
  rawTree: { by_id: Record<string, unknown> },
): BlockTree {
  const normalized = normalizeBlockTree(rawTree);
  const nextById: Record<string, Block> = {};
  for (const [blockId, block] of Object.entries(normalized.by_id)) {
    const file = block.kind === "file" && block.file
      ? checkedStoredFile(store, who, scope, block.file, false)
      : block.file;
    const content = block.content.map((run) => {
      if (run.mention?.kind !== "image" && run.mention?.kind !== "file") return run;
      const verified = checkedStoredFile(store, who, scope, run.mention.file, run.mention.kind === "image");
      return { ...run, mention: { ...run.mention, file: verified } };
    });
    nextById[blockId] = {
      ...block,
      content,
      ...(file ? { file } : {}),
    };
  }
  return { by_id: nextById };
}

export function attachAgentFiles(app: Express, store: Store, actor: (req: Request) => Actor): void {
  const jsonBody = express.json({ limit: "64kb" });

  app.post("/api/v1/files/uploads", jsonBody, (req, res) => {
    const who = actor(req);
    res.status(201).json(createFileUploadSession(store, who, req.body ?? {}, "agent"));
  });

  app.get("/api/v1/files/uploads/:id", (req, res) => {
    const who = actor(req);
    res.json(getFileUploadSession(store, who, String(req.params.id)));
  });

  app.put("/api/v1/files/uploads/:id/parts/:index", async (req, res) => {
    const who = actor(req);
    const rawIndex = String(req.params.index);
    if (!/^\d+$/.test(rawIndex)) fail(400, "分片序号无效。", "bad_request");
    res.json(await uploadFilePart(store, who, String(req.params.id), Number(rawIndex), req));
  });

  app.post("/api/v1/files/uploads/:id/complete", jsonBody, async (req, res) => {
    const who = actor(req);
    const stored = await completeFileUploadSession(store, who, String(req.params.id), { auditToken: true });
    res.status(201).json(stored);
  });

  app.delete("/api/v1/files/uploads/:id", (req, res) => {
    const who = actor(req);
    if (!abortFileUploadSession(store, who, String(req.params.id))) fail(404, "上传会话不存在。", "not_found");
    res.json({ ok: true });
  });

  app.put("/api/v1/files/:scope", async (req, res) => {
    const who = actor(req);
    const requested = scopeParam.parse(req.params.scope);
    const scope = store.scope(who, requested, true);
    const input = z.object({ path: pathSchema.optional(), name: nameParam.optional() }).strict().parse(req.query);
    const type = normalizeMediaType(req.get("content-type"));
    const path = input.path ?? generatedUploadPath("agent", input.name ?? "file");
    const name = input.name ?? input.path?.split("/").at(-1) ?? path.split("/").at(-1)!;
    const file = await streamDirectFileUpload(req, store, who, scope, path, type, {
      allowEmpty: false,
      name,
      auditToken: true,
    });
    res.status(201).json(file);
  });

  app.get("/api/v1/files/:scope/list", (req: Request, res: Response) => {
    const who = actor(req);
    res.json(listScopeFiles(store, who, scopeParam.parse(req.params.scope), req.query));
  });

  app.get("/api/v1/files/:scope", (req: Request, res: Response) => {
    const who = actor(req);
    const scope = store.scope(who, scopeParam.parse(req.params.scope));
    const path = pathSchema.parse(req.query.path);
    serveStoredFile(req, res, store, scope, path);
  });
}
