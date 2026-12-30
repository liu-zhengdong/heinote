/* A zip of stored (uncompressed) entries: sizes and CRC go after the bytes
   (data descriptor), so entries stream to a sink without buffering or a
   second pass. The server writes the export's whole archive through this;
   the browser bundles an Obsidian folder through the same shape. */

export const ZIP_LIMIT_BYTES = 0xffff_ff00;
export const ZIP_LIMIT_ENTRIES = 0xfffe;
export const MAX_ZIP_CD_BYTES = 32 * 1024 * 1024;

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UINT32_MAX = 0xffffffff;
const UINT16_MAX = 0xffff;

export type ZipEntry = { name: Uint8Array; crc: number; size: number; offset: number };
export type ZipSink = { write(chunk: Uint8Array): unknown };

const encoder = new TextEncoder();

function dosDate(now: Date): { date: number; time: number } {
  return {
    date: ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(),
    time: (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1),
  };
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export class ZipStream {
  private readonly entries: ZipEntry[] = [];
  private written = 0;
  private readonly stamp = dosDate(new Date());

  constructor(private readonly out: ZipSink) {}

  private emit(chunk: Uint8Array): unknown {
    this.written += chunk.length;
    return this.out.write(chunk);
  }

  async add(name: string, body: Uint8Array | string | AsyncIterable<Uint8Array>): Promise<{ crc: number; size: number }> {
    const nameBytes = encoder.encode(name);
    const offset = this.written;
    const head = new Uint8Array(30);
    const headView = view(head);
    headView.setUint32(0, 0x04034b50, true);
    headView.setUint16(4, 20, true); // version needed
    headView.setUint16(6, 0x0808, true); // data descriptor + UTF-8 names
    headView.setUint16(8, 0, true); // stored
    headView.setUint16(10, this.stamp.time, true);
    headView.setUint16(12, this.stamp.date, true);
    headView.setUint16(26, nameBytes.length, true);
    await this.emit(head);
    await this.emit(nameBytes);

    let crc = 0;
    let size = 0;
    if (typeof body === "string") body = encoder.encode(body);
    if (body instanceof Uint8Array) {
      crc = crc32(body);
      size = body.length;
      await this.emit(body);
    } else {
      for await (const chunk of body) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        await this.emit(chunk);
      }
    }
    const tail = new Uint8Array(16);
    const tailView = view(tail);
    tailView.setUint32(0, 0x08074b50, true);
    tailView.setUint32(4, crc, true);
    tailView.setUint32(8, size, true);
    tailView.setUint32(12, size, true);
    await this.emit(tail);
    this.entries.push({ name: nameBytes, crc, size, offset });
    if (size > ZIP_LIMIT_BYTES || this.written > ZIP_LIMIT_BYTES || this.entries.length > ZIP_LIMIT_ENTRIES) {
      throw new Error("导出内容超过 zip 格式上限。");
    }
    return { crc, size };
  }

  finish(): void {
    const centralAt = this.written;
    if (centralAt > ZIP_LIMIT_BYTES || this.entries.length > ZIP_LIMIT_ENTRIES) {
      throw new Error("导出内容超过 zip 格式上限。");
    }
    for (const entry of this.entries) {
      const head = new Uint8Array(46);
      const headView = view(head);
      headView.setUint32(0, 0x02014b50, true);
      headView.setUint16(4, 20, true); // made by
      headView.setUint16(6, 20, true); // needed
      headView.setUint16(8, 0x0808, true);
      headView.setUint16(10, 0, true);
      headView.setUint16(12, this.stamp.time, true);
      headView.setUint16(14, this.stamp.date, true);
      headView.setUint32(16, entry.crc, true);
      headView.setUint32(20, entry.size, true);
      headView.setUint32(24, entry.size, true);
      headView.setUint16(28, entry.name.length, true);
      headView.setUint32(42, entry.offset, true);
      this.emit(head);
      this.emit(entry.name);
    }
    const end = new Uint8Array(22);
    const endView = view(end);
    endView.setUint32(0, 0x06054b50, true);
    endView.setUint16(8, this.entries.length, true);
    endView.setUint16(10, this.entries.length, true);
    endView.setUint32(12, this.written - centralAt, true);
    endView.setUint32(16, centralAt, true);
    this.emit(end);
  }
}

