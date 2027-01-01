import { AlertTriangle, CheckCircle2, FolderOpen, FolderSync } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUi } from "../../workspace/ui-context";
import { useLayer } from "../../hooks/layer-stack";
import { api, errorMessage } from "../account/api";
import {
  formatBytes,
  type DesktopStorageInspectResult,
  type DesktopStoragePickResult,
  type DesktopStorageStatus,
} from "./types";

const MIGRATE_POLL_MS = 800;
const MIGRATE_TIMEOUT_MS = 10 * 60 * 1000;

const PHASE_LABEL: Record<string, string> = {
  stopping: "正在安全暂停本地服务…",
  copying: "正在复制数据库与附件到新目录…",
  verifying: "正在校验新目录数据完整性…",
  restarting: "正在使用新目录重启本地服务…",
  cleaning: "正在清理原目录释放磁盘空间…",
};

async function readVersionStartedAt(): Promise<string> {
  try {
    const res = await fetch("/api/version", { credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return "";
    const data = (await res.json()) as { startedAt?: unknown };
    return typeof data.startedAt === "string" ? data.startedAt : "";
  } catch {
    return "";
  }
}

export function useDesktopStorage() {
  const [status, setStatus] = useState<DesktopStorageStatus | null>(null);
  const load = useCallback(async () => {
    try {
      const next = await api<DesktopStorageStatus>("/api/admin/desktop-storage/status");
      setStatus(next);
      return next;
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { status, setStatus, reload: load };
}

export function DesktopStorageRow({
  variant,
  onChanged,
}: {
  variant: "panel" | "field";
  onChanged?: () => void;
}) {
  const { toast } = useUi();
  const { status, setStatus, reload } = useDesktopStorage();
  const [modalOpen, setModalOpen] = useState(false);
  const [opening, setOpening] = useState(false);

  const openDir = useCallback(async () => {
    setOpening(true);
    try {
      await api("/api/admin/desktop-storage/open", { method: "POST" });
    } catch (reason) {
      toast(errorMessage(reason), "error");
    } finally {
      setOpening(false);
    }
  }, [toast]);

  if (!status?.managed) return null;

  const actions = (
    <span className="ac-storage__actions">
      {status.supported ? (
        <>
          <button
            type="button"
            className="btn btn--outline ac-btn-xs"
            disabled={opening || status.state === "migrating"}
            onClick={() => void openDir()}
          >
            <FolderOpen size={13} /> 打开目录
          </button>
          <button
            type="button"
            className="btn btn--outline ac-btn-xs"
            disabled={status.state === "migrating"}
            onClick={() => setModalOpen(true)}
          >
            <FolderSync size={13} /> 更改存储位置
          </button>
        </>
      ) : (
        <span className="ac-muted">升级桌面端安装包后可在此更改存储位置</span>
      )}
    </span>
  );

  const modal = modalOpen ? (
    <DesktopStorageModal
      status={status}
      onClose={() => setModalOpen(false)}
      onMigrated={(next) => {
        setStatus(next);
        setModalOpen(false);
        onChanged?.();
        void reload();
      }}
    />
  ) : null;

  if (variant === "field") {
    return (
      <>
        <div className="ac-field ac-storage-field">
          <dt>数据目录</dt>
          <dd className="ac-storage-field__body">
            <span className="ac-storage__path-wrap">
              <code className="ac-storage__path" title={status.currentDir}>{status.currentDir}</code>
              {status.isCustom ? <span className="ac-pill ac-pill--neutral">已自定义</span> : null}
            </span>
            {actions}
            {status.warning ? (
              <p className="ac-storage__warn">
                <AlertTriangle size={13} /> {status.warning}
              </p>
            ) : null}
          </dd>
        </div>
        {modal}
      </>
    );
  }

  return (
    <>
      <div className="ac-storage-bar" data-testid="desktop-storage-bar">
        <div className="ac-storage-bar__info">
          <span className="ac-storage-bar__label">数据目录</span>
          <code className="ac-storage__path" title={status.currentDir} data-testid="desktop-storage-path">
            {status.currentDir}
          </code>
          {status.isCustom ? <span className="ac-pill ac-pill--neutral">已自定义</span> : null}
        </div>
        {actions}
      </div>
      {status.warning ? (
        <p className="ac-storage__warn ac-storage__warn--bar">
          <AlertTriangle size={13} /> {status.warning}
        </p>
      ) : null}
      {modal}
    </>
  );
}

function DesktopStorageModal({
  status,
  onClose,
  onMigrated,
}: {
  status: DesktopStorageStatus;
  onClose(): void;
  onMigrated(next: DesktopStorageStatus): void;
}) {
  const { toast } = useUi();
  const [targetDir, setTargetDir] = useState("");
  const [pickHint, setPickHint] = useState("");
  const [picking, setPicking] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [inspect, setInspect] = useState<DesktopStorageInspectResult | null>(null);
  const [inspectErr, setInspectErr] = useState("");
  const [migrating, setMigrating] = useState(false);
  const [phaseText, setPhaseText] = useState("");
  const [migrateErr, setMigrateErr] = useState("");
  const aliveRef = useRef(true);
  const inspectSeqRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  useLayer(true, () => {
    if (!migrating) onClose();
  }, { phase: "capture" });

  useEffect(() => {
    const trimmed = targetDir.trim();
    if (!trimmed) {
      setInspect(null);
      setInspectErr("");
      setInspecting(false);
      return;
    }
    const seq = ++inspectSeqRef.current;
    setInspecting(true);
    setInspectErr("");
    const timer = setTimeout(() => {
      void api<DesktopStorageInspectResult>("/api/admin/desktop-storage/inspect", {
        method: "POST",
        body: JSON.stringify({ targetDir: trimmed }),
      }).then((res) => {
        if (!aliveRef.current || inspectSeqRef.current !== seq) return;
        setInspect(res);
        setInspectErr("");
      }).catch((reason) => {
        if (!aliveRef.current || inspectSeqRef.current !== seq) return;
        setInspect(null);
        setInspectErr(errorMessage(reason));
      }).finally(() => {
        if (!aliveRef.current || inspectSeqRef.current !== seq) return;
        setInspecting(false);
      });
    }, 240);
    return () => clearTimeout(timer);
  }, [targetDir]);

  const handlePick = async () => {
    setPicking(true);
    setPickHint("");
    setMigrateErr("");
    try {
      const picked = await api<DesktopStoragePickResult>("/api/admin/desktop-storage/pick", {
        method: "POST",
      });
      if (!aliveRef.current) return;
      if (picked.error) {
        toast(picked.error, "error");
        return;
      }
      if (picked.cancelled || !picked.path) return;
      if (picked.nonEmpty && picked.suggestedDir) {
        setTargetDir(picked.suggestedDir);
        setPickHint(`所选文件夹非空，已自动指定新建子目录（可自行修改）。`);
      } else {
        setTargetDir(picked.path);
      }
    } catch (reason) {
      if (aliveRef.current) toast(errorMessage(reason), "error");
    } finally {
      if (aliveRef.current) setPicking(false);
    }
  };

  const handleMigrate = async () => {
    const target = inspect?.resolvedDir || targetDir.trim();
    if (!target || !inspect?.valid || migrating) return;
    setMigrating(true);
    setMigrateErr("");
    setPhaseText(PHASE_LABEL.stopping);

    const prevDir = status.currentDir;
    const prevStartedAt = await readVersionStartedAt();

    try {
      await api<DesktopStorageStatus>("/api/admin/desktop-storage/migrate", {
        method: "POST",
        body: JSON.stringify({ targetDir: target }),
      });
    } catch (reason) {
      if (!aliveRef.current) return;
      setMigrating(false);
      setPhaseText("");
      setMigrateErr(errorMessage(reason));
      return;
    }

    const deadline = Date.now() + MIGRATE_TIMEOUT_MS;
    let sawRestartGap = false;
    while (aliveRef.current && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, MIGRATE_POLL_MS));
      if (!aliveRef.current) return;
      try {
        const res = await fetch("/api/admin/desktop-storage/status", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) {
          sawRestartGap = true;
          setPhaseText(PHASE_LABEL.copying);
          continue;
        }
        const next = (await res.json()) as DesktopStorageStatus;
        if (next.state === "migrating") {
          setPhaseText((next.phase && PHASE_LABEL[next.phase]) || PHASE_LABEL.copying);
          continue;
        }
        if (next.state === "error") {
          setMigrating(false);
          setPhaseText("");
          setMigrateErr(next.error || "迁移失败，已自动回滚到原目录。");
          return;
        }
        const nowStartedAt = await readVersionStartedAt();
        const switched = next.currentDir !== prevDir
          || (prevStartedAt !== "" && nowStartedAt !== "" && nowStartedAt !== prevStartedAt)
          || sawRestartGap;
        if (switched) {
          if (next.warning) {
            toast(next.warning, "error");
          } else {
            toast(`数据目录已迁移至 ${next.currentDir}，原目录已自动清理。`);
          }
          onMigrated(next);
          return;
        }
      } catch {
        sawRestartGap = true;
        setPhaseText(PHASE_LABEL.copying);
      }
    }

    if (aliveRef.current) {
      setMigrating(false);
      setPhaseText("");
      setMigrateErr("等待服务恢复超时，请稍后刷新页面或查看托盘日志。");
    }
  };

  return (
    <div
      className="ac-confirm-scrim"
      role="presentation"
      onClick={() => { if (!migrating) onClose(); }}
    >
      <div
        className="ac-confirm ac-storage-modal"
        role="dialog"
        aria-modal="true"
        aria-label="更改数据存储位置"
        data-testid="desktop-storage-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <h2>更改数据存储位置</h2>
        <p className="ac-storage-modal__sub">
          将本地数据库与全部附件迁移到新的文件夹，缓解当前磁盘空间压力。
        </p>

        <div className="ac-storage-modal__meta">
          <div className="ac-storage-modal__row">
            <span className="ac-muted">当前目录</span>
            <code className="ac-storage__path">{status.currentDir}</code>
          </div>
          <div className="ac-storage-modal__row">
            <span className="ac-muted">当前数据占用</span>
            <strong className="ac-num">
              {formatBytes(status.dataBytes)}
              {status.freeBytes >= 0 ? ` · 所在卷剩余 ${formatBytes(status.freeBytes)}` : ""}
            </strong>
          </div>
        </div>

        <div className="ac-storage-modal__field">
          <label htmlFor="desktop-storage-target">新的数据目录</label>
          <div className="ac-storage-modal__input-row">
            <input
              id="desktop-storage-target"
              type="text"
              value={targetDir}
              disabled={migrating || picking}
              placeholder="例如 D:\HeiNoteData 或 /Volumes/Data/HeiNoteData"
              onChange={(e) => {
                setTargetDir(e.target.value);
                setPickHint("");
                setMigrateErr("");
              }}
            />
            <button
              type="button"
              className="btn btn--outline"
              disabled={migrating || picking}
              onClick={() => void handlePick()}
            >
              <FolderOpen size={14} /> {picking ? "选择中…" : "选择文件夹"}
            </button>
          </div>
          {pickHint ? <p className="ac-storage-modal__hint">{pickHint}</p> : null}
        </div>

        {inspecting ? (
          <p className="ac-storage-modal__check ac-muted">正在检查目标目录与磁盘空间…</p>
        ) : inspectErr ? (
          <p className="ac-storage-modal__check ac-storage-modal__check--err">
            <AlertTriangle size={14} /> {inspectErr}
          </p>
        ) : inspect ? (
          inspect.valid ? (
            <p className="ac-storage-modal__check ac-storage-modal__check--ok">
              <CheckCircle2 size={14} />
              <span>
                目标目录可用
                {inspect.freeBytes >= 0 ? ` · 目标卷剩余 ${formatBytes(inspect.freeBytes)}` : ""}
              </span>
            </p>
          ) : (
            <div className="ac-storage-modal__check ac-storage-modal__check--err">
              <AlertTriangle size={14} />
              <span>{inspect.reason}</span>
              {inspect.suggestedDir ? (
                <button
                  type="button"
                  className="btn btn--outline ac-btn-xs"
                  disabled={migrating}
                  onClick={() => {
                    setTargetDir(inspect.suggestedDir!);
                    setPickHint("");
                  }}
                >
                  改用推荐子目录
                </button>
              ) : null}
            </div>
          )
        ) : null}

        {migrateErr ? (
          <p className="ac-storage-modal__check ac-storage-modal__check--err" role="alert">
            <AlertTriangle size={14} /> {migrateErr}
          </p>
        ) : null}

        {migrating ? (
          <div className="ac-storage-modal__progress" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{phaseText || PHASE_LABEL.copying}</span>
          </div>
        ) : (
          <p className="ac-storage-modal__note">
            迁移期间服务会暂停几秒，完成后自动恢复；新目录确认可用后将自动清理原目录以释放空间，若发生异常会自动回滚，不会丢失数据。
          </p>
        )}

        <div className="ac-confirm__actions">
          <button type="button" className="btn" disabled={migrating} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={migrating || inspecting || !inspect?.valid}
            onClick={() => void handleMigrate()}
          >
            {migrating ? "迁移中…" : "开始迁移"}
          </button>
        </div>
      </div>
    </div>
  );
}
