import { afterEach, describe, expect, it, vi } from "vitest";
import { installTextLookup, preserveTextDraft, refreshTextBinding, renderedText, setObservedShown, withTextBasis, type RegisteredField } from "./binding";
import { clearRecovery, getRecovery } from "./recovery";

function field(epoch: string, content: string): RegisteredField {
  return {
    pageId: "page",
    key: "field",
    epoch,
    generation: epoch,
    canEdit: true,
    runs: content ? [{ text: content }] : [],
  };
}

afterEach(() => { installTextLookup(() => null); });

describe("binding after an epoch changes", () => {
  it("adopts the new field identity only when its words still match the drawn basis", () => {
    let current = field("e1", "local words");
    installTextLookup(() => current);
    const drawn = renderedText("page", "field")!;
    current = field("e2", "local words");
    expect(refreshTextBinding(drawn)?.field.epoch).toBe("e2");
    current = field("e3", "remote replacement");
    expect(refreshTextBinding(drawn)).toBeNull();
  });

  it("keeps the old observed basis for unseen edits in the same epoch", () => {
    const current = field("e1", "base");
    installTextLookup(() => current);
    const drawn = renderedText("page", "field")!;
    current.runs = [{ text: "REMOTEbase" }];
    expect(refreshTextBinding(drawn)).toBe(drawn);
    expect(drawn.shown).toEqual([{ text: "base" }]);
    installTextLookup(() => null);
    expect(refreshTextBinding(drawn)).toBeNull();
  });

  it("updates active observed basis inside withTextBasis", () => {
    const current = field("e1", "hello");
    installTextLookup(() => current);
    const drawn = renderedText("page", "field")!;
    const updated = withTextBasis(drawn, () => {
      setObservedShown(current, [{ text: "hello world" }]);
    });
    expect(updated?.shown).toEqual([{ text: "hello world" }]);
  });

  it("preserves text draft only when content is non-empty and differs from rendered basis", () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    vi.stubGlobal("window", { dispatchEvent: () => true, addEventListener: () => {} });
    clearRecovery("u1");

    const current: RegisteredField = { ...field("e1", "已保存"), userId: "u1" };
    installTextLookup(() => current);
    const drawn = renderedText("page", "field")!;

    preserveTextDraft(drawn, []);
    preserveTextDraft(drawn, [{ text: "   " }]);
    preserveTextDraft(drawn, [{ text: "已保存" }]);
    expect(getRecovery("u1")).toEqual([]);

    preserveTextDraft(drawn, [{ text: "已保存新输入" }]);
    expect(getRecovery("u1")).toHaveLength(1);
    clearRecovery("u1");
    vi.unstubAllGlobals();
  });
});
