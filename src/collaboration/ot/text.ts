import {
  applyMarkPatch,
  cleanMarks,
  cloneValue,
  compactTextOps,
  composeMarkPatches,
  deepEqual,
  hasKeys,
  isValidTextBoundary,
  marksDelta,
  normalizeRichText,
  richTextLength,
  sliceRichText,
  stepLength,
} from "./rich-text";
import type { MarkPatch, Marks, RichText, TextStep } from "./types";

export {
  canonicalJson,
  clampTextBoundary,
  cleanMarkPatch,
  cleanMarks,
  compactTextOps,
  concatRichText,
  deepEqual,
  isNoopTextOps,
  isValidTextBoundary,
  normalizeRichText,
  richTextLength,
  richTextPlain,
  sliceRichText,
  splitRichText,
  stepLength,
} from "./rich-text";
export { diffRichText } from "./text-diff";

/**
 * Zero-dependency rich-text OT algebra (apply, validate, compose, TP1 transform,
 * split/shift/invert, caret offset transform, and orphan run extraction).
 */

/** Apply TextSteps onto a RichText document in a single forward pass without pre-cloning runs. */
export function applyTextOps(runs: RichText, ops: readonly TextStep[]): RichText {
  const total = richTextLength(runs);
  const out: RichText = [];
  let cursor = 0;
  let runIdx = 0;
  let runOff = 0;

  const pushText = (text: string, marks: Marks) => {
    if (!text.length) return;
    const prev = out.at(-1);
    if (prev && prev.embed === undefined && typeof prev.text === "string" && deepEqual(prev.marks ?? {}, marks)) {
      prev.text += text;
    } else {
      out.push(hasKeys(marks) ? { text, marks } : { text });
    }
  };

  const advance = (len: number, emit: boolean, markPatch?: MarkPatch) => {
    let rem = len;
    while (rem > 0 && runIdx < runs.length) {
      const run = runs[runIdx];
      if (run.embed !== undefined && run.embed && typeof run.embed === "object") {
        if (emit) {
          const nextMarks = applyMarkPatch(run.marks ?? {}, markPatch, true);
          out.push(hasKeys(nextMarks) ? { embed: cloneValue(run.embed), marks: nextMarks } : { embed: cloneValue(run.embed) });
        }
        runIdx += 1; runOff = 0; rem -= 1;
      } else {
        const text = typeof run.text === "string" ? run.text : "";
        if (!text.length) { runIdx += 1; runOff = 0; continue; }
        const avail = text.length - runOff;
        const take = rem < avail ? rem : avail;
        if (emit && take > 0) {
          const piece = take === text.length && runOff === 0 ? text : text.slice(runOff, runOff + take);
          pushText(piece, applyMarkPatch(run.marks ?? {}, markPatch, false));
        }
        runOff += take;
        if (runOff >= text.length) { runIdx += 1; runOff = 0; }
        rem -= take;
      }
    }
  };

  for (const step of ops) {
    if ("retain" in step) {
      if (step.retain < 0 || cursor + step.retain > total) {
        throw new Error(`Text op retain(${step.retain}) exceeds document length ${total} at ${cursor}`);
      }
      advance(step.retain, true, step.marks);
      cursor += step.retain;
    } else if ("delete" in step) {
      if (step.delete < 0 || cursor + step.delete > total) {
        throw new Error(`Text op delete(${step.delete}) exceeds document length ${total} at ${cursor}`);
      }
      advance(step.delete, false);
      cursor += step.delete;
    } else if ("insert" in step) {
      if (typeof step.insert === "string") pushText(step.insert, cleanMarks(step.marks, false));
      else {
        const marks = cleanMarks(step.marks, true);
        out.push(hasKeys(marks) ? { embed: cloneValue(step.insert.embed), marks } : { embed: cloneValue(step.insert.embed) });
      }
    }
  }
  if (cursor < total) advance(total - cursor, true);
  return out;
}

