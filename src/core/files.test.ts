import { describe, expect, it } from "vitest";
import {
  downloadFileName,
  fileCategory,
  filePreviewKind,
  formatAudioDuration,
  MAX_TEXT_PREVIEW_BYTES,
  normalizeAudioDuration,
  normalizeMediaType,
  normalizeStoredFile,
  validStoredFilePath,
} from "./files";

describe("validStoredFilePath", () => {
  it("accepts ASCII, Chinese and emoji under files/", () => {
    for (const path of ["files/agent/ab1/file.png", "files/附件/内网部署 ✅.png", "files/a.b/c.d/e.png"]) {
      expect(validStoredFilePath(path), path).toBe(true);
    }
  });

  it("refuses traversal, escapes of it, and Windows-unstable names", () => {
    for (const path of [
      "../x.png", "files/../x.png", "files/a/../../x.png",
      "files/a/%2e%2e/out.png",
      "files//x.png", "files/a\\b.png", "files/a:b.png", "files/a*?.png", 'files/a"b.png', "files/a<b>.png",
      "files/one.txt\n", "files/a/b.txt ",
      "files/con.png", "files/nul", "files/COM1.txt", "files/conin$", "files/conout$.tmp",
      "files/.", "files/a/./b.png", "files/a/../b.png",
    ]) expect(validStoredFilePath(path), path).toBe(false);
  });

  it("bounds the whole path and each segment", () => {
    expect(validStoredFilePath(`files/${"a".repeat(101)}`)).toBe(false);
    expect(validStoredFilePath(`files/${"a".repeat(100)}`)).toBe(true);
    expect(validStoredFilePath(`files/${"a".repeat(320)}`)).toBe(false);
  });
});

describe("normalizeStoredFile", () => {
  it("keeps a stored file whose path carries the file's own language", () => {
    const file = normalizeStoredFile({
      path: "files/附件/内网部署 ✅.png", owner: "u1", space: "s1",
      name: "内网部署 ✅.png", size: 68, type: "image/png",
    });
    expect(file?.path).toBe("files/附件/内网部署 ✅.png");
    expect(file?.name).toBe("内网部署 ✅.png");
  });

  it("drops a reference whose path was never storable", () => {
    expect(normalizeStoredFile({ path: "files/../escape.png", owner: "u1", name: "x", size: 1, type: "image/png" })).toBeUndefined();
    expect(normalizeStoredFile({ path: "files/a%2f..%2fb.png", owner: "u1", name: "x", size: 1, type: "image/png" })).toBeUndefined();
  });
});

describe("downloadFileName", () => {
  it("appends extension from MIME type when display name has no extension", () => {
    expect(downloadFileName({ name: "架构图", path: "files/agent/a1/arch.png", type: "image/png" })).toBe("架构图.png");
    expect(downloadFileName({ name: "图", path: "files/agent/a1/photo.webp", type: "image/webp" })).toBe("图.webp");
    expect(downloadFileName({ name: "v1.2", path: "files/p1/f1/pic", type: "image/jpeg" })).toBe("v1.2.jpg");
    expect(downloadFileName({ name: "2026.12.07 截图", path: "files/p1/f1/pic", type: "image/png; charset=binary" })).toBe("2026.12.07 截图.png");
    expect(downloadFileName({ name: "", path: "", type: "image/png" })).toBe("image.png");
    expect(downloadFileName({ name: "", path: "files/p1/f1/file", type: "image/gif" })).toBe("file.gif");
  });

  it("keeps existing extensions without doubling them", () => {
    expect(downloadFileName({ name: "photo.PNG", path: "files/p1/f1/photo.png", type: "image/png" })).toBe("photo.PNG");
    expect(downloadFileName({ name: "report.tar.gz", path: "files/p1/f1/report.tar.gz", type: "application/gzip" })).toBe("report.tar.gz");
    expect(downloadFileName({ name: "backup.7z", path: "files/p1/f1/backup.7z", type: "application/octet-stream" })).toBe("backup.7z");
  });

  it("falls back to path extension when MIME is generic and strips internal .page preview suffix", () => {
    expect(downloadFileName({ name: "流程图", path: "files/agent/a1/flow.svg", type: "application/octet-stream" })).toBe("流程图.svg");
    expect(downloadFileName({ path: "files/p1/f1/shot.png.page", type: "image/webp" })).toBe("shot.png");
    expect(downloadFileName({ path: "files/p1/f1/raw.page", type: "image/webp" })).toBe("raw.webp");
    expect(downloadFileName({ name: "", path: "", type: "application/octet-stream" })).toBe("file");
  });
});

