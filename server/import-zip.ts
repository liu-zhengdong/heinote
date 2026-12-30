import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import {
  findEocdOffset,
  MAX_ZIP_CD_BYTES,
  parseCentralDirectory,
  parseZip64Eocd,
  toSafeNumber,
} from "../src/core/zip.ts";

export interface ZipEntryRead {
  name: string;
  size: number;
  /** Modified time as epoch ms, decoded from the DOS stamp. */
  mtime: number;
  /** Inflate if stored under deflate. */
  bytes(): Buffer;
}

export interface OpenedZip {
  entries: ZipEntryRead[];
  close(): void;
}

interface ZipSource {
  readonly size: number;
  readAt(offset: number, length: number): Buffer;
}

const MAX_ZIP_ENTRIES = 50_000;
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_TOTAL_INFLATED_BYTES = 2 * 1024 * 1024 * 1024;

function parseFromSource(source: ZipSource): ZipEntryRead[] {
  const tailLength = Math.min(source.size, 65557);
  if (tailLength < 22) throw new Error("不是有效的 zip 文件。");
  const tailOffset = source.size - tailLength;
  const tail = source.readAt(tailOffset, tailLength);

  const eocdPos = findEocdOffset(tail);
  if (eocdPos < 0) throw new Error("不是有效的 zip 文件。");

  const eocdFilePos = tailOffset + eocdPos;
  let header = {
    count: tail.readUInt16LE(eocdPos + 10),
    cdSize: tail.readUInt32LE(eocdPos + 12),
    cdOffset: tail.readUInt32LE(eocdPos + 16),
  };

  if (eocdFilePos >= 20) {
    const locator = source.readAt(eocdFilePos - 20, 20);
    if (locator.length === 20 && locator.readUInt32LE(0) === 0x07064b50) {
      const zip64EocdOffset = toSafeNumber(locator.readBigUInt64LE(8), "ZIP64 EOCD 偏移");
      if (zip64EocdOffset + 56 > source.size) throw new Error("ZIP64 中央目录记录损坏。");
      header = parseZip64Eocd(source.readAt(zip64EocdOffset, 56), header);
    }
  }

  if (header.count > MAX_ZIP_ENTRIES) {
    throw new Error(`zip 条目数过多（上限 ${MAX_ZIP_ENTRIES}）。`);
  }
  if (header.cdSize > MAX_ZIP_CD_BYTES) {
    throw new Error("zip 中央目录过大。");
  }
  if (header.cdOffset + header.cdSize > source.size) throw new Error("zip 中央目录超出文件范围。");
  const cd = source.readAt(header.cdOffset, header.cdSize);
  const infos = parseCentralDirectory(cd, header.count, { strict: true });
  const entries: ZipEntryRead[] = [];
  let totalInflatedBytes = 0;

  for (const info of infos) {
    if (info.flags & 1) throw new Error(`加密的 zip 条目无法导入：${info.name}`);
    const { name, size, mtime, offset: entryOffset, compressedSize: entryCompressedSize, method: entryMethod } = info;

    entries.push({
      name,
      size,
      mtime,
      bytes() {
        const local = source.readAt(entryOffset, 30);
        if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`zip 条目损坏：${name}`);
        }
        const headName = local.readUInt16LE(26);
        const headExtra = local.readUInt16LE(28);
        const dataStart = entryOffset + 30 + headName + headExtra;
        if (entryCompressedSize > source.size || dataStart + entryCompressedSize > source.size) {
          throw new Error(`zip 条目数据超出文件范围：${name}`);
        }
        const body = source.readAt(dataStart, entryCompressedSize);
        if (body.length < entryCompressedSize) throw new Error(`zip 条目数据截断：${name}`);
        const remainingBudget = MAX_ZIP_TOTAL_INFLATED_BYTES - totalInflatedBytes;
        const maxOutputLength = Math.min(MAX_ZIP_ENTRY_BYTES, remainingBudget);
        if (maxOutputLength < 0) {
          throw new Error("zip 解压总大小超出安全上限。");
        }
        let output: Buffer;
        if (entryMethod === 0) {
          if (body.length > maxOutputLength) {
            throw new Error(`zip 条目过大或总大小超出安全上限：${name}`);
          }
          output = body;
        } else if (entryMethod === 8) {
          try {
            output = inflateRawSync(body, { maxOutputLength });
          } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code === "ERR_BUFFER_TOO_LARGE") {
              throw new Error(`zip 条目解压大小超出安全上限：${name}`);
            }
            throw error;
          }
        } else {
          throw new Error(`zip 条目使用了不支持的压缩方式（${entryMethod}）：${name}`);
        }
        totalInflatedBytes += output.length;
        return output;
      },
    });
  }
  return entries;
}

function readExact(fd: number, offset: number, length: number): Buffer {
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buffer, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buffer : buffer.subarray(0, total);
}

/** Open an on-disk zip (including ZIP64) and read only the central directory
 *  initially; individual entry payloads are read on demand via pread. */
export function openZipFile(filePath: string): OpenedZip {
  const fd = openSync(filePath, "r");
  let closed = false;
  try {
    const size = fstatSync(fd).size;
    const entries = parseFromSource({
      size,
      readAt(offset, length) {
        if (closed) throw new Error("zip 文件句柄已关闭。");
        return readExact(fd, offset, length);
      },
    });
    return {
      entries,
      close() {
        if (closed) return;
        closed = true;
        try { closeSync(fd); } catch { /* ignore */ }
      },
    };
  } catch (error) {
    closed = true;
    try { closeSync(fd); } catch { /* ignore */ }
    throw error;
  }
}

/** In-memory zip reader kept for Buffer callers and unit tests. */
export function readZip(file: Buffer): ZipEntryRead[] {
  return parseFromSource({
    size: file.length,
    readAt(offset, length) {
      return Buffer.from(file.subarray(offset, offset + length));
    },
  });
}
