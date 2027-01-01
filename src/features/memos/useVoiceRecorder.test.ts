import { describe, expect, it } from "vitest";
import {
  describeRecorderError,
  pickRecorderMimeType,
  voiceRecorderSupportError,
  voiceRecordingFileName,
} from "./useVoiceRecorder";

describe("useVoiceRecorder helpers", () => {
  it("prefers cross-browser MP4/AAC when supported, falling back to WebM then Ogg", () => {
    expect(pickRecorderMimeType((mime) => mime === "audio/mp4;codecs=mp4a.40.2" || mime === "audio/webm;codecs=opus")).toEqual({
      mimeType: "audio/mp4;codecs=mp4a.40.2",
      uploadType: "audio/mp4",
      ext: ".m4a",
    });

    expect(pickRecorderMimeType((mime) => mime === "audio/webm;codecs=opus")).toEqual({
      mimeType: "audio/webm;codecs=opus",
      uploadType: "audio/webm",
      ext: ".webm",
    });

    expect(pickRecorderMimeType((mime) => mime === "audio/ogg;codecs=opus")).toEqual({
      mimeType: "audio/ogg;codecs=opus",
      uploadType: "audio/ogg",
      ext: ".ogg",
    });

    expect(pickRecorderMimeType(() => false)).toEqual({
      mimeType: "",
      uploadType: "audio/webm",
      ext: ".webm",
    });
  });

  it("formats timestamped recording filenames cleanly", () => {
    const fixed = new Date(2026, 11, 7, 9, 5, 3);
    expect(voiceRecordingFileName(".m4a", fixed)).toBe("录音-20261207-090503.m4a");
    expect(voiceRecordingFileName("webm", fixed)).toBe("录音-20261207-090503.webm");
  });

  it("detects insecure HTTP contexts and missing MediaRecorder APIs", () => {
    const insecureMsg = voiceRecorderSupportError({ isSecureContext: false, hasGetUserMedia: true, hasMediaRecorder: true });
    expect(insecureMsg).toContain("HTTPS");
    expect(insecureMsg).toContain("http://127.0.0.1 / localhost");
    expect(voiceRecorderSupportError({ isSecureContext: true, hasGetUserMedia: false, hasMediaRecorder: true }))
      .toContain("暂不支持");
    expect(voiceRecorderSupportError({ isSecureContext: true, hasGetUserMedia: true, hasMediaRecorder: false }))
      .toContain("暂不支持");
    expect(voiceRecorderSupportError({ isSecureContext: true, hasGetUserMedia: true, hasMediaRecorder: true }))
      .toBeNull();
  });

  it("translates common microphone permission and hardware errors", () => {
    expect(describeRecorderError({ name: "NotAllowedError" })).toContain("麦克风权限");
    expect(describeRecorderError({ name: "NotFoundError" })).toContain("未检测到");
    expect(describeRecorderError({ name: "NotReadableError" })).toContain("占用");
    expect(describeRecorderError(new Error("自定义错误"))).toBe("自定义错误");
  });
});