/** Validate that a sequence of TextSteps stays within `runs` and never splits a UTF-16 surrogate pair. */
export function validateTextOps(runs: RichText, ops: readonly TextStep[]): string | null {
  const total = richTextLength(runs);
  let cursor = 0;
  for (const step of ops) {
    if ("retain" in step) {
      if (!Number.isInteger(step.retain) || step.retain < 0) return "retain 必须是非负整数。";
      if (cursor + step.retain > total) return "文字范围超出段落。";
      if (!isValidTextBoundary(runs, cursor) || !isValidTextBoundary(runs, cursor + step.retain)) {
        return "文字范围不能切开 emoji 字符。";
      }
      cursor += step.retain;
    } else if ("delete" in step) {
      if (!Number.isInteger(step.delete) || step.delete < 0) return "delete 必须是非负整数。";
      if (cursor + step.delete > total) return "文字范围超出段落。";
      if (!isValidTextBoundary(runs, cursor) || !isValidTextBoundary(runs, cursor + step.delete)) {
        return "文字范围不能切开 emoji 字符。";
      }
      cursor += step.delete;
    } else if ("insert" in step) {
      if (!isValidTextBoundary(runs, cursor)) return "文字插入位置不能切开 emoji 字符。";
    }
  }
  return null;
}

/** Step iterator allowing partial consumption of retain/delete/string-insert steps. */
class StepCursor {
  private index = 0;
  private offset = 0;
  constructor(private readonly ops: readonly TextStep[]) {}

  hasNext(): boolean {
    return this.index < this.ops.length;
  }

  peekLength(): number {
    const step = this.ops[this.index];
    if (!step) return Infinity;
    return stepLength(step) - this.offset;
  }

  peekType(): "retain" | "insert" | "delete" | "eof" {
    const step = this.ops[this.index];
    if (!step) return "eof";
    if ("retain" in step) return "retain";
    if ("insert" in step) return "insert";
    return "delete";
  }

  take(max = Infinity): TextStep {
    const step = this.ops[this.index];
    if (!step) return { retain: max };
    const total = stepLength(step);
    const remaining = total - this.offset;
    const size = Math.min(remaining, max);
    const start = this.offset;
    if (size === remaining) {
      this.index += 1;
      this.offset = 0;
    } else {
      this.offset += size;
    }
    if ("retain" in step) return step.marks ? { retain: size, marks: cloneValue(step.marks) } : { retain: size };
    if ("delete" in step) return { delete: size };
    if (typeof step.insert === "string") {
      const piece = step.insert.slice(start, start + size);
      return step.marks ? { insert: piece, marks: cloneValue(step.marks) } : { insert: piece };
    }
    return step.marks
      ? { insert: { embed: cloneValue(step.insert.embed) }, marks: cloneValue(step.marks) }
      : { insert: { embed: cloneValue(step.insert.embed) } };
  }
}

/**
 * Compose two sequential TextStep lists:
 * `applyTextOps(applyTextOps(doc, a), b) === applyTextOps(doc, composeTextOps(a, b))`.
 */
export function composeTextOps(a: readonly TextStep[], b: readonly TextStep[]): TextStep[] {
  const iterA = new StepCursor(compactTextOps(a));
  const iterB = new StepCursor(compactTextOps(b));
  const out: TextStep[] = [];

  while (iterA.hasNext() || iterB.hasNext()) {
    if (iterB.peekType() === "insert") {
      out.push(iterB.take());
    } else if (iterA.peekType() === "delete") {
      out.push(iterA.take());
    } else {
      const len = Math.min(iterA.peekLength(), iterB.peekLength());
      const stepA = iterA.take(len);
      const stepB = iterB.take(len);
      if ("retain" in stepB) {
        if ("retain" in stepA) {
          const marks = composeMarkPatches(stepA.marks, stepB.marks);
          out.push(marks ? { retain: len, marks } : { retain: len });
        } else if ("insert" in stepA) {
          const isEmbed = typeof stepA.insert !== "string";
          const marks = applyMarkPatch(cleanMarks(stepA.marks, isEmbed), stepB.marks, isEmbed);
          out.push(Object.keys(marks).length ? { insert: stepA.insert, marks } : { insert: stepA.insert });
        }
      } else if ("delete" in stepB) {
        if ("retain" in stepA) out.push({ delete: len });
        // If stepA was insert and stepB deletes it, they cancel out.
      }
    }
  }
  return compactTextOps(out);
}

/**
 * Symmetric TP1 text transformation:
 * `left` is the earlier (server-committed) op; `right` is the later concurrent op.
 * Returns `[leftPrime, rightPrime]` such that:
 * `apply(apply(S, left), rightPrime) === apply(apply(S, right), leftPrime)`.
 *
 * Tie-break rules:
 * - Same-position inserts: `left` comes before `right`.
 * - Same-key concurrent marks on overlapping retains: `right` (later commit) wins;
 *   disjoint mark keys both survive.
 */
