import { orderedBlocks } from "./block-tree";
import type { Block, BlockTree } from "./types";

const BULLETS = ["•", "◦", "▪"] as const;

/** Cycles list bullet glyphs by nesting depth (`•`, `◦`, `▪`). */
export function bulletFor(depth: number): string {
  return BULLETS[depth % BULLETS.length];
}

function romanize(value: number): string {
  const table: Array<[number, string]> = [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
  let remaining = value;
  let result = "";
  for (const [amount, symbol] of table) {
    while (remaining >= amount) {
      result += symbol;
      remaining -= amount;
    }
  }
  return result || "i";
}

/** Formats an ordered list marker by nesting depth (`1.`, `a.`, `i.`). */
export function numberFor(value: number, depth: number): string {
  if (depth % 3 === 1) return `${String.fromCharCode(96 + ((value - 1) % 26) + 1)}.`;
  if (depth % 3 === 2) return `${romanize(value)}.`;
  return `${value}.`;
}

export interface Rendered {
  /** A paragraph. (A block folded away is not drawn here at all: it is a
   *  sub-page's row in its page, for everyone.) */
  block: Block;
  depth: number;
  /** Position within the current run of numbered siblings. */
  index: number;
}

/** What the editor draws: paragraphs as rows, and blocks — pages shown in
 *  place, `page` nodes — as frames around the rows they hold. */
export type Item =
  | { kind: "row"; row: Rendered }
  | {
    kind: "page";
    page: Block;
    depth: number;
    items: Item[];
  };

/** Depth-first order of the lines (`rows`), with list numbering restarted
 *  whenever a run of numbered siblings is interrupted — and the same rows
 *  nested in the blocks that hold them (`items`), for drawing. A block is not
 *  a line of its own: its paragraphs sit at its depth and number on as if it
 *  were not there.
 *
 *  Nothing folds here. A block folded is folded for everyone: it is no longer
 *  drawn in place but stands on its row, as a sub-page does (composite.ts
 *  draws only the blocks whose rows are shown). */
export function layout(tree: BlockTree): { rows: Rendered[]; items: Item[] } {
  const rows: Rendered[] = [];
  const row = (block: Block, depth: number, index: number): Item => {
    const drawn = { block, depth, index };
    rows.push(drawn);
    return { kind: "row", row: drawn };
  };
  const visit = (parentId: string | null, depth: number, run: { value: number }): Item[] => {
    const items: Item[] = [];
    for (const block of orderedBlocks(tree, parentId)) {
      if (block.kind === "page") {
        items.push({ kind: "page", page: block, depth, items: visit(block.id, depth, run) });
        continue;
      }
      run.value = block.kind === "numbered" ? run.value + 1 : 0;
      items.push(row(block, depth, run.value));
      items.push(...visit(block.id, depth + 1, { value: 0 }));
    }
    return items;
  };
  return { rows, items: visit(null, 0, { value: 0 }) };
}
