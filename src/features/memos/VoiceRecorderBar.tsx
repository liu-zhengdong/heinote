import { Check, Mic, Pause, Play, Send, Upload, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { formatAudioDuration } from "../../core/files";
import { useVoiceRecorder, type VoiceRecordingResult } from "./useVoiceRecorder";

export interface VoiceRecorderBarProps {
  compact?: boolean;
  allowQuickSend?: boolean;
  uploading?: boolean;
  onComplete(result: VoiceRecordingResult, mode: "insert" | "send"): Promise<void> | void;
  onCancel(): void;
  onPickAudioFile?(file: File): void;
}

export function VoiceRecorderBar({
  compact = false,
  allowQuickSend = false,
  uploading = false,
  onComplete,
  onCancel,
  onPickAudioFile,
}: VoiceRecorderBarProps) {
  const autoStartRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const recorder = useVoiceRecorder({
    onAutoStop: (result) => {
      void onCompleteRef.current(result, "insert");
    },
  });

  useEffect(() => {
    if (autoStartRef.current) return;
    autoStartRef.current = true;
    void recorder.start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const finish = async (mode: "insert" | "send") => {
    const result = await recorder.stop();
    if (!result) {
      onCancel();
      return;
    }
    await onComplete(result, mode);
  };

  const handleCancel = () => {
    recorder.cancel();
    onCancel();
  };

  if (recorder.status === "error" && recorder.error) {
    return (
      <div
        className={`memo-recorder memo-recorder--error ${compact ? "memo-recorder--compact" : ""}`}
        role="alert"
        onMouseDown={(event) => event.preventDefault()}
      >
        <div className="memo-recorder__err-text">{recorder.error}</div>
        <div className="memo-recorder__actions">
          {onPickAudioFile ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                hidden
                onChange={(event) => {
                  const picked = event.target.files?.[0];
                  event.target.value = "";
                  if (picked) onPickAudioFile(picked);
                }}
              />
              <button
                type="button"
                className="btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={13} />
                <span>上传本地音频</span>
              </button>
            </>
          ) : null}
          <button type="button" className="btn" onClick={() => void recorder.start()}>
            重试
          </button>
          <button type="button" className="icon-btn icon-btn--sm" aria-label="关闭录音" onClick={handleCancel}>
            <X size={14} />
          </button>
        </div>
      </div>
    );
  }

  const isBusy = uploading || recorder.status === "stopping" || recorder.status === "requesting";
  const isPaused = recorder.status === "paused";

  return (
    <div
      className={`memo-recorder ${compact ? "memo-recorder--compact" : ""} ${isPaused ? "is-paused" : ""}`}
      role="region"
      aria-label="语音录制"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="memo-recorder__lead">
        <span className={`memo-recorder__dot ${isPaused ? "is-paused" : ""}`} aria-hidden="true" />
        <span className="memo-recorder__label">
          {uploading
            ? "正在上传录音…"
            : recorder.status === "requesting"
              ? "正在请求麦克风…"
              : isPaused
                ? "已暂停"
                : "正在录音"}
        </span>
        <span className="memo-recorder__timer">{formatAudioDuration(recorder.elapsedSeconds)}</span>
      </div>

      <div className="memo-recorder__wave" aria-hidden="true">
        {recorder.levels.map((level, index) => (
          <span
            key={index}
            className="memo-recorder__bar"
            style={{ height: `${Math.round(Math.max(18, Math.min(100, level * 100)))}%` }}
          />
        ))}
      </div>

      <div className="memo-recorder__actions">
        {recorder.status === "recording" ? (
          <button
            type="button"
            className="btn"
            disabled={isBusy}
            aria-label="暂停录音"
            onClick={recorder.pause}
          >
            <Pause size={13} />
            {!compact ? <span>暂停</span> : null}
          </button>
        ) : recorder.status === "paused" ? (
          <button
            type="button"
            className="btn"
            disabled={isBusy}
            aria-label="继续录音"
            onClick={recorder.resume}
          >
            <Play size={13} />
            {!compact ? <span>继续</span> : null}
          </button>
        ) : null}

        <button
          type="button"
          className="btn"
          disabled={uploading}
          aria-label="取消录音"
          onClick={handleCancel}
        >
          <X size={13} />
          {!compact ? <span>取消</span> : null}
        </button>

        <button
          type="button"
          className={`btn ${allowQuickSend ? "" : "btn--primary"}`}
          disabled={isBusy}
          aria-label="完成并插入录音"
          onClick={() => void finish("insert")}
        >
          <Check size={13} />
          <span>{allowQuickSend ? "插入" : "完成"}</span>
        </button>

        {allowQuickSend ? (
          <button
            type="button"
            className="btn btn--primary"
            disabled={isBusy}
            aria-label="完成并发送录音"
            onClick={() => void finish("send")}
          >
            <Send size={12} />
            <span>完成并发送</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export { Mic as VoiceMicIcon };
