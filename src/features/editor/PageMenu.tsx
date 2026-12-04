import { ArrowUpRight, ChevronsDownUp, ChevronsUpDown, CircleMinus, Copy, CornerDownRight, ExternalLink, Link, Lock, PencilLine, Smile, Trash2, Ungroup, UserPlus } from "lucide-react";
import { useState } from "react";
import { MenuDivider, MenuItem, MenuList } from "../../components/Menu";
import { Popover } from "../../components/Popover";
import { imeComposing } from "../../core/keyboard";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";

/** The one menu for a page wherever it stands in another: a block drawn in
 *  place, a page or database shown here, a page's row, a line that is only
 *  a link. A block is a page, so every one of them is a page's menu — open
 *  it, share it, name it and give it an icon, its link and backlinks, how it
 *  is shown here (read only, shown, folded), moving and copying it, undoing
 *  it into loose paragraphs, taking it off this page, the trash.
 *
 *  It shows exactly what it is handed: whoever opens it passes the actions
 *  this reader may take on this page, here, and nothing else. */
export function PageMenu({
  anchor,
  name,
  references = 0,
  locked = false,
  onClose,
  onOpen,
  onShare,
  onRename,
  onIcon,
  onCopyLink,
  onBacklinks,
  onLock,
  onMoveTo,
  onDuplicate,
  onShow,
  onFold,
  onUngroup,
  onRemoveHere,
  onDelete,
}: {
  anchor: AnchorRect;
  name: string;
  /** Links to it from outside where it lives. */
  references?: number;
  /** Read only here, when `onLock` toggles it. */
  locked?: boolean;
  onClose(): void;
  onOpen?(): void;
  onShare?(): void;
  onRename?(): void;
  onIcon?(): void;
  onCopyLink?(): void;
  onBacklinks?(): void;
  onLock?(): void;
  onMoveTo?(): void;
  onDuplicate?(): void;
  /** Folded here (its row, a link) — shown here, for everyone. */
  onShow?(): void;
  /** Shown here — folded back into its row or link, for everyone. */
  onFold?(): void;
  /** A block drawn in place, come apart into loose paragraphs. */
  onUngroup?(): void;
  onRemoveHere?(): void;
  onDelete?(): void;
}) {
  const act = (action: () => void) => () => { onClose(); action(); };
  const hasGroup1 = Boolean(onOpen || onShow || onFold || onShare || onCopyLink || (references && onBacklinks));
  const hasGroup2 = Boolean(onRename || onIcon || onLock);
  const hasGroup3 = Boolean(onDuplicate || onMoveTo || onUngroup);
  const hasGroup4 = Boolean(onRemoveHere || onDelete);
  return (
    <Popover open anchor={anchor} placement="bottom-start" label="嵌入页面操作" group="page-menu" onDismiss={onClose}>
      <MenuList label="嵌入页面操作" autoFocus>
        <div className="menu__section-title page-menu__name">{name}</div>
        {onOpen ? <MenuItem icon={<ExternalLink size={16} />} label="打开页面" onSelect={act(onOpen)} /> : null}
        {onShow ? <MenuItem icon={<ChevronsUpDown size={16} />} label="在此展开" onSelect={act(onShow)} /> : null}
        {onFold ? <MenuItem icon={<ChevronsDownUp size={16} />} label="折叠为链接" onSelect={act(onFold)} /> : null}
        {onShare ? <MenuItem icon={<UserPlus size={16} />} label="分享…" onSelect={act(onShare)} /> : null}
        {onCopyLink ? <MenuItem icon={<Link size={16} />} label="复制链接" onSelect={act(onCopyLink)} /> : null}
        {references && onBacklinks ? (
          <MenuItem icon={<ArrowUpRight size={16} />} label="反向链接" hint={String(references)} onSelect={act(onBacklinks)} />
        ) : null}
        {hasGroup1 && hasGroup2 ? <MenuDivider /> : null}
        {onRename ? <MenuItem icon={<PencilLine size={16} />} label="修改名称…" onSelect={act(onRename)} /> : null}
        {onIcon ? <MenuItem icon={<Smile size={16} />} label="更改图标…" onSelect={act(onIcon)} /> : null}
        {onLock ? <MenuItem icon={<Lock size={16} />} label="在此设为只读" selected={locked} onSelect={act(onLock)} /> : null}
        {(hasGroup1 || hasGroup2) && hasGroup3 ? <MenuDivider /> : null}
        {onDuplicate ? <MenuItem icon={<Copy size={16} />} label="创建副本" onSelect={act(onDuplicate)} /> : null}
        {onMoveTo ? <MenuItem icon={<CornerDownRight size={16} />} label="移动到…" onSelect={act(onMoveTo)} /> : null}
        {onUngroup ? <MenuItem icon={<Ungroup size={16} />} label="拆散为普通段落" onSelect={act(onUngroup)} /> : null}
        {(hasGroup1 || hasGroup2 || hasGroup3) && hasGroup4 ? <MenuDivider /> : null}
        {onRemoveHere ? <MenuItem icon={<CircleMinus size={16} />} label="从此页移除" onSelect={act(onRemoveHere)} /> : null}
        {onDelete ? <MenuItem icon={<Trash2 size={16} />} label="移入回收站" tone="danger" onSelect={act(onDelete)} /> : null}
      </MenuList>
    </Popover>
  );
}

/** Names a page — a block is one. Left empty, it goes by its first line. */
export function PageNameEditor({
  anchor,
  name,
  firstLine,
  onSave,
  onClose,
}: {
  anchor: AnchorRect;
  /** The name it has now, if it has one. */
  name?: string;
  /** What it goes by without one. */
  firstLine: string;
  onSave(name: string | undefined): void;
  onClose(): void;
}) {
  const [value, setValue] = useState(name ?? "");
  const save = () => {
    onSave(value.trim() || undefined);
    onClose();
  };
  return (
    <Popover open anchor={anchor} placement="bottom-start" role="dialog" label="Name this block" group="page-menu" onDismiss={onClose}>
      <form
        className="link-editor"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <input
          autoFocus
          value={value}
          placeholder={firstLine}
          aria-label="Block name"
          maxLength={120}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            // The Enter that picks a candidate is the input method's.
            if (event.key === "Enter" && imeComposing(event)) event.preventDefault();
          }}
        />
        <button type="submit" className="btn btn--primary">Save</button>
      </form>
    </Popover>
  );
}