describe("fileCategory and filePreviewKind", () => {
  it("classifies common file types and gates read-only previews cleanly", () => {
    expect(fileCategory({ name: "spec.pdf", type: "application/pdf" })).toBe("pdf");
    expect(filePreviewKind({ name: "spec.pdf", type: "application/pdf", size: 50_000_000 })).toBe("pdf");

    expect(fileCategory({ name: "demo.mp4", type: "video/mp4" })).toBe("video");
    expect(filePreviewKind({ name: "demo.mp4", type: "video/mp4", size: 200_000_000 })).toBe("video");

    expect(fileCategory({ name: "voice.mp3", type: "audio/mpeg" })).toBe("audio");
    expect(filePreviewKind({ name: "voice.mp3", type: "audio/mpeg", size: 10_000_000 })).toBe("audio");

    expect(fileCategory({ name: "schema.ts", type: "application/octet-stream" })).toBe("code");
    expect(filePreviewKind({ name: "schema.ts", type: "application/octet-stream", size: 4096 })).toBe("text");
    expect(filePreviewKind({ name: "huge.log", type: "text/plain", size: MAX_TEXT_PREVIEW_BYTES + 1 })).toBeNull();

    expect(fileCategory({ name: "budget.xlsx", type: "application/octet-stream" })).toBe("spreadsheet");
    expect(filePreviewKind({ name: "budget.xlsx", type: "application/octet-stream", size: 1024 })).toBeNull();

    expect(fileCategory({ name: "bundle.zip", type: "application/zip" })).toBe("archive");
    expect(filePreviewKind({ name: "bundle.zip", type: "application/zip", size: 1024 })).toBeNull();
  });
});

describe("audio metadata & MIME normalization", () => {
  it("strips codec parameters from recorded MIME types and rejects invalid shapes", () => {
    expect(normalizeMediaType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeMediaType("AUDIO/MP4; codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(normalizeMediaType("")).toBe("application/octet-stream");
    expect(normalizeMediaType("not-a-mime")).toBe("application/octet-stream");
    expect(normalizeMediaType(null)).toBe("application/octet-stream");
  });

  it("normalizes and formats audio durations across boundary values", () => {
    expect(normalizeAudioDuration(12.345)).toBe(12.35);
    expect(normalizeAudioDuration(0.1)).toBe(0.1);
    expect(normalizeAudioDuration(0)).toBeUndefined();
    expect(normalizeAudioDuration(-3)).toBeUndefined();
    expect(normalizeAudioDuration(Number.NaN)).toBeUndefined();
    expect(normalizeAudioDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(normalizeAudioDuration(86_401)).toBeUndefined();

    expect(formatAudioDuration(0)).toBe("0:00");
    expect(formatAudioDuration(8.9)).toBe("0:08");
    expect(formatAudioDuration(75)).toBe("1:15");
    expect(formatAudioDuration(3665)).toBe("1:01:05");
    expect(formatAudioDuration(undefined)).toBe("--:--");
  });

  it("preserves duration in normalizeStoredFile and resolves audio extensions", () => {
    const file = normalizeStoredFile({
      path: "files/agent/v1/rec.m4a",
      owner: "u1",
      name: "录音-20261207",
      size: 2048,
      type: "audio/mp4;codecs=mp4a.40.2",
      duration: 18.456,
    });
    expect(file).toEqual({
      path: "files/agent/v1/rec.m4a",
      owner: "u1",
      name: "录音-20261207",
      size: 2048,
      type: "audio/mp4",
      duration: 18.46,
    });
    expect(downloadFileName({ name: "语音备忘", type: "audio/webm;codecs=opus" })).toBe("语音备忘.webm");
    expect(downloadFileName({ name: "语音备忘", type: "audio/mp4" })).toBe("语音备忘.m4a");
    expect(fileCategory({ name: "clip.webm", type: "audio/webm" })).toBe("audio");
  });
});
