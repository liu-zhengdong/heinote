import { Link2 } from "lucide-react";
import { Popover } from "../../components/Popover";
import { linkifyContent } from "../../core/autolink";
import { decodeHtmlEntities } from "../../core/html-entities";
import {
  applyMarkToRange,
  inlinePlainText,
  inlineToHtml,
  isMailtoLink,
  isWebAddress,
  isWebLink,
  rangeHasMark,
  rangeLink,
  replaceRange,
  splitInlineContent,
  type ToggleableMark,
} from "../../core/inline-content";
import { normalizeCell } from "../../core/simple-table";
import { replaceInTitle, titleRuns } from "../../core/title";
import type { InlineContent } from "../../core/types";
import type { AnchorRect } from "../../hooks/useAnchoredPosition";
import type { DismissReason } from "../../hooks/useDismiss";
import { LinkForm, linkHref } from "./FormatToolbar";
import { inlineFromNodes, singleLinePasteContent } from "./rich-text";
import { selectionOffsets, selectionRect } from "./selection";
import { MARKS, selectionDelimiterMark } from "./marks";

export interface FieldGrammar {
  /** Words made fit for the field. */
  normalize(content: InlineContent): InlineContent;
  /** The field's markup for its words. */
  html(content: InlineContent): string;
  /** Elements that may stand in the field; a browser's stray others (a rich
   *  drop, an emptied field's <br>) are drawn away at once. */
  tags: ReadonlySet<string>;
  /** Shift+Enter makes a new line in the field. */
  lines: boolean;
  /** ⌘B, ⌘I, ⌘U, ⌘⇧S and ⌘E mark words, and the bar offers them. */
  marks: boolean;
}

/** A page's name: words and links, one line (core/title.ts). */
export const NAME_GRAMMAR: FieldGrammar = {
  normalize: titleRuns,
  html: (content) => inlineToHtml(content),
  tags: new Set(["A"]),
  lines: false,
  marks: false,
};

/** A simple table's cell: words, marks and links, over lines of its own. As
 *  a paragraph's editable, a final line break gets a `<br>` after it, which
 *  no offset sees and reading drops, so the empty line it starts shows. */
export const CELL_GRAMMAR: FieldGrammar = {
  normalize: normalizeCell,
  html: (content) => {
    const html = inlineToHtml(content, undefined, true);
    return inlinePlainText(content).endsWith("\n") ? `${html}<br>` : html;
  },
  tags: new Set(["A", "STRONG", "B", "EM", "I", "U", "S", "CODE", "BR", "SPAN"]),
  lines: true,
  marks: true,
};

export const FIELD_POP_GROUP = "field-bar";

/** The words the field shows now, read back. */
export function shownWords(element: HTMLElement, grammar: FieldGrammar): InlineContent {
  return grammar.normalize(inlineFromNodes(element));
}

/** Words selected in the field: where, and what they are now. */
export interface FieldSelection {
  anchor: AnchorRect;
  start: number;
  end: number;
  link?: string;
  marks: Record<ToggleableMark, boolean>;
  words: string;
}

/** Opens a link from a field: a web address in a new tab, a page of this
 *  workspace (`#page`) by the place's own `onOpenPage`. */
export function followHref(href: string, full: boolean, onOpenPage?: (href: string, full: boolean) => void): void {
  if (isWebLink(href)) window.open(href, "_blank", "noopener,noreferrer");
  else if (isMailtoLink(href)) {
    const a = document.createElement("a");
    a.href = href;
    a.click();
  } else if (href.startsWith("#")) onOpenPage?.(href, full);
}

/** Measures the current active selection in `element`, when non-collapsed. */
export function measureFieldSelection(element: HTMLElement | null, grammar: FieldGrammar): FieldSelection | null {
  if (!element || document.activeElement !== element) return null;
  const offsets = selectionOffsets(element);
  const rect = selectionRect();
  if (!offsets || !rect || offsets.start === offsets.end) return null;
  const start = Math.min(offsets.start, offsets.end);
  const end = Math.max(offsets.start, offsets.end);
  const words = shownWords(element, grammar);
  return {
    anchor: { top: rect.top, left: rect.left, bottom: rect.bottom, right: rect.right, width: rect.width, height: rect.height },
    start,
    end,
    link: rangeLink(words, start, end),
    marks: Object.fromEntries(MARKS.map(({ mark }) => [mark, rangeHasMark(words, start, end, mark)])) as Record<ToggleableMark, boolean>,
    words: inlinePlainText(words).slice(start, end),
  };
}

