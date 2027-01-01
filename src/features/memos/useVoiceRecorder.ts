import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeAudioDuration, normalizeMediaType } from "../../core/files";

export const MAX_VOICE_RECORDING_SECONDS = 3600;
const WAVE_BAR_COUNT = 24;
const IDLE_LEVELS = Array.from({ length: WAVE_BAR_COUNT }, () => 0.14);

export interface RecorderFormat {
  /** Exact MIME passed into `new MediaRecorder(stream, { mimeType })` (empty = browser default). */
  mimeType: string;
  /** Parameter-free MIME type stored in `FileStore` and `StoredFile.type`. */
  uploadType: string;
  /** Filename extension including leading dot. */
  ext: string;
}

const FORMAT_CANDIDATES: ReadonlyArray<RecorderFormat> = [
  // Prefer MP4/AAC so recordings made on Chrome/Edge play natively on Safari/iOS as well.
  { mimeType: "audio/mp4;codecs=mp4a.40.2", uploadType: "audio/mp4", ext: ".m4a" },
  { mimeType: "audio/mp4", uploadType: "audio/mp4", ext: ".m4a" },
  { mimeType: "audio/webm;codecs=opus", uploadType: "audio/webm", ext: ".webm" },
  { mimeType: "audio/webm", uploadType: "audio/webm", ext: ".webm" },
  { mimeType: "audio/ogg;codecs=opus", uploadType: "audio/ogg", ext: ".ogg" },
  { mimeType: "audio/ogg", uploadType: "audio/ogg", ext: ".ogg" },
];

/** Picks the most cross-browser-compatible audio recording format supported by MediaRecorder. */
export function pickRecorderMimeType(
  isTypeSupported?: (mime: string) => boolean,
): RecorderFormat {
  const check = isTypeSupported ?? (
    typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (mime: string) => MediaRecorder.isTypeSupported(mime)
      : undefined
  );
  if (check) {
    for (const candidate of FORMAT_CANDIDATES) {
      try {
        if (check(candidate.mimeType)) return candidate;
      } catch {
        // Ignore broken implementations.
      }
    }
  }
  return { mimeType: "", uploadType: "audio/webm", ext: ".webm" };
}

/** Generates a human-readable timestamped filename for a voice memo. */
export function voiceRecordingFileName(ext: string, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const cleanExt = ext.startsWith(".") ? ext : `.${ext || "webm"}`;
  return `录音-${stamp}${cleanExt}`;
}

export interface RecorderEnvCheck {
  isSecureContext?: boolean;
  hasGetUserMedia?: boolean;
  hasMediaRecorder?: boolean;
}

/** Returns a user-facing reason why in-browser recording is unavailable, or null when ready. */
export function voiceRecorderSupportError(env?: RecorderEnvCheck): string | null {
  const secure = env?.isSecureContext ?? (typeof window === "undefined" ? true : window.isSecureContext);
  if (!secure) {
    return "当前为非安全连接（HTTP），浏览器限制调用麦克风；请改用 HTTPS 或 http://127.0.0.1 / localhost 访问，或直接上传本地音频。";
  }
  const hasGUM = env?.hasGetUserMedia ?? Boolean(typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia);
  const hasMR = env?.hasMediaRecorder ?? (typeof MediaRecorder !== "undefined");
  if (!hasGUM || !hasMR) {
    return "当前浏览器暂不支持麦克风录音，可直接上传本地音频文件。";
  }
  return null;
}

/** Maps MediaDevices / MediaRecorder errors to clear Chinese messages. */
export function describeRecorderError(error: unknown): string {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "未获得麦克风权限，请在浏览器地址栏允许访问后重试。";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "未检测到可用的麦克风设备，也可直接上传本地音频。";
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return "麦克风正被其他应用占用或启动失败，请重试。";
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return "录音启动失败，请重试。";
}

export type VoiceRecorderStatus = "idle" | "requesting" | "recording" | "paused" | "stopping" | "error";

export interface VoiceRecordingResult {
  file: File;
  duration: number;
}

export interface UseVoiceRecorderOptions {
  maxSeconds?: number;
  onAutoStop?: (result: VoiceRecordingResult) => void;
}

