/* Shared OOXML scaffolding, palette tokens, and binary image dimension probes
   for zero-dependency .pptx generation (ECMA-376 PresentationML). */

export const EMU_PER_PX = 7620; // 1600px -> 12,192,000 EMU (13.333 in, 16:9 widescreen)
export const SLIDE_CX = 12_192_000;
export const SLIDE_CY = 6_858_000;
export const NOTES_CX = 6_858_000;
export const NOTES_CY = 9_144_000;

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** Minimal valid 1×1 transparent PNG used as fallback when an SVG cannot be
 *  rasterized (e.g. headless Node export); Office 2019+/365 renders the sibling
 *  `asvg:svgBlip` vector graphic directly. */
export const TRANSPARENT_PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

export function escXml(text: string): string {
  // Strip XML 1.0 illegal control characters before escaping.
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  return clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export interface PptxColor {
  hex: string; // 6-char uppercase hex, no leading #
  alpha?: number; // 0..100000 OOXML alpha
}

export function solidFillXml(color: PptxColor): string {
  const inner = color.alpha !== undefined && color.alpha < 100_000
    ? `<a:srgbClr val="${color.hex}"><a:alpha val="${Math.round(color.alpha)}"/></a:srgbClr>`
    : `<a:srgbClr val="${color.hex}"/>`;
  return `<a:solidFill>${inner}</a:solidFill>`;
}

export interface PptxPalette {
  bg: string;
  card: PptxColor;
  cardStroke: PptxColor | null;
  line: PptxColor;
  ink: string;
  muted: string;
  acc: string;
  accSoft: PptxColor;
  rounded: boolean;
  isBrief: boolean;
  isDark: boolean;
}

export function pptxPalette(theme: string): PptxPalette {
  if (theme === "ink") {
    return {
      bg: "171716",
      card: { hex: "222220" },
      cardStroke: { hex: "353431" },
      line: { hex: "353431" },
      ink: "F3F2EE",
      muted: "A6A39B",
      acc: "5AA9FA",
      accSoft: { hex: "5AA9FA", alpha: 16_000 },
      rounded: true,
      isBrief: false,
      isDark: true,
    };
  }
  if (theme === "sand") {
    return {
      bg: "FBF8F1",
      card: { hex: "F4EEE2" },
      cardStroke: { hex: "DFD4BF" },
      line: { hex: "DFD4BF" },
      ink: "26221C",
      muted: "766E62",
      acc: "B86C22",
      accSoft: { hex: "B86C22", alpha: 14_000 },
      rounded: true,
      isBrief: false,
      isDark: false,
    };
  }
  if (theme === "brief") {
    return {
      bg: "FFFFFF",
      card: { hex: "F1F2F4" },
      cardStroke: null,
      line: { hex: "181A1F", alpha: 12_000 },
      ink: "1B1E23",
      muted: "4D535E",
      acc: "B81D24",
      accSoft: { hex: "B81D24", alpha: 8_000 },
      rounded: false,
      isBrief: true,
      isDark: false,
    };
  }
  return {
    bg: "FFFFFF",
    card: { hex: "FAFAF8" },
    cardStroke: { hex: "E6E5E1" },
    line: { hex: "E6E5E1" },
    ink: "1F1E1B",
    muted: "6F6D66",
    acc: "2383E2",
    accSoft: { hex: "2383E2", alpha: 11_000 },
    rounded: true,
    isBrief: false,
    isDark: false,
  };
}

export function resolvePptxTextColor(color: string | undefined, pal: PptxPalette): string | null {
  if (!color || color.endsWith("_background")) return null;
  if (color === "red") return pal.isBrief ? "B81D24" : pal.isDark ? "FF7369" : "D44C47";
  if (color === "blue") return pal.isDark ? "5AA9FA" : "2383E2";
  if (color === "gray") return pal.muted;
  if (color === "orange") return pal.isDark ? "FFA344" : "D9730D";
  if (color === "yellow") return pal.isDark ? "FFDC49" : "CB912F";
  if (color === "green") return pal.isDark ? "4DAB9A" : "2F855A";
  if (color === "purple") return pal.isDark ? "9A6DD7" : "805AD5";
  if (color === "pink") return pal.isDark ? "E255A1" : "C53075";
  if (color === "brown") return pal.isDark ? "BA856F" : "8B5A2B";
  return null;
}

export function resolvePptxHighlightColor(color: string | undefined, pal: PptxPalette): string | null {
  if (!color || !color.endsWith("_background")) return null;
  if (color === "red_background") return pal.isDark ? "5A2220" : "FDEBEC";
  if (color === "blue_background") return pal.isDark ? "1C3852" : "E7F3F8";
  if (color === "yellow_background" || color === "orange_background") return pal.isDark ? "4A3B17" : "FBF3DB";
  if (color === "green_background") return pal.isDark ? "1D3B2F" : "EDF3EC";
  if (color === "purple_background") return pal.isDark ? "36264A" : "F3ECFA";
  return pal.isDark ? "2E2E2B" : "F1F2F4";
}

export function cardPptxStyle(color: string | undefined, pal: PptxPalette): { fill: PptxColor | null; stroke: PptxColor | null } {
  if (!color || !color.endsWith("_background")) return { fill: null, stroke: null };
  if (color === "blue_background") return { fill: pal.accSoft, stroke: null };
  if (color === "red_background") return { fill: { hex: "B81D24", alpha: 8_000 }, stroke: null };
  if (color === "yellow_background" || color === "orange_background") {
    return { fill: { hex: "CB912F", alpha: 13_000 }, stroke: { hex: "CB912F", alpha: 35_000 } };
  }
  if (color === "green_background") return { fill: { hex: "2F855A", alpha: 10_000 }, stroke: null };
  if (color === "purple_background") return { fill: { hex: "805AD5", alpha: 10_000 }, stroke: null };
  return { fill: pal.card, stroke: pal.cardStroke };
}

export function probeImageSize(bytes: Uint8Array, mime: string): { w: number; h: number } | null {
  if (mime === "image/svg+xml") {
    const head = new TextDecoder("utf-8").decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    const vb = head.match(/viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
    if (vb) {
      const w = Number(vb[1]);
      const h = Number(vb[2]);
      if (w > 0 && h > 0) return { w, h };
    }
    const wm = head.match(/\bwidth\s*=\s*["']([\d.]+)/i);
    const hm = head.match(/\bheight\s*=\s*["']([\d.]+)/i);
    if (wm && hm) {
      const w = Number(wm[1]);
      const h = Number(hm[1]);
      if (w > 0 && h > 0) return { w, h };
    }
    return null;
  }
  // PNG IHDR
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = dv.getUint32(16, false);
    const h = dv.getUint32(20, false);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  // GIF
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = dv.getUint16(6, true);
    const h = dv.getUint16(8, true);
    return w > 0 && h > 0 ? { w, h } : null;
  }
  // JPEG SOF0..SOF3
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) break;
      const marker = bytes[at + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const len = dv.getUint16(at + 2, false);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xc3) {
        const h = dv.getUint16(at + 5, false);
        const w = dv.getUint16(at + 7, false);
        return w > 0 && h > 0 ? { w, h } : null;
      }
      at += 2 + len;
    }
  }
  return null;
}

export function fitContain(
  box: { x: number; y: number; w: number; h: number },
  natural: { w: number; h: number } | null,
): { x: number; y: number; w: number; h: number } {
  if (!natural || natural.w <= 0 || natural.h <= 0) return box;
  const scale = Math.min(box.w / natural.w, box.h / natural.h);
  const w = natural.w * scale;
  const h = natural.h * scale;
  return {
    x: box.x + (box.w - w) / 2,
    y: box.y + (box.h - h) / 2,
    w,
    h,
  };
}

export interface RelEntry {
  id: string;
  type: string;
  target: string;
  external?: boolean;
}

export function buildRelsXml(rels: readonly RelEntry[]): string {
  const items = rels
    .map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${escXml(r.target)}"${r.external ? ' TargetMode="External"' : ""}/>`)
    .join("");
  return `${XML_DECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items}</Relationships>`;
}

export function buildContentTypesXml(
  slideCount: number,
  noteSlideIndices: readonly number[],
  mediaExts: ReadonlyMap<string, string>,
): string {
  const defaults = new Map<string, string>([
    ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
    ["xml", "application/xml"],
  ]);
  for (const [ext, mime] of mediaExts) defaults.set(ext, mime);
  const defXml = Array.from(defaults.entries())
    .map(([ext, mime]) => `<Default Extension="${ext}" ContentType="${mime}"/>`)
    .join("");
  const overrides: string[] = [
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`,
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`,
  ];
  if (noteSlideIndices.length > 0) {
    overrides.push(`<Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"/>`);
  }
  for (let i = 1; i <= slideCount; i++) {
    overrides.push(`<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
  }
  for (const i of noteSlideIndices) {
    overrides.push(`<Override PartName="/ppt/notesSlides/notesSlide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`);
  }
  return `${XML_DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defXml}${overrides.join("")}</Types>`;
}

export function buildRootRelsXml(): string {
  return buildRelsXml([
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument", target: "ppt/presentation.xml" },
    { id: "rId2", type: "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", target: "docProps/core.xml" },
    { id: "rId3", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties", target: "docProps/app.xml" },
  ]);
}

export function buildCorePropsXml(title: string, nowIso: string): string {
  return `${XML_DECL}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escXml(title)}</dc:title><dc:creator>HeiNote</dc:creator><cp:lastModifiedBy>HeiNote</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified></cp:coreProperties>`;
}

export function buildAppPropsXml(slideCount: number): string {
  return `${XML_DECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>HeiNote</Application><Slides>${slideCount}</Slides><PresentationFormat>Widescreen</PresentationFormat></Properties>`;
}

export function buildPresentationXml(slideCount: number, hasNotes: boolean): { xml: string; rels: string } {
  const rels: RelEntry[] = [
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster", target: "slideMasters/slideMaster1.xml" },
    { id: "rId2", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", target: "theme/theme1.xml" },
  ];
  let nextRid = 3;
  let notesMasterXml = "";
  if (hasNotes) {
    const nid = `rId${nextRid++}`;
    rels.push({ id: nid, type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster", target: "notesMasters/notesMaster1.xml" });
    notesMasterXml = `<p:notesMasterIdLst><p:notesMasterId r:id="${nid}"/></p:notesMasterIdLst>`;
  }
  const sldIds: string[] = [];
  for (let i = 1; i <= slideCount; i++) {
    const rid = `rId${nextRid++}`;
    rels.push({ id: rid, type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide", target: `slides/slide${i}.xml` });
    sldIds.push(`<p:sldId id="${255 + i}" r:id="${rid}"/>`);
  }
  const xml = `${XML_DECL}<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${notesMasterXml}<p:sldIdLst>${sldIds.join("")}</p:sldIdLst><p:sldSz cx="${SLIDE_CX}" cy="${SLIDE_CY}"/><p:notesSz cx="${NOTES_CX}" cy="${NOTES_CY}"/></p:presentation>`;
  return { xml, rels: buildRelsXml(rels) };
}

export function buildThemeXml(): string {
  return `${XML_DECL}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="HeiNote"><a:themeElements><a:clrScheme name="HeiNote"><a:dk1><a:srgbClr val="1B1E23"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="4D535E"/></a:dk2><a:lt2><a:srgbClr val="F1F2F4"/></a:lt2><a:accent1><a:srgbClr val="B81D24"/></a:accent1><a:accent2><a:srgbClr val="2383E2"/></a:accent2><a:accent3><a:srgbClr val="2F855A"/></a:accent3><a:accent4><a:srgbClr val="CB912F"/></a:accent4><a:accent5><a:srgbClr val="805AD5"/></a:accent5><a:accent6><a:srgbClr val="D9730D"/></a:accent6><a:hlink><a:srgbClr val="2383E2"/></a:hlink><a:folHlink><a:srgbClr val="805AD5"/></a:folHlink></a:clrScheme><a:fontScheme name="HeiNote"><a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="HeiNote"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="28575"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
}

export function buildSlideMasterXml(): { xml: string; rels: string } {
  const xml = `${XML_DECL}<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`;
  const rels = buildRelsXml([
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout", target: "../slideLayouts/slideLayout1.xml" },
    { id: "rId2", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", target: "../theme/theme1.xml" },
  ]);
  return { xml, rels };
}

export function buildSlideLayoutXml(): { xml: string; rels: string } {
  const xml = `${XML_DECL}<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld></p:sldLayout>`;
  const rels = buildRelsXml([
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster", target: "../slideMasters/slideMaster1.xml" },
  ]);
  return { xml, rels };
}

export function buildNotesMasterXml(): { xml: string; rels: string } {
  const xml = `${XML_DECL}<p:notesMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:notesMaster>`;
  const rels = buildRelsXml([
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", target: "../theme/theme1.xml" },
  ]);
  return { xml, rels };
}

export function buildNotesSlideXml(slideIndex: number, notes: string): { xml: string; rels: string } {
  const paras = notes
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line
      ? `<a:p><a:r><a:rPr lang="zh-CN" sz="1200" dirty="0"/><a:t>${escXml(line)}</a:t></a:r></a:p>`
      : `<a:p><a:endParaRPr lang="zh-CN" sz="1200"/></a:p>`)
    .join("");
  const xml = `${XML_DECL}<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="3086100"/></a:xfrm></p:spPr></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="4572000"/><a:ext cx="5486400" cy="4114800"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`;
  const rels = buildRelsXml([
    { id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster", target: "../notesMasters/notesMaster1.xml" },
    { id: "rId2", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide", target: `../slides/slide${slideIndex}.xml` },
  ]);
  return { xml, rels };
}
