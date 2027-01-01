import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  buildShareUrl,
  getShareOriginInfo,
  isLoopbackOnlyShareOrigin,
  isLoopbackOrigin,
  resolveShareOrigin,
  setShareOriginInfo,
  subscribeShareOriginInfo,
} from "./share-origin";

describe("share-origin", () => {
  beforeEach(() => {
    setShareOriginInfo(null);
  });

  it("identifies loopback origins accurately", () => {
    expect(isLoopbackOrigin("http://127.0.0.1:3000")).toBe(true);
    expect(isLoopbackOrigin("http://localhost:3000")).toBe(true);
    expect(isLoopbackOrigin("http://app.localhost:3000")).toBe(true);
    expect(isLoopbackOrigin("http://[::1]:3000")).toBe(true);
    expect(isLoopbackOrigin("http://0.0.0.0:3000")).toBe(true);
    expect(isLoopbackOrigin("http://10.12.34.56:3000")).toBe(false);
    expect(isLoopbackOrigin("https://notes.corp.internal")).toBe(false);
  });

  it("prefers server-resolved LAN shareOrigin over browser 127.0.0.1 origin", () => {
    setShareOriginInfo({
      shareOrigin: "http://10.12.34.56:3000",
      shareOriginSource: "lan",
      lanOrigins: ["http://10.12.34.56:3000"],
    });
    expect(resolveShareOrigin("http://127.0.0.1:3000")).toBe("http://10.12.34.56:3000");
    expect(isLoopbackOnlyShareOrigin("http://127.0.0.1:3000")).toBe(false);
    expect(buildShareUrl("/s/abc123", "http://127.0.0.1:3000")).toBe("http://10.12.34.56:3000/s/abc123");
    expect(buildShareUrl("http://127.0.0.1:3000/s/abc123#page=p1", "http://127.0.0.1:3000"))
      .toBe("http://10.12.34.56:3000/s/abc123#page=p1");
  });

  it("reports loopback-only when offline with no LAN candidate", () => {
    setShareOriginInfo({
      shareOrigin: null,
      shareOriginSource: "loopback_only",
      lanOrigins: [],
    });
    expect(resolveShareOrigin("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(isLoopbackOnlyShareOrigin("http://127.0.0.1:3000")).toBe(true);
  });

  it("ignores partial payloads without shareOrigin fields", () => {
    setShareOriginInfo({ shareOrigin: "http://192.168.1.20:3000", shareOriginSource: "lan" });
    setShareOriginInfo({});
    expect(getShareOriginInfo()?.shareOrigin).toBe("http://192.168.1.20:3000");
  });

  it("notifies subscribers only when shareOrigin info changes", () => {
    const onChange = vi.fn();
    const stop = subscribeShareOriginInfo(onChange);
    setShareOriginInfo({ shareOrigin: "http://192.168.3.53:3000", shareOriginSource: "public_url", lanOrigins: [] });
    setShareOriginInfo({ shareOrigin: "http://192.168.3.53:3000", shareOriginSource: "public_url", lanOrigins: [] });
    setShareOriginInfo({ shareOrigin: "http://100.93.97.106:3000", shareOriginSource: "public_url", lanOrigins: [] });
    stop();
    setShareOriginInfo({ shareOrigin: "http://10.0.0.1:3000", shareOriginSource: "lan", lanOrigins: [] });
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
