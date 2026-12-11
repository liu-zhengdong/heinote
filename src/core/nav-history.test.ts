import { describe, expect, it } from "vitest";
import { canStepNav, emptyNavStack, recordNav, stepNav } from "./nav-history";

describe("nav-history", () => {
  it("records visits, steps back/forward, and truncates forward branch on new navigation", () => {
    let s = emptyNavStack();
    expect(canStepNav(s, -1)).toBe(false);
    expect(canStepNav(s, 1)).toBe(false);

    s = recordNav(s, "p1");
    expect(s).toEqual({ entries: ["p1"], index: 0 });
    expect(canStepNav(s, -1)).toBe(false);

    // Consecutive duplicate is a no-op
    expect(recordNav(s, "p1")).toBe(s);

    s = recordNav(s, "p2");
    s = recordNav(s, "p3");
    expect(s).toEqual({ entries: ["p1", "p2", "p3"], index: 2 });
    expect(canStepNav(s, -1)).toBe(true);
    expect(canStepNav(s, 1)).toBe(false);

    const back1 = stepNav(s, -1);
    expect(back1).toEqual({ stack: { entries: ["p1", "p2", "p3"], index: 1 }, pageId: "p2" });
    s = back1!.stack;
    expect(canStepNav(s, -1)).toBe(true);
    expect(canStepNav(s, 1)).toBe(true);

    const fwd1 = stepNav(s, 1);
    expect(fwd1).toEqual({ stack: { entries: ["p1", "p2", "p3"], index: 2 }, pageId: "p3" });

    // Branching from middle truncates forward entries
    s = recordNav(back1!.stack, "p4");
    expect(s).toEqual({ entries: ["p1", "p2", "p4"], index: 2 });
    expect(canStepNav(s, 1)).toBe(false);
  });

  it("skips invalid/deleted entries and avoids stepping onto the already active page", () => {
    let s = emptyNavStack();
    s = recordNav(s, "p0");
    s = recordNav(s, "p1");
    s = recordNav(s, "deleted");
    s = recordNav(s, "p1");

    const live = new Set(["p0", "p1"]);
    const isValid = (id: string) => live.has(id);

    // From index 3 (p1): skips `deleted` (invalid) and index 1 (`p1` === current), lands on `p0`
    expect(canStepNav(s, -1, "p1", isValid)).toBe(true);
    const back = stepNav(s, -1, "p1", isValid);
    expect(back?.pageId).toBe("p0");
    expect(back?.stack.index).toBe(0);

    // If only `p1` remains valid, back is unavailable
    const onlyP1 = (id: string) => id === "p1";
    expect(canStepNav(s, -1, "p1", onlyP1)).toBe(false);
    expect(stepNav(s, -1, "p1", onlyP1)).toBeNull();
  });

  it("enforces bounded stack depth and ignores empty page ids", () => {
    let s = emptyNavStack();
    s = recordNav(s, "");
    expect(s).toEqual({ entries: [], index: -1 });

    for (let i = 1; i <= 5; i += 1) {
      s = recordNav(s, `p${i}`, 3);
    }
    expect(s).toEqual({ entries: ["p3", "p4", "p5"], index: 2 });
  });
});
