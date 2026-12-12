import { Download, Eye, LayoutGrid, Minimize2, MoreHorizontal, Replace, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { useFold } from "../../hooks/useFold";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";

/** Floating quick-action toolbar above a hovered inline file token. */
export function FileTools({
  token,
  canPreview,
  isCard,
  readOnly,
  touchSelected = false,
  onPreview,
  onDownload,
  onToggleDisplay,
  onMore,
  onEnter,
  onLeave,
}: {
  token: HTMLElement;
  canPreview: boolean;
  isCard: boolean;
  readOnly: boolean;
  touchSelected?: boolean;
  onPreview?(): void;
  onDownload(): void;
  onToggleDisplay?(): void;
  onMore(anchor: AnchorRect): void;
  onEnter(): void;
  onLeave(): void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [spot, setSpot] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const place = () => {
      if (!token.isConnected) return;
      const box = token.getBoundingClientRect();
      const width = bar.current?.offsetWidth ?? 120;
      const height = bar.current?.offsetHeight ?? 32;
      const left = touchSelected
        ? Math.max(8, Math.min(window.innerWidth - width - 8, box.left + (box.width - width) / 2))
        : Math.max(8, Math.min(window.innerWidth - width - 8, box.right - width));
      const above = box.top - height - 6;
      const top = above >= 8 ? above : Math.max(8, Math.min(window.innerHeight - height - 8, box.bottom + 6));
      setSpot({ top, left });
    };
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [token, touchSelected]);

  return (
    <div
      ref={bar}
      className={`picture-tools file-tools ${touchSelected ? "is-touch-selected" : ""}`}
      role="toolbar"
      aria-label="文件操作"
      style={spot ? { top: spot.top, left: spot.left } : { visibility: "hidden" }}
      onMouseDown={(event) => event.preventDefault()}
      onPointerEnter={touchSelected ? undefined : onEnter}
      onPointerLeave={touchSelected ? undefined : onLeave}
    >
      <span className="picture-tools__group" role="group" aria-label="快捷操作">
        {canPreview && onPreview ? (
          <button type="button" className="icon-btn block__image-tool" aria-label="预览文件" title="预览" onClick={onPreview}>
            <Eye size={14} />
          </button>
        ) : null}
        <button type="button" className="icon-btn block__image-tool" aria-label="下载文件" title="下载" onClick={onDownload}>
          <Download size={14} />
        </button>
        {!readOnly && onToggleDisplay ? (
          <button
            type="button"
            className="icon-btn block__image-tool"
            aria-label={isCard ? "切换为胶囊" : "切换为卡片"}
            title={isCard ? "切换为胶囊" : "切换为卡片"}
            onClick={onToggleDisplay}
          >
            {isCard ? <Minimize2 size={14} /> : <LayoutGrid size={14} />}
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn block__image-tool"
          aria-label="更多操作"
          title="更多"
          onClick={(event) => onMore(rectOf(event.currentTarget))}
        >
          <MoreHorizontal size={14} />
        </button>
      </span>
    </div>
  );
}

/** Context / overflow menu for an inline file mention. */
export function FileMenu({
  anchor,
  canPreview,
  isCard,
  readOnly,
  onClose,
  onPreview,
  onDownload,
  onToggleDisplay,
  onReplace,
  onDelete,
}: {
  anchor: AnchorRect;
  canPreview: boolean;
  isCard: boolean;
  readOnly: boolean;
  onClose(): void;
  onPreview?(): void;
  onDownload(): void;
  onToggleDisplay?(): void;
  onReplace?(): void;
  onDelete?(): void;
}) {
  useFold();
  const hasEdit = !readOnly && Boolean(onToggleDisplay || onReplace || onDelete);

  return (
    <Popover
      open
      anchor={anchor}
      placement="bottom-start"
      role="presentation"
      label="文件操作"
      group="file-menu"
      mobileSheet={{ title: "文件操作" }}
      onDismiss={onClose}
    >
      <MenuList label="文件操作" autoFocus>
        {canPreview && onPreview ? (
          <MenuItem icon={<Eye size={16} />} label="预览" onSelect={() => { onClose(); onPreview(); }} />
        ) : null}
        <MenuItem icon={<Download size={16} />} label="下载" onSelect={() => { onClose(); onDownload(); }} />
        {hasEdit ? <MenuDivider /> : null}
        {!readOnly && onToggleDisplay ? (
          <MenuItem
            icon={isCard ? <Minimize2 size={16} /> : <LayoutGrid size={16} />}
            label={isCard ? "切换为行内胶囊" : "切换为卡片显示"}
            onSelect={() => { onClose(); onToggleDisplay(); }}
          />
        ) : null}
        {!readOnly && onReplace ? (
          <MenuItem icon={<Replace size={16} />} label="替换文件" onSelect={() => { onClose(); onReplace(); }} />
        ) : null}
        {!readOnly && onDelete ? (
          <MenuItem icon={<Trash2 size={16} />} label="删除" tone="danger" onSelect={() => { onClose(); onDelete(); }} />
        ) : null}
      </MenuList>
    </Popover>
  );
}
