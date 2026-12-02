import {
  AtSign,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FilePlus2,
  GripVertical,
  ListTodo,
  Pencil,
  Pin,
  Plus,
  StickyNote,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useUi } from "../../app/ui-context";
import { useWorkspace } from "../../app/workspace-context";
import { useWorkspaceState } from "../../app/workspace-store";
import { BottomSheet } from "../../components/BottomSheet";
import { pageName } from "../../core/block-tree";
import { copyText } from "../../core/clipboard";
import { imeComposing } from "../../core/keyboard";
import { inTrash } from "../../core/page-tree";
import { navigationSpaceOf } from "../../core/space-navigation";
import {
  buildLocalIso,
  extractInlineMentionTrigger,
  formatTodoCompletedSpan,
  formatTodoCreated,
  formatTodoDayFull,
  formatTodoDayLabel,
  formatTodoDuration,
  formatTodosDayMarkdown,
  localDateKey,
  localTimeHHMM,
  normalizeLinkedPageIds,
  stripInlineMentionToken,
  type InlineMentionTrigger,
} from "../../core/todos";
import type { NotePage, SpaceSummary } from "../../core/types";
import { useAnchoredPosition, rectOf, type AnchorRect } from "../../hooks/useAnchoredPosition";
import { useDismiss } from "../../hooks/useDismiss";
import { useFold } from "../../hooks/useFold";
import { foldSearchText } from "../editor/landing";
import {
  createTodo,
  listTodos,
  restoreTodo,
  trashTodo,
  updateTodo,
  type TodoCounts,
  type TodoDaySummary,
  type TodoDto,
  type TodoLinkedPageDto,
} from "./todo-api";
import "./todos.css";

interface PageOption {
  id: string;
  title: string;
  spaceId: string;
  spaceLabel: string;
  updatedAt: string;
}

type InlineMentionEntry =
  | { kind: "page"; option: PageOption }
  | { kind: "create"; title: string };

const INLINE_MENTION_LIMIT = 8;

function rankPageMatch(title: string, needle: string): number {
  if (!needle) return 0;
  const folded = foldSearchText(title);
  if (folded.startsWith(needle)) return 0;
  if (folded.split(/[\s\-_/]+/).some((word) => word.startsWith(needle))) return 1;
  return folded.includes(needle) ? 2 : -1;
}

function useTodoPageOptions(
  pages: Record<string, NotePage>,
  spaces: Record<string, SpaceSummary>,
  activeSpaceId: string,
): PageOption[] {
  return useMemo(() => {
    const out: PageOption[] = [];
    for (const page of Object.values(pages)) {
      if (page.kind === "memo" || page.kind === "todo" || inTrash(pages, page.id)) continue;
      const spaceId = navigationSpaceOf(pages, spaces, page.id);
      const space = spaces[spaceId];
      out.push({
        id: page.id,
        title: pageName(page) || "Untitled",
        spaceId,
        spaceLabel: space?.knowledgeBase ? space.name : "个人空间",
        updatedAt: page.updated_at || page.created_at || "",
      });
    }
    out.sort((left, right) => {
      const leftPersonal = left.spaceId === activeSpaceId ? 0 : 1;
      const rightPersonal = right.spaceId === activeSpaceId ? 0 : 1;
      if (leftPersonal !== rightPersonal) return leftPersonal - rightPersonal;
      return right.updatedAt.localeCompare(left.updatedAt) || left.title.localeCompare(right.title);
    });
    return out;
  }, [activeSpaceId, pages, spaces]);
}

