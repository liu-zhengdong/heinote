import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FileStore } from "./files.ts";
import { fail, HttpError } from "./store.ts";

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
type AvatarFormat = "jpeg" | "png" | "webp";
const formats = new Map<string, { format: AvatarFormat; ext: "jpg" | "png" | "webp"; contentType: string }>([
  ["image/jpeg", { format: "jpeg", ext: "jpg", contentType: "image/jpeg" }],
  ["image/png", { format: "png", ext: "png", contentType: "image/png" }],
  ["image/webp", { format: "webp", ext: "webp", contentType: "image/webp" }],
]);

export interface PreparedAvatar {
  bytes: Buffer;
  ext: "webp" | "png" | "jpg";
  contentType: string;
}

type SharpModule = typeof import("sharp")["default"];
let cachedSharp: SharpModule | null | undefined;

async function loadSharp(): Promise<SharpModule | null> {
  if (process.env.HEINOTE_DISABLE_SHARP === "1") return null;
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    // Dynamic import allows desktop bundles to omit native libvips binaries
    // while keeping full sharp transcoding on standard Node/Docker deployments.
    const spec = "sharp";
    const mod = await import(spec);
    cachedSharp = (mod.default ?? mod) as SharpModule;
    // Keep libvips threads and native cache lean on small-memory VMs.
    try {
      cachedSharp.concurrency(1);
      cachedSharp.cache(false);
    } catch { /* ignore if mocked */ }
  } catch {
    cachedSharp = null;
  }
  return cachedSharp;
}

function detectImageFormat(bytes: Buffer): { format: AvatarFormat; animated: boolean } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { format: "jpeg", animated: false };
  }
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    // APNG carries an `acTL` chunk before `IDAT`.
    const animated = bytes.includes(Buffer.from("acTL", "ascii"));
    return { format: "png", animated };
  }
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    // Extended WebP animation flag lives in VP8X header (byte 20 bit 1) or an ANIM chunk.
    const vp8xAnimated = bytes.length >= 21
      && bytes.subarray(12, 16).toString("ascii") === "VP8X"
      && Boolean(bytes[20]! & 0x02);
    const animated = vp8xAnimated || bytes.includes(Buffer.from("ANIM", "ascii"));
    return { format: "webp", animated };
  }
  return null;
}

// Decode outside the database transaction. When sharp is available it normalizes
// to 512x512 WebP and strips metadata; when absent (slim desktop bundle) we validate
// magic bytes and preserve the verified original image format.
export async function prepareAvatarAsset(bytes: Buffer, contentType: string): Promise<PreparedAvatar> {
  if (!bytes.length) fail(400, "请选择照片。", "bad_request");
  if (bytes.length > MAX_AVATAR_BYTES) fail(413, "照片不能超过 5 MiB。", "too_large");
  const spec = formats.get(contentType.split(";", 1)[0]!.trim().toLowerCase());
  if (!spec) fail(415, "照片必须为 JPEG、PNG 或 WebP。", "unsupported_media_type");

  const sharp = await loadSharp();
  if (sharp) {
    try {
      const image = sharp(bytes, { limitInputPixels: 40_000_000, failOn: "warning" });
      const metadata = await image.metadata();
      if (metadata.format !== spec.format || (metadata.pages ?? 1) > 1) fail(400, "照片格式不符或包含动画。", "bad_request");
      const out = await image.autoOrient().resize(512, 512, { fit: "cover", position: "centre" }).webp({ quality: 85 }).toBuffer();
      return { bytes: out, ext: "webp", contentType: "image/webp" };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      fail(400, "照片无法读取，或像素超过 4000 万。", "bad_request");
    }
  }

  const detected = detectImageFormat(bytes);
  if (!detected || detected.format !== spec.format || detected.animated) {
    fail(400, "照片格式不符或包含动画。", "bad_request");
  }
  return { bytes: Buffer.from(bytes), ext: spec.ext, contentType: spec.contentType };
}

export async function prepareAvatar(bytes: Buffer, contentType: string): Promise<Buffer> {
  return (await prepareAvatarAsset(bytes, contentType)).bytes;
}

// This module owns the current revision and the private attachment namespace.
export class AvatarStore {
  constructor(private readonly db: DatabaseSync, private readonly files: FileStore) {
    db.exec("CREATE TABLE IF NOT EXISTS avatars(user_id TEXT PRIMARY KEY REFERENCES users(id), path TEXT NOT NULL)");
  }

  url(userId: string): string | null {
    const row = this.db.prepare("SELECT path FROM avatars WHERE user_id=?").get(userId);
    return row ? `/api/account/avatars/${encodeURIComponent(userId)}/${encodeURIComponent(String(row.path))}` : null;
  }

  // The caller commits the file index and current mapping in one Store transaction.
  put(userId: string, bytes: Buffer, options: { ext?: "webp" | "png" | "jpg"; contentType?: string } = {}): void {
    const ext = options.ext ?? "webp";
    const contentType = options.contentType ?? "image/webp";
    const path = `${createHash("sha256").update(bytes).digest("hex")}.${ext}`;
    if (!this.files.write(`avatar:${userId}`, path, contentType, bytes)) fail(409, "头像版本冲突，请重试。");
    this.db.prepare("INSERT INTO avatars(user_id,path) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET path=excluded.path").run(userId, path);
  }

  remove(userId: string): void {
    this.db.prepare("DELETE FROM avatars WHERE user_id=?").run(userId);
  }

  current(userId: string, revision: string): { scope: string; path: string } | undefined {
    const row = this.db.prepare("SELECT path FROM avatars WHERE user_id=? AND path=?").get(userId, revision);
    return row ? { scope: `avatar:${userId}`, path: String(row.path) } : undefined;
  }
}
