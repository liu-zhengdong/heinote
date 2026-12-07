import type { StoredFile } from "./types";

/* A file reference read from a record is untrusted: another member's client
   wrote it. Only a path under `files/`, with no way out of it, is ever read,
   and every other field is checked for its shape. The path rule is the one
   the upload endpoint enforces: any script may name a file, but control
   characters, the characters Windows refuses, a trailing space or dot, and
   Windows device names (including conin$/conout$) are out. `.` and `..` end
   in a dot, so the same rule refuses them. */
const UNPORTABLE = /[\u0000-\u001f\u007f\\:*?"<>|]/;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\.|$)/i;

function portableSegment(segment: string): boolean {
  /* A percent escape could hide a separator or a dot-only name from this check
     and surface later in any layer that decodes — `%2e%2e` is `..`. Judge the
     decoded form too; a malformed escape (`100%.png`) stays as written. */
  let decoded = segment;
  try { decoded = decodeURIComponent(segment); } catch { /* not an escape */ }
  return segment.length > 0 && segment.length <= 100
    && !UNPORTABLE.test(segment) && !UNPORTABLE.test(decoded)
    && !/[. ]$/.test(decoded) && !/^\.{1,2}$/.test(decoded)
    && !decoded.includes("/")
    && !DEVICE_NAME.test(decoded);
}

/** `files/` followed by portable segments: 中文与 emoji 可以，`..` 与设备名不行。 */
export function validStoredFilePath(value: string): boolean {
  if (value.length > 320) return false;
  const segments = value.split("/");
  return segments[0] === "files" && segments.length >= 2 && segments.slice(1).every(portableSegment);
}
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const MEDIA_TYPE = /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/;

/** Strips MIME parameters (such as `;codecs=opus` from MediaRecorder) and lowercases. */
export function normalizeMediaType(value: unknown): string {
  if (typeof value !== "string") return "application/octet-stream";
  const base = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MEDIA_TYPE.test(base) ? base : "application/octet-stream";
}

function safePath(value: unknown): string | undefined {
  return typeof value === "string" && validStoredFilePath(value) ? value : undefined;
}

function dimension(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 50_000 ? Math.round(value) : undefined;
}

/** Audio/media duration in seconds (up to 24h), rounded to 0.01s for stable comparison. */
export function normalizeAudioDuration(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 86_400) return undefined;
  const rounded = Math.round(value * 100) / 100;
  return rounded > 0 ? rounded : undefined;
}

export function normalizeStoredFile(value: unknown): StoredFile | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const path = safePath(candidate.path);
  const owner = typeof candidate.owner === "string" && ID.test(candidate.owner) ? candidate.owner : undefined;
  if (!path || !owner) return undefined;
  const space = typeof candidate.space === "string" && ID.test(candidate.space) ? candidate.space : undefined;
  const width = dimension(candidate.width);
  const height = dimension(candidate.height);
  const duration = normalizeAudioDuration(candidate.duration);
  const preview = safePath(candidate.preview);
  return {
    path,
    owner,
    ...(space ? { space } : {}),
    name: typeof candidate.name === "string" && candidate.name.trim() ? candidate.name.slice(0, 255) : "file",
    size: typeof candidate.size === "number" && Number.isFinite(candidate.size) && candidate.size >= 0 ? Math.round(candidate.size) : 0,
    type: normalizeMediaType(candidate.type),
    ...(width && height ? { width, height } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(preview ? { preview } : {}),
  };
}

/** A picture a page can draw: the kinds every browser shows. */
export function isImageType(type: string): boolean {
  return /^image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(type);
}