/** Build a standard STORED zip archive in memory with exact CRC32 and sizes in
 *  local file headers (no data descriptors), required for strict OPC readers
 *  such as Microsoft PowerPoint, WPS, Keynote, and LibreOffice. */
export function buildStoredZip(
  items: ReadonlyArray<{ name: string; data: Uint8Array | string }>,
  now: Date = new Date(),
): Uint8Array {
  if (items.length > ZIP_LIMIT_ENTRIES) {
    throw new Error("导出内容超过 zip 条目上限。");
  }
  const stamp = dosDate(now);
  const prepared = items.map((item) => {
    const nameBytes = encoder.encode(item.name);
    const body = typeof item.data === "string" ? encoder.encode(item.data) : item.data;
    return { nameBytes, body, crc: crc32(body), size: body.length, offset: 0 };
  });

  let total = 22;
  for (const entry of prepared) {
    total += 30 + entry.nameBytes.length + entry.size + 46 + entry.nameBytes.length;
  }
  if (total > ZIP_LIMIT_BYTES) {
    throw new Error("导出内容超过 zip 格式上限。");
  }

  const out = new Uint8Array(total);
  const outView = view(out);
  let at = 0;

  for (const entry of prepared) {
    entry.offset = at;
    outView.setUint32(at, 0x04034b50, true);
    outView.setUint16(at + 4, 20, true);
    outView.setUint16(at + 6, 0x0800, true); // UTF-8 names, no data descriptor
    outView.setUint16(at + 8, 0, true); // stored
    outView.setUint16(at + 10, stamp.time, true);
    outView.setUint16(at + 12, stamp.date, true);
    outView.setUint32(at + 14, entry.crc, true);
    outView.setUint32(at + 18, entry.size, true);
    outView.setUint32(at + 22, entry.size, true);
    outView.setUint16(at + 26, entry.nameBytes.length, true);
    at += 30;
    out.set(entry.nameBytes, at);
    at += entry.nameBytes.length;
    out.set(entry.body, at);
    at += entry.size;
  }

  const centralAt = at;
  for (const entry of prepared) {
    outView.setUint32(at, 0x02014b50, true);
    outView.setUint16(at + 4, 20, true);
    outView.setUint16(at + 6, 20, true);
    outView.setUint16(at + 8, 0x0800, true);
    outView.setUint16(at + 10, 0, true);
    outView.setUint16(at + 12, stamp.time, true);
    outView.setUint16(at + 14, stamp.date, true);
    outView.setUint32(at + 16, entry.crc, true);
    outView.setUint32(at + 20, entry.size, true);
    outView.setUint32(at + 24, entry.size, true);
    outView.setUint16(at + 28, entry.nameBytes.length, true);
    outView.setUint32(at + 42, entry.offset, true);
    at += 46;
    out.set(entry.nameBytes, at);
    at += entry.nameBytes.length;
  }

  outView.setUint32(at, 0x06054b50, true);
  outView.setUint16(at + 8, prepared.length, true);
  outView.setUint16(at + 10, prepared.length, true);
  outView.setUint32(at + 12, at - centralAt, true);
  outView.setUint32(at + 16, centralAt, true);
  return out;
}

/* CRC32 (IEEE) — the table lives once for the whole archive. zlib.crc32 is
   a Node builtin the browser build cannot carry, so this file stays pure
   JS; a single-file table pass is fast enough for stored entries. */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let crc = seed ^ 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* Read a zip's central directory: names and sizes only, no inflate. The
   browser uses it to preview an upload; the server adds decompression. */
export interface ZipEntryInfo {
  name: string;
  /** Uncompressed size in the archive. */
  size: number;
  /** Compressed payload size in the archive. */
  compressedSize: number;
  /** Local-header offset, for readers that go back for the bytes. */
  offset: number;
  method: number;
  /** Method flags; bit 0 means encrypted. */
  flags: number;
  /** Modified time as epoch ms, decoded from the DOS stamp. */
  mtime: number;
}

