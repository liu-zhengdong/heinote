import { Redo2, Undo2 } from "lucide-react";
import type { ReactNode } from "react";

export interface MobileEditHeaderProps {
  onDone(): void;
  canUndo?: boolean;
  canRedo?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  actionsClassName?: string;
  children?: ReactNode;
}

/** Shared mobile editing header controls ("完成" + Undo/Redo + optional trailing actions)
 *  used across TopBar, MemoTopBar, and SidePeek sheet headers. */
export function MobileEditHeader({
  onDone,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  actionsClassName = "topbar__actions",
  children,
}: MobileEditHeaderProps) {
  return (
    <>
      <button
        type="button"
        className="btn topbar__done"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onDone}
      >
        完成
      </button>
      <div className={actionsClassName}>
        <button
          type="button"
          className="icon-btn"
          aria-label="Undo"
          disabled={!canUndo}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onUndo?.()}
        >
          <Undo2 size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Redo"
          disabled={!canRedo}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onRedo?.()}
        >
          <Redo2 size={16} />
        </button>
        {children}
      </div>
    </>
  );
}
