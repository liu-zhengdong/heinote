import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { poll } from "./http";

describe("platform/http poll", () => {
  let visibilityState: "visible" | "hidden" = "visible";
  const docListeners = new Map<string, Set<() => void>>();
  const winListeners = new Map<string, Set<() => void>>();

  const emitDoc = (event: string) => {
    for (const listener of [...(docListeners.get(event) ?? [])]) listener();
  };
  const emitWin = (event: string) => {
    for (const listener of [...(winListeners.get(event) ?? [])]) listener();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    visibilityState = "visible";
    docListeners.clear();
    winListeners.clear();
    vi.stubGlobal("document", {
      get visibilityState() { return visibilityState; },
      addEventListener: (event: string, listener: () => void) => {
        const set = docListeners.get(event) ?? new Set();
        set.add(listener);
        docListeners.set(event, set);
      },
      removeEventListener: (event: string, listener: () => void) => {
        docListeners.get(event)?.delete(listener);
      },
    });
    vi.stubGlobal("window", {
      addEventListener: (event: string, listener: () => void) => {
        const set = winListeners.get(event) ?? new Set();
        set.add(listener);
        winListeners.set(event, set);
      },
      removeEventListener: (event: string, listener: () => void) => {
        winListeners.get(event)?.delete(listener);
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("pauses timers while hidden and polls immediately on returning visible", async () => {
    let count = 0;
    const read = vi.fn(async () => ({ count: ++count }));
    const received: Array<{ count: number }> = [];

    const stop = poll(read, (value) => received.push(value), () => 30_000, { initial: { count: 0 } });
    expect(read).toHaveBeenCalledTimes(0);

    // Go hidden before the first scheduled poll fires.
    visibilityState = "hidden";
    emitDoc("visibilitychange");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).toHaveBeenCalledTimes(0);

    // Returning visible triggers an immediate catch-up poll, then resumes the 30s cadence.
    visibilityState = "visible";
    emitDoc("visibilitychange");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{ count: 1 }]);

    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ count: 1 }, { count: 2 }]);

    stop();
    expect(docListeners.get("visibilitychange")?.size ?? 0).toBe(0);
    expect(winListeners.get("online")?.size ?? 0).toBe(0);
  });

  it("wakes immediately on external triggers and coalesces overlapping reads", async () => {
    let releaseFirst!: (value: { v: number }) => void;
    let call = 0;
    const read = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise<{ v: number }>((resolve) => { releaseFirst = resolve; });
      }
      return Promise.resolve({ v: call });
    });
    const received: Array<{ v: number }> = [];
    let wake!: () => void;

    const stop = poll(read, (value) => received.push(value), () => 30_000, {
      initial: { v: 0 },
      registerTrigger: (trigger) => {
        wake = trigger;
        return () => {};
      },
    });

    wake();
    expect(read).toHaveBeenCalledTimes(1);
    // Multiple triggers while a read is in flight coalesce into a single follow-up read.
    wake();
    wake();
    expect(read).toHaveBeenCalledTimes(1);

    releaseFirst({ v: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(received).toEqual([{ v: 1 }, { v: 2 }]);

    // Coming back online also triggers a refresh.
    emitWin("online");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(3);

    stop();
  });
});
