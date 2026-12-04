import {
  Archive,
  ArchiveRestore,
  Copy,
  CornerDownRight,
  FolderInput,
  MoreHorizontal,
  Plus,
  Star,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Modal } from "../../components/Modal";
import { Tooltip } from "../../components/Tooltip";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import type { PartitionedBatchRoots } from "./selection";

export interface BatchCapabilities {
  selectedCount: number;
  rootCount: number;
  descendantCount: number;
  totalAffected: number;
  region: "active" | "shelved";
  movable: PartitionedBatchRoots;
  convertibleToDb: PartitionedBatchRoots;
  trashable: PartitionedBatchRoots;
  shelvable: PartitionedBatchRoots;
  duplicableCount: number;
  allFavorited: boolean;
}

function countLabel(base: string, eligible: number, total: number): string {
  if (eligible > 0 && eligible < total) return `${base} (${eligible}/${total})`;
  return base;
}

export function BatchSelectionBar({
  capabilities,
  mobile = false,
  allVisibleSelected = false,
  moveOpen = false,
  moreOpen = false,
  onToggleSelectAll,
  onOpenMove,
  onTrash,
  onUnshelve,
  onOpenMore,
  onClear,
}: {
  capabilities: BatchCapabilities;
  mobile?: boolean;
  allVisibleSelected?: boolean;
  moveOpen?: boolean;
  moreOpen?: boolean;
  onToggleSelectAll?(): void;
  onOpenMove(anchor: AnchorRect): void;
  onTrash(): void;
  onUnshelve(): void;
  onOpenMore(anchor: AnchorRect): void;
  onClear(): void;
}) {
  const { selectedCount, rootCount, descendantCount, region, movable, trashable, shelvable } = capabilities;
  const countTitle = descendantCount > 0
    ? `已选 ${selectedCount} 项（${rootCount} 个主页面，共含 ${descendantCount} 个子页面）`
    : undefined;

  return (
    <div className="sidebar__selection-bar" role="region" aria-label="批量操作">
      <span className="sidebar__selection-count" title={countTitle}>
        已选 {selectedCount} 项
      </span>
      {mobile && onToggleSelectAll ? (
        <button
          type="button"
          className="sidebar__selection-action"
          onClick={onToggleSelectAll}
        >
          <span>{allVisibleSelected ? "全不选" : "全选"}</span>
        </button>
      ) : null}
      {region === "active" ? (
        <Tooltip label={movable.eligible.length === 0 ? "所选页面不可移动" : "移动到…"}>
          <button
            type="button"
            className="sidebar__selection-action"
            aria-label="移动到…"
            aria-haspopup="dialog"
            aria-expanded={moveOpen}
            disabled={movable.eligible.length === 0}
            onClick={(event) => onOpenMove(rectOf(event.currentTarget))}
          >
            <FolderInput size={12} aria-hidden="true" />
            <span className="sidebar__selection-label">移动到…</span>
          </button>
        </Tooltip>
      ) : (
        <Tooltip label={shelvable.eligible.length === 0 ? "所选页面不可取消归档" : "取消归档"}>
          <button
            type="button"
            className="sidebar__selection-action"
            aria-label="取消归档"
            disabled={shelvable.eligible.length === 0}
            onClick={onUnshelve}
          >
            <ArchiveRestore size={12} aria-hidden="true" />
            <span className="sidebar__selection-label">取消归档</span>
          </button>
        </Tooltip>
      )}
      <Tooltip label={trashable.eligible.length === 0 ? "所选页面不可移入回收站" : "移入回收站 (Delete)"}>
        <button
          type="button"
          className="sidebar__selection-action sidebar__selection-action--danger"
          aria-label="移入回收站"
          disabled={trashable.eligible.length === 0}
          onClick={onTrash}
        >
          <Trash2 size={12} aria-hidden="true" />
          <span className="sidebar__selection-label">删除</span>
        </button>
      </Tooltip>
      <Tooltip label={selectedCount === 0 ? "先选择要操作的页面" : "更多批量操作"}>
        <button
          type="button"
          className="icon-btn sidebar__selection-more"
          aria-label="更多批量操作"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          disabled={selectedCount === 0}
          onClick={(event) => onOpenMore(rectOf(event.currentTarget))}
        >
          <MoreHorizontal size={13} aria-hidden="true" />
        </button>
      </Tooltip>
      <button
        type="button"
        className="icon-btn sidebar__selection-clear"
        aria-label="取消多选"
        onClick={onClear}
      >
        <X size={12} />
      </button>
    </div>
  );
}