/** Computes the next inline content and caret/selection range for a field paste. */
export function computeFieldPaste(
  words: InlineContent,
  start: number,
  end: number,
  text: string,
  html: string,
  grammar: FieldGrammar,
): { next: InlineContent; caretStart: number; caretEnd: number } {
  const address = text.trim();
  // A web address pasted over selected words links THOSE words.
  if (start !== end && isWebAddress(address)) {
    return {
      next: grammar.normalize(applyMarkToRange(words, start, end, "link", address)),
      caretStart: start,
      caretEnd: end,
    };
  }
  // Preserve pasted links (HTML <a> or Markdown [text](url)) and marks allowed by the grammar.
  const preparedText = grammar.lines
    ? text.replace(/\r\n?/g, "\n").replace(/\n$/, "")
    : text.replace(/\r?\n$/, "").replace(/\s*[\r\n]+\s*/g, " ");
  const rich = grammar.normalize(singleLinePasteContent(preparedText, html));
  if (rich.some((run) => Boolean(run.marks?.link) || (grammar.marks && Boolean(run.marks)))) {
    const [head] = splitInlineContent(words, start);
    const [, tail] = splitInlineContent(words, end);
    const insertedLen = inlinePlainText(rich).length;
    const merged = grammar.normalize([...head, ...rich, ...tail]);
    const next = grammar.normalize(linkifyContent(merged, start, start + insertedLen));
    return { next, caretStart: start + insertedLen, caretEnd: start + insertedLen };
  }
  // Anything else is words — one line in a name — an address among them
  // linked, and an entity such as `&emsp;` read as the space it means.
  const line = decodeHtmlEntities(preparedText);
  const inserted = grammar.lines ? replaceRange(words, start, end, line) : replaceInTitle(words, start, end, line);
  const next = grammar.normalize(linkifyContent(inserted, start, start + line.length));
  return { next, caretStart: start + line.length, caretEnd: start + line.length };
}

/** Detects whether an IME composition committed a wrapping delimiter over a selection. */
export function matchCompositionDelimiter(
  sel: { content: InlineContent; start: number; end: number },
  nextText: string,
): ToggleableMark | null {
  const prevText = inlinePlainText(sel.content);
  const prefix = prevText.slice(0, sel.start);
  const suffix = prevText.slice(sel.end);
  if (!nextText.startsWith(prefix) || !nextText.endsWith(suffix) || nextText.length < prefix.length + suffix.length) {
    return null;
  }
  const inserted = nextText.slice(prefix.length, nextText.length - suffix.length);
  const selected = prevText.slice(sel.start, sel.end);
  if (!selected.trim().length) return null;
  return selectionDelimiterMark(inserted, selected);
}

export function RichFieldPopovers({
  grammar,
  bar,
  readOnly,
  linkOpen,
  mobile,
  href,
  onHrefChange,
  onDismissBar,
  onToggleMark,
  onOpenLinkBox,
  onCloseLinkBox,
  onSetLink,
}: {
  grammar: FieldGrammar;
  bar: FieldSelection | null;
  readOnly: boolean;
  linkOpen: boolean;
  mobile: boolean;
  href: string;
  onHrefChange(value: string): void;
  onDismissBar(): void;
  onToggleMark(mark: ToggleableMark, range: FieldSelection): void;
  onOpenLinkBox(at: FieldSelection): void;
  onCloseLinkBox(reason: DismissReason): void;
  onSetLink(value: string | undefined): void;
}) {
  return (
    <>
      {bar && !readOnly && !linkOpen && !(mobile && grammar.marks) ? (
        <Popover
          open
          anchor={bar.anchor}
          placement="top-start"
          gap={8}
          role="toolbar"
          label={grammar.marks ? "Cell formatting" : "Name"}
          group={FIELD_POP_GROUP}
          onDismiss={onDismissBar}
        >
          <div className="format-bar">
            {grammar.marks ? (
              <div className="format-bar__group">
                {MARKS.map(({ mark, label: markLabel, icon: Icon }) => (
                  <button
                    type="button"
                    key={mark}
                    className={`icon-btn ${bar.marks[mark] ? "is-on" : ""}`}
                    aria-label={markLabel}
                    aria-pressed={bar.marks[mark]}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onToggleMark(mark, bar)}
                  >
                    <Icon size={15} />
                  </button>
                ))}
              </div>
            ) : null}
            <div className="format-bar__group">
              <button
                type="button"
                className={`format-bar__turn ${bar.link ? "is-on" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onOpenLinkBox(bar)}
              >
                <Link2 size={15} />{bar.link ? "Edit link" : "Link"}
              </button>
            </div>
          </div>
        </Popover>
      ) : null}
      <Popover
        open={linkOpen && Boolean(bar)}
        anchor={bar?.anchor ?? null}
        gap={8}
        placement="bottom-start"
        role="dialog"
        label="Link"
        group={FIELD_POP_GROUP}
        closeOnScroll={false}
        onDismiss={onCloseLinkBox}
      >
        <LinkForm
          value={href}
          linked={Boolean(bar?.link)}
          onValue={onHrefChange}
          onSubmit={() => onSetLink(linkHref(href))}
          onRemove={() => onSetLink(undefined)}
        />
      </Popover>
    </>
  );
}
