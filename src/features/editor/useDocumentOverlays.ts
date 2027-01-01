import { useCallback, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { NotePage } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import type { LinkedPickState, PageMenuOpen, PickerOpen, SelectedToken } from "./document-types";
import type { EquationEditState, MentionState, SlashState } from "./editor-state";
import type { FormatState } from "./FormatToolbar";
import { mentionItems } from "./mentions";
import { slashCommands } from "./SlashMenu";

/** Owns the orthogonal transient overlay/menu state for DocumentEditor:
 *  slash & mention completion menus plus block/page/format/equation popovers. */
export function useDocumentOverlays(pageId: string, pages: Record<string, NotePage>) {
  const [slash, setSlashState] = useState<SlashState | null>(null);
  const slashRef = useRef<SlashState | null>(null);
  const setSlash = useCallback<Dispatch<SetStateAction<SlashState | null>>>((next) => {
    const resolved = typeof next === "function" ? next(slashRef.current) : next;
    slashRef.current = resolved;
    setSlashState(resolved);
  }, []);
  const [slashIndex, setSlashIndex] = useState(0);
  const slashDismissed = useRef<{ blockId: string; from: number } | null>(null);

  const [mention, setMentionState] = useState<MentionState | null>(null);
  const mentionRef = useRef<MentionState | null>(null);
  const setMention = useCallback<Dispatch<SetStateAction<MentionState | null>>>((next) => {
    const resolved = typeof next === "function" ? next(mentionRef.current) : next;
    mentionRef.current = resolved;
    setMentionState(resolved);
  }, []);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionDismissed = useRef<{ blockId: string; from: number } | null>(null);

  const [blockMenu, setBlockMenu] = useState<{ ids: string[]; anchor: AnchorRect } | null>(null);
  const [pageMenu, setPageMenu] = useState<PageMenuOpen | null>(null);
  const [naming, setNaming] = useState<{ id: string; anchor: AnchorRect } | null>(null);
  const [backlinksFor, setBacklinksFor] = useState<{ id: string; anchor: AnchorRect } | null>(null);
  const [moveTo, setMoveTo] = useState<{ ids: string[]; anchor: AnchorRect } | null>(null);
  const [linkedPick, setLinkedPick] = useState<LinkedPickState | null>(null);
  const [format, setFormat] = useState<FormatState | null>(null);
  const [equationEdit, setEquationEdit] = useState<EquationEditState | null>(null);
  const equationEditRef = useRef<EquationEditState | null>(null);
  equationEditRef.current = equationEdit;
  const [selectedToken, setSelectedToken] = useState<SelectedToken | null>(null);
  const [picker, setPicker] = useState<PickerOpen | null>(null);

  const commands = useMemo(() => (slash ? slashCommands(slash.query) : []), [slash]);
  const mentionOptions = useMemo(
    () => (mention ? mentionItems(mention.query, mention.trigger, pages, pageId) : []),
    [mention, pageId, pages],
  );

  const closeMenus = useCallback(() => {
    setSlash(null);
    setMention(null);
    setBlockMenu(null);
    setFormat(null);
  }, [setMention, setSlash]);

  const resetForPage = useCallback(() => {
    setSlash(null);
    setMention(null);
    setFormat(null);
    setSelectedToken(null);
  }, [setMention, setSlash]);

  return {
    slash,
    slashRef,
    setSlash,
    slashIndex,
    setSlashIndex,
    slashDismissed,
    commands,
    mention,
    mentionRef,
    setMention,
    mentionIndex,
    setMentionIndex,
    mentionDismissed,
    mentionOptions,
    blockMenu,
    setBlockMenu,
    pageMenu,
    setPageMenu,
    naming,
    setNaming,
    backlinksFor,
    setBacklinksFor,
    moveTo,
    setMoveTo,
    linkedPick,
    setLinkedPick,
    format,
    setFormat,
    equationEdit,
    equationEditRef,
    setEquationEdit,
    selectedToken,
    setSelectedToken,
    picker,
    setPicker,
    closeMenus,
    resetForPage,
  };
}