export function transformTextPair(
  left: readonly TextStep[],
  right: readonly TextStep[],
): [TextStep[], TextStep[]] {
  const iterL = new StepCursor(compactTextOps(left));
  const iterR = new StepCursor(compactTextOps(right));
  const leftPrime: TextStep[] = [];
  const rightPrime: TextStep[] = [];

  while (iterL.hasNext() || iterR.hasNext()) {
    if (iterL.peekType() === "insert") {
      const stepL = iterL.take();
      leftPrime.push(stepL);
      rightPrime.push({ retain: stepLength(stepL) });
      continue;
    }
    if (iterR.peekType() === "insert") {
      const stepR = iterR.take();
      rightPrime.push(stepR);
      leftPrime.push({ retain: stepLength(stepR) });
      continue;
    }

    const len = Math.min(iterL.peekLength(), iterR.peekLength());
    const stepL = iterL.take(len);
    const stepR = iterR.take(len);

    if ("delete" in stepL && "delete" in stepR) {
      // Both deleted the exact same range.
      continue;
    }
    if ("delete" in stepL) {
      leftPrime.push({ delete: len });
      continue;
    }
    if ("delete" in stepR) {
      rightPrime.push({ delete: len });
      continue;
    }
    if ("retain" in stepL && "retain" in stepR) {
      // Right wins on overlapping mark keys so both sides converge identically.
      let lMarks: MarkPatch | undefined;
      if (stepL.marks) {
        for (const key in stepL.marks) {
          if (Object.hasOwn(stepL.marks, key) && (!stepR.marks || !(key in stepR.marks))) {
            lMarks ??= {};
            lMarks[key] = cloneValue(stepL.marks[key]);
          }
        }
      }
      leftPrime.push(lMarks ? { retain: len, marks: lMarks } : { retain: len });
      rightPrime.push(stepR.marks ? { retain: len, marks: cloneValue(stepR.marks) } : { retain: len });
    }
  }

  return [compactTextOps(leftPrime), compactTextOps(rightPrime)];
}

/**
 * Transform a text op against a concurrent split at `splitOffset`.
 *
 * Returns:
 * - `leftOps`: operations targeting the left block (`0..splitOffset`)
 * - `rightOps`: operations targeting the newly split right block (re-indexed from 0)
 * - `nextSplitOffset`: transformed split offset if `ops` ran BEFORE the split (TP1 dual)
 *
 * Tie-break rule: insertions at exactly `splitOffset` stay at the end of the left block,
 * and `nextSplitOffset` shifts right past them so both execution orders converge identically.
 */
export function splitTextOpsAt(
  ops: readonly TextStep[],
  splitOffset: number,
): { leftOps: TextStep[]; rightOps: TextStep[]; nextSplitOffset: number } {
  const leftOps: TextStep[] = [];
  const rightOps: TextStep[] = [];
  let oldPos = 0;
  let nextSplitOffset = splitOffset;

  for (const step of compactTextOps(ops)) {
    if ("insert" in step) {
      const len = stepLength(step);
      if (oldPos <= splitOffset) {
        leftOps.push(structuredClone(step));
        nextSplitOffset += len;
      } else {
        rightOps.push(structuredClone(step));
      }
      continue;
    }

    const len = stepLength(step);
    const stepEnd = oldPos + len;

    if (stepEnd <= splitOffset) {
      leftOps.push(structuredClone(step));
      if ("delete" in step) nextSplitOffset -= len;
    } else if (oldPos >= splitOffset) {
      rightOps.push(structuredClone(step));
    } else {
      // Crosses splitOffset: partition cleanly into left and right portions.
      const leftLen = splitOffset - oldPos;
      const rightLen = len - leftLen;
      if ("retain" in step) {
        leftOps.push(step.marks ? { retain: leftLen, marks: structuredClone(step.marks) } : { retain: leftLen });
        rightOps.push(step.marks ? { retain: rightLen, marks: structuredClone(step.marks) } : { retain: rightLen });
      } else if ("delete" in step) {
        leftOps.push({ delete: leftLen });
        rightOps.push({ delete: rightLen });
        nextSplitOffset -= leftLen;
      }
    }
    oldPos = stepEnd;
  }

  return {
    leftOps: compactTextOps(leftOps),
    rightOps: compactTextOps(rightOps),
    nextSplitOffset: Math.max(0, nextSplitOffset),
  };
}

