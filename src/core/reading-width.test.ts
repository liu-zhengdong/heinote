import { describe, expect, it } from "vitest";
import {
  clampReadingWidth,
  READING_WIDTH_DEFAULT,
  READING_WIDTH_MIN,
  READING_WIDTH_SHOW_MARGIN_PX,
  READING_WIDTH_STORAGE_KEY,
  readSavedReadingWidth,
  resolveReadingWidthTarget,
  shouldShowReadingHandles,
  writeSavedReadingWidth,
  type ReadingWidthStorage,
} from "./reading-width";

function memoryStorage(): ReadingWidthStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: (key) => { map.delete(key); },
  };
}

describe("reading-width core contract", () => {
  it.each([
    {
      name: "expands normally without snapping when below snap zone",
      input: { currentWidth: 704, deltaWidth: 160, currentlyFull: false, availableWidth: 1050, allowFullWidthSnap: true },
      want: { width: 864, snappedFull: false },
    },
    {
      name: "snaps editable doc to full-width when actively expanding into snap zone",
      input: { currentWidth: 704, deltaWidth: 320, currentlyFull: false, availableWidth: 1050, allowFullWidthSnap: true },
      want: { width: 1050, snappedFull: true },
    },
    {
      name: "never snaps a non-full page when pulling inward near available max (1180px/split regression)",
      input: { currentWidth: 704, deltaWidth: -8, currentlyFull: false, availableWidth: 718, allowFullWidthSnap: true },
      want: { width: 696, snappedFull: false },
    },
    {
      name: "never snaps a clamped non-full page when pulling inward (split 593px regression)",
      input: { currentWidth: 593, deltaWidth: -16, currentlyFull: false, availableWidth: 593, allowFullWidthSnap: true },
      want: { width: 577, snappedFull: false },
    },
    {
      name: "holds full-width within inward hysteresis band and exits once pulled past snap threshold",
      input: { currentWidth: 1050, deltaWidth: -20, currentlyFull: true, availableWidth: 1050, allowFullWidthSnap: true },
      want: { width: 1050, snappedFull: true },
    },
    {
      name: "exits full-width smoothly once dragged inward beyond snap threshold",
      input: { currentWidth: 1050, deltaWidth: -40, currentlyFull: true, availableWidth: 1050, allowFullWidthSnap: true },
      want: { width: 1010, snappedFull: false },
    },
    {
      name: "exits full-width cleanly on a single inward keyboard step",
      input: { currentWidth: 1050, deltaWidth: -16, currentlyFull: true, availableWidth: 1050, allowFullWidthSnap: true, isStep: true },
      want: { width: 1018, snappedFull: false },
    },
    {
      name: "clamps non-snapping views (public share / memos / todos) without snapping full-width",
      input: { currentWidth: 704, deltaWidth: 500, currentlyFull: false, availableWidth: 960, allowFullWidthSnap: false },
      want: { width: 960, snappedFull: false },
    },
    {
      name: "clamps inward drag to READING_WIDTH_MIN",
      input: { currentWidth: 704, deltaWidth: -500, currentlyFull: false, availableWidth: 960, allowFullWidthSnap: true },
      want: { width: READING_WIDTH_MIN, snappedFull: false },
    },
  ])("$name", ({ input, want }) => {
    expect(resolveReadingWidthTarget(input)).toEqual(want);
  });

  it("clamps invalid widths and hides handles below travel-room threshold", () => {
    expect(clampReadingWidth(Number.NaN, 1000)).toBe(READING_WIDTH_DEFAULT);
    expect(clampReadingWidth(300, 1000)).toBe(READING_WIDTH_MIN);
    expect(clampReadingWidth(1400, 900)).toBe(900);

    const minShow = READING_WIDTH_MIN + READING_WIDTH_SHOW_MARGIN_PX;
    expect(shouldShowReadingHandles(minShow - 1, false)).toBe(false);
    expect(shouldShowReadingHandles(minShow, false)).toBe(true);
    expect(shouldShowReadingHandles(1200, true)).toBe(false);
  });

  it("persists custom widths and clears storage on default or invalid values", () => {
    const storage = memoryStorage();
    expect(readSavedReadingWidth(storage)).toBeNull();
    expect(writeSavedReadingWidth(864.4, storage)).toBe(864);
    expect(storage.getItem(READING_WIDTH_STORAGE_KEY)).toBe("864");
    expect(readSavedReadingWidth(storage)).toBe(864);

    expect(writeSavedReadingWidth(READING_WIDTH_DEFAULT, storage)).toBeNull();
    expect(storage.getItem(READING_WIDTH_STORAGE_KEY)).toBeNull();

    storage.setItem(READING_WIDTH_STORAGE_KEY, "bad");
    expect(readSavedReadingWidth(storage)).toBeNull();
  });
});
