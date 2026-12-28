/**
 * Minimal zero-dependency ISO/IEC 18004 QR Code (Model 2, Byte mode, EC Level M,
 * Versions 1-12) encoder for offline site-connect and one-time login QR rendering.
 */

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

/** EC Level M block geometry for Versions 1-12: [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]. */
const LEVEL_M_BLOCKS: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 0], // placeholder for 1-based indexing
  [10, 1, 16, 0, 0], // V1  (cap 14 bytes)
  [16, 1, 28, 0, 0], // V2  (cap 26 bytes)
  [26, 1, 44, 0, 0], // V3  (cap 42 bytes)
  [18, 2, 32, 0, 0], // V4  (cap 62 bytes)
  [24, 2, 43, 0, 0], // V5  (cap 84 bytes)
  [16, 4, 27, 0, 0], // V6  (cap 106 bytes)
  [18, 4, 31, 0, 0], // V7  (cap 122 bytes)
  [22, 2, 38, 2, 39], // V8  (cap 152 bytes)
  [22, 3, 36, 2, 37], // V9  (cap 180 bytes)
  [26, 4, 43, 1, 44], // V10 (cap 213 bytes)
  [30, 1, 50, 4, 51], // V11 (cap 251 bytes)
  [22, 6, 36, 2, 37], // V12 (cap 287 bytes)
];

const ALIGNMENT_CENTERS: ReadonlyArray<readonly number[]> = [
  [], // 0
  [], // V1
  [6, 18], // V2
  [6, 22], // V3
  [6, 26], // V4
  [6, 30], // V5
  [6, 34], // V6
  [6, 22, 38], // V7
  [6, 24, 42], // V8
  [6, 26, 46], // V9
  [6, 28, 50], // V10
  [6, 30, 54], // V11
  [6, 32, 58], // V12
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function reedSolomonRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  let gen = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Uint8Array(gen.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j += 1) {
      next[j] ^= gen[j]!;
      next[j + 1] ^= gfMul(gen[j]!, factor);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecLen);
  for (const byte of data) {
    const factor = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] ^= gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function selectVersion(byteLen: number): number {
  for (let v = 1; v < LEVEL_M_BLOCKS.length; v += 1) {
    const [, g1, d1, g2, d2] = LEVEL_M_BLOCKS[v]!;
    const totalDataBytes = g1 * d1 + g2 * d2;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= totalDataBytes * 8) return v;
  }
  throw new RangeError(`QR payload too long (${byteLen} bytes; max 287 bytes)`);
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [ecLen, g1, d1, g2, d2] = LEVEL_M_BLOCKS[version]!;
  const totalData = g1 * d1 + g2 * d2;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(totalData);
  for (let i = 0; i < bits.length / 8; i += 1) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i * 8 + j]!;
    dataBytes[i] = val;
  }
  const padCycle = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < totalData; i += 1, p += 1) {
    dataBytes[i] = padCycle[p & 1]!;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < g1 + g2; i += 1) {
    const len = i < g1 ? d1 : d2;
    const block = dataBytes.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(block);
    ecBlocks.push(reedSolomonRemainder(block, ecLen));
  }

  const out = new Uint8Array(totalData + (g1 + g2) * ecLen);
  let outIdx = 0;
  const maxBlockData = Math.max(d1, d2);
  for (let i = 0; i < maxBlockData; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out[outIdx++] = block[i]!;
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const block of ecBlocks) out[outIdx++] = block[i]!;
  }
  return out;
}

function placeFunctionPatterns(version: number, size: number): { modules: Uint8Array; isFunc: Uint8Array } {
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunc[idx] = 1;
  };

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Three finder patterns + 1-module white separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunc(r0 + dr, c0 + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version]!;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const last = centers.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cr = centers[i]!;
      const cc = centers[j]!;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format info strips + fixed dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (V7+)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = Boolean((vBits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, dark);
      setFunc(a, b, dark);
    }
  }
  return { modules, isFunc };
}

function writeDataBits(modules: Uint8Array, isFunc: Uint8Array, size: number, codewords: Uint8Array): void {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        const idx = r * size + c;
        if (isFunc[idx]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[idx] = dark;
      }
    }
  }
}