export function BatchActionMenu({
  capabilities,
  mobile = false,
  onOpenInNewTabs,
  onOpenMove,
  onConvertToDatabase,
  onOpenCopy,
  onDuplicate,
  onToggleFavorites,
  onShelve,
  onUnshelve,
  onTrash,
}: {
  capabilities: BatchCapabilities;
  mobile?: boolean;
  onOpenInNewTabs(): void;
  onOpenMove(): void;
  onConvertToDatabase(): void;
  onOpenCopy(): void;
  onDuplicate(): void;
  onToggleFavorites(): void;
  onShelve(): void;
  onUnshelve(): void;
  onTrash(): void;
}) {
  const { selectedCount, rootCount, descendantCount, region, movable, convertibleToDb, trashable, shelvable, duplicableCount, allFavorited } = capabilities;
  return (
    <MenuList label="批量操作" autoFocus>
      <div className="batch-menu__header">
        已选 {selectedCount} 项{descendantCount > 0 ? `（含 ${descendantCount} 个子页面）` : ""}
      </div>
      {!mobile ? (
        <>
          <MenuItem
            icon={<Plus size={16} />}
            label="在新标签页打开"
            onSelect={onOpenInNewTabs}
          />
          <MenuDivider />
        </>
      ) : null}
      {region === "active" ? (
        <>
          <MenuItem
            icon={<Star size={16} />}
            label={allFavorited ? "全部移出收藏" : "全部加入收藏"}
            onSelect={onToggleFavorites}
          />
          <MenuDivider />
          <MenuItem
            icon={<Copy size={16} />}
            label={countLabel("创建副本", duplicableCount, rootCount)}
            disabled={duplicableCount === 0}
            onSelect={onDuplicate}
          />
          <MenuItem
            icon={<CornerDownRight size={16} />}
            label={countLabel("移动到…", movable.eligible.length, rootCount)}
            disabled={movable.eligible.length === 0}
            description={movable.eligible.length === 0 ? "所选页面不可移动" : undefined}
            onSelect={onOpenMove}
          />
          <MenuItem
            icon={<FolderInput size={16} />}
            label="拷贝到…"
            onSelect={onOpenCopy}
          />
          <MenuItem
            icon={<Table2 size={16} />}
            label={countLabel("转为数据库", convertibleToDb.eligible.length, rootCount)}
            disabled={convertibleToDb.eligible.length === 0}
            description={convertibleToDb.eligible.length === 0 ? "仅支持将普通页面转为数据库" : undefined}
            onSelect={onConvertToDatabase}
          />
          <MenuDivider />
          <MenuItem
            icon={<Archive size={16} />}
            label={countLabel("归档", shelvable.eligible.length, rootCount)}
            disabled={shelvable.eligible.length === 0}
            description={shelvable.eligible.length === 0 ? "所选页面不可归档" : undefined}
            onSelect={onShelve}
          />
          <MenuItem
            icon={<Trash2 size={16} />}
            label={countLabel("移入回收站", trashable.eligible.length, rootCount)}
            tone="danger"
            disabled={trashable.eligible.length === 0}
            description={trashable.eligible.length === 0 ? "所选页面不可移入回收站" : undefined}
            onSelect={onTrash}
          />
        </>
      ) : (
        <>
          <MenuItem
            icon={<ArchiveRestore size={16} />}
            label={countLabel("取消归档", shelvable.eligible.length, rootCount)}
            disabled={shelvable.eligible.length === 0}
            onSelect={onUnshelve}
          />
          <MenuItem
            icon={<Trash2 size={16} />}
            label={countLabel("移入回收站", trashable.eligible.length, rootCount)}
            tone="danger"
            disabled={trashable.eligible.length === 0}
            onSelect={onTrash}
          />
        </>
      )}
    </MenuList>
  );
}

export function OpenManyTabsConfirm({
  open,
  count,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  count: number;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <Modal open={open} label="在新标签页打开" onClose={onCancel} className="confirm">
      <h2>打开 {count} 个标签页？</h2>
      <p>即将同时在标签栏打开 {count} 个页面，可能会让当前工作区显得拥挤。</p>
      <div className="confirm__actions">
        <button type="button" className="btn" onClick={onCancel}>取消</button>
        <button type="button" className="btn btn--primary" onClick={onConfirm}>打开全部</button>
      </div>
    </Modal>
  );
}
