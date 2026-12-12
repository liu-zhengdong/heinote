import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  Maximize2,
  MoreHorizontal,
  Replace,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import type { Block } from "../../core/types";
import { rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useFold } from "../../hooks/useFold";

const ALIGNMENTS = [
  { value: undefined, label: "Align left", menuLabel: "左对齐", Icon: AlignLeft },
  { value: "center", label: "Align center", menuLabel: "居中对齐", Icon: AlignCenter },
  { value: "right", label: "Align right", menuLabel: "右对齐", Icon: AlignRight },
] as const;

/** A picture's hover toolbar, at its top right corner while the pointer is on
 *  it: alignment (when editable), copy image, download, view full size, and a
 *  visible overflow trigger for secondary actions (replace, reset size, delete). */
export function PictureTools({
  rect,
  token,
  align,
  readOnly,
  touchSelected = false,
  menuOpen = false,
  onAlign,
  onCopy,
  onDownload,
  onView,
  onMore,
  onEnter,
  onLeave,
}: {
  rect: DOMRect;
  token?: HTMLElement | null;
  align: Block["align"];
  readOnly: boolean;
  touchSelected?: boolean;
  menuOpen?: boolean;
  onAlign(align: Block["align"]): void;
  onCopy(): Promise<boolean> | void;
  onDownload(): void;
  onView(): void;
  onMore?(anchor: AnchorRect): void;
  onEnter(): void;
  onLeave(): void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [spot, setSpot] = useState<{ top: number; left: number } | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  useLayoutEffect(() => {
    if (!touchSelected || !token) {
      setSpot(null);
      return;
    }
    const place = () => {
      if (!token.isConnected) return;
      const box = token.getBoundingClientRect();
      const width = barRef.current?.offsetWidth ?? 240;
      const height = barRef.current?.offsetHeight ?? 40;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, box.left + (box.width - width) / 2));
      const above = box.top - height - 8;
      const top = above >= 8 ? above : Math.max(8, Math.min(window.innerHeight - height - 8, box.top + 8));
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

  const handleCopy = () => {
    void Promise.resolve(onCopy()).then((ok) => {
      if (ok === false) return;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setCopied(true);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1600);
    });
  };

  const top = Math.max(8, Math.min(rect.top + 6, window.innerHeight - 44));
  const right = Math.max(8, Math.min(window.innerWidth - rect.right + 6, window.innerWidth - 44));

  return (
    <div
      ref={barRef}
      className={`picture-tools ${touchSelected ? "is-touch-selected" : ""}`}
      role="toolbar"
      aria-label="Image actions"
      style={touchSelected ? (spot ? { top: spot.top, left: spot.left } : { visibility: "hidden" }) : { top, right }}
      onPointerEnter={touchSelected ? undefined : onEnter}
      onPointerLeave={touchSelected ? undefined : onLeave}
      // The caret stays where it was.
      onMouseDown={(event) => event.preventDefault()}
    >
      {readOnly ? null : (
        <>
          <span className="picture-tools__group" role="group" aria-label="Align">
            {ALIGNMENTS.map(({ value, label, Icon }) => (
              <button
                key={label}
                type="button"
                className={`block__image-tool ${align === value ? "is-active" : ""}`}
                aria-label={label}
                aria-pressed={align === value}
                title={label}
                onClick={() => onAlign(value)}
              >
                <Icon size={14} aria-hidden="true" />
              </button>
            ))}
          </span>
          <span className="picture-tools__sep" role="separator" aria-orientation="vertical" />
        </>
      )}
      <span className="picture-tools__group" role="group" aria-label="File actions">
        <button
          type="button"
          className={`block__image-tool ${copied ? "is-copied" : ""}`}
          aria-label="Copy image"
          title={copied ? "Image copied" : "Copy image"}
          onClick={handleCopy}
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        </button>
        <button type="button" className="block__image-tool" aria-label="Download" title="Download" onClick={onDownload}>
          <Download size={14} aria-hidden="true" />
        </button>
        <button type="button" className="block__image-tool" aria-label="View full size" title="View full size" onClick={onView}>
          <Maximize2 size={14} aria-hidden="true" />
        </button>
        {!readOnly && onMore ? (
          <button
            type="button"
            className={`block__image-tool ${menuOpen ? "is-active" : ""}`}
            aria-label="More image actions"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="More image actions"
            onClick={(event) => onMore(rectOf(event.currentTarget))}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        ) : null}
      </span>
    </div>
  );
}

/** Shared context / overflow menu for an inline picture: used for right-click
 *  on the picture, the toolbar's More trigger, and editing actions inside the
 *  full-size viewer (including mobile where hover/right-click do not exist). */
export function PictureMenu({
  anchor,
  align,
  resized,
  readOnly,
  onClose,
  onCopy,
  onView,
  onDownload,
  onAlign,
  onReplace,
  onResetSize,
  onDelete,
}: {
  anchor: AnchorRect;
  align?: Block["align"];
  resized: boolean;
  readOnly: boolean;
  onClose(): void;
  onCopy?(): void;
  onView?(): void;
  onDownload?(): void;
  onAlign?(align: Block["align"]): void;
  onReplace?(): void;
  onResetSize?(): void;
  onDelete?(): void;
}) {
  const mobile = useFold();
  const alignRef = useRef<HTMLButtonElement | null>(null);
  const [alignOpen, setAlignOpen] = useState(false);

  const hasReadActions = Boolean(onCopy || onView || onDownload);
  const hasEditActions = !readOnly && Boolean(onAlign || onReplace || (resized && onResetSize) || onDelete);

  return (
    <>
      <Popover
        open
        anchor={anchor}
        placement="bottom-start"
        role="presentation"
        label="图片操作"
        group="picture-menu"
        mobileSheet={{ title: "图片操作" }}
        onDismiss={onClose}
      >
        <MenuList label="图片操作" autoFocus>
          {onCopy ? (
            <MenuItem icon={<Copy size={16} />} label="复制图片" onSelect={() => { onClose(); onCopy(); }} />
          ) : null}
          {onView ? (
            <MenuItem icon={<Maximize2 size={16} />} label="查看大图" onSelect={() => { onClose(); onView(); }} />
          ) : null}
          {onDownload ? (
            <MenuItem icon={<Download size={16} />} label="下载" onSelect={() => { onClose(); onDownload(); }} />
          ) : null}
          {hasReadActions && hasEditActions ? <MenuDivider /> : null}
          {!readOnly && onReplace ? (
            <MenuItem icon={<Replace size={16} />} label="替换图片" onSelect={() => { onClose(); onReplace(); }} />
          ) : null}
          {!readOnly && resized && onResetSize ? (
            <MenuItem icon={<RotateCcw size={16} />} label="恢复原始尺寸" onSelect={() => { onClose(); onResetSize(); }} />
          ) : null}
          {!readOnly && onAlign ? (
            mobile ? (
              <>
                {ALIGNMENTS.map(({ value, menuLabel, Icon }) => (
                  <MenuItem
                    key={menuLabel}
                    icon={<Icon size={16} />}
                    label={menuLabel}
                    selected={align === value}
                    onSelect={() => { onClose(); onAlign(value); }}
                  />
                ))}
              </>
            ) : (
              <button
                type="button"
                ref={alignRef}
                data-menu-item
                role="menuitem"
                className={`menu__item ${alignOpen ? "is-active" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setAlignOpen((open) => !open)}
              >
                <span className="menu__icon"><AlignLeft size={16} /></span>
                <span className="menu__copy"><span className="menu__label">对齐方式</span></span>
                <span className="menu__hint"><ChevronRight size={14} /></span>
              </button>
            )
          ) : null}
          {!readOnly && onDelete ? (
            <>
              {(onReplace || (resized && onResetSize) || onAlign) ? <MenuDivider /> : null}
              <MenuItem icon={<Trash2 size={16} />} label="删除图片" tone="danger" onSelect={() => { onClose(); onDelete(); }} />
            </>
          ) : null}
        </MenuList>
      </Popover>

      {!mobile && !readOnly && onAlign ? (
        <Popover
          open={alignOpen}
          anchor={alignRef.current ? rectOf(alignRef.current) : null}
          placement="right-start"
          role="presentation"
          label="对齐方式"
          group="picture-menu"
          onDismiss={() => setAlignOpen(false)}
        >
          <MenuList label="对齐方式" autoFocus>
            {ALIGNMENTS.map(({ value, menuLabel, Icon }) => (
              <MenuItem
                key={menuLabel}
                icon={<Icon size={16} />}
                label={menuLabel}
                selected={align === value}
                onSelect={() => { setAlignOpen(false); onClose(); onAlign(value); }}
              />
            ))}
          </MenuList>
        </Popover>
      ) : null}
    </>
  );
}
