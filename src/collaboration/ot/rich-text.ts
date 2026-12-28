import type { MarkPatch, Marks, RichText, TextStep } from "./types";

/**
 * Rich-text data model, UTF-16 boundary invariants, mark algebra, and step compaction.
 *
 * Coordinate system:
 * - Every offset and step length is measured in UTF-16 code units, matching
 *   JavaScript `string.length`, DOM selection offsets, and Agent API indices.
 * - Every embed run (mention / image) has length 1.
 * - Boundary checks never split a UTF-16 surrogate pair.
 * - Mention embeds never carry `code` or `link` marks (`src/core/inline-content.ts`).
 */

const MENTION_FORBIDDEN_MARKS = new Set(["code", "link"]);

export function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(cloneValue) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const key in value as Record<string, unknown>) {
    if (Object.hasOwn(value as object, key)) out[key] = cloneValue((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

export function hasKeys(obj: Record<string, unknown>): boolean {
  for (const key in obj) if (Object.hasOwn(obj, key)) return true;
  return false;
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return Number.isNaN(left) && Number.isNaN(right);
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) if (!deepEqual(left[i], right[i])) return false;
    return true;
  }
  if (Array.isArray(right)) return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  let aCount = 0, bCount = 0;
  for (const key in a) {
    if (!Object.hasOwn(a, key) || a[key] === undefined) continue;
    aCount += 1;
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  for (const key in b) if (Object.hasOwn(b, key) && b[key] !== undefined) bCount += 1;
  return aCount === bCount;
}

export function cleanMarks(value?: Marks | MarkPatch, isEmbed = false): Marks {
  if (!value) return {};
  const result: Marks = {};
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const item = value[key];
    if (item !== undefined && item !== null && item !== false && (!isEmbed || !MENTION_FORBIDDEN_MARKS.has(key))) {
      result[key] = cloneValue(item);
    }
  }
  return result;
}

export function cleanMarkPatch(value?: MarkPatch): MarkPatch | undefined {
  if (!value) return undefined;
  let result: MarkPatch | undefined;
  for (const key in value) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      (result ??= {})[key] = value[key] === null || value[key] === false ? null : cloneValue(value[key]);
    }
  }
  return result;
}

export function applyMarkPatch(base: Marks, patch?: MarkPatch, isEmbed = false): Marks {
  const next = cleanMarks(base, isEmbed);
  if (!patch) return next;
  for (const key in patch) {
    if (!Object.hasOwn(patch, key)) continue;
    const item = patch[key];
    if (item === null || item === false || item === undefined) delete next[key];
    else if (!isEmbed || !MENTION_FORBIDDEN_MARKS.has(key)) next[key] = cloneValue(item);
  }
  return next;
}

export function composeMarkPatches(first?: MarkPatch, second?: MarkPatch): MarkPatch | undefined {
  if (!first && !second) return undefined;
  let merged: MarkPatch | undefined;
  if (first) {
    for (const key in first) {
      if (Object.hasOwn(first, key) && first[key] !== undefined) (merged ??= {})[key] = cloneValue(first[key]);
    }
  }
  if (second) {
    for (const key in second) {
      if (Object.hasOwn(second, key) && second[key] !== undefined) {
        (merged ??= {})[key] = second[key] === null || second[key] === false ? null : cloneValue(second[key]);
      }
    }
  }
  return merged;
}

export function marksDelta(before: Marks, after: Marks): MarkPatch | undefined {
  const delta: MarkPatch = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (!deepEqual(before[key], after[key])) {
      delta[key] = after[key] === undefined ? null : structuredClone(after[key]);
    }
  }
  return Object.keys(delta).length ? delta : undefined;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Length of a RichText array in UTF-16 code units (embeds = 1). */
export function richTextLength(runs: RichText): number {
  let total = 0;
  for (const run of runs) {
    if (run.embed !== undefined) total += 1;
    else if (typeof run.text === "string") total += run.text.length;
  }
  return total;
}

/** Plain text representation matching `inlinePlainText` (embeds become U+2063). */
export function richTextPlain(runs: RichText): string {
  let out = "";
  for (const run of runs) {
    if (run.embed !== undefined) out += "\u2063";
    else if (typeof run.text === "string") out += run.text;
  }
  return out;
}

/** Validate that `offset` is within `[0, length]` and does not split a surrogate pair. */
export function isValidTextBoundary(runs: RichText, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0) return false;
  let pos = 0;
  for (const run of runs) {
    if (run.embed !== undefined) {
      if (offset === pos) return true;
      pos += 1;
      continue;
    }
    const text = typeof run.text === "string" ? run.text : "";
    if (offset >= pos && offset <= pos + text.length) {
      const local = offset - pos;
      if (local > 0 && local < text.length) {
        if (isHighSurrogate(text.charCodeAt(local - 1)) && isLowSurrogate(text.charCodeAt(local))) {
          return false;
        }
      }
      return true;
    }
    pos += text.length;
  }
  return offset === pos;
}