export interface Zip64Fields {
  size: number;
  compressedSize: number;
  offset: number;
}

export interface ZipCentralDirHeader {
  count: number;
  cdSize: number;
  cdOffset: number;
}

const UTF8_FLAG = 0x0800;
const UNICODE_PATH_EXTRA_ID = 0x7075;

const utf8Decoder = new TextDecoder("utf-8");
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
let gb18030Decoder: TextDecoder | null | undefined;

function getGb18030Decoder(): TextDecoder | null {
  if (gb18030Decoder === undefined) {
    try {
      gb18030Decoder = new TextDecoder("gb18030");
    } catch {
      gb18030Decoder = null;
    }
  }
  return gb18030Decoder;
}

/** Info-ZIP Unicode Path extra field (0x7075): version(1) + nameCRC32(4) + UTF-8 path. */
function unicodePathExtra(extra: Uint8Array, nameBytes: Uint8Array): string | null {
  const extraView = view(extra);
  let at = 0;
  while (at + 4 <= extra.length) {
    const headerId = extraView.getUint16(at, true);
    const dataSize = extraView.getUint16(at + 2, true);
    const bodyStart = at + 4;
    const bodyEnd = bodyStart + dataSize;
    if (bodyEnd > extra.length) break;
    if (headerId === UNICODE_PATH_EXTRA_ID && dataSize >= 5 && extra[bodyStart] === 1) {
      if (extraView.getUint32(bodyStart + 1, true) === crc32(nameBytes)) {
        return utf8Decoder.decode(extra.subarray(bodyStart + 5, bodyEnd));
      }
    }
    at = bodyEnd;
  }
  return null;
}

/** Decode a zip entry name: UTF-8 flag (bit 11) → Info-ZIP Unicode Path extra
 *  (0x7075) → strict UTF-8 → GB18030 fallback (Windows Chinese archives).
 *  Also normalizes Windows backslash path separators to `/`. */
export function decodeZipEntryName(nameBytes: Uint8Array, flags: number, extra?: Uint8Array): string {
  let raw: string;
  if (flags & UTF8_FLAG) {
    raw = utf8Decoder.decode(nameBytes);
  } else {
    const unicode = extra?.length ? unicodePathExtra(extra, nameBytes) : null;
    if (unicode !== null) {
      raw = unicode;
    } else {
      try {
        raw = utf8FatalDecoder.decode(nameBytes);
      } catch {
        const fallback = getGb18030Decoder();
        raw = fallback ? fallback.decode(nameBytes) : utf8Decoder.decode(nameBytes);
      }
    }
  }
  return raw.includes("\\") ? raw.replace(/\\/g, "/") : raw;
}

export function toSafeNumber(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE) throw new Error(`zip ${label}超出安全整数范围。`);
  return Number(value);
}

function decodeDosMtime(dosTime: number, dosDate: number): number {
  if (!dosDate) return 0;
  return new Date(
    ((dosDate >> 9) & 0x7f) + 1980,
    ((dosDate >> 5) & 0xf) - 1,
    dosDate & 0x1f,
    (dosTime >> 11) & 0x1f,
    (dosTime >> 5) & 0x3f,
    (dosTime & 0x1f) * 2,
  ).getTime();
}

