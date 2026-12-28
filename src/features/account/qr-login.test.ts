import { describe, expect, it } from "vitest";
import { extractQrLoginCodeFromHash, parseQrLoginScannedUrl } from "./qr-login";

describe("qr-login helpers", () => {
  it("extracts valid one-time codes from hash fragments and rejects malformed values", () => {
    expect(extractQrLoginCodeFromHash("#qr_login=AbCdEf0123456789-_XYZ987")).toBe("AbCdEf0123456789-_XYZ987");
    expect(extractQrLoginCodeFromHash("foo=1&qr_login=AbCdEf0123456789-_XYZ987")).toBe("AbCdEf0123456789-_XYZ987");
    expect(extractQrLoginCodeFromHash("#qr_login=short")).toBeNull();
    expect(extractQrLoginCodeFromHash("#qr_login=bad%20space%200123456789")).toBeNull();
    expect(extractQrLoginCodeFromHash("")).toBeNull();
  });

  it("classifies scanned URLs by origin match and one-time login fragment", () => {
    const origin = "https://heinote.shrc.babelgo.cn";
    expect(parseQrLoginScannedUrl(`${origin}/#qr_login=AbCdEf0123456789-_XYZ987`, origin)).toEqual({
      kind: "redeem",
      code: "AbCdEf0123456789-_XYZ987",
    });
    expect(parseQrLoginScannedUrl(origin, origin)).toEqual({ kind: "same_origin_no_code" });
    expect(parseQrLoginScannedUrl("http://192.168.1.10:3000/#qr_login=AbCdEf0123456789-_XYZ987", origin)).toEqual({
      kind: "other_origin",
      origin: "http://192.168.1.10:3000",
    });
    expect(parseQrLoginScannedUrl("javascript:alert(1)", origin)).toEqual({ kind: "invalid" });
    expect(parseQrLoginScannedUrl("not-a-url", origin)).toEqual({ kind: "invalid" });
  });
});