export function useVoiceRecorder(options: UseVoiceRecorderOptions = {}) {
  const maxSeconds = options.maxSeconds ?? MAX_VOICE_RECORDING_SECONDS;
  const onAutoStopRef = useRef(options.onAutoStop);
  onAutoStopRef.current = options.onAutoStop;

  const [status, setStatus] = useState<VoiceRecorderStatus>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [levels, setLevels] = useState<number[]>(IDLE_LEVELS);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const formatRef = useRef<RecorderFormat>({ mimeType: "", uploadType: "audio/webm", ext: ".webm" });
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const timerRef = useRef<number | null>(null);
  const waveTimerRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef(0);
  const segmentStartMsRef = useRef<number | null>(null);
  const stopResolverRef = useRef<((result: VoiceRecordingResult | null) => void) | null>(null);
  const cancellingRef = useRef(false);
  const mountedRef = useRef(true);

  const currentElapsedMs = useCallback(() => {
    const running = segmentStartMsRef.current !== null ? Math.max(0, Date.now() - segmentStartMsRef.current) : 0;
    return accumulatedMsRef.current + running;
  }, []);

  const teardownMedia = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (waveTimerRef.current !== null) {
      window.clearInterval(waveTimerRef.current);
      waveTimerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop(); } catch { /* ignore */ }
      }
    }
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    analyserRef.current = null;
    if (ctx && ctx.state !== "closed") {
      void ctx.close().catch(() => undefined);
    }
    recorderRef.current = null;
    segmentStartMsRef.current = null;
  }, []);

  const stopInternal = useCallback((): Promise<VoiceRecordingResult | null> => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") {
      teardownMedia();
      if (mountedRef.current) {
        setStatus("idle");
        setLevels(IDLE_LEVELS);
      }
      return Promise.resolve(null);
    }
    if (segmentStartMsRef.current !== null) {
      accumulatedMsRef.current += Math.max(0, Date.now() - segmentStartMsRef.current);
      segmentStartMsRef.current = null;
    }
    cancellingRef.current = false;
    setStatus("stopping");
    return new Promise<VoiceRecordingResult | null>((resolve) => {
      stopResolverRef.current = resolve;
      try {
        recorder.stop();
      } catch {
        stopResolverRef.current = null;
        teardownMedia();
        if (mountedRef.current) setStatus("idle");
        resolve(null);
      }
    });
  }, [teardownMedia]);

  const start = useCallback(async (): Promise<boolean> => {
    const unsupported = voiceRecorderSupportError();
    if (unsupported) {
      setError(unsupported);
      setStatus("error");
      return false;
    }
    teardownMedia();
    chunksRef.current = [];
    accumulatedMsRef.current = 0;
    segmentStartMsRef.current = null;
    cancellingRef.current = false;
    setElapsedSeconds(0);
    setLevels(IDLE_LEVELS);
    setError(null);
    setStatus("requesting");

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (reason) {
      if (!mountedRef.current) return false;
      setError(describeRecorderError(reason));
      setStatus("error");
      return false;
    }
    if (!mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return false;
    }

    const format = pickRecorderMimeType();
    formatRef.current = format;
    streamRef.current = stream;

    let recorder: MediaRecorder;
    try {
      recorder = format.mimeType
        ? new MediaRecorder(stream, { mimeType: format.mimeType })
        : new MediaRecorder(stream);
    } catch (reason) {
      teardownMedia();
      if (mountedRef.current) {
        setError(describeRecorderError(reason));
        setStatus("error");
      }
      return false;
    }

    recorderRef.current = recorder;

    // Optional live waveform meter; gracefully degrades if AudioContext is unavailable.
    try {
      const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        const ctx = new AudioCtor();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);
        audioCtxRef.current = ctx;
        analyserRef.current = analyser;
      }
    } catch {
      // Waveform is purely decorative; continue recording without it.
    }

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };

    recorder.onerror = () => {
      const resolver = stopResolverRef.current;
      stopResolverRef.current = null;
      teardownMedia();
      if (mountedRef.current) {
        setError("录音过程发生异常，请重试。");
        setStatus("error");
      }
      resolver?.(null);
    };

    recorder.onstop = () => {
      const cancelled = cancellingRef.current;
      const rawDurationSec = currentElapsedMs() / 1000;
      const chunks = chunksRef.current;
      chunksRef.current = [];
      const chosen = formatRef.current;
      const resolver = stopResolverRef.current;
      stopResolverRef.current = null;
      teardownMedia();

      if (mountedRef.current) {
        setLevels(IDLE_LEVELS);
        setStatus("idle");
      }

      if (cancelled || !chunks.length) {
        resolver?.(null);
        return;
      }

      const rawType = chunks[0]?.type || recorder.mimeType || chosen.uploadType;
      const uploadType = normalizeMediaType(rawType || chosen.uploadType);
      const ext = uploadType === "audio/mp4"
        ? ".m4a"
        : uploadType === "audio/ogg"
          ? ".ogg"
          : uploadType === "audio/mpeg"
            ? ".mp3"
            : uploadType === "audio/wav"
              ? ".wav"
              : chosen.ext;
      const blob = new Blob(chunks, { type: uploadType });
      const file = new File([blob], voiceRecordingFileName(ext), { type: uploadType });
      const duration = normalizeAudioDuration(Math.max(0.1, rawDurationSec)) ?? 0.1;
      const result: VoiceRecordingResult = { file, duration };
      if (resolver) resolver(result);
      else onAutoStopRef.current?.(result);
    };

    try {
      recorder.start(250);
    } catch (reason) {
      teardownMedia();
      if (mountedRef.current) {
        setError(describeRecorderError(reason));
        setStatus("error");
      }
      return false;
    }

    segmentStartMsRef.current = Date.now();
    setStatus("recording");

    timerRef.current = window.setInterval(() => {
      const sec = currentElapsedMs() / 1000;
      setElapsedSeconds(sec);
      if (sec >= maxSeconds && recorderRef.current?.state === "recording") {
        void stopInternal();
      }
    }, 200);

    const dataBuf = analyserRef.current ? new Uint8Array(analyserRef.current.frequencyBinCount) : null;
    waveTimerRef.current = window.setInterval(() => {
      if (recorderRef.current?.state !== "recording") return;
      let level = 0.22;
      if (analyserRef.current && dataBuf) {
        analyserRef.current.getByteTimeDomainData(dataBuf);
        let sum = 0;
        for (let i = 0; i < dataBuf.length; i += 1) {
          const v = (dataBuf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / dataBuf.length);
        level = Math.min(1, Math.max(0.14, rms * 3.8));
      } else {
        level = 0.2 + (Math.sin(Date.now() / 220) + 1) * 0.22;
      }
      setLevels((prev) => [...prev.slice(1), level]);
    }, 90);

    return true;
  }, [currentElapsedMs, maxSeconds, stopInternal, teardownMedia]);

  const pause = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    if (typeof recorder.pause !== "function") return;
    try {
      recorder.pause();
      if (segmentStartMsRef.current !== null) {
        accumulatedMsRef.current += Math.max(0, Date.now() - segmentStartMsRef.current);
        segmentStartMsRef.current = null;
      }
      setElapsedSeconds(accumulatedMsRef.current / 1000);
      setStatus("paused");
    } catch {
      // Some older implementations omit pause().
    }
  }, []);

  const resume = useCallback(() => {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "paused") return;
    if (typeof recorder.resume !== "function") return;
    try {
      recorder.resume();
      segmentStartMsRef.current = Date.now();
      setStatus("recording");
    } catch {
      // Ignore unsupported resume.
    }
  }, []);

  const cancel = useCallback(() => {
    cancellingRef.current = true;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        teardownMedia();
      }
    } else {
      teardownMedia();
    }
    chunksRef.current = [];
    accumulatedMsRef.current = 0;
    setElapsedSeconds(0);
    setLevels(IDLE_LEVELS);
    setError(null);
    setStatus("idle");
  }, [teardownMedia]);

  // Warn before accidentally closing tab while recording is active.
  useEffect(() => {
    if (status !== "recording" && status !== "paused") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [status]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancellingRef.current = true;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== "inactive") {
        try { recorder.stop(); } catch { /* ignore */ }
      }
      teardownMedia();
    };
  }, [teardownMedia]);

  return {
    status,
    elapsedSeconds,
    levels,
    error,
    start,
    pause,
    resume,
    stop: stopInternal,
    cancel,
  };
}