/** Clamp an offset to `[0, length]` and nudge left if it would split a surrogate pair. */
export function clampTextBoundary(runs: RichText, offset: number): number {
  const plain = richTextPlain(runs);
  let clamped = Math.max(0, Math.min(plain.length, Math.trunc(offset)));
  if (
    clamped > 0 &&
    clamped < plain.length &&
    isHighSurrogate(plain.charCodeAt(clamped - 1)) &&
    isLowSurrogate(plain.charCodeAt(clamped))
  ) {
    clamped -= 1;
  }
  return clamped;
}

/** Normalize RichText: coalesce adjacent text runs with identical marks, drop empty runs, clean mention marks. */
export function normalizeRichText(runs: RichText): RichText {
  const out: RichText = [];
  for (const run of runs) {
    if (run.embed !== undefined && run.embed && typeof run.embed === "object") {
      const marks = cleanMarks(run.marks, true);
      out.push(hasKeys(marks) ? { embed: cloneValue(run.embed), marks } : { embed: cloneValue(run.embed) });
      continue;
    }
    if (typeof run.text !== "string" || !run.text.length) continue;
    const marks = cleanMarks(run.marks, false);
    const prev = out.at(-1);
    if (prev && prev.embed === undefined && typeof prev.text === "string" && deepEqual(prev.marks ?? {}, marks)) {
      prev.text += run.text;
    } else {
      out.push(hasKeys(marks) ? { text: run.text, marks } : { text: run.text });
    }
  }
  return out;
}

/** Slice a RichText array by UTF-16 range `[start, end)`. */
export function sliceRichText(runs: RichText, start: number, end = richTextLength(runs)): RichText {
  const from = Math.max(0, start);
  const to = Math.max(from, end);
  if (from === to) return [];
  const out: RichText = [];
  let pos = 0;
  for (const run of runs) {
    if (run.embed !== undefined) {
      if (pos >= from && pos < to) {
        const marks = cleanMarks(run.marks, true);
        out.push(Object.keys(marks).length ? { embed: structuredClone(run.embed), marks } : { embed: structuredClone(run.embed) });
      }
      pos += 1;
      continue;
    }
    const text = typeof run.text === "string" ? run.text : "";
    const runEnd = pos + text.length;
    if (runEnd > from && pos < to) {
      const piece = text.slice(Math.max(0, from - pos), Math.min(text.length, to - pos));
      if (piece) {
        const marks = cleanMarks(run.marks, false);
        out.push(Object.keys(marks).length ? { text: piece, marks } : { text: piece });
      }
    }
    pos = runEnd;
  }
  return normalizeRichText(out);
}

export function splitRichText(runs: RichText, offset: number): [RichText, RichText] {
  const total = richTextLength(runs);
  const at = clampTextBoundary(runs, offset);
  return [sliceRichText(runs, 0, at), sliceRichText(runs, at, total)];
}

export function concatRichText(left: RichText, right: RichText): RichText {
  return normalizeRichText([...left, ...right]);
}

export function stepLength(step: TextStep): number {
  if ("retain" in step) return step.retain;
  if ("delete" in step) return step.delete;
  return typeof step.insert === "string" ? step.insert.length : 1;
}

/** Normalize and compact a list of TextSteps: merge adjacent compatible ops and trim trailing plain retains. */
export function compactTextOps(ops: readonly TextStep[]): TextStep[] {
  const out: TextStep[] = [];
  for (const raw of ops) {
    if ("retain" in raw) {
      if (raw.retain <= 0) continue;
      const marks = cleanMarkPatch(raw.marks);
      const prev = out.at(-1);
      if (prev && "retain" in prev && deepEqual(prev.marks ?? null, marks ?? null)) {
        prev.retain += raw.retain;
      } else {
        out.push(marks ? { retain: raw.retain, marks } : { retain: raw.retain });
      }
    } else if ("delete" in raw) {
      if (raw.delete <= 0) continue;
      const prev = out.at(-1);
      if (prev && "delete" in prev) prev.delete += raw.delete;
      else out.push({ delete: raw.delete });
    } else if ("insert" in raw) {
      if (typeof raw.insert === "string") {
        if (!raw.insert.length) continue;
        const marks = cleanMarks(raw.marks, false);
        const prev = out.at(-1);
        if (prev && "insert" in prev && typeof prev.insert === "string" && deepEqual(prev.marks ?? {}, marks)) {
          prev.insert += raw.insert;
        } else {
          out.push(hasKeys(marks) ? { insert: raw.insert, marks } : { insert: raw.insert });
        }
      } else {
        const marks = cleanMarks(raw.marks, true);
        const embed = cloneValue(raw.insert.embed);
        out.push(hasKeys(marks) ? { insert: { embed }, marks } : { insert: { embed } });
      }
    }
  }
  while (out.length) {
    const last = out[out.length - 1];
    if ("retain" in last && !last.marks) out.pop();
    else break;
  }
  return out;
}

export function isNoopTextOps(ops: readonly TextStep[]): boolean {
  return compactTextOps(ops).length === 0;
}
