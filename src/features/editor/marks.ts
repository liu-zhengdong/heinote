import { Bold, Code, Italic, Strikethrough, Underline, type LucideIcon } from "lucide-react";
import type { ToggleableMark } from "../../core/inline-content";

/** The marks a selection toggles, in Notion's order: each with its name, its
 *  icon and its key — ⌘B, ⌘I, ⌘U, ⌘⇧S, ⌘E. One list for the block editor, a
 *  name's field, a table's cells and the format bar. */
export const MARKS: ReadonlyArray<{ mark: ToggleableMark; label: string; icon: LucideIcon; key: string; shift?: boolean }> = [
  { mark: "bold", label: "Bold", icon: Bold, key: "b" },
  { mark: "italic", label: "Italic", icon: Italic, key: "i" },
  { mark: "underline", label: "Underline", icon: Underline, key: "u" },
  { mark: "strike", label: "Strikethrough", icon: Strikethrough, key: "s", shift: true },
  { mark: "code", label: "Code", icon: Code, key: "e" },
];

/** The mark a ⌘ key toggles, if it toggles one. Falls back to the physical
 *  `Key*` code when an IME rewrites `event.key` to a non-Latin value. */
export function markForKey(event: { key: string; code?: string; shiftKey: boolean }): ToggleableMark | null {
  const key = event.key.toLowerCase();
  const byKey = MARKS.find((item) => item.key === key && Boolean(item.shift) === event.shiftKey)?.mark ?? null;
  if (byKey) return byKey;
  if (event.code && !/^[a-z]$/i.test(event.key)) {
    const codeKey = /^Key([A-Z])$/.exec(event.code)?.[1]?.toLowerCase();
    if (codeKey) {
      return MARKS.find((item) => item.key === codeKey && Boolean(item.shift) === event.shiftKey)?.mark ?? null;
    }
  }
  return null;
}

/** Whether a ⌘/Ctrl key event is ⌘⇧H (repeat last text or background colour).
 *  Falls back to physical `KeyH` when an IME remaps `event.key`. */
export function isRepeatColorKey(event: { key: string; code?: string; shiftKey: boolean; altKey?: boolean }): boolean {
  if (!event.shiftKey || event.altKey) return false;
  if (event.key.toLowerCase() === "h") return true;
  return Boolean(event.code === "KeyH" && !/^[a-z]$/i.test(event.key));
}

/** A delimiter typed over selected words applies its mark — as Notion wraps a
 *  selection when `` ` ``, `*` or `~` is pressed. Half-width and the full-width
 *  characters Chinese keyboards emit are one trigger; `·` is the backtick's
 *  key there. `*` and `_` are italics, as `*em*`/`_em_` collapse to; bold has
 *  no one-key trigger (⌘B and `**bold**` remain). Underline has no Markdown
 *  key, so it is only ⌘U. `[`/`【`/`［` are not marks: the page's own key
 *  handler turns them into a `[[` mention query instead. */
const DELIMITER_MARKS: Readonly<Record<string, ToggleableMark>> = {
  "`": "code",
  "\u00b7": "code", // ·
  "\uff40": "code", // ｀
  "*": "italic",
  "\uff0a": "italic", // ＊
  "_": "italic",
  "\uff3f": "italic", // ＿
  "~": "strike",
  "\uff5e": "strike", // ～
};

/** The mark one typed character applies to a selection, or null for a plain
 *  character. Keydown callers check modifiers first; `beforeinput` data needs
 *  none — it is the character itself. */
export function delimiterMark(char: string): ToggleableMark | null {
  return DELIMITER_MARKS[char] ?? null;
}

/** The mark a typed or IME-committed string applies over selected words:
 *  a single delimiter (`·`, `` ` ``, `＊`, `～`…), an auto-paired double
 *  delimiter (`··`, `` `` ``, `～～`…), or an IME that wraps the selection
 *  directly (`·words·`, `` `words` ``…). */
export function selectionDelimiterMark(data: string, selectedWords?: string): ToggleableMark | null {
  const single = delimiterMark(data);
  if (single) return single;
  if (data.length === 2) {
    const first = delimiterMark(data[0]);
    const second = delimiterMark(data[1]);
    if (first && first === second) return first;
  }
  if (selectedWords && data.length === selectedWords.length + 2 && data.slice(1, -1) === selectedWords) {
    const first = delimiterMark(data[0]);
    const last = delimiterMark(data[data.length - 1]);
    if (first && first === last) return first;
  }
  return null;
}

/** Whether the character opens a `[[` page mention over a selection: `[` or
 *  the full-width `【` / `［` a Chinese keyboard types for it. */
export function mentionOpener(char: string): boolean {
  return char === "[" || char === "\u3010" || char === "\uff3b"; // 【, ［
}

/** Whether a typed or IME-committed string opens a `[[` page mention over
 *  selected words: `[` / `【` / `［`, auto-paired `[]` / `【】` / `［］`, or an
 *  IME that wraps the selected words directly into `[words]` / `【words】` /
 *  `［words］`. */
export function selectionMentionOpener(data: string, selectedWords?: string): boolean {
  if (
    data === "[" || data === "\u3010" || data === "\uff3b"
    || data === "[]" || data === "\u3010\u3011" || data === "\uff3b\uff3d"
  ) return true;
  return Boolean(selectedWords) && (
    data === `[${selectedWords}]`
    || data === `\u3010${selectedWords}\u3011`
    || data === `\uff3b${selectedWords}\uff3d`
  );
}

/** Whether selected words can stand as a `[[` mention's opening query — the
 *  same rules `mentionQueryAt`'s `menuQuery` holds a live `[[` query to (no
 *  leading or doubled spaces, no line break or word joiner, within its 60
 *  characters) plus the mention's own "no `]`". Words that fail are replaced
 *  by the typed bracket like anything else selected. */
export function wordsCanQueryMention(words: string): boolean {
  return words.length > 0 && words.length <= 60 && !words.includes("]") && !words.includes("】") && !words.includes("］") && !/[\s\u00a0]{2}|\n|\u2063/.test(words) && !/^[\s\u00a0]/.test(words);
}