/** Formats audio duration in seconds as `0:08`, `12:34`, or `1:02:05`. */
export function formatAudioDuration(seconds: number | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const total = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

/** An image's drawn width: a sensible number of CSS pixels, or none. */
export function normalizeImageWidth(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 40 && value <= 4000 ? Math.round(value) : undefined;
}

/** "3.2 MB", as Notion writes a file's size. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export interface FileUploadLimits {
  maxFileBytes: number;
  chunkThresholdBytes: number;
  partSizeBytes: number;
}

export const DEFAULT_FILE_UPLOAD_LIMITS: FileUploadLimits = {
  maxFileBytes: 500 * 1024 * 1024,
  chunkThresholdBytes: 8 * 1024 * 1024,
  partSizeBytes: 8 * 1024 * 1024,
};

let activeFileUploadLimits: FileUploadLimits = { ...DEFAULT_FILE_UPLOAD_LIMITS };

export function getFileUploadLimits(): FileUploadLimits {
  return activeFileUploadLimits;
}

export function setFileUploadLimits(limits?: Partial<FileUploadLimits> | null): void {
  if (!limits) return;
  const maxFileBytes = typeof limits.maxFileBytes === "number" && limits.maxFileBytes >= 1024
    ? Math.floor(limits.maxFileBytes)
    : activeFileUploadLimits.maxFileBytes;
  const chunkThresholdBytes = typeof limits.chunkThresholdBytes === "number" && limits.chunkThresholdBytes >= 64 * 1024
    ? Math.floor(limits.chunkThresholdBytes)
    : activeFileUploadLimits.chunkThresholdBytes;
  const partSizeBytes = typeof limits.partSizeBytes === "number" && limits.partSizeBytes >= 64 * 1024
    ? Math.floor(limits.partSizeBytes)
    : activeFileUploadLimits.partSizeBytes;
  activeFileUploadLimits = { maxFileBytes, chunkThresholdBytes, partSizeBytes };
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/svg+xml": ".svg",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/tiff": ".tiff",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "application/json": ".json",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/webm": ".webm",
  "audio/aac": ".aac",
  "audio/flac": ".flac",
  "audio/opus": ".opus",
};

/** Matches a real file extension (rejects pure numeric suffixes such as `.2` or `.07`). */
const FILE_EXTENSION_RE = /\.([A-Za-z][A-Za-z0-9]{0,9}|7z|3gp|3g2)$/i;

function extensionFromMediaType(type: string | undefined): string {
  const normalized = (type ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MIME_EXTENSIONS[normalized] ?? "";
}

function stripPreviewSuffix(name: string): string {
  if (name.length > 5 && name.toLowerCase().endsWith(".page")) return name.slice(0, -5);
  return name;
}

/** Resolves a safe download filename with a sensible extension so images named
 *  from Markdown alt text (e.g. `"架构图"`) or unnamed clipboard pastes never
 *  save without an extension. */
export function downloadFileName(file: { name?: string; path?: string; type?: string }): string {
  const pathLeaf = stripPreviewSuffix((file.path ?? "").split("/").at(-1)?.trim() ?? "");
  const rawName = stripPreviewSuffix((file.name ?? "").trim());
  const base = rawName || pathLeaf || (isImageType(file.type ?? "") ? "image" : "file");
  if (FILE_EXTENSION_RE.test(base)) return base;
  const fromMime = extensionFromMediaType(file.type);
  if (fromMime) return `${base}${fromMime}`;
  const fromPath = FILE_EXTENSION_RE.exec(pathLeaf)?.[0]?.toLowerCase() ?? "";
  return fromPath ? `${base}${fromPath}` : base;
}

export type FileCategory =
  | "pdf"
  | "video"
  | "audio"
  | "text"
  | "code"
  | "spreadsheet"
  | "document"
  | "archive"
  | "image"
  | "other";

export type FilePreviewKind = "pdf" | "video" | "audio" | "text";

export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

const CODE_EXTS = new Set([
  "json", "js", "jsx", "mjs", "cjs", "ts", "tsx", "py", "go", "rs", "java", "kt", "swift",
  "c", "h", "cpp", "hpp", "cs", "rb", "php", "sh", "bash", "zsh", "fish", "yaml", "yml",
  "toml", "ini", "cfg", "conf", "sql", "graphql", "css", "scss", "less", "html", "htm",
  "xml", "vue", "svelte", "dockerfile", "makefile", "env",
]);
const TEXT_EXTS = new Set(["txt", "md", "markdown", "csv", "tsv", "log", "rtf"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus", "weba"]);
const SHEET_EXTS = new Set(["xls", "xlsx", "ods", "numbers"]);
const DOC_EXTS = new Set(["doc", "docx", "odt", "pages", "ppt", "pptx", "key"]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "iso"]);

function lowerExtension(file: { name?: string; path?: string }): string {
  const leaf = stripPreviewSuffix((file.name ?? "").trim() || (file.path ?? "").split("/").at(-1)?.trim() || "");
  const match = FILE_EXTENSION_RE.exec(leaf);
  return match ? match[1].toLowerCase() : "";
}

/** Semantic category for an attachment, combining MIME type and extension. */
export function fileCategory(file: { name?: string; path?: string; type?: string }): FileCategory {
  const mime = (file.type ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const ext = lowerExtension(file);
  if (isImageType(mime)) return "image";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (SHEET_EXTS.has(ext) || mime.includes("spreadsheet") || mime.includes("excel")) return "spreadsheet";
  if (DOC_EXTS.has(ext) || mime.includes("wordprocessing") || mime.includes("msword") || mime.includes("presentation") || mime.includes("powerpoint")) return "document";
  if (ARCHIVE_EXTS.has(ext) || mime.includes("zip") || mime.includes("tar") || mime.includes("gzip") || mime.includes("7z") || mime.includes("rar")) return "archive";
  if (CODE_EXTS.has(ext) || mime === "application/json" || mime === "application/javascript" || mime === "application/xml" || mime === "text/css" || mime === "text/html") return "code";
  if (TEXT_EXTS.has(ext) || mime.startsWith("text/")) return "text";
  return "other";
}

/** Whether a non-image attachment supports read-only in-app preview. */
export function filePreviewKind(file: { name?: string; path?: string; type?: string; size?: number }): FilePreviewKind | null {
  const category = fileCategory(file);
  if (category === "pdf") return "pdf";
  if (category === "video") return "video";
  if (category === "audio") return "audio";
  if (category === "text" || category === "code") {
    const size = typeof file.size === "number" ? file.size : 0;
    return size <= MAX_TEXT_PREVIEW_BYTES ? "text" : null;
  }
  return null;
}
