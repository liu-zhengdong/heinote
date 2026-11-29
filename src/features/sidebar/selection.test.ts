import { describe, expect, it } from "vitest";
import { newPage } from "../../core/block-tree";
import type { NotePage } from "../../core/types";
import {
  partitionBatchRoots,
  resolveSelectedSubtrees,
  selectRange,
  stepTreeSelection,
  toggleItemSelection,
} from "./selection";

function makePage(id: string, parentId: string | null = null, extra: Partial<NotePage> = {}): NotePage {
  return {
    ...newPage(id, "document", parentId, { now: "2026-11-29T00:00:00.000Z", author: "tester" }, `${id}-b1`),
    title: id,
    ...extra,
  };
}

describe("sidebar selection helpers", () => {
  it("selects forward and backward ranges and falls back cleanly when anchor is missing", () => {
    const order = ["p1", "p2", "p3", "p4", "p5"];

    const forward = selectRange(order, "p2", "p4", new Set(), false);
    expect([...forward.selection]).toEqual(["p2", "p3", "p4"]);
    expect(forward.anchor).toBe("p2");

    const backward = selectRange(order, "p4", "p2", new Set(), false);
    expect([...backward.selection]).toEqual(["p2", "p3", "p4"]);
    expect(backward.anchor).toBe("p4");

    const additive = selectRange(order, "p4", "p5", new Set(["p1", "p2"]), true);
    expect([...additive.selection]).toEqual(["p1", "p2", "p4", "p5"]);

    const staleAnchor = selectRange(order, "collapsed-hidden", "p3", new Set(), false);
    expect([...staleAnchor.selection]).toEqual(["p3"]);
    expect(staleAnchor.anchor).toBe("p3");
  });

  it("toggles items and updates anchor", () => {
    const first = toggleItemSelection(new Set(["p1"]), "p3");
    expect([...first.selection]).toEqual(["p1", "p3"]);
    expect(first.anchor).toBe("p3");

    const second = toggleItemSelection(first.selection, "p1");
    expect([...second.selection]).toEqual(["p3"]);
    expect(second.anchor).toBe("p1");
  });

  it("steps keyboard Shift selection across the anchor and shrinks cleanly", () => {
    const order = ["p1", "p2", "p3", "p4"];

    const s1 = stepTreeSelection(order, "p2", "p2", 1, true, new Set(["p2"]));
    expect(s1?.focusId).toBe("p3");
    expect([...s1!.selection]).toEqual(["p2", "p3"]);
    expect(s1?.anchor).toBe("p2");

    const s2 = stepTreeSelection(order, s1!.focusId, s1!.anchor, 1, true, s1!.selection);
    expect(s2?.focusId).toBe("p4");
    expect([...s2!.selection]).toEqual(["p2", "p3", "p4"]);

    // Stepping back shrinks the range toward the anchor instead of leaving p4 selected.
    const s3 = stepTreeSelection(order, s2!.focusId, s2!.anchor, -1, true, s2!.selection);
    expect(s3?.focusId).toBe("p3");
    expect([...s3!.selection]).toEqual(["p2", "p3"]);

    // Stepping past the anchor flips the range to the other side of anchor.
    const s4 = stepTreeSelection(order, s3!.focusId, s3!.anchor, -1, true, s3!.selection);
    const s5 = stepTreeSelection(order, s4!.focusId, s4!.anchor, -1, true, s4!.selection);
    expect(s5?.focusId).toBe("p1");
    expect([...s5!.selection]).toEqual(["p1", "p2"]);
    expect(s5?.anchor).toBe("p2");
  });

  it("normalizes parent+child selections to outermost roots and counts collapsed/expanded descendants", () => {
    const pages: Record<string, NotePage> = {
      parent: makePage("parent", null),
      child1: makePage("child1", "parent"),
      grandchild: makePage("grandchild", "child1"),
      trashedChild: makePage("trashedChild", "parent", { archived: true }),
      sibling: makePage("sibling", null),
    };
    const visibleOrder = ["parent", "child1", "sibling"];

    const summary = resolveSelectedSubtrees(pages, visibleOrder, new Set(["child1", "parent", "sibling"]));
    expect(summary.roots).toEqual(["parent", "sibling"]);
    expect(summary.descendantCount).toBe(2); // child1 + grandchild (trashedChild excluded)
    expect(summary.totalAffected).toBe(4);

    const trashSummary = resolveSelectedSubtrees(
      pages,
      ["parent", "trashedChild"],
      new Set(["parent", "trashedChild"]),
      { includeTrashed: true },
    );
    expect(trashSummary.roots).toEqual(["parent"]);
    expect(trashSummary.totalAffected).toBe(4);
  });

  it("partitions mixed-permission selections without letting an ineligible parent swallow eligible children", () => {
    const pages: Record<string, NotePage> = {
      home: makePage("home", null),
      p1: makePage("p1", "home"),
      p1Child: makePage("p1Child", "p1"),
      p2: makePage("p2", "home"),
    };
    const result = partitionBatchRoots(pages, ["home", "p1", "p1Child", "p2"], (id) => id !== "home");
    expect(result.eligible).toEqual(["p1", "p2"]);
    expect(result.skipped).toEqual(["home"]);
    expect(result.eligibleAffected).toBe(3); // p1 + p1Child + p2
  });
});
