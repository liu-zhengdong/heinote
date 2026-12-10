import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import {
  convertOneNoteSection,
  createOneNoteLinkIndex,
  resolveOneNoteInternalLinks,
  type OneNoteImportMode,
  type OneNotePageBuild,
  type OneNoteSectionIr,
} from "../src/core/onenote.ts";
import { createId } from "../src/core/ids.ts";
import type { StoredFile } from "../src/core/types.ts";
import { formatLimitLabel, maxAttachmentBytes } from "./files.ts";
import { openZipFile } from "./import-zip.ts";
import type { Actor, Store } from "./store.ts";

/* Hosts our local OneNote WebAssembly parser (server/assets/onenote-parser.wasm)
   over positional fd reads so large .onepkg / .one / zipped notebook folders
   import one section at a time inside the isolated import worker process. */

const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_ARCHIVE_SINGLE_FILE = 512 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TRANSFORMS_PER_BLOB = 32 * 1024 * 1024;

const IGNORED_DIRS = new Set(["onenote_recyclebin", "__macosx", ".git"]);
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".emf": "application/x-msmetafile",
  ".wmf": "application/x-msmetafile",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".wma": "audio/x-ms-wma",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "video/mp4": ".mp4",
};

let cachedWasmModule: WebAssembly.Module | undefined;

export function resolveOneNoteWasmPath(): string {
  const candidates = [
    new URL("./assets/onenote-parser.wasm", import.meta.url).pathname,
    new URL("./server/assets/onenote-parser.wasm", import.meta.url).pathname,
    resolve(process.cwd(), "server", "assets", "onenote-parser.wasm"),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("未找到 OneNote 解析引擎资源文件（server/assets/onenote-parser.wasm）。");
}

async function loadWasmModule(): Promise<WebAssembly.Module> {
  if (!cachedWasmModule) {
    cachedWasmModule = await WebAssembly.compile(readFileSync(resolveOneNoteWasmPath()));
  }
  return cachedWasmModule;
}

/* ── Magic Sniffing & Path Guards ───────────────────────────────────────── */

type ContainerKind = "onepkg" | "zip" | "one";

function guidMatches(buf: Buffer, offset: number, hexBytes: readonly number[]): boolean {
  if (buf.length < offset + hexBytes.length) return false;
  for (let i = 0; i < hexBytes.length; i += 1) {
    if (buf[offset + i] !== hexBytes[i]) return false;
  }
  return true;
}

// MS-ONESTORE desktop section/toc FileType GUID & Format GUID
const GUID_DESKTOP_SECTION = [0xe4, 0x52, 0x5c, 0x7b, 0x8c, 0xd8, 0xa7, 0x4d, 0xae, 0xb1, 0x53, 0x78, 0xd0, 0x29, 0x96, 0xd3];
const GUID_DESKTOP_TOC = [0x43, 0xff, 0xb5, 0x4b, 0xf2, 0x71, 0x83, 0x42, 0xbb, 0x3b, 0x05, 0x08, 0x05, 0x49, 0xbc, 0xc3];
const GUID_REVISION_STORE_FORMAT = [0x3f, 0xdd, 0x9a, 0x10, 0x1b, 0x91, 0xf5, 0x49, 0xa5, 0xd0, 0x17, 0x91, 0xed, 0xc8, 0xae, 0xd8];
const GUID_PACKAGE_STORE_FORMAT = [0x2f, 0xe9, 0x8d, 0x63, 0xd4, 0xa6, 0xc1, 0x4b, 0x9a, 0x36, 0xb3, 0xfc, 0x25, 0x11, 0xa5, 0xb7];

export function sniffOneNoteContainer(filePath: string): ContainerKind {
  const fd = openSync(filePath, "r");
  try {
    const header = Buffer.alloc(64);
    const n = readSync(fd, header, 0, 64, 0);
    if (n < 4) {
      throw new Error("无法识别的 OneNote 文件格式（文件为空或已损坏）。");
    }
    if (header[0] === 0x4d && header[1] === 0x53 && header[2] === 0x43 && header[3] === 0x46) {
      return "onepkg";
    }
    if (header[0] === 0x50 && header[1] === 0x4b && (header[2] === 0x03 || header[2] === 0x05)) {
      return "zip";
    }
    if (
      guidMatches(header, 0, GUID_DESKTOP_SECTION)
      || guidMatches(header, 0, GUID_DESKTOP_TOC)
      || guidMatches(header, 48, GUID_REVISION_STORE_FORMAT)
      || guidMatches(header, 48, GUID_PACKAGE_STORE_FORMAT)
    ) {
      return "one";
    }
    throw new Error("无法识别的 OneNote 文件格式（仅支持 .onepkg、.one 或包含它们的 .zip）。");
  } finally {
    closeSync(fd);
  }
}

export function sanitizeArchiveEntryPath(rawPath: string): string {
  if (!rawPath) throw new Error("归档包含空路径条目。");
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new Error("归档路径包含非法控制字符。");
  }
  if (/^[\\/]|^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`归档路径不能为绝对路径：${rawPath}`);
  }
  const clean: string[] = [];
  for (const seg of rawPath.split(/[\\/]/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") throw new Error(`归档路径存在越界跳转：${rawPath}`);
    if (/[. ]$/.test(seg) || WINDOWS_DEVICE_NAME.test(seg)) {
      throw new Error(`归档包含不安全的文件名：${rawPath}`);
    }
    clean.push(seg);
  }
  if (!clean.length) throw new Error(`归档路径无效：${rawPath}`);
  return clean.join("/");
}

