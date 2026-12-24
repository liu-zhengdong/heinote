import {
  Copy,
  FileCode2,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  RefreshCw,
  X,
} from "lucide-react";
import { useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../../components/Menu";
import { Popover } from "../../../components/Popover";
import { Tooltip } from "../../../components/Tooltip";
import { copyText } from "../../../core/clipboard";
import { isApplePlatform } from "../../../core/keyboard";
import { UnsavedLocalCloseModal } from "./LocalFileCloseConfirm";
import {
  closeLocalFile,
  importLocalFileToPersonal,
  pickAndOpenLocalFiles,
  revealLocalFile,
  saveLocalFile,
  selectAndLoadLocalFile,
  useLocalFilesState,
} from "./local-files-store";
import "./local-files.css";

interface PointAnchor {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function pointAnchor(x: number, y: number): PointAnchor {
  return { top: y, left: x, right: x, bottom: y, width: 0, height: 0 };
}

function compactParentDir(dir: string): string {
  const normalized = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return dir;
  return `…/${parts.slice(-2).join("/")}`;
}

export function LocalFilesSidebarPane({
  onAfterNavigate,
  onOpenImportedPage,
  toast,
}: {
  onAfterNavigate(): void;
  onOpenImportedPage(pageId: string): Promise<void>;
  toast(message: string, tone?: "info" | "success" | "error"): void;
}) {
  const { files, selectedId, docs } = useLocalFilesState();
  const [menu, setMenu] = useState<{ id: string; anchor: PointAnchor } | null>(null);
  const [pendingCloseId, setPendingCloseId] = useState<string | null>(null);
  const [savingBeforeClose, setSavingBeforeClose] = useState(false);

  const revealLabel = isApplePlatform() ? "在访达中显示" : "在资源管理器中显示";
  const menuFile = menu ? files.find((item) => item.id === menu.id) ?? null : null;
  const pendingCloseFile = pendingCloseId ? files.find((item) => item.id === pendingCloseId) ?? null : null;

  const requestClose = (id: string) => {
    const doc = docs[id];
    if (doc?.dirty) {
      setPendingCloseId(id);
      return;
    }
    void closeLocalFile(id).catch((err: unknown) => {
      toast(err instanceof Error ? err.message : "关闭失败。", "error");
    });
  };

  const handleOpenPicker = async () => {
    try {
      const result = await pickAndOpenLocalFiles();
      if (result.error) {
        toast(result.error, "error");
        return;
      }
      if (result.openedId) {
        onAfterNavigate();
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "无法打开文件选择器。", "error");
    }
  };

  const handleImportToPersonal = async (id: string) => {
    try {
      const created = await importLocalFileToPersonal(id);
      await onOpenImportedPage(created.pageId);
      toast(`已存入个人空间：《${created.title}》`, "success");
      onAfterNavigate();
    } catch (err) {
      toast(err instanceof Error ? err.message : "存入个人空间失败。", "error");
    }
  };

  const handleCloseOthers = async (keepId: string) => {
    const targets = files.filter((item) => item.id !== keepId);
    let skippedDirty = 0;
    for (const item of targets) {
      if (docs[item.id]?.dirty) {
        skippedDirty += 1;
        continue;
      }
      await closeLocalFile(item.id);
    }
    if (skippedDirty > 0) {
      toast(`已跳过 ${skippedDirty} 个未保存的本地文档`, "info");
    }
  };

  return (
    <div className="local-sidebar" role="region" aria-label="本地文件">
      <button
        type="button"
        className="local-sidebar__open-btn"
        onClick={() => void handleOpenPicker()}
      >
        <FolderPlus size={14} aria-hidden="true" />
        <span>打开本地 .md…</span>
      </button>

      {files.length ? (
        <div className="local-sidebar__list" role="list">
          {files.map((file) => {
            const doc = docs[file.id];
            const dirty = Boolean(doc?.dirty);
            const missing = !(doc?.summary.exists ?? file.exists);
            const selected = selectedId === file.id;
            return (
              <div
                key={file.id}
                role="listitem"
                data-local-file-id={file.id}
                className={`local-sidebar__row ${selected ? "is-selected" : ""} ${missing ? "is-missing" : ""}`}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ id: file.id, anchor: pointAnchor(event.clientX, event.clientY) });
                }}
              >
                <button
                  type="button"
                  className="local-sidebar__main"
                  title={file.path}
                  aria-current={selected ? "page" : undefined}
                  onClick={() => {
                    void selectAndLoadLocalFile(file.id);
                    onAfterNavigate();
                  }}
                >
                  <span className="local-sidebar__icon" aria-hidden="true">
                    <FileCode2 size={14} />
                  </span>
                  <span className="local-sidebar__text">
                    <span className="local-sidebar__name-line">
                      <span className="local-sidebar__name">{file.name}</span>
                      {dirty ? <span className="local-sidebar__dirty" title="有未保存修改" /> : null}
                      {missing ? <span className="local-sidebar__missing-tag">已缺失</span> : null}
                    </span>
                    <span className="local-sidebar__dir">{compactParentDir(file.dir)}</span>
                  </span>
                </button>
                <Tooltip label="关闭文档（不删除原文件）">
                  <button
                    type="button"
                    className="local-sidebar__close"
                    aria-label={`关闭 ${file.name}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      requestClose(file.id);
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </Tooltip>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="local-sidebar__empty">
          双击电脑上的 <code>.md</code> 文件或点击上方按钮打开。此分类独立于个人空间，编辑后按保存可写回原文件，关闭不会删除原文件。
        </div>
      )}

      <Popover
        open={Boolean(menu && menuFile)}
        anchor={menu?.anchor ?? null}
        placement="bottom-start"
        label="本地文件操作"
        onDismiss={() => setMenu(null)}
      >
        {menuFile ? (
          <MenuList label="本地文件操作" autoFocus>
            <MenuItem
              icon={<X size={15} />}
              label="关闭文档"
              description="仅移出列表，不删原文件"
              onSelect={() => {
                const targetId = menuFile.id;
                setMenu(null);
                requestClose(targetId);
              }}
            />
            {files.length > 1 ? (
              <MenuItem
                icon={<X size={15} />}
                label="关闭其他文档"
                onSelect={() => {
                  const keepId = menuFile.id;
                  setMenu(null);
                  void handleCloseOthers(keepId);
                }}
              />
            ) : null}
            <MenuDivider />
            <MenuItem
              icon={<Copy size={15} />}
              label="复制绝对路径"
              onSelect={() => {
                const targetPath = menuFile.path;
                setMenu(null);
                void copyText(targetPath).then(() => toast("已复制文件路径", "success"));
              }}
            />
            <MenuItem
              icon={<FolderSearch size={15} />}
              label={revealLabel}
              onSelect={() => {
                const targetId = menuFile.id;
                setMenu(null);
                void revealLocalFile(targetId).catch((err: unknown) => {
                  toast(err instanceof Error ? err.message : "定位文件失败。", "error");
                });
              }}
            />
            <MenuItem
              icon={<RefreshCw size={15} />}
              label="重新从磁盘加载"
              onSelect={() => {
                const targetId = menuFile.id;
                setMenu(null);
                void selectAndLoadLocalFile(targetId, { forceReload: true }).then(() => {
                  toast("已从磁盘重新加载", "success");
                });
              }}
            />
            <MenuDivider />
            <MenuItem
              icon={<FolderOpen size={15} />}
              label="存入个人空间"
              description="导入为正式笔记"
              onSelect={() => {
                const targetId = menuFile.id;
                setMenu(null);
                void handleImportToPersonal(targetId);
              }}
            />
          </MenuList>
        ) : null}
      </Popover>

      <UnsavedLocalCloseModal
        open={Boolean(pendingCloseFile)}
        fileName={pendingCloseFile?.name ?? ""}
        saving={savingBeforeClose}
        onCancel={() => setPendingCloseId(null)}
        onDiscardAndClose={() => {
          const targetId = pendingCloseId;
          setPendingCloseId(null);
          if (targetId) void closeLocalFile(targetId);
        }}
        onSaveAndClose={() => {
          const targetId = pendingCloseId;
          if (!targetId) return;
          setSavingBeforeClose(true);
          void saveLocalFile(targetId).then(async (res) => {
            setSavingBeforeClose(false);
            if (!res.ok) {
              toast(res.error, "error");
              setPendingCloseId(null);
              return;
            }
            setPendingCloseId(null);
            await closeLocalFile(targetId);
            toast("已保存并关闭", "success");
          });
        }}
      />
    </div>
  );
}