export function resolveZip64Extra(extra: Uint8Array, fields: Zip64Fields): Zip64Fields {
  const needSize = fields.size === UINT32_MAX;
  const needCompressed = fields.compressedSize === UINT32_MAX;
  const needOffset = fields.offset === UINT32_MAX;
  if (!needSize && !needCompressed && !needOffset) return fields;
  const extraView = view(extra);
  let at = 0;
  while (at + 4 <= extra.length) {
    const headerId = extraView.getUint16(at, true);
    const dataSize = extraView.getUint16(at + 2, true);
    const bodyStart = at + 4;
    const bodyEnd = bodyStart + dataSize;
    if (bodyEnd > extra.length) break;
    if (headerId === 0x0001) {
      let cursor = bodyStart;
      let { size, compressedSize, offset } = fields;
      if (needSize && cursor + 8 <= bodyEnd) {
        size = toSafeNumber(extraView.getBigUint64(cursor, true), "条目大小");
        cursor += 8;
      }
      if (needCompressed && cursor + 8 <= bodyEnd) {
        compressedSize = toSafeNumber(extraView.getBigUint64(cursor, true), "条目压缩大小");
        cursor += 8;
      }
      if (needOffset && cursor + 8 <= bodyEnd) {
        offset = toSafeNumber(extraView.getBigUint64(cursor, true), "条目偏移");
      }
      return { size, compressedSize, offset };
    }
    at = bodyEnd;
  }
  return fields;
}

export function findEocdOffset(tail: Uint8Array): number {
  const tailView = view(tail);
  for (let at = tail.length - 22; at >= Math.max(0, tail.length - 65557); at -= 1) {
    if (tailView.getUint32(at, true) === 0x06054b50) return at;
  }
  return -1;
}

export function parseZip64Eocd(z64: Uint8Array, header: ZipCentralDirHeader): ZipCentralDirHeader {
  const z64View = view(z64);
  if (z64.length < 56 || z64View.getUint32(0, true) !== 0x06064b50) {
    throw new Error("ZIP64 中央目录记录无效。");
  }
  const z64Count = toSafeNumber(z64View.getBigUint64(32, true), "ZIP64 条目数");
  const z64CdSize = toSafeNumber(z64View.getBigUint64(40, true), "ZIP64 中央目录大小");
  const z64CdOffset = toSafeNumber(z64View.getBigUint64(48, true), "ZIP64 中央目录偏移");
  return {
    count: header.count === UINT16_MAX ? z64Count : header.count,
    cdSize: header.cdSize === UINT32_MAX ? z64CdSize : header.cdSize,
    cdOffset: header.cdOffset === UINT32_MAX ? z64CdOffset : header.cdOffset,
  };
}

export function parseCentralDirectory(
  cdBytes: Uint8Array,
  count: number,
  options: { strict?: boolean } = {},
): ZipEntryInfo[] {
  const cdView = view(cdBytes);
  let at = 0;
  const entries: ZipEntryInfo[] = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > cdBytes.length || cdView.getUint32(at, true) !== 0x02014b50) break;
    const flags = cdView.getUint16(at + 8, true);
    const method = cdView.getUint16(at + 10, true);
    const dosTime = cdView.getUint16(at + 12, true);
    const dosDate = cdView.getUint16(at + 14, true);
    const rawCompressedSize = cdView.getUint32(at + 20, true);
    const rawSize = cdView.getUint32(at + 24, true);
    const nameLength = cdView.getUint16(at + 28, true);
    const extraLength = cdView.getUint16(at + 30, true);
    const commentLength = cdView.getUint16(at + 32, true);
    const rawOffset = cdView.getUint32(at + 42, true);
    const nameStart = at + 46;
    const extraStart = nameStart + nameLength;
    const extraEnd = extraStart + extraLength;
    if (extraEnd + commentLength > cdBytes.length) {
      if (options.strict) throw new Error("zip 中央目录条目截断。");
      break;
    }
    const extraBytes = cdBytes.subarray(extraStart, extraEnd);
    const { size, compressedSize, offset } = resolveZip64Extra(extraBytes, {
      size: rawSize,
      compressedSize: rawCompressedSize,
      offset: rawOffset,
    });
    const name = decodeZipEntryName(
      cdBytes.subarray(nameStart, extraStart),
      flags,
      extraBytes,
    );
    at = extraEnd + commentLength;
    if (!name.endsWith("/")) {
      entries.push({
        name,
        size,
        compressedSize,
        offset,
        method,
        flags,
        mtime: decodeDosMtime(dosTime, dosDate),
      });
    }
  }
  return entries;
}