function safeContainedPath(rootDir: string, relPath: string): string {
  const safeRel = sanitizeArchiveEntryPath(relPath);
  const abs = resolve(rootDir, safeRel);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (!abs.startsWith(rootPrefix)) {
    throw new Error(`路径越界：${relPath}`);
  }
  return abs;
}

/* ── WASM Host Runner ───────────────────────────────────────────────────── */

interface BlobHandlers {
  onBlobBegin?: (id: number, kindCode: number, name: string, ext: string, declaredSize: number) => number;
  onBlobChunk?: (id: number, view: Uint8Array) => number;
  onBlobEnd?: (id: number) => number;
}

interface EntryHandlers {
  onEntryBegin?: (idx: number, name: string, declaredSize: number) => number;
  onEntryChunk?: (idx: number, view: Uint8Array) => number;
  onEntryEnd?: (idx: number) => number;
}

async function withWasmHost<T>(
  filePath: string,
  handlers: BlobHandlers & EntryHandlers,
  run: (exports: {
    memory: WebAssembly.Memory;
    alloc(size: number): number;
    dealloc(ptr: number, size: number): void;
    last_result_ptr(): number;
    last_result_len(): number;
    extract_onepkg(): number;
    parse_onetoc2(): number;
    parse_section(namePtr: number, nameLen: number): number;
  }) => T,
): Promise<T> {
  const mod = await loadWasmModule();
  const fd = openSync(filePath, "r");
  const size = fstatSync(fd).size;
  const decoder = new TextDecoder();
  let memory!: WebAssembly.Memory;

  try {
    const instance = await WebAssembly.instantiate(mod, {
      env: {
        host_file_len: () => size,
        host_read_at: (lo: number, hi: number, dstPtr: number, len: number) => {
          const offset = Number((BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0));
          const view = new Uint8Array(memory.buffer, dstPtr >>> 0, len >>> 0);
          return readSync(fd, view, 0, len >>> 0, offset);
        },
        host_entry_begin: (idx: number, namePtr: number, nameLen: number, declaredSize: number) => {
          const name = decoder.decode(new Uint8Array(memory.buffer, namePtr >>> 0, nameLen >>> 0));
          return handlers.onEntryBegin ? handlers.onEntryBegin(idx >>> 0, name, declaredSize) : 0;
        },
        host_entry_chunk: (idx: number, ptr: number, len: number) => {
          const view = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
          return handlers.onEntryChunk ? handlers.onEntryChunk(idx >>> 0, view) : 0;
        },
        host_entry_end: (idx: number) => (handlers.onEntryEnd ? handlers.onEntryEnd(idx >>> 0) : 0),
        host_blob_begin: (id: number, kindCode: number, namePtr: number, nameLen: number, extPtr: number, extLen: number, declaredSize: number) => {
          const name = decoder.decode(new Uint8Array(memory.buffer, namePtr >>> 0, nameLen >>> 0));
          const ext = decoder.decode(new Uint8Array(memory.buffer, extPtr >>> 0, extLen >>> 0));
          return handlers.onBlobBegin ? handlers.onBlobBegin(id >>> 0, kindCode >>> 0, name, ext, declaredSize) : 1;
        },
        host_blob_chunk: (id: number, ptr: number, len: number) => {
          const view = new Uint8Array(memory.buffer, ptr >>> 0, len >>> 0);
          return handlers.onBlobChunk ? handlers.onBlobChunk(id >>> 0, view) : 0;
        },
        host_blob_end: (id: number) => (handlers.onBlobEnd ? handlers.onBlobEnd(id >>> 0) : 0),
      },
    });
    const exports = instance.exports as unknown as Parameters<typeof run>[0];
    memory = exports.memory;
    return run(exports);
  } finally {
    closeSync(fd);
  }
}

