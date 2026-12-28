import { cleanMarks, compactTextOps, deepEqual, marksDelta } from "./rich-text";
import type { JsonRecord, Marks, RichText, TextStep } from "./types";

/**
 * Zero-dependency Myers O(ND) diff over Unicode code-point / embed atoms.
 * Never splits UTF-16 surrogate pairs and degrades gracefully to bounded replace
 * on pathological huge pastes.
 */

type Atom =
  | { kind: "text"; text: string; marks: Marks }
  | { kind: "embed"; embed: JsonRecord; marks: Marks };

type DiffChunk =
  | { kind: "equal"; aStart: number; bStart: number; count: number }
  | { kind: "delete"; aStart: number; count: number }
  | { kind: "insert"; bStart: number; count: number };

const MAX_MYERS_D = 512;

/** Split a RichText array into Unicode code-point / embed atoms (never splits surrogate pairs). */
function toAtoms(runs: RichText): Atom[] {
  const atoms: Atom[] = [];
  for (const run of runs) {
    if (run.embed !== undefined && run.embed && typeof run.embed === "object") {
      atoms.push({ kind: "embed", embed: structuredClone(run.embed), marks: cleanMarks(run.marks, true) });
    } else if (typeof run.text === "string" && run.text.length > 0) {
      const marks = cleanMarks(run.marks, false);
      for (const ch of run.text) {
        atoms.push({ kind: "text", text: ch, marks });
      }
    }
  }
  return atoms;
}

function atomLength(atom: Atom): number {
  return atom.kind === "text" ? atom.text.length : 1;
}

function sameAtomValue(left: Atom, right: Atom): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "text" && right.kind === "text") return left.text === right.text;
  if (left.kind === "embed" && right.kind === "embed") return deepEqual(left.embed, right.embed);
  return false;
}

function pushMergedChunk(list: DiffChunk[], item: DiffChunk): void {
  const prev = list.at(-1);
  if (!prev || prev.kind !== item.kind) {
    list.push(item);
    return;
  }
  if (
    prev.kind === "equal" &&
    item.kind === "equal" &&
    item.aStart + item.count === prev.aStart &&
    item.bStart + item.count === prev.bStart
  ) {
    prev.aStart = item.aStart;
    prev.bStart = item.bStart;
    prev.count += item.count;
    return;
  }
  if (prev.kind === "delete" && item.kind === "delete" && item.aStart + item.count === prev.aStart) {
    prev.aStart = item.aStart;
    prev.count += item.count;
    return;
  }
  if (prev.kind === "insert" && item.kind === "insert" && item.bStart + item.count === prev.bStart) {
    prev.bStart = item.bStart;
    prev.count += item.count;
    return;
  }
  list.push(item);
}

function backtrackMyers(
  trace: readonly Int32Array[],
  foundD: number,
  offset: number,
  midAStart: number,
  midBStart: number,
  midN: number,
  midM: number,
): DiffChunk[] {
  const midChunks: DiffChunk[] = [];
  let x = midN;
  let y = midM;
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && prevV[offset + k - 1] < prevV[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      pushMergedChunk(midChunks, { kind: "equal", aStart: midAStart + x, bStart: midBStart + y, count: 1 });
    }
    if (x === prevX) {
      y -= 1;
      pushMergedChunk(midChunks, { kind: "insert", bStart: midBStart + y, count: 1 });
    } else {
      x -= 1;
      pushMergedChunk(midChunks, { kind: "delete", aStart: midAStart + x, count: 1 });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    pushMergedChunk(midChunks, { kind: "equal", aStart: midAStart + x, bStart: midBStart + y, count: 1 });
  }
  midChunks.reverse();
  return midChunks;
}

/**
 * Zero-dependency Myers O(ND) diff over arbitrary arrays with a bounded edit-distance
 * fallback so pathological huge pastes stay sub-millisecond.
 */
function myersDiff<T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean): DiffChunk[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return [{ kind: "insert", bStart: 0, count: m }];
  if (m === 0) return [{ kind: "delete", aStart: 0, count: n }];

  // Fast O(N) common prefix & suffix trim.
  let prefix = 0;
  while (prefix < n && prefix < m && eq(a[prefix], b[prefix])) prefix += 1;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && eq(a[n - 1 - suffix], b[m - 1 - suffix])) suffix += 1;

  const chunks: DiffChunk[] = [];
  if (prefix > 0) chunks.push({ kind: "equal", aStart: 0, bStart: 0, count: prefix });

  const midAStart = prefix;
  const midBStart = prefix;
  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;

  if (midN === 0 && midM > 0) {
    chunks.push({ kind: "insert", bStart: midBStart, count: midM });
  } else if (midM === 0 && midN > 0) {
    chunks.push({ kind: "delete", aStart: midAStart, count: midN });
  } else if (midN > 0 && midM > 0) {
    const maxD = Math.min(midN + midM, MAX_MYERS_D);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d += 1) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
        let y = x - k;
        while (x < midN && y < midM && eq(a[midAStart + x], b[midBStart + y])) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        if (x >= midN && y >= midM) {
          foundD = d;
          break;
        }
      }
      if (foundD >= 0) break;
    }

    if (foundD < 0) {
      // Edit distance exceeded bound: clean replace of the middle region.
      chunks.push({ kind: "delete", aStart: midAStart, count: midN });
      chunks.push({ kind: "insert", bStart: midBStart, count: midM });
    } else {
      for (const chunk of backtrackMyers(trace, foundD, offset, midAStart, midBStart, midN, midM)) {
        chunks.push(chunk);
      }
    }
  }

  if (suffix > 0) chunks.push({ kind: "equal", aStart: n - suffix, bStart: m - suffix, count: suffix });
  return chunks;
}

/**
 * Compute minimal TextSteps turning `before` into `after`:
 * - O(N) prefix/suffix fast path for ordinary typing/deletion/format toggles
 * - Myers O(ND) diff for disjoint edits (spellcheck, linkify, paste)
 * - Unicode code-point atoms guarantee UTF-16 surrogate pairs are never split.
 */
export function diffRichText(before: RichText, after: RichText): TextStep[] {
  const a = toAtoms(before);
  const b = toAtoms(after);
  const chunks = myersDiff(a, b, sameAtomValue);
  const ops: TextStep[] = [];

  for (const chunk of chunks) {
    if (chunk.kind === "equal") {
      for (let i = 0; i < chunk.count; i += 1) {
        const left = a[chunk.aStart + i];
        const right = b[chunk.bStart + i];
        const delta = marksDelta(left.marks, right.marks);
        ops.push(delta ? { retain: atomLength(left), marks: delta } : { retain: atomLength(left) });
      }
    } else if (chunk.kind === "delete") {
      let delLen = 0;
      for (let i = 0; i < chunk.count; i += 1) delLen += atomLength(a[chunk.aStart + i]);
      ops.push({ delete: delLen });
    } else if (chunk.kind === "insert") {
      for (let i = 0; i < chunk.count; i += 1) {
        const atom = b[chunk.bStart + i];
        if (atom.kind === "text") {
          ops.push(Object.keys(atom.marks).length ? { insert: atom.text, marks: atom.marks } : { insert: atom.text });
        } else {
          ops.push(
            Object.keys(atom.marks).length
              ? { insert: { embed: atom.embed }, marks: atom.marks }
              : { insert: { embed: atom.embed } },
          );
        }
      }
    }
  }

  return compactTextOps(ops);
}