/** Parse the end-of-central-directory record and list every file entry from an in-memory buffer. */
export function zipEntries(bytes: Uint8Array): ZipEntryInfo[] {
  if (bytes.length < 22) throw new Error("不是有效的 zip 文件。");
  const end = findEocdOffset(bytes);
  if (end < 0) throw new Error("不是有效的 zip 文件。");
  const bytesView = view(bytes);
  let header: ZipCentralDirHeader = {
    count: bytesView.getUint16(end + 10, true),
    cdSize: bytesView.getUint32(end + 12, true),
    cdOffset: bytesView.getUint32(end + 16, true),
  };
  if (end >= 20 && bytesView.getUint32(end - 20, true) === 0x07064b50) {
    const z64Offset = toSafeNumber(bytesView.getBigUint64(end - 12, true), "ZIP64 EOCD 偏移");
    if (z64Offset + 56 > bytes.length) throw new Error("ZIP64 中央目录记录无效。");
    header = parseZip64Eocd(bytes.subarray(z64Offset, z64Offset + 56), header);
  }
  if (header.cdSize > MAX_ZIP_CD_BYTES) throw new Error("zip 中央目录过大。");
  if (header.cdOffset > bytes.length) throw new Error("zip 中央目录记录损坏。");
  const sliceEnd = Math.min(bytes.length, header.cdOffset + header.cdSize);
  return parseCentralDirectory(bytes.subarray(header.cdOffset, sliceEnd), header.count);
}

/** Read only the tail EOCD and central directory of a Blob/File (supports standard ZIP & ZIP64),
 *  avoiding loading multi-GB archives into browser memory just to inspect entry names. */
export async function zipEntriesFromBlob(
  blob: Blob,
  readSlice: (slice: Blob) => Promise<Uint8Array> = async (slice) => new Uint8Array(await slice.arrayBuffer()),
): Promise<ZipEntryInfo[]> {
  if (blob.size < 22) throw new Error("不是有效的 zip 文件。");
  const tailLength = Math.min(blob.size, 65557);
  const tailOffset = blob.size - tailLength;
  const tail = await readSlice(blob.slice(tailOffset, blob.size));
  const eocdPos = findEocdOffset(tail);
  if (eocdPos < 0) throw new Error("不是有效的 zip 文件。");

  const tailView = view(tail);
  const eocdFilePos = tailOffset + eocdPos;
  let header: ZipCentralDirHeader = {
    count: tailView.getUint16(eocdPos + 10, true),
    cdSize: tailView.getUint32(eocdPos + 12, true),
    cdOffset: tailView.getUint32(eocdPos + 16, true),
  };

  if (eocdFilePos >= 20) {
    const locator = eocdPos >= 20
      ? tail.subarray(eocdPos - 20, eocdPos)
      : await readSlice(blob.slice(eocdFilePos - 20, eocdFilePos));
    const locatorView = view(locator);
    if (locator.length === 20 && locatorView.getUint32(0, true) === 0x07064b50) {
      const z64Offset = toSafeNumber(locatorView.getBigUint64(8, true), "ZIP64 EOCD 偏移");
      if (z64Offset + 56 > blob.size) throw new Error("ZIP64 中央目录记录损坏。");
      const z64 = z64Offset >= tailOffset && z64Offset + 56 <= blob.size
        ? tail.subarray(z64Offset - tailOffset, z64Offset - tailOffset + 56)
        : await readSlice(blob.slice(z64Offset, z64Offset + 56));
      header = parseZip64Eocd(z64, header);
    }
  }

  if (header.cdSize > MAX_ZIP_CD_BYTES) throw new Error("zip 中央目录过大。");
  if (header.cdOffset + header.cdSize > blob.size) throw new Error("zip 中央目录记录损坏。");
  const cdBytes = header.cdOffset >= tailOffset && header.cdOffset + header.cdSize <= blob.size
    ? tail.subarray(header.cdOffset - tailOffset, header.cdOffset - tailOffset + header.cdSize)
    : await readSlice(blob.slice(header.cdOffset, header.cdOffset + header.cdSize));
  return parseCentralDirectory(cdBytes, header.count);
}