function readWasmJson<T>(exports: {
  memory: WebAssembly.Memory;
  last_result_ptr(): number;
  last_result_len(): number;
}): T {
  const ptr = exports.last_result_ptr() >>> 0;
  const len = exports.last_result_len() >>> 0;
  const raw = new TextDecoder().decode(new Uint8Array(exports.memory.buffer, ptr, len));
  return JSON.parse(raw) as T;
}

/* ── Container Extraction (.onepkg CAB / .zip) ──────────────────────────── */

async function extractOnepkgToDir(cabPath: string, unpackedDir: string): Promise<void> {
  mkdirSync(unpackedDir, { recursive: true, mode: 0o700 });
  const openFds = new Map<number, { fd: number; written: number }>();
  let totalWritten = 0;

  try {
    const res = await withWasmHost(cabPath, {
      onEntryBegin: (idx, name, declaredSize) => {
        if (openFds.size >= MAX_ARCHIVE_ENTRIES) return -1;
        if (declaredSize > MAX_ARCHIVE_SINGLE_FILE) return -1;
        const abs = safeContainedPath(unpackedDir, name);
        mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
        const fd = openSync(abs, "w", 0o600);
        openFds.set(idx, { fd, written: 0 });
        return 0;
      },
      onEntryChunk: (idx, view) => {
        const handle = openFds.get(idx);
        if (!handle) return -1;
        handle.written += view.length;
        totalWritten += view.length;
        if (handle.written > MAX_ARCHIVE_SINGLE_FILE || totalWritten > MAX_ARCHIVE_TOTAL_BYTES) {
          return -1;
        }
        writeSync(handle.fd, view);
        return 0;
      },
      onEntryEnd: (idx) => {
        const handle = openFds.get(idx);
        if (handle) {
          closeSync(handle.fd);
          openFds.delete(idx);
        }
        return 0;
      },
    }, (exports) => {
      exports.extract_onepkg();
      return readWasmJson<{ ok: boolean; error?: string }>(exports);
    });
    if (!res.ok) {
      throw new Error(`解压 .onepkg 失败：${res.error ?? "CAB 格式无效"}`);
    }
  } finally {
    for (const handle of openFds.values()) {
      try { closeSync(handle.fd); } catch { /* ignore */ }
    }
    openFds.clear();
  }
}

