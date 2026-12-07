import type { Request, Response } from "express";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline, type Readable } from "node:stream";
import { z } from "zod";
import { downloadFileName, validStoredFilePath } from "../src/core/files.ts";
import type { StoredFile } from "../src/core/types.ts";
import {
  FileTooLargeError,
  fileUploadLimits,
  formatLimitLabel,
  MAX_UPLOAD_PART_SIZE_BYTES,
  maxAttachmentBytes,
  MIN_UPLOAD_PART_SIZE_BYTES,
  type PreparedBlob,
} from "./files.ts";
import { externalScope } from "./mutation.ts";
import { fail, type Actor, type Store } from "./store.ts";
import { recordTokenEvent } from "./token-identity.ts";

export const UPLOAD_SESSION_TTL_MS = 24 * 3600_000;
const STALE_TEMP_AGE_MS = 2 * 3600_000;
const UPLOAD_ID_RE = /^[a-f0-9-]{8,64}$/i;

const pathSchema = z.string().min(1).max(320)
  .refine(
    (value) => validStoredFilePath(value) || (value.startsWith("chat/") && validStoredFilePath(`files/${value}`)),
    "附件路径无效：需以 files/ 开头；段内不能含 \\ : * ? \" < > | 或控制字符，不能以空格或点结尾，不能用 con、nul、com1 这类设备名。",
  );
const scopeParam = z.string().min(1).max(256);
const nameParam = z.string().trim().min(1).max(255);
const mediaTypeParam = z.string().trim().min(1).max(125);