/** Shift a TextStep list right by `offset` (used when re-homing text ops after a merge). */
export function shiftTextOps(ops: readonly TextStep[], offset: number): TextStep[] {
  const compact = compactTextOps(ops);
  if (!compact.length || offset <= 0) return compact;
  return compactTextOps([{ retain: offset }, ...compact]);
}

/**
 * Invert `ops` applied to `before` so `applyTextOps(applyTextOps(before, ops), inv) === before`.
 */
export function invertTextOps(before: RichText, ops: readonly TextStep[]): TextStep[] {
  const normalized = normalizeRichText(before);
  const inv: TextStep[] = [];
  let cursor = 0;

  for (const step of compactTextOps(ops)) {
    if ("insert" in step) {
      inv.push({ delete: stepLength(step) });
    } else if ("delete" in step) {
      const removed = sliceRichText(normalized, cursor, cursor + step.delete);
      for (const run of removed) {
        if (run.embed !== undefined) {
          const marks = cleanMarks(run.marks, true);
          inv.push(
            Object.keys(marks).length
              ? { insert: { embed: structuredClone(run.embed) }, marks }
              : { insert: { embed: structuredClone(run.embed) } },
          );
        } else if (typeof run.text === "string" && run.text.length) {
          const marks = cleanMarks(run.marks, false);
          inv.push(Object.keys(marks).length ? { insert: run.text, marks } : { insert: run.text });
        }
      }
      cursor += step.delete;
    } else if ("retain" in step) {
      if (!step.marks) {
        inv.push({ retain: step.retain });
      } else {
        const sliced = sliceRichText(normalized, cursor, cursor + step.retain);
        for (const run of sliced) {
          const isEmbed = run.embed !== undefined;
          const runLen = isEmbed ? 1 : (typeof run.text === "string" ? run.text.length : 0);
          const prevMarks = cleanMarks(run.marks, isEmbed);
          const nextMarks = applyMarkPatch(prevMarks, step.marks, isEmbed);
          const revert = marksDelta(nextMarks, prevMarks);
          inv.push(revert ? { retain: runLen, marks: revert } : { retain: runLen });
        }
      }
      cursor += step.retain;
    }
  }

  return compactTextOps(inv);
}

/** Transform a UTF-16 caret/anchor offset across `ops`. */
export function transformTextOffset(offset: number, ops: readonly TextStep[], bias: "left" | "right" = "right"): number {
  let oldPos = 0;
  let newPos = 0;
  for (const step of compactTextOps(ops)) {
    if ("insert" in step) {
      const len = stepLength(step);
      if (oldPos < offset || (oldPos === offset && bias === "right")) {
        newPos += len;
      } else {
        return newPos;
      }
      continue;
    }
    const len = stepLength(step);
    if ("retain" in step) {
      if (oldPos + len > offset || (oldPos + len === offset && bias === "left")) {
        return newPos + (offset - oldPos);
      }
      oldPos += len;
      newPos += len;
    } else if ("delete" in step) {
      if (oldPos + len > offset) {
        return newPos;
      }
      oldPos += len;
      if (oldPos === offset && bias === "left") {
        return newPos;
      }
    }
  }
  return newPos + Math.max(0, offset - oldPos);
}

/** Extract only inserted runs from a list of TextSteps (for orphan text preservation). */
export function extractInsertedRuns(ops: readonly TextStep[]): RichText {
  const out: RichText = [];
  for (const step of ops) {
    if (!("insert" in step)) continue;
    if (typeof step.insert === "string") {
      if (!step.insert.length) continue;
      const marks = cleanMarks(step.marks, false);
      out.push(Object.keys(marks).length ? { text: step.insert, marks } : { text: step.insert });
    } else {
      const marks = cleanMarks(step.marks, true);
      out.push(
        Object.keys(marks).length
          ? { embed: structuredClone(step.insert.embed), marks }
          : { embed: structuredClone(step.insert.embed) },
      );
    }
  }
  return normalizeRichText(out);
}