function extractZipToDir(zipPath: string, unpackedDir: string): void {
  mkdirSync(unpackedDir, { recursive: true, mode: 0o700 });
  const opened = openZipFile(zipPath);
  try {
    if (opened.entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`zip 条目数过多（上限 ${MAX_ARCHIVE_ENTRIES}）。`);
    }
    const seenLower = new Set<string>();
    let totalBytes = 0;

    for (const entry of opened.entries) {
      if (entry.name.endsWith("/")) continue;
      const safeRel = sanitizeArchiveEntryPath(entry.name);
      const firstSeg = safeRel.split("/")[0]?.toLowerCase() ?? "";
      if (firstSeg === "__macosx") continue;
      if (!seenLower.add(safeRel.toLowerCase())) {
        throw new Error(`zip 包含重名路径冲突：${safeRel}`);
      }
      if (entry.size > MAX_ARCHIVE_SINGLE_FILE) {
        throw new Error(`归档条目 ${safeRel} 超出单文件上限。`);
      }
      totalBytes += entry.size;
      if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
        throw new Error("归档解压总大小超出 2 GiB 上限。");
      }

      const lower = safeRel.toLowerCase();
      if (!lower.endsWith(".one") && !lower.endsWith(".onetoc2")) continue;

      const bytes = entry.bytes();
      totalBytes += Math.max(0, bytes.length - entry.size);
      if (bytes.length > MAX_ARCHIVE_SINGLE_FILE || totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
        throw new Error("归档实际解压体积超出安全上限。");
      }
      const abs = safeContainedPath(unpackedDir, safeRel);
      mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
      const fd = openSync(abs, "w", 0o600);
      try {
        writeSync(fd, bytes);
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    opened.close();
  }
}

/* ── Attachment Media Detection & Best-Effort BMP/TIFF Conversion ───────── */

function sniffImageExt(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return ".png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return ".jpg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return ".gif";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return ".webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return ".bmp";
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))) return ".tiff";
  if (bytes.length >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return ".pdf";
  const head = bytes.subarray(0, Math.min(256, bytes.length)).toString("utf8").trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return ".svg";
  return undefined;
}

function normalizeExt(rawExt: string, filename: string, kindCode: number, bytes: Buffer): string {
  const cleanedExt = rawExt.trim().toLowerCase();
  if (cleanedExt) {
    const withDot = cleanedExt.startsWith(".") ? cleanedExt : `.${cleanedExt}`;
    if (MIME_BY_EXT[withDot]) return withDot;
  }
  const fileExt = extname(filename).toLowerCase();
  if (fileExt && MIME_BY_EXT[fileExt]) return fileExt;
  const sniffed = sniffImageExt(bytes);
  if (sniffed) return sniffed;
  if (kindCode === 0 || kindCode === 1 || kindCode === 3) return ".png";
  return fileExt && /^\.[a-z0-9]{1,12}$/.test(fileExt) ? fileExt : ".bin";
}

function sanitizeDisplayFileName(rawName: string, fallbackBase: string, ext: string): string {
  const base = basename(rawName || "").replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, "-").trim();
  const safeBase = base && !/^[. ]+$/.test(base) && !WINDOWS_DEVICE_NAME.test(base)
    ? base
    : `${fallbackBase}${ext}`;
  return safeBase.slice(0, 96);
}

interface DeferredRasterBlob {
  blobId: number;
  storagePath: string;
  displayName: string;
  mime: string;
  bytes: Buffer;
}

async function maybeTranscodeBmpTiff(bytes: Buffer): Promise<{ bytes: Buffer; ext: string; mime: string } | null> {
  if (bytes.length > MAX_TRANSFORMS_PER_BLOB) return null;
  try {
    const sharpMod = await import("sharp");
    const sharpFn = sharpMod.default;
    const png = await sharpFn(bytes).png().toBuffer();
    return { bytes: png, ext: ".png", mime: "image/png" };
  } catch {
    return null;
  }
}

