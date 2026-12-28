import { describe, expect, it } from "vitest";
import { encodeQr, qrMatrixToSvgPath } from "./qr";

describe("qr encoder", () => {
  it("selects versions 1 through 12 by UTF-8 byte length", () => {
    expect(encodeQr("").version).toBe(1);
    expect(encodeQr("hello").version).toBe(1);
    expect(encodeQr("https://notes.example.com").version).toBe(2);
    expect(encodeQr("https://heinote.shrc.babelgo.cn/#qr_login=abcdefghijklmnopqrstuvwxyz012345").version).toBe(5);
    expect(encodeQr("a".repeat(122)).version).toBe(7);
    expect(encodeQr("a".repeat(213)).version).toBe(10);
    expect(encodeQr("a".repeat(287)).version).toBe(12);
    expect(() => encodeQr("a".repeat(288))).toThrow(RangeError);
  });

  it("draws standard finder, timing, dark module, and mirrored format/version bits", () => {
    const qr = encodeQr("a".repeat(122)); // Version 7 exercises version info too
    const at = (r: number, c: number) => qr.modules[r * qr.size + c];
    expect(qr.version).toBe(7);
    expect(qr.size).toBe(45);

    // Top-left 7x7 finder outer border is all dark; center 3x3 is dark
    for (let i = 0; i < 7; i += 1) {
      expect(at(0, i)).toBe(1);
      expect(at(6, i)).toBe(1);
      expect(at(i, 0)).toBe(1);
      expect(at(i, 6)).toBe(1);
    }
    for (let r = 2; r <= 4; r += 1) {
      for (let c = 2; c <= 4; c += 1) expect(at(r, c)).toBe(1);
    }
    // Fixed dark module at (size - 8, 8)
    expect(at(qr.size - 8, 8)).toBe(1);
    // Timing patterns alternate dark/light along row 6 and col 6
    for (let i = 8; i < qr.size - 8; i += 1) {
      expect(at(6, i)).toBe(i % 2 === 0 ? 1 : 0);
      expect(at(i, 6)).toBe(i % 2 === 0 ? 1 : 0);
    }
    // Format info Copy 1 matches Copy 2 bit-for-bit
    const copy1 = [
      at(8, 0), at(8, 1), at(8, 2), at(8, 3), at(8, 4), at(8, 5), at(8, 7), at(8, 8),
      at(7, 8), at(5, 8), at(4, 8), at(3, 8), at(2, 8), at(1, 8), at(0, 8),
    ];
    const copy2 = [
      at(qr.size - 1, 8), at(qr.size - 2, 8), at(qr.size - 3, 8), at(qr.size - 4, 8),
      at(qr.size - 5, 8), at(qr.size - 6, 8), at(qr.size - 7, 8),
      at(8, qr.size - 8), at(8, qr.size - 7), at(8, qr.size - 6), at(8, qr.size - 5),
      at(8, qr.size - 4), at(8, qr.size - 3), at(8, qr.size - 2), at(8, qr.size - 1),
    ];
    expect(copy1).toEqual(copy2);

    // Version info top-right matches bottom-left
    for (let i = 0; i < 18; i += 1) {
      const a = qr.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      expect(at(b, a)).toBe(at(a, b));
    }
  });

  it("emits compact SVG path with quiet zone", () => {
    const qr = encodeQr("http://192.168.1.10:3000");
    const svg = qrMatrixToSvgPath(qr, 4);
    expect(svg.viewBoxSize).toBe(qr.size + 8);
    expect(svg.path.startsWith("M4 4h7v1h-7z")).toBe(true);
  });
});