function maskBit(pattern: number, r: number, c: number): boolean {
  switch (pattern) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function writeFormatBits(modules: Uint8Array, size: number, mask: number): void {
  // EC Level M indicator = 0b00
  const data = mask & 7;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;

  const set = (r: number, c: number, bit: number) => { modules[r * size + c] = (bits >>> bit) & 1; };
  // Copy 1 (top-left): bits 14..9 -> (8,0..5), bit 8 -> (8,7), bit 7 -> (8,8), bit 6 -> (7,8), bits 5..0 -> (5..0,8)
  for (let i = 0; i <= 5; i += 1) set(8, i, 14 - i);
  set(8, 7, 8);
  set(8, 8, 7);
  set(7, 8, 6);
  for (let i = 0; i <= 5; i += 1) set(5 - i, 8, 5 - i);
  // Copy 2 (bottom-left + top-right): bits 14..8 -> (size-1..size-7, 8), bits 7..0 -> (8, size-8..size-1)
  for (let i = 0; i <= 6; i += 1) set(size - 1 - i, 8, 14 - i);
  for (let i = 0; i <= 7; i += 1) set(8, size - 8 + i, 7 - i);
}

function finderLikePenalty(modules: Uint8Array, size: number, r: number, c: number, dr: number, dc: number): number {
  let runs = 0;
  let score = 0;
  let dark = -1;
  const hist = [0, 0, 0, 0, 0, 0, 0];
  const pushRun = (len: number) => {
    hist.copyWithin(1, 0, 6);
    hist[0] = len;
    if (hist[1]! > 0 && hist[2]! > 0 && hist[3]! === hist[2]! * 3 && hist[4]! === hist[2]! && hist[5]! === hist[2]!) {
      const n = hist[2]!;
      if ((hist[0]! >= n * 4 && hist[6]! >= n) || (hist[6]! >= n * 4 && hist[0]! >= n)) score += 40;
    }
  };
  for (let i = 0; i < size; i += 1) {
    const cur = modules[(r + dr * i) * size + (c + dc * i)]!;
    if (cur === dark) {
      runs += 1;
    } else {
      if (dark !== -1) {
        if (runs >= 5) score += 3 + (runs - 5);
        pushRun(runs);
      }
      dark = cur;
      runs = 1;
    }
  }
  if (runs >= 5) score += 3 + (runs - 5);
  pushRun(runs);
  return score;
}

function computePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  for (let i = 0; i < size; i += 1) {
    penalty += finderLikePenalty(modules, size, i, 0, 0, 1);
    penalty += finderLikePenalty(modules, size, 0, i, 1, 0);
  }
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const a = modules[r * size + c]!;
      if (a === modules[r * size + c + 1]! && a === modules[(r + 1) * size + c]! && a === modules[(r + 1) * size + c + 1]!) {
        penalty += 3;
      }
    }
  }
  let darkCount = 0;
  for (const m of modules) darkCount += m;
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  return penalty + Math.max(0, k) * 10;
}

/** Encodes a UTF-8 string into an ISO/IEC 18004 QR matrix (EC Level M). */
export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const codewords = buildCodewords(bytes, version);
  const { modules: base, isFunc } = placeFunctionPatterns(version, size);
  writeDataBits(base, isFunc, size, codewords);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = base;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (!isFunc[idx] && maskBit(mask, r, c)) candidate[idx] ^= 1;
      }
    }
    writeFormatBits(candidate, size, mask);
    const score = computePenalty(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  void bestMask;
  return { version, size, modules: bestModules };
}

/** Converts a QR matrix into a single compact SVG path string with quiet-zone margin. */
export function qrMatrixToSvgPath(matrix: QrMatrix, quietZone = 4): { viewBoxSize: number; path: string } {
  const { size, modules } = matrix;
  const parts: string[] = [];
  for (let r = 0; r < size; r += 1) {
    let c = 0;
    while (c < size) {
      if (!modules[r * size + c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && modules[r * size + c]) c += 1;
      const run = c - start;
      parts.push(`M${start + quietZone} ${r + quietZone}h${run}v1h-${run}z`);
    }
  }
  return { viewBoxSize: size + quietZone * 2, path: parts.join("") };
}