export function safeUploadFileName(name: string): string {
  const sanitize = (value: string) => value.normalize("NFKD").replace(/[^\w.-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  const ext = /\.[^./]{1,10}$/.exec(name)?.[0] ?? "";
  const stem = sanitize(ext ? name.slice(0, -ext.length) : name) || "file";
  return `${stem}${ext}`.slice(-80);
}

export function generatedUploadPath(prefix: "agent" | "uploads", name: string): string {
  return `files/${prefix}/${randomUUID().replaceAll("-", "")}/${safeUploadFileName(name)}`;
}

interface UploadSessionMeta {
  id: string;
  userId: string;
  scope: string;
  externalScope: string;
  path: string;
  name: string;
  type: string;
  size: number;
  partSize: number;
  totalParts: number;
  createdAt: number;
  expiresAt: number;
}

export interface UploadSessionDto {
  id: string;
  scope: string;
  path: string;
  name: string;
  type: string;
  size: number;
  partSize: number;
  totalParts: number;
  receivedParts: number[];
  expiresAt: number;
}

function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return "invalid";
  const spec = trimmed.slice(6).trim();
  // Only handle single-range requests; multi-range falls back cleanly.
  if (!spec || spec.includes(",")) return "invalid";
  const dash = spec.indexOf("-");
  if (dash < 0) return "invalid";
  const startRaw = spec.slice(0, dash).trim();
  const endRaw = spec.slice(dash + 1).trim();
  if (size <= 0) return "invalid";
  if (!startRaw) {
    // Suffix range: bytes=-500
    if (!/^\d+$/.test(endRaw)) return "invalid";
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  if (!/^\d+$/.test(startRaw)) return "invalid";
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  if (!endRaw) return { start, end: size - 1 };
  if (!/^\d+$/.test(endRaw)) return "invalid";
  const end = Math.min(size - 1, Number(endRaw));
  if (!Number.isSafeInteger(end) || end < start) return "invalid";
  return { start, end };
}

/** Serves an immutable stored attachment with optional `?download=1`, optional
 *  `?name=...`, HTTP `Range` (`206 Partial Content`), `ETag` (`304`), and
 *  strict sandbox CSP. Shared across browser, public share, and Agent APIs. */
export function serveStoredFile(
  req: Request,
  res: Response,
  store: Store,
  scope: string,
  path: string,
  options: { immutable?: boolean; defaultName?: string } = {},
): void {
  const meta = store.files.stat(scope, path);
  if (!meta) fail(404, "附件不存在。", "not_found");

  const downloadQuery = typeof req.query.download === "string" ? req.query.download.toLowerCase() : "";
  const forceDownload = downloadQuery === "1" || downloadQuery === "true";
  const requestedName = typeof req.query.name === "string"
    ? req.query.name.replace(/[\r\n\u0000-\u001f]/g, "").trim().slice(0, 255)
    : "";
  const filename = downloadFileName({
    name: requestedName || options.defaultName,
    path,
    type: meta.type,
  });

  const etag = `"${meta.hash}"`;
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("ETag", etag);
  res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (options.immutable !== false) {
    res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  }
  res.setHeader(
    "Content-Disposition",
    `${forceDownload ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  );

  const rangeHeader = req.get("range");
  if (!rangeHeader && req.get("if-none-match") === etag) {
    res.status(304).end();
    return;
  }

  const range = parseByteRange(rangeHeader, meta.size);
  if (range === "invalid") {
    res.status(416);
    res.setHeader("Content-Range", `bytes */${meta.size}`);
    res.end();
    return;
  }

  if (range) {
    const file = store.files.read(scope, path, range);
    if (!file) fail(404, "附件不存在。", "not_found");
    res.status(206);
    res.setHeader("Content-Type", file.type);
    res.setHeader("Content-Range", `bytes ${range.start}-${range.end}/${file.size}`);
    res.setHeader("Content-Length", String(range.end - range.start + 1));
    pipeline(file.stream, res, (error) => { if (error) res.destroy(error); });
    return;
  }

  const file = store.files.read(scope, path);
  if (!file) fail(404, "附件不存在。", "not_found");
  res.setHeader("Content-Type", file.type);
  res.setHeader("Content-Length", String(file.size));
  pipeline(file.stream, res, (error) => { if (error) res.destroy(error); });
}

/** Streams a direct PUT body directly to disk, then commits metadata & quota
 *  inside a short SQLite transaction. Cleans up any unreferenced blob if the
 *  transaction fails (e.g. quota exceeded or 409 path conflict). */
export async function streamDirectFileUpload(
  req: Request,
  store: Store,
  who: Actor,
  scope: string,
  path: string,
  type: string,
  options: { allowEmpty?: boolean; name?: string; auditToken?: boolean } = {},
): Promise<StoredFile> {
  const limit = maxAttachmentBytes();
  const declaredLength = Number(req.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    req.resume();
    fail(413, `附件不能超过 ${formatLimitLabel(limit)}。`, "too_large");
  }

  let prepared: PreparedBlob;
  try {
    prepared = await store.files.streamToTemp(req, limit);
  } catch (error) {
    if (error instanceof FileTooLargeError) {
      fail(413, error.message, "too_large");
    }
    throw error;
  }

  if (!options.allowEmpty && prepared.size === 0) {
    rmSync(prepared.tempPath, { force: true });
    fail(400, "需要附件内容。", "bad_request");
  }

  const displayName = options.name ?? path.split("/").at(-1) ?? "file";
  try {
    return store.transaction((): StoredFile => {
      if (!store.files.writePrepared(scope, path, type, prepared)) {
        fail(409, "附件路径已存在。", "conflict");
      }
      const stored: StoredFile = {
        path,
        owner: who.user.id,
        ...(scope.startsWith("user:") ? {} : { space: scope }),
        name: displayName,
        size: prepared.size,
        type,
      };
      if (options.auditToken) {
        recordTokenEvent(store.db, who.tokenId, { action: "upload", pageId: path, pageTitle: displayName });
      }
      return stored;
    });
  } catch (error) {
    // If quota enforcement or conflict rolled back SQLite, unlink any newly
    // moved blob that has no surviving index row.
    store.files.unlinkIfUnreferenced(prepared.hash);
    throw error;
  }
}

/* ── Chunked upload sessions (for files larger than single-request threshold) ── */

const createSessionSchema = z.object({
  scope: scopeParam.default("personal"),
  path: pathSchema.optional(),
  name: nameParam.optional(),
  type: mediaTypeParam.optional().default("application/octet-stream"),
  size: z.number().int().min(1),
  partSize: z.number().int().min(MIN_UPLOAD_PART_SIZE_BYTES).max(MAX_UPLOAD_PART_SIZE_BYTES).optional(),
}).strict();

function sessionDir(store: Store, uploadId: string): string {
  if (!UPLOAD_ID_RE.test(uploadId)) fail(404, "上传会话不存在。", "not_found");
  return join(store.files.uploadsDirectory, uploadId);
}

function readSessionMeta(store: Store, uploadId: string): UploadSessionMeta | null {
  const dir = sessionDir(store, uploadId);
  const metaPath = join(dir, "meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as UploadSessionMeta;
    if (!parsed || parsed.id !== uploadId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function receivedPartsOf(dir: string, totalParts: number): number[] {
  if (!existsSync(dir)) return [];
  const received: number[] = [];
  for (const name of readdirSync(dir)) {
    const match = /^part-(\d+)$/.exec(name);
    if (!match) continue;
    const index = Number(match[1]);
    if (Number.isInteger(index) && index >= 0 && index < totalParts) received.push(index);
  }
  received.sort((a, b) => a - b);
  return received;
}

function toSessionDto(dir: string, meta: UploadSessionMeta): UploadSessionDto {
  return {
    id: meta.id,
    scope: meta.externalScope,
    path: meta.path,
    name: meta.name,
    type: meta.type,
    size: meta.size,
    partSize: meta.partSize,
    totalParts: meta.totalParts,
    receivedParts: receivedPartsOf(dir, meta.totalParts),
    expiresAt: meta.expiresAt,
  };
}

function requireOwnedSession(store: Store, who: Actor, uploadId: string): { dir: string; meta: UploadSessionMeta } {
  const dir = sessionDir(store, uploadId);
  const meta = readSessionMeta(store, uploadId);
  if (!meta) fail(404, "上传会话不存在或已过期。", "not_found");
  if (meta.userId !== who.user.id) fail(403, "无权访问此上传会话。", "forbidden");
  if (meta.expiresAt < Date.now()) {
    rmSync(dir, { recursive: true, force: true });
    fail(410, "上传会话已过期，请重新上传。", "upload_expired");
  }
  // Re-verify write access to target scope (permissions may have changed).
  store.scope(who, meta.externalScope, true);
  return { dir, meta };
}

export function createFileUploadSession(
  store: Store,
  who: Actor,
  rawInput: unknown,
  pathPrefix: "agent" | "uploads" = "uploads",
): UploadSessionDto {
  const input = createSessionSchema.parse(rawInput);
  const scope = store.scope(who, input.scope, true);
  const limit = maxAttachmentBytes();
  if (input.size > limit) {
    fail(413, `附件不能超过 ${formatLimitLabel(limit)}。`, "too_large");
  }

  const limits = fileUploadLimits();
  const partSize = input.partSize ?? limits.partSizeBytes;
  const totalParts = Math.ceil(input.size / partSize);
  const name = input.name ?? input.path?.split("/").at(-1) ?? "file";
  const path = input.path ?? generatedUploadPath(pathPrefix, name);
  const type = input.type.toLowerCase();
  const id = randomUUID();
  const now = Date.now();
  const meta: UploadSessionMeta = {
    id,
    userId: who.user.id,
    scope,
    externalScope: externalScope(scope),
    path,
    name,
    type,
    size: input.size,
    partSize,
    totalParts,
    createdAt: now,
    expiresAt: now + UPLOAD_SESSION_TTL_MS,
  };

  const dir = join(store.files.uploadsDirectory, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
  return toSessionDto(dir, meta);
}

export function getFileUploadSession(store: Store, who: Actor, uploadId: string): UploadSessionDto {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  return toSessionDto(dir, meta);
}

export async function uploadFilePart(
  store: Store,
  who: Actor,
  uploadId: string,
  partIndex: number,
  readable: Readable,
): Promise<{ id: string; index: number; size: number; receivedParts: number[] }> {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex >= meta.totalParts) {
    fail(400, `分片序号超出范围（0..${meta.totalParts - 1}）。`, "bad_request");
  }
  const expectedSize = partIndex === meta.totalParts - 1
    ? meta.size - partIndex * meta.partSize
    : meta.partSize;

  const tempPath = join(dir, `.part-${partIndex}-${randomUUID()}.tmp`);
  const finalPath = join(dir, `part-${partIndex}`);
  const out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
  let size = 0;
  try {
    for await (const rawChunk of readable) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      size += chunk.length;
      if (size > expectedSize) {
        fail(413, `分片 ${partIndex} 超出预期大小（${expectedSize} 字节）。`, "too_large");
      }
      if (!out.write(chunk)) {
        await new Promise<void>((resolveWrite, rejectWrite) => {
          const onDrain = () => { out.off("error", onErr); resolveWrite(); };
          const onErr = (err: Error) => { out.off("drain", onDrain); rejectWrite(err); };
          out.once("drain", onDrain);
          out.once("error", onErr);
        });
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    if (size !== expectedSize) {
      fail(400, `分片 ${partIndex} 大小不符：期望 ${expectedSize} 字节，实际 ${size} 字节。`, "bad_request");
    }
    const fd = openSync(tempPath, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tempPath, finalPath);
    return { id: meta.id, index: partIndex, size, receivedParts: receivedPartsOf(dir, meta.totalParts) };
  } catch (error) {
    out.destroy();
    rmSync(tempPath, { force: true });
    throw error;
  }
}

export async function completeFileUploadSession(
  store: Store,
  who: Actor,
  uploadId: string,
  options: { auditToken?: boolean } = {},
): Promise<StoredFile> {
  const { dir, meta } = requireOwnedSession(store, who, uploadId);
  const missing: number[] = [];
  for (let i = 0; i < meta.totalParts; i += 1) {
    const partFile = join(dir, `part-${i}`);
    if (!existsSync(partFile)) {
      missing.push(i);
      continue;
    }
    const expected = i === meta.totalParts - 1 ? meta.size - i * meta.partSize : meta.partSize;
    if (statSync(partFile).size !== expected) missing.push(i);
  }
  if (missing.length) {
    fail(400, `尚有分片未完成上传：${missing.slice(0, 10).join(", ")}${missing.length > 10 ? "…" : ""}。`, "incomplete_upload");
  }

  const assembledPath = join(store.files.uploadsDirectory, `.assembled-${randomUUID()}.tmp`);
  const hash = createHash("sha256");
  let total = 0;
  const out = createWriteStream(assembledPath, { flags: "wx", mode: 0o600 });
  try {
    for (let i = 0; i < meta.totalParts; i += 1) {
      const partStream = createReadStream(join(dir, `part-${i}`));
      for await (const rawChunk of partStream) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        total += chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) {
          await new Promise<void>((resolveWrite, rejectWrite) => {
            const onDrain = () => { out.off("error", onErr); resolveWrite(); };
            const onErr = (err: Error) => { out.off("drain", onDrain); rejectWrite(err); };
            out.once("drain", onDrain);
            out.once("error", onErr);
          });
        }
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.once("error", rejectEnd);
      out.end(() => resolveEnd());
    });
    if (total !== meta.size) {
      fail(400, "合并后文件大小与声明不符。", "bad_request");
    }
    const fd = openSync(assembledPath, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) {
    out.destroy();
    rmSync(assembledPath, { force: true });
    throw error;
  }

  const prepared: PreparedBlob = { tempPath: assembledPath, size: total, hash: hash.digest("hex") };
  try {
    const stored = store.transaction((): StoredFile => {
      if (!store.files.writePrepared(meta.scope, meta.path, meta.type, prepared)) {
        fail(409, "附件路径已存在。", "conflict");
      }
      const record: StoredFile = {
        path: meta.path,
        owner: who.user.id,
        ...(meta.scope.startsWith("user:") ? {} : { space: meta.scope }),
        name: meta.name,
        size: prepared.size,
        type: meta.type,
      };
      if (options.auditToken) {
        recordTokenEvent(store.db, who.tokenId, { action: "upload", pageId: meta.path, pageTitle: meta.name });
      }
      return record;
    });
    rmSync(dir, { recursive: true, force: true });
    return stored;
  } catch (error) {
    store.files.unlinkIfUnreferenced(prepared.hash);
    throw error;
  }
}

export function abortFileUploadSession(store: Store, who: Actor, uploadId: string): boolean {
  const dir = sessionDir(store, uploadId);
  const meta = readSessionMeta(store, uploadId);
  if (!meta) return false;
  if (meta.userId !== who.user.id) fail(403, "无权取消此上传会话。", "forbidden");
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Sweeps expired chunked upload session directories and stale temp files. */
export function sweepUploadSessions(uploadsDirectory: string, nowMs = Date.now()): number {
  if (!existsSync(uploadsDirectory)) return 0;
  let removed = 0;
  for (const entry of readdirSync(uploadsDirectory, { withFileTypes: true })) {
    const full = join(uploadsDirectory, entry.name);
    try {
      if (entry.isDirectory()) {
        const metaPath = join(full, "meta.json");
        let expired = false;
        if (existsSync(metaPath)) {
          try {
            const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { expiresAt?: number };
            if (typeof meta.expiresAt === "number" && meta.expiresAt <= nowMs) expired = true;
          } catch {
            expired = true;
          }
        } else {
          const age = nowMs - statSync(full).mtimeMs;
          if (age >= STALE_TEMP_AGE_MS) expired = true;
        }
        if (expired) {
          rmSync(full, { recursive: true, force: true });
          removed += 1;
        }
      } else if (entry.name.startsWith(".")) {
        const age = nowMs - statSync(full).mtimeMs;
        if (age >= STALE_TEMP_AGE_MS) {
          rmSync(full, { force: true });
          removed += 1;
        }
      }
    } catch {
      // Ignore concurrent cleanup races.
    }
  }
  return removed;
}

/* ── Zero-copy cross-scope attachment cloning ──────────────────────────────── */

const cloneSchema = z.object({
  fromScope: scopeParam,
  fromPath: pathSchema,
  toScope: scopeParam,
  toPath: pathSchema.optional(),
}).strict();

export function cloneStoredFile(store: Store, who: Actor, rawInput: unknown): { ok: true; scope: string; path: string } {
  const input = cloneSchema.parse(rawInput);
  const fromScope = store.scope(who, input.fromScope, false);
  const toScope = store.scope(who, input.toScope, true);
  const targetPath = input.toPath ?? input.fromPath;
  store.transaction(() => {
    const result = store.files.clone(fromScope, input.fromPath, toScope, targetPath);
    if (result === "missing") fail(404, "源附件不存在。", "not_found");
    if (result === "conflict") fail(409, "目标附件路径已存在不同内容。", "conflict");
  });
  return { ok: true, scope: externalScope(toScope), path: targetPath };
}
