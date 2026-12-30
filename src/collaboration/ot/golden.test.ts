import { describe, expect, it } from "vitest";
import raw from "../../../tests/fixtures/ot-golden.json?raw";
import {
  applyPageOp, assertValidBlockTree, clonePageState, invertPageOp, pageStateFromRecords, parseFieldKey,
  rebaseClientState, recordsFromPageState, transformPageOps, transformSelection,
} from "./page";
import {
  applyTextOps, composeTextOps, diffRichText, invertTextOps, normalizeRichText, richTextLength,
  richTextPlain, transformTextPair, validateTextOps,
} from "./text";
import type { JsonRecord, PageOp, RichText, SelectionRange, TextStep } from "./types";

// Both runtimes check the same fixed wire values. Omitted keys, null and []
// are intentionally distinct in the fixture.
type Vector = { name: string; want: unknown } & (
  | { kind: "field"; field: string }
  | { kind: "text"; base: RichText; ops: TextStep[] }
  | { kind: "diff"; base: RichText; target: RichText }
  | { kind: "compose" | "pair"; base: RichText; left: TextStep[]; right: TextStep[] }
  | {
    kind: "page";
    page: JsonRecord & { id: string };
    blocks: { id: string; value: JsonRecord }[];
    history: PageOp[];
    incoming: PageOp[];
    replay?: boolean;
    selection?: SelectionRange;
    undo?: boolean;
  }
);

function evaluate(v: Vector): unknown {
  switch (v.kind) {
    case "field": return parseFieldKey(v.field);
    case "text": {
      const error = validateTextOps(v.base, v.ops);
      if (error) return error;
      const after = applyTextOps(v.base, v.ops);
      const inverse = invertTextOps(v.base, v.ops);
      expect(applyTextOps(after, inverse)).toEqual(normalizeRichText(v.base));
      return { length: richTextLength(v.base), plain: richTextPlain(v.base), after, inverse };
    }
    case "diff": {
      const ops = diffRichText(v.base, v.target);
      expect(applyTextOps(v.base, ops)).toEqual(normalizeRichText(v.target));
      return ops;
    }
    case "compose": {
      const ops = composeTextOps(v.left, v.right);
      const after = applyTextOps(v.base, ops);
      expect(after).toEqual(applyTextOps(applyTextOps(v.base, v.left), v.right));
      return { ops, after };
    }
    case "pair": {
      const [left, right] = transformTextPair(v.left, v.right);
      const after = applyTextOps(applyTextOps(v.base, v.left), right);
      expect(after).toEqual(applyTextOps(applyTextOps(v.base, v.right), left));
      return { left, right, after };
    }
    case "page": {
      const base = pageStateFromRecords(v.page.id, v.page, v.blocks);
      const state = clonePageState(base);
      const committed: PageOp[] = [];
      for (const op of v.history) {
        const { applied } = applyPageOp(state, op, v.replay ? "replay" : "materialize");
        if (applied) committed.push(applied);
      }
      const transformed = transformPageOps(v.incoming, committed);
      const inverses = [];
      const results = [];
      for (const op of transformed) {
        const prev = v.undo ? clonePageState(state) : undefined;
        const result = applyPageOp(state, op);
        if (prev && result.applied) inverses.push(invertPageOp(prev, result.applied));
        results.push(result);
      }
      assertValidBlockTree(state);
      const records = recordsFromPageState(state);
      const replay = clonePageState(base);
      for (const op of committed) applyPageOp(replay, op, "replay");
      for (const { applied } of results) if (applied) applyPageOp(replay, applied, "replay");
      expect(recordsFromPageState(replay)).toEqual(records);
      const rebased = rebaseClientState(base, committed, v.incoming, []);
      expect(recordsFromPageState(rebased.optimisticState)).toEqual(records);
      return {
        committed, transformed, results, records,
        ...(v.undo ? { inverses } : {}),
        ...(v.selection ? { selection: transformSelection(v.selection, committed) } : {}),
      };
    }
  }
}

describe("semantic OT wire parity with Go", () => {
  const vectors = JSON.parse(raw) as Vector[];
  it.each(vectors)("$kind / $name", (v) => {
    expect(JSON.parse(JSON.stringify(evaluate(v)))).toStrictEqual(v.want);
  });
});