async function parseSingleSectionFile(
  store: Store,
  actor: Actor,
  scope: string,
  jobId: string,
  sectionSeq: number,
  filePath: string,
  displayNameHint: string,
  warningsOut: string[],
): Promise<{ ok: true; section: OneNoteSectionIr; blobs: Map<number, StoredFile> } | { ok: false; encrypted: boolean; error: string }> {
  const maxAtt = maxAttachmentBytes();
  const activeChunks = new Map<number, { name: string; ext: string; kindCode: number; chunks: Buffer[]; bytes: number }>();
  const storedBlobs = new Map<number, StoredFile>();
  const pendingTranscodes: DeferredRasterBlob[] = [];
  const inPersonal = scope.startsWith("user:");

  const res = await withWasmHost(filePath, {
    onBlobBegin: (id, kindCode, name, ext, declaredSize) => {
      if (declaredSize > maxAtt) {
        warningsOut.push(`附件 ${name || `#${id}`} 超过 ${formatLimitLabel(maxAtt)} 上限，已跳过。`);
        return 1;
      }
      activeChunks.set(id, { name, ext, kindCode, chunks: [], bytes: 0 });
      return 0;
    },
    onBlobChunk: (id, view) => {
      const entry = activeChunks.get(id);
      if (!entry) return -1;
      entry.bytes += view.length;
      if (entry.bytes > maxAtt) {
        activeChunks.delete(id);
        warningsOut.push(`附件 ${entry.name || `#${id}`} 超过 ${formatLimitLabel(maxAtt)} 上限，已跳过。`);
        return -1;
      }
      entry.chunks.push(Buffer.from(view));
      return 0;
    },
    onBlobEnd: (id) => {
      const entry = activeChunks.get(id);
      activeChunks.delete(id);
      if (!entry) return 0;
      const raw = Buffer.concat(entry.chunks);
      entry.chunks.length = 0;

      const ext = normalizeExt(entry.ext, entry.name, entry.kindCode, raw);
      const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
      const displayName = sanitizeDisplayFileName(entry.name, `attachment-${id}`, ext);
      const safeRelExt = EXT_BY_MIME[mime] ?? ext;
      const storagePath = `files/${jobId}/on-${sectionSeq}-${id}${safeRelExt}`;

      if (mime === "image/bmp" || mime === "image/tiff") {
        pendingTranscodes.push({ blobId: id, storagePath, displayName, mime, bytes: raw });
        return 0;
      }

      if (!store.files.write(scope, storagePath, mime, raw)) {
        warningsOut.push(`附件 ${displayName} 写入失败，已跳过。`);
        return 0;
      }
      storedBlobs.set(id, {
        path: storagePath,
        name: displayName,
        size: raw.length,
        type: mime,
        owner: actor.user.id,
        ...(inPersonal ? {} : { space: scope }),
      });
      return 0;
    },
  }, (exports) => {
    const enc = new TextEncoder().encode(displayNameHint);
    const ptr = exports.alloc(enc.length);
    try {
      new Uint8Array(exports.memory.buffer, ptr >>> 0, enc.length).set(enc);
      exports.parse_section(ptr, enc.length);
    } finally {
      exports.dealloc(ptr, enc.length);
    }
    return readWasmJson<{ ok: boolean; encrypted: boolean; error?: string; section?: OneNoteSectionIr }>(exports);
  });

  if (!res.ok || !res.section) {
    pendingTranscodes.length = 0;
    return {
      ok: false,
      encrypted: Boolean(res.encrypted),
      error: res.error ?? "解析分区失败",
    };
  }

  // Finalize any BMP/TIFF blobs via optional sharp PNG transcode
  for (const item of pendingTranscodes) {
    const transcoded = await maybeTranscodeBmpTiff(item.bytes);
    const finalBytes = transcoded?.bytes ?? item.bytes;
    const finalMime = transcoded?.mime ?? item.mime;
    const finalExt = transcoded?.ext ?? extname(item.storagePath);
    const finalPath = `files/${jobId}/on-${sectionSeq}-${item.blobId}${finalExt}`;
    const finalName = transcoded
      ? item.displayName.replace(/\.(?:bmp|tiff?)$/i, ".png")
      : item.displayName;
    if (!store.files.write(scope, finalPath, finalMime, finalBytes)) {
      warningsOut.push(`附件 ${finalName} 写入失败，已跳过。`);
      continue;
    }
    storedBlobs.set(item.blobId, {
      path: finalPath,
      name: finalName,
      size: finalBytes.length,
      type: finalMime,
      owner: actor.user.id,
      ...(inPersonal ? {} : { space: scope }),
    });
  }

  return { ok: true, section: res.section, blobs: storedBlobs };
}

/* ── Directory & TOC Discovery ──────────────────────────────────────────── */

async function readTocOrder(tocPath: string): Promise<{ entries: string[]; warnings: string[] }> {
  const res = await withWasmHost(tocPath, {}, (exports) => {
    exports.parse_onetoc2();
    return readWasmJson<{ ok: boolean; encrypted: boolean; error?: string; entries: string[]; warnings: string[] }>(exports);
  });
  if (!res.ok) {
    const msg = res.encrypted
      ? `目录文件 ${basename(tocPath)} 已加密，将按文件名顺序导入。`
      : `目录文件 ${basename(tocPath)} 读取失败（${res.error ?? "未知错误"}），将按文件名顺序导入。`;
    return { entries: [], warnings: [msg] };
  }
  return { entries: res.entries, warnings: res.warnings };
}

interface DiscoveredDir {
  rootDir: string;
  wrapperTitle?: string;
}

function unwrapSingleRootDir(baseDir: string): DiscoveredDir {
  let current = baseDir;
  let wrapperTitle: string | undefined;
  for (let depth = 0; depth < 4; depth += 1) {
    const entries = readdirSync(current, { withFileTypes: true }).filter(
      (d) => !d.name.startsWith(".") && !IGNORED_DIRS.has(d.name.toLowerCase()),
    );
    const hasOneOrToc = entries.some((d) => d.isFile() && /\.(?:one|onetoc2)$/i.test(d.name));
    const subdirs = entries.filter((d) => d.isDirectory());
    if (!hasOneOrToc && subdirs.length === 1) {
      wrapperTitle = subdirs[0].name;
      current = join(current, subdirs[0].name);
      continue;
    }
    break;
  }
  return { rootDir: current, ...(wrapperTitle ? { wrapperTitle } : {}) };
}

function countOneFiles(dirPath: string): number {
  let count = 0;
  for (const d of readdirSync(dirPath, { withFileTypes: true })) {
    if (d.name.startsWith(".") || IGNORED_DIRS.has(d.name.toLowerCase())) continue;
    const abs = join(dirPath, d.name);
    if (d.isDirectory()) count += countOneFiles(abs);
    else if (d.isFile() && d.name.toLowerCase().endsWith(".one")) count += 1;
  }
  return count;
}

/* ── Main Server Entrypoint ─────────────────────────────────────────────── */

export interface OneNoteServerImportInput {
  store: Store;
  actor: Actor;
  scope: string;
  job: {
    id: string;
    title: string;
    phase: string;
    status: string;
    done: number;
    total: number;
    parentId?: string;
    options?: { mode?: OneNoteImportMode };
  };
  sourcePath: string;
  workDir: string;
}

export interface OneNoteServerImportOutput {
  pages: OneNotePageBuild[];
  rootPageId: string;
  topLevelPageIds: string[];
  reportTitle: string;
  canvasPages: number;
  documentPages: number;
  attachments: number;
  links: number;
  skippedSections: number;
  unresolved: string[];
  warnings: string[];
}

export async function runOneNoteServerImport(input: OneNoteServerImportInput): Promise<OneNoteServerImportOutput> {
  const { store, actor, scope, job, sourcePath, workDir } = input;
  const mode: OneNoteImportMode = job.options?.mode ?? "auto";
  const directMountId = job.parentId;
  const isSharedTop = !directMountId && !scope.startsWith("user:") && !store.knowledgeBases.get(scope);

  const containerKind = sniffOneNoteContainer(sourcePath);
  const warnings: string[] = [];
  const unresolved: string[] = [];
  const linkIndex = createOneNoteLinkIndex();

  const builtPages: OneNotePageBuild[] = [];
  let rootPageId = directMountId ?? createId("page");
  let reportTitle = job.title && job.title !== "OneNote 导入" ? job.title : "OneNote 笔记本";
  let canvasPages = 0;
  let documentPages = 0;
  let attachments = 0;
  let skippedSections = 0;
  let succeededSections = 0;
  let sectionSeq = 0;

  // Fast streaming path for a single uploaded `.one` section file (zero extra unpack).
  if (containerKind === "one") {
    job.total = 1;
    job.status = "importing";
    job.phase = "解析 OneNote 分区…";
    sectionSeq += 1;
    const hint = basename(job.title || "Section.one");
    const parsed = await parseSingleSectionFile(store, actor, scope, job.id, sectionSeq, sourcePath, hint, warnings);
    if (!parsed.ok) {
      if (parsed.encrypted) {
        throw new Error(`分区「${hint}」已加密，暂不支持导入受密码保护的 OneNote 分区。`);
      }
      throw new Error(`解析 OneNote 分区失败：${parsed.error}`);
    }
    const secName = parsed.section.display_name || "OneNote 导入";
    if (directMountId) {
      reportTitle = !job.title || job.title === "OneNote 导入" ? secName : job.title;
      job.title = reportTitle;
    } else {
      reportTitle = !job.title || job.title === "OneNote 导入" ? `OneNote 导入 — ${secName}` : job.title;
      builtPages.push({
        id: rootPageId,
        title: reportTitle,
        kind: "document",
        blocks: [],
        ...(isSharedTop ? { shareSpaceId: scope } : {}),
      });
    }

    const conv = convertOneNoteSection(parsed.section, {
      mode,
      sectionPageId: rootPageId,
      idFactory: () => createId("page"),
      resolveBlob: (blobId) => parsed.blobs.get(blobId),
      linkIndex,
    });
    if (isSharedTop && !directMountId) {
      for (const p of conv.pages) {
        if (p.parentId === rootPageId) (p as OneNotePageBuild & { shareSpaceId?: string }).shareSpaceId = scope;
      }
    }
    builtPages.push(...conv.pages);
    canvasPages += conv.canvasPages;
    documentPages += conv.documentPages;
    attachments += conv.attachments;
    warnings.push(...conv.warnings);
    job.done = 1;
    succeededSections = 1;
  } else {
    // Archive path (.onepkg CAB or .zip)
    const unpackedDir = join(workDir, "unpacked");
    job.phase = containerKind === "onepkg" ? "解压 .onepkg 笔记本包…" : "解压 .zip 笔记本包…";
    if (containerKind === "onepkg") await extractOnepkgToDir(sourcePath, unpackedDir);
    else extractZipToDir(sourcePath, unpackedDir);

    const { rootDir, wrapperTitle } = unwrapSingleRootDir(unpackedDir);
    const totalSections = countOneFiles(rootDir);
    if (totalSections === 0) {
      throw new Error("未在压缩包内找到任何 .one 分区文件。");
    }

    job.total = totalSections;
    job.status = "importing";

    const cleanCustomTitle = job.title && job.title !== "OneNote 导入"
      ? job.title.replace(/\.(?:onepkg|zip|one)$/i, "").trim()
      : "";
    const notebookLabel = cleanCustomTitle || wrapperTitle || "OneNote 笔记本";
    if (directMountId) {
      reportTitle = notebookLabel;
      job.title = reportTitle;
    } else {
      reportTitle = cleanCustomTitle ? `OneNote 导入 — ${cleanCustomTitle}` : `OneNote 导入 — ${notebookLabel}`;
      builtPages.push({
        id: rootPageId,
        title: reportTitle,
        kind: "document",
        blocks: [],
        ...(isSharedTop ? { shareSpaceId: scope } : {}),
      });
    }

    const walkDirectory = async (dirPath: string, parentId: string): Promise<void> => {
      const dirents = readdirSync(dirPath, { withFileTypes: true }).filter(
        (d) => !d.name.startsWith(".") && !IGNORED_DIRS.has(d.name.toLowerCase()),
      );
      const byNameLower = new Map(dirents.map((d) => [d.name.toLowerCase(), d]));

      // Prefer TOC file ordering if present
      const tocFiles = dirents
        .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".onetoc2"))
        .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));

      const orderedNames: string[] = [];
      if (tocFiles.length) {
        const toc = await readTocOrder(join(dirPath, tocFiles[0].name));
        warnings.push(...toc.warnings);
        orderedNames.push(...toc.entries);
      }

      const remaining = dirents
        .filter((d) => d.isDirectory() || (d.isFile() && d.name.toLowerCase().endsWith(".one")))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans"))
        .map((d) => d.name);

      const visited = new Set<string>();
      const queue = [...orderedNames, ...remaining];

      for (const name of queue) {
        const key = name.toLowerCase();
        if (visited.has(key)) continue;
        const entry = byNameLower.get(key);
        if (!entry) continue;
        visited.add(key);

        const entryPath = join(dirPath, entry.name);
        if (entry.isDirectory()) {
          const groupId = createId("page");
          builtPages.push({
            id: groupId,
            title: entry.name,
            parentId,
            kind: "document",
            blocks: [],
            ...(isSharedTop && parentId === rootPageId ? { shareSpaceId: scope } : {}),
          });
          await walkDirectory(entryPath, groupId);
          continue;
        }

        if (entry.isFile() && entry.name.toLowerCase().endsWith(".one")) {
          sectionSeq += 1;
          job.phase = `解析分区 ${entry.name}（${sectionSeq}/${totalSections}）…`;
          const parsed = await parseSingleSectionFile(store, actor, scope, job.id, sectionSeq, entryPath, entry.name, warnings);
          job.done = Math.min(totalSections, sectionSeq);

          if (!parsed.ok) {
            skippedSections += 1;
            const label = entry.name.replace(/\.one$/i, "");
            if (parsed.encrypted) {
              warnings.push(`分区「${label}」已加密，暂不支持导入密码保护分区，已跳过。`);
            } else {
              warnings.push(`分区「${label}」解析失败（${parsed.error}），已跳过。`);
            }
            continue;
          }

          succeededSections += 1;
          const sectionPageId = createId("page");
          const secTitle = parsed.section.display_name || entry.name.replace(/\.one$/i, "");
          builtPages.push({
            id: sectionPageId,
            title: secTitle,
            parentId,
            kind: "document",
            blocks: [],
            ...(isSharedTop && parentId === rootPageId ? { shareSpaceId: scope } : {}),
          });

          const conv = convertOneNoteSection(parsed.section, {
            mode,
            sectionPageId,
            idFactory: () => createId("page"),
            resolveBlob: (blobId) => parsed.blobs.get(blobId),
            linkIndex,
          });
          builtPages.push(...conv.pages);
          canvasPages += conv.canvasPages;
          documentPages += conv.documentPages;
          attachments += conv.attachments;
          warnings.push(...conv.warnings);
        }
      }
    };

    try {
      await walkDirectory(rootDir, rootPageId);
    } finally {
      try { rmSync(unpackedDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }

    if (succeededSections === 0) {
      throw new Error(warnings[0] ?? "所有 OneNote 分区均无法解析或已加密，未能导入任何内容。");
    }
  }

  const links = resolveOneNoteInternalLinks(builtPages, linkIndex, unresolved);
  const topLevelPageIds = directMountId
    ? builtPages.filter((p) => p.parentId === directMountId).map((p) => p.id)
    : [rootPageId];

  return {
    pages: builtPages,
    rootPageId,
    topLevelPageIds,
    reportTitle,
    canvasPages,
    documentPages,
    attachments,
    links,
    skippedSections,
    unresolved,
    warnings,
  };
}