function buildInlineMentionItems(
  options: readonly PageOption[],
  query: string,
): InlineMentionEntry[] {
  const trimmed = query.trim();
  const needle = foldSearchText(trimmed);
  const ranked: Array<{ option: PageOption; score: number; index: number }> = [];
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i];
    if (!needle) {
      ranked.push({ option: opt, score: 0, index: i });
      continue;
    }
    const titleScore = rankPageMatch(opt.title, needle);
    const spaceScore = titleScore >= 0 ? titleScore : foldSearchText(opt.spaceLabel).includes(needle) ? 3 : -1;
    if (spaceScore >= 0) ranked.push({ option: opt, score: spaceScore, index: i });
  }
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  const items: InlineMentionEntry[] = ranked
    .slice(0, INLINE_MENTION_LIMIT)
    .map((entry) => ({ kind: "page", option: entry.option }));
  if (trimmed) {
    items.push({ kind: "create", title: trimmed });
  }
  return items;
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${d}`;
}

interface PagePickerPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  selectedIds: readonly string[];
  existingRefs?: readonly TodoLinkedPageDto[];
  defaultNewTitle?: string;
  onChange(nextIds: string[]): void;
  onCreateAndLink(title: string): Promise<void>;
  onClose(): void;
}

function PagePickerPopover({
  open,
  anchor,
  popGroup,
  pageOptions,
  activeSpaceId,
  selectedIds,
  existingRefs,
  defaultNewTitle = "",
  onChange,
  onCreateAndLink,
  onClose,
}: PagePickerPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!open) {
      setQuery("");
      setCreating(false);
      return;
    }
    const timer = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(timer);
  }, [open]);

  const sortedOptions = useMemo(() => {
    const selectedSet = new Set(selectedIds);
    return [...pageOptions].sort((left, right) => {
      const leftSelected = selectedSet.has(left.id) ? 0 : 1;
      const rightSelected = selectedSet.has(right.id) ? 0 : 1;
      if (leftSelected !== rightSelected) return leftSelected - rightSelected;
      return 0;
    });
  }, [pageOptions, selectedIds]);

  const missingRefs = useMemo(() => {
    if (!existingRefs?.length) return [];
    const known = new Set(pageOptions.map((o) => o.id));
    return existingRefs.filter((ref) => !known.has(ref.pageId));
  }, [existingRefs, pageOptions]);

  const filtered = useMemo(() => {
    const needle = foldSearchText(query);
    if (!needle) return sortedOptions;
    return sortedOptions.filter((opt) => foldSearchText(opt.title).includes(needle) || foldSearchText(opt.spaceLabel).includes(needle));
  }, [sortedOptions, query]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const toggleId = (pageId: string) => {
    if (selectedSet.has(pageId)) {
      onChange(selectedIds.filter((id) => id !== pageId));
    } else {
      onChange([...selectedIds, pageId]);
    }
  };

  const newTitle = query.trim() || defaultNewTitle.trim();

  const handleCreate = async () => {
    if (!newTitle || creating) return;
    setCreating(true);
    try {
      await onCreateAndLink(newTitle);
      setQuery("");
    } finally {
      setCreating(false);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover"
      role="dialog"
      aria-label="关联小黑笔记页面"
    >
      <div className="todo-popover__search">
        <AtSign size={14} aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          className="todo-popover__input"
          value={query}
          placeholder="搜索页面，可多选关联…"
          aria-label="筛选要关联的页面"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (imeComposing(event)) return;
            if (event.key === "Enter" && !filtered.length && newTitle) {
              event.preventDefault();
              void handleCreate();
            }
          }}
        />
        {selectedIds.length > 0 ? (
          <span className="todo-popover__badge">已选 {selectedIds.length}</span>
        ) : null}
      </div>

      <div className="todo-popover__list" role="listbox" aria-multiselectable="true" aria-label="可关联页面列表">
        {missingRefs.map((ref) => {
          const checked = selectedSet.has(ref.pageId);
          return (
            <button
              key={ref.pageId}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""} is-degraded`}
              onClick={() => toggleId(ref.pageId)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{ref.title || "已删除页面"}</span>
              <span className="todo-popover__meta">{ref.status === "deleted" ? "已删除" : "回收站"}</span>
            </button>
          );
        })}

        {filtered.map((opt) => {
          const checked = selectedSet.has(opt.id);
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={checked}
              className={`todo-popover__item ${checked ? "is-checked" : ""}`}
              onClick={() => toggleId(opt.id)}
            >
              <span className={`todo-popover__check ${checked ? "is-checked" : ""}`} aria-hidden="true">
                {checked ? <Check size={11} /> : null}
              </span>
              <span className="todo-popover__title">{opt.title}</span>
              {opt.spaceId !== activeSpaceId ? (
                <span className="todo-popover__meta">{opt.spaceLabel}</span>
              ) : null}
            </button>
          );
        })}

        {!filtered.length && !missingRefs.length ? (
          <div className="todo-popover__empty">没有匹配的页面</div>
        ) : null}
      </div>

      {newTitle ? (
        <div className="todo-popover__footer">
          <button
            type="button"
            className="todo-popover__create"
            disabled={creating}
            onClick={() => void handleCreate()}
          >
            <FilePlus2 size={14} aria-hidden="true" />
            <span>{creating ? "创建中…" : `新建「${newTitle}」并关联`}</span>
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

interface InlineMentionPopoverProps {
  open: boolean;
  anchor: AnchorRect | null;
  popGroup: string;
  items: readonly InlineMentionEntry[];
  selectedIds: readonly string[];
  activeSpaceId: string;
  activeIndex: number;
  onHoverIndex(index: number): void;
  onSelectEntry(entry: InlineMentionEntry): void;
  onClose(): void;
}

function InlineMentionPopover({
  open,
  anchor,
  popGroup,
  items,
  selectedIds,
  activeSpaceId,
  activeIndex,
  onHoverIndex,
  onSelectEntry,
  onClose,
}: InlineMentionPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-start", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  const clampedIndex = items.length ? ((activeIndex % items.length) + items.length) % items.length : 0;

  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`[data-inline-index="${clampedIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [clampedIndex, open]);

  if (!open) return null;

  const selectedSet = new Set(selectedIds);

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-mention-pop"
      onMouseDown={(event) => event.preventDefault()}
    >
      <div
        ref={listRef}
        className="todo-popover__list"
        role="listbox"
        aria-label="提及并关联页面"
      >
        {items.length ? (
          items.map((entry, idx) => {
            const isActive = idx === clampedIndex;
            if (entry.kind === "create") {
              return (
                <button
                  key={`create:${entry.title}`}
                  type="button"
                  role="option"
                  data-inline-index={idx}
                  aria-selected={isActive}
                  className={`todo-popover__create ${isActive ? "is-active" : ""}`}
                  onMouseEnter={() => onHoverIndex(idx)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onSelectEntry(entry)}
                >
                  <FilePlus2 size={14} aria-hidden="true" />
                  <span>新建「{entry.title}」并关联</span>
                </button>
              );
            }
            const opt = entry.option;
            const linked = selectedSet.has(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                role="option"
                data-inline-index={idx}
                aria-selected={isActive}
                className={`todo-popover__item ${linked ? "is-checked" : ""} ${isActive ? "is-active" : ""}`}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelectEntry(entry)}
              >
                <span className={`todo-popover__check ${linked ? "is-checked" : ""}`} aria-hidden="true">
                  {linked ? <Check size={11} /> : null}
                </span>
                <span className="todo-popover__title">{opt.title}</span>
                {opt.spaceId !== activeSpaceId ? (
                  <span className="todo-popover__meta">{opt.spaceLabel}</span>
                ) : linked ? (
                  <span className="todo-popover__meta">已关联</span>
                ) : null}
              </button>
            );
          })
        ) : (
          <div className="todo-popover__empty">暂无可关联页面</div>
        )}
      </div>
      <div className="todo-mention-pop__hint">
        <span>↑↓ 选择 · Enter 关联</span>
        <span>Esc 关闭</span>
      </div>
    </div>,
    document.body,
  );
}

interface TimeBackfillPopoverProps {
  todo: TodoDto | null;
  anchor: AnchorRect | null;
  popGroup: string;
  onSave(todoId: string, completedAtIso: string): Promise<void>;
  onUncomplete(todoId: string): Promise<void>;
  onClose(): void;
}

function TimeBackfillPopover({
  todo,
  anchor,
  popGroup,
  onSave,
  onUncomplete,
  onClose,
}: TimeBackfillPopoverProps) {
  const popRef = useRef<HTMLDivElement | null>(null);
  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const twoDaysAgoKey = shiftDateKey(todayKey, -2);

  const [dateVal, setDateVal] = useState(todayKey);
  const [timeVal, setTimeVal] = useState("09:00");
  const [saving, setSaving] = useState(false);

  const open = Boolean(todo && anchor);
  const { style } = useAnchoredPosition(popRef, open ? anchor : null, "bottom-end", 6);
  useDismiss(open, popRef, onClose, { group: popGroup });

  useEffect(() => {
    if (!todo) return;
    const baseIso = todo.completedAt ?? new Date().toISOString();
    const d = localDateKey(baseIso, tzOffset) || todayKey;
    const t = localTimeHHMM(baseIso, tzOffset) || "09:00";
    setDateVal(d);
    setTimeVal(t);
    setSaving(false);
  }, [todo, todayKey, tzOffset]);

  if (!todo || !open) return null;

  const handleSave = async () => {
    if (!dateVal || !timeVal || saving) return;
    setSaving(true);
    try {
      const iso = buildLocalIso(dateVal, timeVal, tzOffset);
      await onSave(todo.id, iso);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={popRef}
      style={style}
      data-pop-group={popGroup}
      className="todo-popover todo-time-pop"
      role="dialog"
      aria-label="补录完成时间"
    >
      <div className="todo-time-pop__head">调整完成日期与时刻</div>
      <div className="todo-time-pop__presets" role="group" aria-label="快速选择日期">
        {[
          { label: "今天", value: todayKey },
          { label: "昨天", value: yesterdayKey },
          { label: "前天", value: twoDaysAgoKey },
        ].map((preset) => (
          <button
            key={preset.label}
            type="button"
            className={`todo-time-pop__preset ${dateVal === preset.value ? "is-active" : ""}`}
            onClick={() => setDateVal(preset.value)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="todo-time-pop__fields">
        <label className="todo-time-pop__field">
          <span>日期</span>
          <input
            type="date"
            aria-label="完成日期"
            value={dateVal}
            onChange={(event) => setDateVal(event.target.value)}
          />
        </label>
        <label className="todo-time-pop__field">
          <span>时刻</span>
          <input
            type="time"
            aria-label="完成时刻"
            value={timeVal}
            onChange={(event) => setTimeVal(event.target.value)}
          />
        </label>
      </div>
      <div className="todo-time-pop__actions">
        <button
          type="button"
          className="todo-time-pop__undo"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void onUncomplete(todo.id).finally(() => {
              setSaving(false);
              onClose();
            });
          }}
        >
          设为未完成
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={saving || !dateVal || !timeVal}
          onClick={() => void handleSave()}
        >
          保存
        </button>
      </div>
    </div>,
    document.body,
  );
}

interface TodoRowProps {
  todo: TodoDto;
  mobile: boolean;
  expanded: boolean;
  editingTitle: boolean;
  isTarget: boolean;
  canDrag: boolean;
  linkPickerActive: boolean;
  onToggleExpand(todoId: string): void;
  onStartEditTitle(todoId: string | null): void;
  onSaveTitle(todo: TodoDto, nextTitle: string): Promise<void>;
  onSaveNote(todo: TodoDto, nextNote: string): Promise<void>;
  onToggleComplete(todo: TodoDto): Promise<void>;
  onTogglePin(todo: TodoDto): Promise<void>;
  onTrash(todo: TodoDto): Promise<void>;
  onUnlinkPage(todo: TodoDto, pageId: string): Promise<void>;
  onOpenPage(ref: TodoLinkedPageDto): void;
  onOpenLinkPicker(todoId: string, anchor: AnchorRect): void;
  onOpenTimePopover(todo: TodoDto, anchor: AnchorRect): void;
  onCreateLinkedPage(todo: TodoDto): Promise<void>;
  onDragStartRow(todoId: string): void;
  onDropOnRow(targetTodoId: string, position: "before" | "after"): void;
  pageOptions: readonly PageOption[];
  activeSpaceId: string;
  onLinkPageFromInline(todo: TodoDto, pageId: string): Promise<void>;
  onCreateAndLinkFromInline(todo: TodoDto, title: string): Promise<void>;
}

function TodoRow({
  todo,
  mobile,
  expanded,
  editingTitle,
  isTarget,
  canDrag,
  linkPickerActive,
  onToggleExpand,
  onStartEditTitle,
  onSaveTitle,
  onSaveNote,
  onToggleComplete,
  onTogglePin,
  onTrash,
  onUnlinkPage,
  onOpenPage,
  onOpenLinkPicker,
  onOpenTimePopover,
  onCreateLinkedPage,
  onDragStartRow,
  onDropOnRow,
  pageOptions,
  activeSpaceId,
  onLinkPageFromInline,
  onCreateAndLinkFromInline,
}: TodoRowProps) {
  const [titleDraft, setTitleDraft] = useState(todo.title);
  const [noteDraft, setNoteDraft] = useState(todo.note);
  const [dragOverPos, setDragOverPos] = useState<"before" | "after" | null>(null);
  const [rowMention, setRowMention] = useState<InlineMentionTrigger | null>(null);
  const [rowMentionDismissedAt, setRowMentionDismissedAt] = useState<number | null>(null);
  const [rowMentionIndex, setRowMentionIndex] = useState(0);
  const [rowMentionAnchor, setRowMentionAnchor] = useState<AnchorRect | null>(null);
  const prevRowQueryRef = useRef<string | null>(null);
  const pendingRowCaretRef = useRef<number | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useLayoutEffect(() => {
    const pos = pendingRowCaretRef.current;
    if (pos === null || !editingTitle) return;
    pendingRowCaretRef.current = null;
    const el = titleInputRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [editingTitle, titleDraft]);

  useEffect(() => {
    setTitleDraft(todo.title);
  }, [todo.title]);

  useEffect(() => {
    setNoteDraft(todo.note);
  }, [todo.note]);

  useEffect(() => {
    if (editingTitle) {
      requestAnimationFrame(() => titleInputRef.current?.focus());
    } else {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
    }
  }, [editingTitle]);

  const rowMentionItems = useMemo(
    () => (editingTitle && rowMention ? buildInlineMentionItems(pageOptions, rowMention.query) : []),
    [editingTitle, pageOptions, rowMention],
  );

  const syncRowMention = (nextValue: string, caretPos: number | null) => {
    const trigger = extractInlineMentionTrigger(nextValue, caretPos ?? nextValue.length);
    if (!trigger) {
      setRowMention(null);
      setRowMentionDismissedAt(null);
      prevRowQueryRef.current = null;
      return;
    }
    if (rowMentionDismissedAt === trigger.start) return;
    if (titleInputRef.current) setRowMentionAnchor(rectOf(titleInputRef.current));
    if (prevRowQueryRef.current !== trigger.query) {
      setRowMentionIndex(0);
      prevRowQueryRef.current = trigger.query;
    }
    setRowMention(trigger);
  };

  const selectRowMentionEntry = async (entry: InlineMentionEntry) => {
    if (!rowMention) return;
    const stripped = stripInlineMentionToken(titleDraft, rowMention.start, rowMention.end);
    pendingRowCaretRef.current = stripped.caret;
    setTitleDraft(stripped.value);
    setRowMention(null);
    setRowMentionDismissedAt(null);
    prevRowQueryRef.current = null;
    if (entry.kind === "page") {
      await onLinkPageFromInline(todo, entry.option.id);
    } else {
      await onCreateAndLinkFromInline(todo, entry.title);
    }
  };

  const timeLabel = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return formatTodoCompletedSpan(todo.createdAt, todo.completedAt);
    }
    return formatTodoCreated(todo.createdAt);
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const timeTooltip = useMemo(() => {
    if (todo.completed && todo.completedAt) {
      return `${formatTodoCreated(todo.createdAt)} 创建 · ${formatTodoDuration(todo.createdAt, todo.completedAt)}`;
    }
    return `创建于 ${formatTodoCreated(todo.createdAt)}`;
  }, [todo.completed, todo.completedAt, todo.createdAt]);

  const commitTitle = () => {
    setRowMention(null);
    setRowMentionDismissedAt(null);
    const trimmed = titleDraft.trim();
    onStartEditTitle(null);
    if (!trimmed || trimmed === todo.title) {
      setTitleDraft(todo.title);
      return;
    }
    void onSaveTitle(todo, trimmed);
  };

  const commitNote = () => {
    const cleaned = noteDraft.trimEnd();
    if (cleaned === todo.note) return;
    void onSaveNote(todo, cleaned);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canDrag) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const pos = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    setDragOverPos(pos);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canDrag) return;
    event.preventDefault();
    const pos = dragOverPos ?? "after";
    setDragOverPos(null);
    onDropOnRow(todo.id, pos);
  };

  return (
    <div
      ref={rowRef}
      data-todo-id={todo.id}
      draggable={canDrag && !editingTitle}
      onDragStart={() => onDragStartRow(todo.id)}
      onDragOver={handleDragOver}
      onDragLeave={() => setDragOverPos(null)}
      onDrop={handleDrop}
      className={[
        "todo-row",
        todo.completed ? "is-done" : "",
        todo.pinned && !todo.completed ? "is-pinned" : "",
        expanded ? "is-expanded" : "",
        isTarget ? "is-target" : "",
        dragOverPos === "before" ? "is-drop-before" : "",
        dragOverPos === "after" ? "is-drop-after" : "",
      ].filter(Boolean).join(" ")}
    >
      <div className="todo-row__main">
        {canDrag && !mobile ? (
          <span className="todo-row__grip" aria-hidden="true" title="拖动调整顺序">
            <GripVertical size={13} />
          </span>
        ) : null}

        <button
          type="button"
          className={`todo-check ${todo.completed ? "is-checked" : ""}`}
          aria-label={todo.completed ? `取消完成 ${todo.title}` : `完成 ${todo.title}`}
          aria-pressed={todo.completed}
          onClick={() => void onToggleComplete(todo)}
        >
          {todo.completed ? <Check size={12} strokeWidth={2.5} /> : null}
        </button>

        <div className="todo-row__body">
          <div className="todo-row__headline">
            {todo.pinned && !todo.completed ? (
              <span className="todo-row__pin-mark" title="已置顶" aria-label="已置顶">
                <Pin size={11} />
              </span>
            ) : null}

            {editingTitle ? (
              <>
                <input
                  ref={titleInputRef}
                  type="text"
                  className="todo-row__title-input"
                  data-pop-group={`todo-row-mention-${todo.id}`}
                  aria-label="编辑待办标题"
                  value={titleDraft}
                  onChange={(event) => {
                    const next = event.target.value;
                    setTitleDraft(next);
                    syncRowMention(next, event.currentTarget.selectionStart);
                  }}
                  onClick={(event) => syncRowMention(event.currentTarget.value, event.currentTarget.selectionStart)}
                  onCompositionEnd={(event) => syncRowMention(event.currentTarget.value, event.currentTarget.selectionStart)}
                  onBlur={commitTitle}
                  onKeyDown={(event) => {
                    if (imeComposing(event)) return;
                    if (rowMention && rowMentionItems.length > 0) {
                      if (event.key === "ArrowDown") {
                        event.preventDefault();
                        setRowMentionIndex((cur) => (cur + 1) % rowMentionItems.length);
                        return;
                      }
                      if (event.key === "ArrowUp") {
                        event.preventDefault();
                        setRowMentionIndex((cur) => (cur - 1 + rowMentionItems.length) % rowMentionItems.length);
                        return;
                      }
                      if (event.key === "Enter" || event.key === "Tab") {
                        event.preventDefault();
                        const chosen = rowMentionItems[((rowMentionIndex % rowMentionItems.length) + rowMentionItems.length) % rowMentionItems.length];
                        if (chosen) void selectRowMentionEntry(chosen);
                        return;
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setRowMentionDismissedAt(rowMention.start);
                        setRowMention(null);
                        return;
                      }
                    }
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitTitle();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setTitleDraft(todo.title);
                      onStartEditTitle(null);
                    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                      const target = event.currentTarget;
                      requestAnimationFrame(() => syncRowMention(target.value, target.selectionStart));
                    }
                  }}
                />
                <InlineMentionPopover
                  open={Boolean(rowMention && rowMentionAnchor)}
                  anchor={rowMentionAnchor}
                  popGroup={`todo-row-mention-${todo.id}`}
                  items={rowMentionItems}
                  selectedIds={todo.linkedPageIds}
                  activeSpaceId={activeSpaceId}
                  activeIndex={rowMentionIndex}
                  onHoverIndex={setRowMentionIndex}
                  onSelectEntry={(entry) => void selectRowMentionEntry(entry)}
                  onClose={() => {
                    if (rowMention) setRowMentionDismissedAt(rowMention.start);
                    setRowMention(null);
                  }}
                />
              </>
            ) : (
              <span
                className="todo-row__title"
                title="点击编辑标题（可输入 @ 关联页面）"
                onClick={() => onStartEditTitle(todo.id)}
              >
                {todo.title}
              </span>
            )}

            {todo.note && !expanded ? (
              <span className="todo-row__has-note" title={todo.note} aria-label="包含备注">
                <StickyNote size={12} />
              </span>
            ) : null}

            {todo.linkedPages.length > 0 ? (
              <span className="todo-row__chips">
                {todo.linkedPages.map((ref) => {
                  const degraded = ref.status === "deleted";
                  const trashed = ref.status === "trashed";
                  return (
                    <span
                      key={ref.pageId}
                      className={`todo-chip ${degraded ? "todo-chip--deleted" : ""} ${trashed ? "todo-chip--trashed" : ""}`}
                    >
                      <button
                        type="button"
                        className="todo-chip__open"
                        disabled={degraded}
                        title={
                          degraded
                            ? "原页面已永久删除"
                            : trashed
                              ? `${ref.title}（位于回收站，点击侧栏预览）`
                              : `侧栏打开 ${ref.title}`
                        }
                        onClick={() => onOpenPage(ref)}
                      >
                        <span className="todo-chip__at">@</span>
                        <span className="todo-chip__label">{ref.title}</span>
                        {trashed ? <span className="todo-chip__tag">回收站</span> : null}
                      </button>
                      <button
                        type="button"
                        className="todo-chip__remove"
                        aria-label={`取消关联 ${ref.title}`}
                        title="取消关联此页面"
                        onClick={() => void onUnlinkPage(todo, ref.pageId)}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  );
                })}
              </span>
            ) : null}
          </div>
        </div>

        <div className="todo-row__trail">
          {todo.completed ? (
            <button
              type="button"
              className="todo-row__time is-editable"
              data-pop-group={`todo-time-${todo.id}`}
              title={`${timeTooltip} · 点击补录时间`}
              onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
            >
              {timeLabel}
            </button>
          ) : (
            <span className="todo-row__time" title={timeTooltip}>
              {timeLabel}
            </span>
          )}

          <div className={`todo-row__actions ${expanded || linkPickerActive || mobile ? "is-visible" : ""}`}>
            <button
              type="button"
              className={`icon-btn icon-btn--sm ${linkPickerActive ? "is-active" : ""}`}
              data-pop-group={`todo-link-${todo.id}`}
              aria-label={`关联页面 ${todo.title}`}
              title="关联或取消关联页面"
              onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
            >
              <AtSign size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={expanded ? `收起备注 ${todo.title}` : `展开备注 ${todo.title}`}
              title={expanded ? "收起详情" : "编辑/备注"}
              onClick={() => onToggleExpand(todo.id)}
            >
              <StickyNote size={13} />
            </button>
            {!todo.completed ? (
              <button
                type="button"
                className={`icon-btn icon-btn--sm ${todo.pinned ? "is-active" : ""}`}
                aria-label={todo.pinned ? `取消置顶 ${todo.title}` : `置顶 ${todo.title}`}
                aria-pressed={todo.pinned}
                title={todo.pinned ? "取消置顶" : "置顶待办"}
                onClick={() => void onTogglePin(todo)}
              >
                <Pin size={13} />
              </button>
            ) : (
              <button
                type="button"
                className="icon-btn icon-btn--sm"
                data-pop-group={`todo-time-${todo.id}`}
                aria-label={`补录完成时间 ${todo.title}`}
                title="补录或调整完成时间"
                onClick={(event) => onOpenTimePopover(todo, rectOf(event.currentTarget))}
              >
                <Clock size={13} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`编辑标题 ${todo.title}`}
              title="编辑标题"
              onClick={() => onStartEditTitle(todo.id)}
            >
              <Pencil size={13} />
            </button>
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label={`删除待办 ${todo.title}`}
              title="移入回收站"
              onClick={() => void onTrash(todo)}
            >
              <Trash2 size={13} />
            </button>
          </div>
        </div>
      </div>

      {expanded ? (
        <div className="todo-row__drawer">
          <textarea
            className="todo-row__note"
            aria-label={`待办备注 ${todo.title}`}
            placeholder="补充细节、上下文或后续检查项（失焦自动保存）…"
            rows={2}
            value={noteDraft}
            onChange={(event) => setNoteDraft(event.target.value)}
            onBlur={commitNote}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                commitNote();
              }
            }}
          />
          <div className="todo-row__drawer-bar">
            <button
              type="button"
              className="todo-drawer-btn"
              data-pop-group={`todo-link-${todo.id}`}
              onClick={(event) => onOpenLinkPicker(todo.id, rectOf(event.currentTarget))}
            >
              <AtSign size={13} aria-hidden="true" />
              <span>管理关联页面 ({todo.linkedPageIds.length})</span>
            </button>
            <button
              type="button"
              className="todo-drawer-btn"
              onClick={() => void onCreateLinkedPage(todo)}
            >
              <FilePlus2 size={13} aria-hidden="true" />
              <span>新建关联页</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function TodoWorkspace({ onSurfaceRef }: { onSurfaceRef?: (el: HTMLElement | null) => void }) {
  const mobile = useFold();
  const { createPage, updatePage, saveNow, spaces, activeSpaceId, setPreference } = useWorkspace();
  const pages = useWorkspaceState((s) => s.pages);
  const {
    todoNav,
    setTodoNav,
    todoTarget,
    todoRefreshNonce,
    bumpTodoRefresh,
    todoFocusNonce,
    openPeek,
    toast,
  } = useUi();

  const [loading, setLoading] = useState(true);
  const [todos, setTodos] = useState<TodoDto[]>([]);
  const [counts, setCounts] = useState<TodoCounts>({ active: 0, completed: 0, trashed: 0 });
  const [days, setDays] = useState<TodoDaySummary[]>([]);

  const [draftTitle, setDraftTitle] = useState("");
  const [draftLinkedIds, setDraftLinkedIds] = useState<string[]>([]);
  const [submittingDraft, setSubmittingDraft] = useState(false);
  const [composerMention, setComposerMention] = useState<InlineMentionTrigger | null>(null);
  const [composerMentionDismissedAt, setComposerMentionDismissedAt] = useState<number | null>(null);
  const [composerMentionIndex, setComposerMentionIndex] = useState(0);
  const [composerMentionAnchor, setComposerMentionAnchor] = useState<AnchorRect | null>(null);
  const prevComposerQueryRef = useRef<string | null>(null);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [todayDoneOpen, setTodayDoneOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [pickerState, setPickerState] = useState<{ mode: "draft" } | { mode: "row"; todoId: string } | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<AnchorRect | null>(null);

  const [timeTarget, setTimeTarget] = useState<{ todo: TodoDto; anchor: AnchorRect } | null>(null);
  const draggingIdRef = useRef<string | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const pendingComposerCaretRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const pos = pendingComposerCaretRef.current;
    if (pos === null) return;
    pendingComposerCaretRef.current = null;
    const el = composerInputRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(pos, pos);
    }
  }, [draftTitle]);

  const pageOptions = useTodoPageOptions(pages, spaces, activeSpaceId);
  const composerMentionItems = useMemo(
    () => (composerMention ? buildInlineMentionItems(pageOptions, composerMention.query) : []),
    [composerMention, pageOptions],
  );

  const tzOffset = new Date().getTimezoneOffset();
  const todayKey = localDateKey(new Date().toISOString(), tzOffset);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    try {
      const res =
        todoNav.kind === "active"
          ? await listTodos({ status: "all", limit: 200, ...(signal ? { signal } : {}) })
          : todoNav.kind === "all-done"
            ? await listTodos({ status: "completed", limit: 200, ...(signal ? { signal } : {}) })
            : await listTodos({ status: "completed", date: todoNav.date, limit: 200, ...(signal ? { signal } : {}) });
      if (signal?.aborted) return;
      setTodos(res.todos);
      setCounts(res.counts);
      setDays(res.days);
    } catch {
      /* Preserve visible list if fetch fails transiently. */
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [todoNav]);

  useEffect(() => {
    const controller = new AbortController();
    void loadData(controller.signal);
    return () => controller.abort();
  }, [loadData, todoRefreshNonce]);

  useEffect(() => {
    if (!todoFocusNonce) return;
    if (todoNav.kind !== "active") setTodoNav({ kind: "active" });
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [setTodoNav, todoFocusNonce, todoNav.kind]);

  useEffect(() => {
    if (!todoTarget) return;
    if (todoTarget.completed && todoNav.kind === "active") {
      const target = todos.find((item) => item.id === todoTarget.id);
      if (target?.completed && target.completedAt && localDateKey(target.completedAt, tzOffset) === todayKey) {
        setTodayDoneOpen(true);
      } else if (!target) {
        setTodoNav({ kind: "all-done" });
        return;
      }
    } else if (!todoTarget.completed && todoNav.kind !== "active") {
      setTodoNav({ kind: "active" });
      return;
    }

    setHighlightId(todoTarget.id);
    const frame = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(`[data-todo-id="${todoTarget.id}"]`);
      el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = window.setTimeout(() => setHighlightId((cur) => (cur === todoTarget.id ? null : cur)), 2200);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [setTodoNav, todayKey, todoNav.kind, todoTarget, todos, tzOffset]);

  const activeTodos = useMemo(() => todos.filter((t) => !t.completed), [todos]);
  const todayDoneTodos = useMemo(
    () => todos.filter((t) => t.completed && t.completedAt && localDateKey(t.completedAt, tzOffset) === todayKey),
    [todayKey, todos, tzOffset],
  );

  const groupedDoneTodos = useMemo(() => {
    const groups: Array<{ date: string; label: string; items: TodoDto[] }> = [];
    const byDate = new Map<string, TodoDto[]>();
    for (const item of todos) {
      if (!item.completed || !item.completedAt) continue;
      const key = localDateKey(item.completedAt, tzOffset) || "未知日期";
      const list = byDate.get(key) ?? [];
      list.push(item);
      byDate.set(key, list);
    }
    const keys = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
    for (const key of keys) {
      groups.push({ date: key, label: formatTodoDayFull(key), items: byDate.get(key)! });
    }
    return groups;
  }, [todos, tzOffset]);

  const draftLinkedPreviews = useMemo(() => {
    return draftLinkedIds.map((pid) => {
      const page = pages[pid];
      if (!page) return { pageId: pid, title: "已删除页面", status: "deleted" as const };
      return {
        pageId: pid,
        title: pageName(page) || "Untitled",
        status: inTrash(pages, pid) ? ("trashed" as const) : ("active" as const),
      };
    });
  }, [draftLinkedIds, pages]);

  const handleSubmitDraft = async () => {
    const trimmed = draftTitle.trim();
    if (!trimmed || submittingDraft) return;
    setSubmittingDraft(true);
    try {
      const created = await createTodo({
        title: trimmed,
        ...(draftLinkedIds.length ? { linkedPageIds: draftLinkedIds } : {}),
      });
      setTodos((current) => [created, ...current]);
      setDraftTitle("");
      setDraftLinkedIds([]);
      setPickerState(null);
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "创建待办失败", "error");
    } finally {
      setSubmittingDraft(false);
    }
  };

  const createDocumentAndSave = useCallback(async (title: string): Promise<string | null> => {
    const newId = createPage(null, "document", { select: false, title });
    if (!newId) return null;
    updatePage(newId, { title });
    await saveNow();
    return newId;
  }, [createPage, saveNow, updatePage]);

  const syncComposerMention = (nextValue: string, caretPos: number | null) => {
    const trigger = extractInlineMentionTrigger(nextValue, caretPos ?? nextValue.length);
    if (!trigger) {
      setComposerMention(null);
      setComposerMentionDismissedAt(null);
      prevComposerQueryRef.current = null;
      return;
    }
    if (composerMentionDismissedAt === trigger.start) return;
    if (composerInputRef.current) setComposerMentionAnchor(rectOf(composerInputRef.current));
    setPickerState(null);
    if (prevComposerQueryRef.current !== trigger.query) {
      setComposerMentionIndex(0);
      prevComposerQueryRef.current = trigger.query;
    }
    setComposerMention(trigger);
  };

  const selectComposerMentionEntry = async (entry: InlineMentionEntry) => {
    if (!composerMention) return;
    const stripped = stripInlineMentionToken(draftTitle, composerMention.start, composerMention.end);
    pendingComposerCaretRef.current = stripped.caret;
    setDraftTitle(stripped.value);
    setComposerMention(null);
    setComposerMentionDismissedAt(null);
    prevComposerQueryRef.current = null;
    if (entry.kind === "page") {
      setDraftLinkedIds((cur) => (cur.includes(entry.option.id) ? cur : [...cur, entry.option.id]));
      return;
    }
    try {
      const newId = await createDocumentAndSave(entry.title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  };

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (imeComposing(event)) return;
    if (composerMention && composerMentionItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur + 1) % composerMentionItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setComposerMentionIndex((cur) => (cur - 1 + composerMentionItems.length) % composerMentionItems.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = composerMentionItems[((composerMentionIndex % composerMentionItems.length) + composerMentionItems.length) % composerMentionItems.length];
        if (chosen) void selectComposerMentionEntry(chosen);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setComposerMentionDismissedAt(composerMention.start);
        setComposerMention(null);
        return;
      }
    }
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSubmitDraft();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const target = event.currentTarget;
      requestAnimationFrame(() => syncComposerMention(target.value, target.selectionStart));
    }
  };

  const handleLinkPageToTodo = useCallback(async (todo: TodoDto, pageId: string) => {
    const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, pageId]);
    if (nextIds.length === todo.linkedPageIds.length) return;
    try {
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "关联页面失败", "error");
    }
  }, [bumpTodoRefresh, toast]);

  const handleCreateLinkedPageForTodo = useCallback(async (todo: TodoDto, customTitle?: string, shouldOpenPeek = true) => {
    const title = (customTitle ?? todo.title).trim() || "Untitled";
    try {
      const newId = await createDocumentAndSave(title);
      if (!newId) {
        toast("无法新建关联页面", "error");
        return;
      }
      const nextIds = normalizeLinkedPageIds([...todo.linkedPageIds, newId]);
      const updated = await updateTodo(todo.id, { linkedPageIds: nextIds });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      if (shouldOpenPeek) openPeek(newId);
    } catch (error) {
      toast(error instanceof Error ? error.message : "新建关联页面失败", "error");
    }
  }, [bumpTodoRefresh, createDocumentAndSave, openPeek, toast]);

  const handleToggleComplete = async (todo: TodoDto) => {
    const wasCompleted = todo.completed;
    const prevCompletedAt = todo.completedAt;
    try {
      const updated = await updateTodo(todo.id, wasCompleted ? { completed: false, completedAt: null } : { completed: true });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
      toast(wasCompleted ? "已撤回为未完成" : "已完成，已归档至完成日志", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void updateTodo(todo.id, wasCompleted ? { completed: true, completedAt: prevCompletedAt } : { completed: false, completedAt: null })
              .then((reverted) => {
                setTodos((cur) => cur.map((item) => (item.id === todo.id ? reverted : item)));
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新状态失败", "error");
    }
  };

  const handleSaveTitle = async (todo: TodoDto, nextTitle: string) => {
    try {
      const updated = await updateTodo(todo.id, { title: nextTitle });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存标题失败", "error");
    }
  };

  const handleSaveNote = async (todo: TodoDto, nextNote: string) => {
    try {
      const updated = await updateTodo(todo.id, { note: nextNote });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "保存备注失败", "error");
    }
  };

  const handleTogglePin = async (todo: TodoDto) => {
    try {
      const updated = await updateTodo(todo.id, { pinned: !todo.pinned });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "置顶操作失败", "error");
    }
  };

  const handleUnlinkPage = async (todo: TodoDto, pageId: string) => {
    try {
      const updated = await updateTodo(todo.id, {
        linkedPageIds: todo.linkedPageIds.filter((id) => id !== pageId),
      });
      setTodos((cur) => cur.map((item) => (item.id === todo.id ? updated : item)));
      bumpTodoRefresh();
    } catch (error) {
      toast(error instanceof Error ? error.message : "取消关联失败", "error");
    }
  };

  const handleTrash = async (todo: TodoDto) => {
    try {
      await trashTodo(todo.id);
      setTodos((cur) => cur.filter((item) => item.id !== todo.id));
      bumpTodoRefresh();
      toast("已移入回收站", "success", {
        action: {
          label: "撤销",
          onClick: () => {
            void restoreTodo(todo.id)
              .then(() => {
                bumpTodoRefresh();
              })
              .catch(() => undefined);
          },
        },
      });
    } catch (error) {
      toast(error instanceof Error ? error.message : "删除待办失败", "error");
    }
  };

  const handleSaveBackfill = async (todoId: string, completedAtIso: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: true, completedAt: completedAtIso });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已更新完成时间", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "更新时间失败", "error");
    }
  };

  const handleUncompleteFromPopover = async (todoId: string) => {
    try {
      const updated = await updateTodo(todoId, { completed: false, completedAt: null });
      setTodos((cur) => cur.map((item) => (item.id === todoId ? updated : item)));
      bumpTodoRefresh();
      toast("已移回待办清单", "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "操作失败", "error");
    }
  };

  const handleDropOnRow = async (targetTodoId: string, position: "before" | "after") => {
    const draggedId = draggingIdRef.current;
    draggingIdRef.current = null;
    if (!draggedId || draggedId === targetTodoId) return;
    const dragged = activeTodos.find((t) => t.id === draggedId);
    const target = activeTodos.find((t) => t.id === targetTodoId);
    if (!dragged || !target || dragged.pinned !== target.pinned) return;

    const sameGroup = activeTodos.filter((t) => t.pinned === dragged.pinned && t.id !== dragged.id);
    const targetIdx = sameGroup.findIndex((t) => t.id === target.id);
    if (targetIdx < 0) return;
    const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
    const prev = insertIdx > 0 ? sameGroup[insertIdx - 1] : null;
    const next = insertIdx < sameGroup.length ? sameGroup[insertIdx] : null;
    let nextOrder: number;
    if (prev && next) nextOrder = (prev.order + next.order) / 2;
    else if (prev) nextOrder = prev.order + 1024;
    else if (next) nextOrder = next.order - 1024;
    else nextOrder = 0;

    try {
      const updated = await updateTodo(dragged.id, { order: nextOrder });
      setTodos((cur) => cur.map((item) => (item.id === dragged.id ? updated : item)));
      bumpTodoRefresh();
    } catch {
      /* Preserve server state on order error. */
    }
  };

  const handleCopyDayMarkdown = async () => {
    if (todoNav.kind !== "day") return;
    const md = formatTodosDayMarkdown(
      todoNav.date,
      todos.map((item) => ({
        title: item.title,
        createdAt: item.createdAt,
        completedAt: item.completedAt ?? item.createdAt,
        linkedPages: item.linkedPages,
        note: item.note,
      })),
      new Date(),
      tzOffset,
    );
    try {
      await copyText(md);
      toast("已复制日报 Markdown", "success");
    } catch {
      toast("复制失败，请手动选中复制", "error");
    }
  };

  const pickerRowTodo = pickerState?.mode === "row"
    ? todos.find((item) => item.id === pickerState.todoId) ?? null
    : null;

  const pickerOpen = Boolean(
    pickerState && pickerAnchor && (pickerState.mode === "draft" || pickerRowTodo),
  );

  const mobileHeading =
    todoNav.kind === "active"
      ? `待办 (${counts.active})`
      : todoNav.kind === "all-done"
        ? `全部已完成 (${counts.completed})`
        : formatTodoDayLabel(todoNav.date);

  const renderRow = (todo: TodoDto, canDrag: boolean) => (
    <TodoRow
      key={todo.id}
      todo={todo}
      mobile={mobile}
      expanded={expandedId === todo.id}
      editingTitle={editingTitleId === todo.id}
      isTarget={highlightId === todo.id}
      canDrag={canDrag}
      linkPickerActive={pickerState?.mode === "row" && pickerState.todoId === todo.id}
      onToggleExpand={(id) => setExpandedId((cur) => (cur === id ? null : id))}
      onStartEditTitle={setEditingTitleId}
      onSaveTitle={handleSaveTitle}
      onSaveNote={handleSaveNote}
      onToggleComplete={handleToggleComplete}
      onTogglePin={handleTogglePin}
      onTrash={handleTrash}
      onUnlinkPage={handleUnlinkPage}
      onOpenPage={(ref) => {
        if (ref.status === "deleted") return;
        if (ref.status === "trashed") {
          setPreference("sidebar_view", "trash");
          toast("该页面位于回收站，已打开回收站", "info");
          return;
        }
        openPeek(ref.pageId);
      }}
      onOpenLinkPicker={(todoId, anchor) => {
        setPickerAnchor(anchor);
        setPickerState({ mode: "row", todoId });
      }}
      onOpenTimePopover={(targetTodo, anchor) => setTimeTarget({ todo: targetTodo, anchor })}
      onCreateLinkedPage={(targetTodo) => handleCreateLinkedPageForTodo(targetTodo)}
      onDragStartRow={(id) => { draggingIdRef.current = id; }}
      onDropOnRow={(targetId, pos) => void handleDropOnRow(targetId, pos)}
      pageOptions={pageOptions}
      activeSpaceId={activeSpaceId}
      onLinkPageFromInline={handleLinkPageToTodo}
      onCreateAndLinkFromInline={(targetTodo, title) => handleCreateLinkedPageForTodo(targetTodo, title, false)}
    />
  );

  return (
    <main ref={onSurfaceRef} className="todo-ws" aria-label="极简待办">
      <div className="todo-ws__scroll">
        <div className="todo-ws__col">
          {mobile ? (
            <div className="todo-mobile-head">
              <span className="todo-mobile-head__title">
                <ListTodo size={16} aria-hidden="true" />
                <span>{mobileHeading}</span>
              </span>
              <button
                type="button"
                className="todo-mobile-head__btn"
                aria-label="切换完成日志"
                onClick={() => setMobileNavOpen(true)}
              >
                <Calendar size={14} aria-hidden="true" />
                <span>完成日志</span>
              </button>
            </div>
          ) : null}

          {todoNav.kind === "active" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">待办</h1>
                  <span className="todo-header__sub">
                    {activeTodos.length ? `${activeTodos.length} 项待完成` : "当前无未完成事项"}
                  </span>
                </div>
              </header>

              <div className="todo-composer">
                <div className="todo-composer__row">
                  <span className="todo-composer__plus" aria-hidden="true">
                    <Plus size={16} />
                  </span>
                  <input
                    ref={composerInputRef}
                    type="text"
                    className="todo-composer__input"
                    data-pop-group="todo-composer-mention"
                    aria-label="新建待办"
                    placeholder="记一条待办，输入 @ 关联页面，回车即存…"
                    value={draftTitle}
                    onChange={(event) => {
                      const next = event.target.value;
                      setDraftTitle(next);
                      syncComposerMention(next, event.currentTarget.selectionStart);
                    }}
                    onClick={(event) => syncComposerMention(event.currentTarget.value, event.currentTarget.selectionStart)}
                    onCompositionEnd={(event) => syncComposerMention(event.currentTarget.value, event.currentTarget.selectionStart)}
                    onKeyDown={handleComposerKeyDown}
                  />
                  <button
                    type="button"
                    className={`todo-composer__link-btn ${draftLinkedIds.length ? "has-links" : ""}`}
                    data-pop-group="todo-link-draft"
                    aria-label="关联页面到新待办"
                    onClick={(event) => {
                      setComposerMention(null);
                      setPickerAnchor(rectOf(event.currentTarget));
                      setPickerState((cur) => (cur?.mode === "draft" ? null : { mode: "draft" }));
                    }}
                  >
                    <AtSign size={14} aria-hidden="true" />
                    <span>{draftLinkedIds.length ? `已关联 ${draftLinkedIds.length}` : "关联页面"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm todo-composer__submit"
                    disabled={!draftTitle.trim() || submittingDraft}
                    onClick={() => void handleSubmitDraft()}
                  >
                    添加
                  </button>
                </div>

                {draftLinkedPreviews.length > 0 ? (
                  <div className="todo-composer__chips">
                    {draftLinkedPreviews.map((ref) => (
                      <span key={ref.pageId} className="todo-chip">
                        <button
                          type="button"
                          className="todo-chip__open"
                          onClick={() => openPeek(ref.pageId)}
                        >
                          <span className="todo-chip__at">@</span>
                          <span className="todo-chip__label">{ref.title}</span>
                        </button>
                        <button
                          type="button"
                          className="todo-chip__remove"
                          aria-label={`移除草稿关联 ${ref.title}`}
                          onClick={() => setDraftLinkedIds((cur) => cur.filter((id) => id !== ref.pageId))}
                        >
                          <X size={10} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>

              {loading && !todos.length ? (
                <div className="todo-empty">加载中…</div>
              ) : activeTodos.length ? (
                <div className="todo-list" role="list" aria-label="进行中待办">
                  {activeTodos.map((todo) => renderRow(todo, true))}
                </div>
              ) : (
                <div className="todo-empty">
                  <p>手头事项已全部清零。</p>
                </div>
              )}

              {todayDoneTodos.length > 0 ? (
                <section className="todo-today-done" aria-label="今日已完成">
                  <button
                    type="button"
                    className="todo-today-done__toggle"
                    aria-expanded={todayDoneOpen}
                    onClick={() => setTodayDoneOpen((cur) => !cur)}
                  >
                    {todayDoneOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>今日已完成 ({todayDoneTodos.length})</span>
                  </button>
                  {todayDoneOpen ? (
                    <div className="todo-list todo-list--done" role="list">
                      {todayDoneTodos.map((todo) => renderRow(todo, false))}
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : todoNav.kind === "day" ? (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">{formatTodoDayFull(todoNav.date)}</h1>
                  <span className="todo-header__sub">完成 {todos.length} 项</span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm todo-header__action"
                  disabled={!todos.length}
                  onClick={() => void handleCopyDayMarkdown()}
                >
                  <Copy size={13} aria-hidden="true" />
                  <span>复制日报 Markdown</span>
                </button>
              </header>
              {todos.length ? (
                <div className="todo-list todo-list--done" role="list" aria-label="当日已完成待办">
                  {todos.map((todo) => renderRow(todo, false))}
                </div>
              ) : (
                <div className="todo-empty">这一天还没有完成记录。</div>
              )}
            </>
          ) : (
            <>
              <header className="todo-header">
                <div className="todo-header__copy">
                  <h1 className="todo-header__title">全部已完成</h1>
                  <span className="todo-header__sub">共 {counts.completed} 项</span>
                </div>
              </header>
              {groupedDoneTodos.length ? (
                <div className="todo-all-done">
                  {groupedDoneTodos.map((group) => (
                    <section key={group.date} className="todo-day-group">
                      <div className="todo-day-group__head">
                        <button
                          type="button"
                          className="todo-day-group__title"
                          onClick={() => setTodoNav({ kind: "day", date: group.date })}
                        >
                          {group.label}
                        </button>
                        <span className="todo-day-group__count">{group.items.length}</span>
                      </div>
                      <div className="todo-list todo-list--done" role="list">
                        {group.items.map((todo) => renderRow(todo, false))}
                      </div>
                    </section>
                  ))}
                </div>
              ) : (
                <div className="todo-empty">还没有已完成的待办记录。</div>
              )}
            </>
          )}
        </div>
      </div>

      <PagePickerPopover
        open={pickerOpen}
        anchor={pickerAnchor}
        popGroup={pickerState?.mode === "row" ? `todo-link-${pickerState.todoId}` : "todo-link-draft"}
        pageOptions={pageOptions}
        activeSpaceId={activeSpaceId}
        selectedIds={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.linkedPageIds : draftLinkedIds}
        existingRefs={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.linkedPages : undefined}
        defaultNewTitle={pickerState?.mode === "row" && pickerRowTodo ? pickerRowTodo.title : draftTitle}
        onChange={(nextIds) => {
          if (pickerState?.mode === "draft") {
            setDraftLinkedIds(nextIds);
            return;
          }
          if (pickerState?.mode === "row" && pickerRowTodo) {
            void updateTodo(pickerRowTodo.id, { linkedPageIds: nextIds })
              .then((updated) => {
                setTodos((cur) => cur.map((item) => (item.id === updated.id ? updated : item)));
                bumpTodoRefresh();
              })
              .catch((err) => {
                toast(err instanceof Error ? err.message : "更新关联页面失败", "error");
              });
          }
        }}
        onCreateAndLink={async (title) => {
          if (pickerState?.mode === "draft") {
            const newId = await createDocumentAndSave(title);
            if (!newId) {
              toast("无法新建关联页面", "error");
              return;
            }
            setDraftLinkedIds((cur) => (cur.includes(newId) ? cur : [...cur, newId]));
            return;
          }
          if (pickerState?.mode === "row" && pickerRowTodo) {
            await handleCreateLinkedPageForTodo(pickerRowTodo, title);
          }
        }}
        onClose={() => setPickerState(null)}
      />

      <InlineMentionPopover
        open={Boolean(composerMention && composerMentionAnchor && todoNav.kind === "active")}
        anchor={composerMentionAnchor}
        popGroup="todo-composer-mention"
        items={composerMentionItems}
        selectedIds={draftLinkedIds}
        activeSpaceId={activeSpaceId}
        activeIndex={composerMentionIndex}
        onHoverIndex={setComposerMentionIndex}
        onSelectEntry={(entry) => void selectComposerMentionEntry(entry)}
        onClose={() => {
          if (composerMention) setComposerMentionDismissedAt(composerMention.start);
          setComposerMention(null);
        }}
      />

      <TimeBackfillPopover
        todo={timeTarget?.todo ?? null}
        anchor={timeTarget?.anchor ?? null}
        popGroup={timeTarget ? `todo-time-${timeTarget.todo.id}` : "todo-time"}
        onSave={handleSaveBackfill}
        onUncomplete={handleUncompleteFromPopover}
        onClose={() => setTimeTarget(null)}
      />

      <BottomSheet
        open={mobile && mobileNavOpen}
        label="待办视图与完成日志"
        title="完成日志"
        onClose={() => setMobileNavOpen(false)}
      >
        <div className="todo-mobile-sheet" role="navigation" aria-label="移动端完成日志">
          <button
            type="button"
            className={`todo-mobile-sheet__item ${todoNav.kind === "active" ? "is-selected" : ""}`}
            onClick={() => {
              setTodoNav({ kind: "active" });
              setMobileNavOpen(false);
            }}
          >
            <span>待办</span>
            <span>{counts.active}</span>
          </button>
          <button
            type="button"
            className={`todo-mobile-sheet__item ${todoNav.kind === "all-done" ? "is-selected" : ""}`}
            onClick={() => {
              setTodoNav({ kind: "all-done" });
              setMobileNavOpen(false);
            }}
          >
            <span>全部已完成</span>
            <span>{counts.completed}</span>
          </button>
          {days.length ? <div className="todo-mobile-sheet__section">按完成日期查看</div> : null}
          {days.map((day) => (
            <button
              key={day.date}
              type="button"
              className={`todo-mobile-sheet__item ${todoNav.kind === "day" && todoNav.date === day.date ? "is-selected" : ""}`}
              onClick={() => {
                setTodoNav({ kind: "day", date: day.date });
                setMobileNavOpen(false);
              }}
            >
              <span>{formatTodoDayLabel(day.date)}</span>
              <span>{day.count}</span>
            </button>
          ))}
        </div>
      </BottomSheet>
    </main>
  );
}
