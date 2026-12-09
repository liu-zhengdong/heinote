import { createHash, randomUUID } from "node:crypto";
import { closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 500 * 1024 * 1024;
export const DEFAULT_UPLOAD_CHUNK_THRESHOLD_BYTES = 8 * 1024 * 1024;
export const DEFAULT_UPLOAD_PART_SIZE_BYTES = 8 * 1024 * 1024;
export const MIN_UPLOAD_PART_SIZE_BYTES = 64 * 1024;
export const MAX_UPLOAD_PART_SIZE_BYTES = 16 * 1024 * 1024;

export interface FileUploadLimits {
  maxFileBytes: number;
  chunkThresholdBytes: number;
  partSizeBytes: number;
}

export function maxAttachmentBytes(): number {
  const raw = Number(process.env.MAX_ATTACHMENT_BYTES);
  return Number.isFinite(raw) && raw >= 1024 ? Math.floor(raw) : DEFAULT_MAX_ATTACHMENT_BYTES;
}

export function fileUploadLimits(): FileUploadLimits {
  const maxFileBytes = maxAttachmentBytes();
  const rawThreshold = Number(process.env.UPLOAD_CHUNK_THRESHOLD_BYTES);
  const chunkThresholdBytes = Number.isFinite(rawThreshold) && rawThreshold >= MIN_UPLOAD_PART_SIZE_BYTES
    ? Math.floor(rawThreshold)
    : DEFAULT_UPLOAD_CHUNK_THRESHOLD_BYTES;
  const rawPart = Number(process.env.UPLOAD_PART_SIZE_BYTES);
  const partSizeBytes = Number.isFinite(rawPart) && rawPart >= MIN_UPLOAD_PART_SIZE_BYTES && rawPart <= MAX_UPLOAD_PART_SIZE_BYTES
    ? Math.floor(rawPart)
    : DEFAULT_UPLOAD_PART_SIZE_BYTES;
  return { maxFileBytes, chunkThresholdBytes, partSizeBytes };
}

export class FileTooLargeError extends Error {
  readonly status = 413;
  readonly code = "too_large";
  constructor(readonly limitBytes: number) {
    super(`附件不能超过 ${formatLimitLabel(limitBytes)}。`);
  }
}

export function formatLimitLabel(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib >= 1) return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MB`;
  const kib = bytes / 1024;
  if (kib >= 1) return `${Math.round(kib)} KB`;
  return `${bytes} B`;
}

export interface PreparedBlob {
  tempPath: string;
  size: number;
  hash: string;
}

/** Flushes a written file to disk. Opens with `"r+"` because Windows'
 *  `FlushFileBuffers` requires write access and rejects read-only `"r"`
 *  descriptors with `EPERM`. */
export function fsyncFile(filePath: string): void {
  const fd = openSync(filePath, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// This module owns both the attachment index and its immutable files.
export class FileStore {
  readonly directory: string;
  readonly uploadsDirectory: string;

  constructor(private readonly db: DatabaseSync, dataDir: string) {
    this.directory = resolve(dataDir, "attachments");
    this.uploadsDirectory = join(this.directory, ".uploads");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    mkdirSync(this.uploadsDirectory, { recursive: true, mode: 0o700 });
    this.db.exec("CREATE TABLE IF NOT EXISTS files(scope TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL, created_at TEXT, PRIMARY KEY(scope,path))");
    this.reconcileOrphans();
  }

  /** Bytes without an index row can never be read. Index rows now commit
      inside the records transaction, so only a crash (or an older version)
      leaves these; clean them plus any interrupted temporaries. */
  private reconcileOrphans(): void {
    let indexed: Set<string> | undefined;
    let removed = 0;
    for (const shard of readdirSync(this.directory, { withFileTypes: true })) {
      if (!shard.isDirectory() || shard.name.length !== 2) continue;
      const folder = join(this.directory, shard.name);
      for (const name of readdirSync(folder)) {
        if (name.startsWith(".")) { rmSync(join(folder, name), { force: true }); continue; }
        indexed ??= new Set((this.db.prepare("SELECT DISTINCT hash FROM files").all() as Array<{ hash: unknown }>).map((row) => String(row.hash)));
        if (!indexed.has(name)) { rmSync(join(folder, name), { force: true }); removed += 1; }
      }
    }
    if (removed) console.warn(`files: 回收了 ${removed} 个无索引的附件文件`);
  }

  // Calls remain synchronous until the index commits. Different bytes cannot win the same path.
  private batched = false;
  private pending: Array<{ scope: string; path: string; type: string; size: number; hash: string; createdAt: string }> = [];
  private pendingKeys = new Map<string, string>();
  private touchedDirs = new Set<string>();
  /** Blobs written this batch, hash → file, so abortBatch can reclaim the
      bytes the rolled-back index no longer names. */
  private newBlobs = new Map<string, string>();
  private checkStmt?: ReturnType<DatabaseSync["prepare"]>;
  private insertStmt?: ReturnType<DatabaseSync["prepare"]>;

  /** Import-scale writes: defer the per-file directory fsyncs and index
      rows. commitBatch runs inside the records transaction so an index
      row can never outlive the content it names. */
  beginBatch(): void { this.batched = true; this.newBlobs.clear(); }

  /** Fsync the touched shards, then insert all deferred index rows.
      Import calls this inside the records transaction; the fsyncs keep
      the bytes durable before the commit can name them. */
  commitBatch(): void {
    if (!this.batched) return;
    this.batched = false;
    try {
      // Windows cannot open a directory for fsync; the rename and the
      // filesystem there are left to persist on their own.
      if (process.platform !== "win32") {
        for (const folder of [...this.touchedDirs, this.directory]) {
          const descriptor = openSync(folder, "r");
          try { fsyncSync(descriptor); }
          finally { closeSync(descriptor); }
        }
      }
      for (const row of this.pending)
        (this.insertStmt ??= this.db.prepare("INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)")).run(row.scope, row.path, row.type, row.size, row.hash, row.createdAt);
    } finally {
      this.pending = [];
      this.pendingKeys.clear();
      this.touchedDirs.clear();
      // newBlobs stays: if the surrounding transaction still rolls back,
      // abortBatch reclaims these bytes.
    }
  }

  /** The batch failed: drop queued index rows and delete this batch's
      bytes that no surviving index row references. Idempotent. */
  abortBatch(): void {
    if (!this.newBlobs.size && !this.pending.length) { this.batched = false; return; }
    this.batched = false;
    const indexed = new Set((this.db.prepare("SELECT DISTINCT hash FROM files").all() as Array<{ hash: unknown }>).map((row) => String(row.hash)));
    let removed = 0;
    try {
      for (const [hash, file] of this.newBlobs) {
        if (indexed.has(hash)) continue;
        rmSync(file, { force: true });
        removed += 1;
      }
    } finally {
      this.pending = [];
      this.pendingKeys.clear();
      this.touchedDirs.clear();
      this.newBlobs.clear();
    }
    if (removed) console.warn(`files: 回收了 ${removed} 个未入索引的附件文件`);
  }

  write(scope: string, path: string, type: string, bytes: Buffer): boolean {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const known = (this.checkStmt ??= this.db.prepare("SELECT hash FROM files WHERE scope=? AND path=?")).get(scope, path);
    if (known && known.hash !== hash) return false;
    // Rows queued this batch are invisible to SELECT; consult the queue too
    // so two entries sanitized to the same path still conflict properly.
    const queued = this.pendingKeys.get(`${scope}\0${path}`);
    if (queued !== undefined) return queued === hash;
    const directory = join(this.directory, hash.slice(0, 2));
    const destination = join(directory, hash);
    if (!existsSync(destination)) {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      } catch (error) {
        // Two uploads of the same content can both pass the check above and
        // race here. Windows rejects the loser with EEXIST even though the
        // shard directory now exists, which is the outcome we wanted.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      try {
        const descriptor = openSync(temporary, "wx", 0o600);
        try { writeFileSync(descriptor, bytes); fsyncSync(descriptor); }
        finally { closeSync(descriptor); }
        renameSync(temporary, destination);
        if (this.batched) {
          // commitBatch persists these directories before any index row.
          this.touchedDirs.add(directory);
          this.newBlobs.set(hash, destination);
        } else if (process.platform !== "win32") {
          // Persist the rename and its shard directory before recording a reference.
          // Windows cannot open a directory for fsync, so the rename's durability is
          // left to the filesystem there instead of failing the write.
          for (const folder of [directory, this.directory]) {
            const descriptor = openSync(folder, "r");
            try { fsyncSync(descriptor); }
            finally { closeSync(descriptor); }
          }
        }
      } finally {
        rmSync(temporary, { force: true });
      }
    }
    if (known) return true;
    const createdAt = new Date().toISOString();
    if (this.batched) { this.pending.push({ scope, path, type, size: bytes.length, hash, createdAt }); this.pendingKeys.set(`${scope}\0${path}`, hash); }
    else (this.insertStmt ??= this.db.prepare("INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)")).run(scope, path, type, bytes.length, hash, createdAt);
    return true;
  }

  /** Zero-copy index clone: immutable content-addressed blobs are already on
   *  disk under `attachments/<hh>/<hash>`, so cloning into another scope or
   *  path only adds an index row without reading or writing bytes. */
  clone(fromScope: string, fromPath: string, toScope: string, toPath: string): "ok" | "missing" | "conflict" {
    const source = this.db.prepare("SELECT type,size,hash FROM files WHERE scope=? AND path=?").get(fromScope, fromPath) as { type: string; size: number; hash: string } | undefined;
    if (!source) return "missing";
    const location = join(this.directory, source.hash.slice(0, 2), source.hash);
    if (!existsSync(location)) return "missing";
    const known = (this.checkStmt ??= this.db.prepare("SELECT hash FROM files WHERE scope=? AND path=?")).get(toScope, toPath) as { hash: string } | undefined;
    if (known) return known.hash === source.hash ? "ok" : "conflict";
    (this.insertStmt ??= this.db.prepare("INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)"))
      .run(toScope, toPath, source.type, source.size, source.hash, new Date().toISOString());
    return "ok";
  }

  /** Remove the on-disk blob for `hash` only if no `files` row references it. */
  unlinkIfUnreferenced(hash: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(hash)) return false;
    const stillUsed = this.db.prepare("SELECT 1 FROM files WHERE hash=? LIMIT 1").get(hash);
    if (stillUsed) return false;
    const location = join(this.directory, hash.slice(0, 2), hash);
    if (!existsSync(location)) return false;
    rmSync(location, { force: true });
    return true;
  }

  /** Streams incoming bytes directly onto disk while hashing with SHA-256 and
   *  enforcing `maxBytes` without buffering the whole payload in Node memory.
   *  Callers own `tempPath` cleanup if they do not pass it to `writePrepared`. */
  async streamToTemp(readable: Readable, maxBytes: number): Promise<PreparedBlob> {
    mkdirSync(this.uploadsDirectory, { recursive: true, mode: 0o700 });
    const tempPath = join(this.uploadsDirectory, `.stream-${randomUUID()}.tmp`);
    const hash = createHash("sha256");
    let size = 0;
    const out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
    try {
      for await (const rawChunk of readable) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        size += chunk.length;
        if (size > maxBytes) {
          throw new FileTooLargeError(maxBytes);
        }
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
      await new Promise<void>((resolveEnd, rejectEnd) => {
        out.once("error", rejectEnd);
        out.end(() => resolveEnd());
      });
      fsyncFile(tempPath);
      return { tempPath, size, hash: hash.digest("hex") };
    } catch (error) {
      out.destroy();
      rmSync(tempPath, { force: true });
      throw error;
    }
  }

  /** Commits a pre-streamed temp file into content-addressed storage and the
   *  SQLite index. Always consumes/cleans `prepared.tempPath`. Runs in O(1)
   *  memory so callers can hold a short SQLite transaction for index + quota. */
  writePrepared(scope: string, path: string, type: string, prepared: PreparedBlob): boolean {
    const { tempPath, size, hash } = prepared;
    try {
      const known = (this.checkStmt ??= this.db.prepare("SELECT hash FROM files WHERE scope=? AND path=?")).get(scope, path);
      if (known && known.hash !== hash) return false;
      const queued = this.pendingKeys.get(`${scope}\0${path}`);
      if (queued !== undefined) return queued === hash;
      const directory = join(this.directory, hash.slice(0, 2));
      const destination = join(directory, hash);
      if (!existsSync(destination)) {
        try {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        renameSync(tempPath, destination);
        if (this.batched) {
          this.touchedDirs.add(directory);
          this.newBlobs.set(hash, destination);
        } else if (process.platform !== "win32") {
          for (const folder of [directory, this.directory]) {
            const descriptor = openSync(folder, "r");
            try { fsyncSync(descriptor); }
            finally { closeSync(descriptor); }
          }
        }
      }
      if (known) return true;
      const createdAt = new Date().toISOString();
      if (this.batched) { this.pending.push({ scope, path, type, size, hash, createdAt }); this.pendingKeys.set(`${scope}\0${path}`, hash); }
      else (this.insertStmt ??= this.db.prepare("INSERT INTO files(scope,path,type,size,hash,created_at) VALUES(?,?,?,?,?,?)")).run(scope, path, type, size, hash, createdAt);
      return true;
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  /** Looks up attachment metadata and verifies the on-disk blob exists. */
  stat(scope: string, path: string): { type: string; size: number; hash: string; location: string } | undefined {
    const row = this.db.prepare("SELECT type,size,hash FROM files WHERE scope=? AND path=?").get(scope, path);
    if (!row) return;
    const hash = String(row.hash);
    const location = join(this.directory, hash.slice(0, 2), hash);
    if (!existsSync(location)) return;
    return { type: String(row.type), size: Number(row.size), hash, location };
  }

  read(scope: string, path: string, range?: { start: number; end: number }) {
    const row = this.db.prepare("SELECT type,size,hash FROM files WHERE scope=? AND path=?").get(scope, path);
    if (!row) return;
    const hash = String(row.hash);
    const location = join(this.directory, hash.slice(0, 2), hash);
    let descriptor: number;
    try { descriptor = openSync(location, "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const stream = range
      ? createReadStream(location, { fd: descriptor, start: range.start, end: range.end })
      : createReadStream(location, { fd: descriptor });
    return { type: String(row.type), size: Number(row.size), hash, stream };
  }
}
