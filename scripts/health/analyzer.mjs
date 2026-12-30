/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by `collect.mjs`, `check.mjs`, `review_warn.mjs`, and `rsi_probe.mjs`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { analyzeTsTokens } from "./ts_scan.mjs";

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);
export const ADR_RULE_DOCS = new Set(["AGENTS.md", "DESIGN.md"]);

export const GENERATED_FILES = new Set([
  "src/features/editor/emoji-data.ts",
  "server/changelog-content.ts",
  "server/agent-onboarding-content.ts",
]);

export const COMPLEXITY_BASE = {
  surface: 350,
  branches: 28000,
  depEdges: 3200,
  bootKB: 6,
};

// Composition roots that legitimately wire features/modules together.
export const ASSEMBLY_MODS = new Set(["src", "src/app", "server", "backend", "backend/cmd", "backend/internal/api", "src/previews"]);

// Pure leaf foundations with no business-domain knowledge.
export const LEAF_FOUNDATION_MODS = new Set(["schema", "src/shared", "src/styles"]);

// Shared foundation modules intentionally imported by business features.
export const FOUNDATION_MODS = new Set([
  ...LEAF_FOUNDATION_MODS,
  "src/core",
  "src/platform",
  "src/components",
  "src/hooks",
  "src/collaboration",
]);

const NON_SOURCE_EXT_RE = /\.(?:md|mdx|txt|json|jsonc|jsonl|lock|yaml|yml|toml|ini|cfg|env|svg|png|jpe?g|gif|webp|ico|icns|bmp|woff2?|ttf|eot|otf|wasm|map|pdf|zip|tar|gz|tgz|dmg|exe|bin|db|sqlite|sqlite3|patch|diff|apk|jks|keystore)$/i;
const TEST_PATH_RE = /(?:_test\.go$|(?:^|\/)(?:tests?|__tests__|testdata|fixtures)\/|\.(?:test|spec)\.[^/]+$)/i;
const GENERATED_PATH_RE = /(?:^|\/)(?:dist|node_modules|vendor|build|out|\.git|release|\.gradle|\.kotlin)\//;
const EXPRESS_ROUTE_RE = /\b(?:app|router)\.(get|post|put|patch|delete|head|options)\s*\(\s*["'`](\/[^"'`\r\n]*)["'`]/g;
const GO_ROUTE_RE = /"(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/api\/[^"\r\n\s]*)"/g;
const INNER_FIX_LINE_RE = /^\s*\*\s*(?:fix|hotfix|bugfix)(?:\(|:|\s)/i;

export const isServerBizTs = (p) =>
  (p === "schema.ts" || (p.startsWith("server/") && /\.(ts|tsx)$/.test(p) && !/(\.test\.|\.spec\.)/.test(p)))
  && !GENERATED_FILES.has(p);

export const isBackendBiz = (p) =>
  isServerBizTs(p) || (p.startsWith("backend/") && p.endsWith(".go") && !p.endsWith("_test.go"));

export const isAdrOrRulesDoc = (p) => ADR_RULE_DOCS.has(p) || /^docs\/adr\/.+\.md$/i.test(p);

export function execGit(cwd, args, opts = {}) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd,
    encoding: "encoding" in opts ? opts.encoding : "utf8",
    input: opts.input,
    windowsHide: true,
    maxBuffer: opts.maxBuffer ?? 128 * 1024 * 1024,
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

export function tryExecGit(cwd, args, opts = {}) {
  try { return execGit(cwd, args, opts); } catch { return null; }
}

/**
 * Batch-read git blobs via a single `git cat-file --batch -Z` invocation.
 * Returns Map<spec, Buffer | null> where spec is `<commit>:<path>` or `<blobSha>`.
 */
export function batchReadGitBlobs(cwd, specs, { strict = true } = {}) {
  const result = new Map();
  if (!specs || specs.length === 0) return result;
  const unique = [...new Set(specs)];
  const proc = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd,
    input: unique.join("\0") + "\0",
    windowsHide: true,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error || proc.status !== 0) {
    if (strict) throw proc.error || new Error(proc.stderr?.toString() || "git cat-file failed");
    return result;
  }
  const buf = proc.stdout;
  let offset = 0, idx = 0;
  while (offset < buf.length && idx < unique.length) {
    const nl = buf.indexOf(0, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const spec = unique[idx++];
    if (header.endsWith(" missing")) { result.set(spec, null); continue; }
    const size = parseInt(header.split(" ")[2], 10);
    if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) {
      result.set(spec, null);
      continue;
    }
    result.set(spec, buf.subarray(offset, offset + size));
    offset += size + 1;
  }
  if (strict && result.size !== unique.length) throw new Error("Incomplete git cat-file batch");
  return result;
}

export function readFileIfFile(abs, encoding = "utf8") {
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
    return encoding === null ? { stat, content: fs.readFileSync(abs) } : fs.readFileSync(abs, encoding);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

export function readJsonFile(filePath, fallback = null) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return fallback; }
}

export function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function computeHubs(edgeSet) {
  const fanIn = new Map(), fanOut = new Map();
  for (const edge of edgeSet) {
    const [src, dst] = edge.split("->");
    fanOut.set(src, (fanOut.get(src) || 0) + 1);
    fanIn.set(dst, (fanIn.get(dst) || 0) + 1);
  }
  return [...new Set([...fanIn.keys(), ...fanOut.keys()])]
    .map((pkg) => {
      const fi = fanIn.get(pkg) || 0, fo = fanOut.get(pkg) || 0;
      return { pkg, fanIn: fi, fanOut: fo, total: fi + fo };
    })
    .sort((a, b) => b.fanIn - a.fanIn || b.total - a.total);
}

export function extractHttpRoutes(text) {
  const out = new Set();
  if (!text) return [];
  const clean = stripTsComments(text);
  EXPRESS_ROUTE_RE.lastIndex = 0;
  let m;
  while ((m = EXPRESS_ROUTE_RE.exec(clean)) !== null) {
    out.add(`${m[1].toUpperCase()} ${m[2]}`);
  }
  GO_ROUTE_RE.lastIndex = 0;
  while ((m = GO_ROUTE_RE.exec(clean)) !== null) {
    const norm = m[2].replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?:\.\.\.)?\}/g, ":$1");
    out.add(`${m[1].toUpperCase()} ${norm}`);
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export function extractSqliteTableNames(text, { includeVirtual = true } = {}) {
  const out = new Set();
  if (!text) return [];
  const re = /CREATE\s+(?:(TEMP|TEMPORARY|VIRTUAL)\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`'[]?([a-zA-Z_][a-zA-Z0-9_]*)["`'\]]?/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const isVirtual = (m[1] || "").toUpperCase() === "VIRTUAL";
    if (isVirtual && !includeVirtual) continue;
    out.add(m[2].toLowerCase());
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

export function countInnerFixCommits(body) {
  if (!body) return 0;
  let n = 0;
  for (const line of String(body).split("\n")) {
    if (INNER_FIX_LINE_RE.test(line)) n++;
  }
  return n;
}

export function isNonTestSource(filePath) {
  if (!filePath || GENERATED_FILES.has(filePath) || GENERATED_PATH_RE.test(filePath) || NON_SOURCE_EXT_RE.test(filePath) || TEST_PATH_RE.test(filePath)) {
    return false;
  }
  return /^(?:backend|server|src|cli|desktop|android\/app\/src\/main)\//.test(filePath) || filePath === "schema.ts";
}

export function isTestSource(filePath) {
  if (!filePath || GENERATED_PATH_RE.test(filePath) || NON_SOURCE_EXT_RE.test(filePath)) return false;
  return TEST_PATH_RE.test(filePath);
}

export function subsystemOf(filePath) {
  if (filePath === "schema.ts") return "schema";
  if (filePath.startsWith("backend/internal/")) {
    const parts = filePath.split("/");
    return parts.length >= 4 ? `backend/internal/${parts[2]}` : "backend/internal";
  }
  if (filePath.startsWith("backend/")) {
    const parts = filePath.split("/");
    return parts.length >= 3 ? `backend/${parts[1]}` : "backend";
  }
  if (filePath.startsWith("server/")) {
    const parts = filePath.split("/");
    return parts.length >= 3 ? `server/${parts[1]}` : "server";
  }
  if (filePath.startsWith("src/features/")) {
    const parts = filePath.split("/");
    return parts.length >= 4 ? `src/features/${parts[2]}` : "src/features";
  }
  if (filePath.startsWith("src/")) {
    const parts = filePath.split("/");
    return parts.length >= 3 ? `src/${parts[1]}` : "src";
  }
  if (filePath.startsWith("cli/")) return "cli";
  if (filePath.startsWith("desktop/")) return "desktop";
  if (filePath.startsWith("android/")) return "android";
  if (filePath.startsWith("scripts/")) return "scripts";
  return filePath.split("/")[0] || "root";
}

export function isHealthyStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (ASSEMBLY_MODS.has(src)) return true;
  if (!FOUNDATION_MODS.has(src) && FOUNDATION_MODS.has(dst)) return true;
  if (FOUNDATION_MODS.has(src) && LEAF_FOUNDATION_MODS.has(dst)) return true;
  return false;
}

function findSccCycles(edgeSet) {
  const allEdges = [...edgeSet].sort((a, b) => a.localeCompare(b));
  const adj = new Map(), nodes = new Set();
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    nodes.add(src); nodes.add(dst);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }
  let nextIdx = 0;
  const stack = [], onStack = new Set(), indices = new Map(), lowlink = new Map(), sccs = [], nodeToScc = new Map();
  function strongconnect(v) {
    indices.set(v, nextIdx); lowlink.set(v, nextIdx); nextIdx++;
    stack.push(v); onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [], sccId = sccs.length;
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        nodeToScc.set(w, sccId);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort((a, b) => a.localeCompare(b));
      sccs.push(comp);
    }
  }
  for (const n of [...nodes].sort((a, b) => a.localeCompare(b))) if (!indices.has(n)) strongconnect(n);
  const cycles = sccs.filter((c) => c.length > 1);
  return { allEdges, sccs, nodeToScc, cycles, cycleNodes: cycles.reduce((sum, c) => sum + c.length, 0) };
}

/**
 * Analyze deduplicated module import edges using deterministic Tarjan SCC.
 */
export function analyzeCouplingGraph(edgeSet) {
  const { allEdges, sccs, nodeToScc, cycles, cycleNodes } = findSccCycles(edgeSet);
  const netEdges = allEdges.filter((e) => !isHealthyStructuralEdge(e));
  const mutualPairs = [];
  for (const e of allEdges) {
    const [a, b] = e.split("->");
    if (a < b && edgeSet.has(`${b}->${a}`)) mutualPairs.push(`${a} <-> ${b}`);
  }
  const dagAdj = Array.from({ length: sccs.length }, () => new Set());
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    const u = nodeToScc.get(src), v = nodeToScc.get(dst);
    if (u !== undefined && v !== undefined && u !== v) dagAdj[u].add(v);
  }
  const depthMemo = new Int32Array(sccs.length);
  function dagDepth(u) {
    if (depthMemo[u]) return depthMemo[u];
    let best = 1;
    for (const v of dagAdj[u]) {
      const cand = 1 + dagDepth(v);
      if (cand > best) best = cand;
    }
    depthMemo[u] = best;
    return best;
  }
  let maxDepth = 0;
  for (let u = 0; u < sccs.length; u++) maxDepth = Math.max(maxDepth, dagDepth(u));

  return {
    totalEdges: allEdges.length,
    netEdges,
    coupling: netEdges.length,
    cycles,
    cycleNodes,
    mutualPairs,
    maxDepth,
  };
}

export function resolveTsImport(fromFile, spec, knownFiles) {
  if (!spec || !spec.startsWith(".") || /\.css(?:\?|$)/.test(spec)) return null;
  const cleanSpec = spec.split(/[?#]/, 1)[0];
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), cleanSpec));
  if (knownFiles.has(base)) return base;
  const stripped = base.replace(/\.(?:js|mjs|cjs|jsx)$/, "");
  for (const cand of [
    `${base}.ts`, `${base}.tsx`, `${stripped}.ts`, `${stripped}.tsx`,
    `${base}/index.ts`, `${base}/index.tsx`,
  ]) {
    if (knownFiles.has(cand)) return cand;
  }
  return null;
}

export function countTsFileDepEdges(tsImportsByFile, knownTsFiles) {
  let count = 0;
  for (const [srcFile, specs] of tsImportsByFile.entries()) {
    const seen = new Set();
    for (const spec of specs) {
      const dst = resolveTsImport(srcFile, spec, knownTsFiles);
      if (dst && dst !== srcFile && !seen.has(dst)) {
        seen.add(dst);
        count++;
      }
    }
  }
  return count;
}

const GO_KW = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for", "func", "go",
  "goto", "if", "import", "interface", "map", "package", "range", "return", "select", "struct", "switch", "type", "var",
  "true", "false", "nil", "iota", "append", "cap", "clear", "close", "complex", "copy", "delete", "imag", "len",
  "make", "max", "min", "new", "panic", "print", "println", "real", "recover", "error", "string", "int", "int64", "bool", "byte",
]);

function extractGoTopSymbols(text) {
  const decls = new Set(), refs = new Set();
  const clean = stripTsComments(text);
  for (const m of clean.matchAll(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)) {
    if (m[1] !== "init" && m[1] !== "main") decls.add(m[1]);
  }
  for (const m of clean.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    if (!GO_KW.has(m[1])) refs.add(m[1]);
  }
  return { topFuncs: [...decls], calls: [...refs] };
}

/**
 * Build compact two-level module coupling topology for the Observatory chord diagram:
 * - Outer ring: Server/Web/Go logical modules + healthy/net/cycle edges.
 * - Inner drill-down: TS/TSX file-level runtime vs type imports, Go same-package function call clusters.
 */
export function buildModuleTopology({ bizFiles, edgeSet, tsImportsByFile, tsRuntimeImportsByFile, knownTsFiles, goSymbolsByFile }) {
  const modMap = new Map(), tsByMod = new Map(), goByPkg = new Map();
  const ensureMod = (id, k) => {
    if (!modMap.has(id)) modMap.set(id, { id, k, fi: 0, fo: 0, ni: 0, no: 0, files: 0, w1: 0, allCyc: 0 });
    return modMap.get(id);
  };
  const pushTo = (map, key, val) => {
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push(val);
  };

  for (const [p, f] of bizFiles.entries()) {
    const mod = logicalModule(p);
    if (!mod) continue;
    const { cat } = classifyFile(p);
    if (cat === "go_biz") {
      ensureMod(mod, "g");
      pushTo(goByPkg, mod, { p, loc: f.loc || 0 });
    } else if (cat === "server_biz") {
      ensureMod(mod, "s");
      pushTo(tsByMod, mod, { p, loc: f.loc || 0 });
    } else if (cat === "web_biz" && !p.endsWith(".css")) {
      ensureMod(mod, "w");
      pushTo(tsByMod, mod, { p, loc: f.loc || 0 });
    }
  }

  const outerScc = findSccCycles(edgeSet || new Set());
  const cycSccOf = new Map();
  outerScc.cycles.forEach((c, ci) => c.forEach((m) => cycSccOf.set(m, ci)));

  const rawOuterEdges = [];
  for (const e of [...(edgeSet || [])].sort((a, b) => a.localeCompare(b))) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    const kindOf = (m) => (m === "cli" || m === "desktop" || m === "backend" || m.startsWith("backend/") ? "g" : m === "server" || m.startsWith("server/") || m === "schema" ? "s" : "w");
    const a = ensureMod(src, kindOf(src)), b = ensureMod(dst, kindOf(dst));
    const isCyc = cycSccOf.has(src) && cycSccOf.get(src) === cycSccOf.get(dst);
    const isNet = !isCyc && !isHealthyStructuralEdge(e);
    a.fo++; b.fi++;
    if (isNet) { a.no++; b.ni++; }
    rawOuterEdges.push([src, dst, isCyc ? 2 : isNet ? 1 : 0]);
  }

  const inner = {};
  for (const [mod, files] of tsByMod.entries()) {
    const rel = (p) => (p.startsWith(mod + "/") ? p.slice(mod.length + 1) : path.posix.basename(p));
    const nodes = files.map((f) => ({ id: f.p, lbl: rel(f.p), loc: f.loc })).sort((a, b) => a.lbl.localeCompare(b.lbl));
    const nIdx = new Map(nodes.map((n, i) => [n.id, i])), edgeMap = new Map();
    for (const f of files) {
      const rtSet = new Set(tsRuntimeImportsByFile?.get(f.p) || []);
      for (const spec of tsImportsByFile?.get(f.p) || []) {
        const dst = resolveTsImport(f.p, spec, knownTsFiles);
        if (!dst || dst === f.p || logicalModule(dst) !== mod || !nIdx.has(dst)) continue;
        const k = `${f.p}->${dst}`, rt = rtSet.has(spec) ? 1 : 0;
        if (!edgeMap.has(k)) edgeMap.set(k, { s: nIdx.get(f.p), d: nIdx.get(dst), rt, k });
        else if (rt) edgeMap.get(k).rt = 1;
      }
    }
    const eList = [...edgeMap.values()];
    const rtScc = findSccCycles(new Set(eList.filter((e) => e.rt).map((e) => e.k)));
    const allScc = findSccCycles(new Set(eList.map((e) => e.k)));
    const modKind = modMap.get(mod)?.k || "w";
    inner[mod] = {
      k: modKind, n: nodes.map((x) => [x.lbl, x.loc]), e: eList.map((x) => [x.s, x.d, x.rt]),
      rc: rtScc.cycles.map((c) => c.map((id) => nIdx.get(id))), ac: allScc.cycles.map((c) => c.map((id) => nIdx.get(id))),
    };
    Object.assign(modMap.get(mod), { files: nodes.length, w1: rtScc.cycleNodes, allCyc: allScc.cycleNodes });
  }

  for (const [pkg, files] of goByPkg.entries()) {
    const nodes = files.map((f) => ({ id: f.p, lbl: path.posix.basename(f.p), loc: f.loc })).sort((a, b) => a.lbl.localeCompare(b.lbl));
    const nIdx = new Map(nodes.map((n, i) => [n.id, i])), declOwner = new Map();
    for (const n of nodes) {
      for (const fn of goSymbolsByFile?.get(n.id)?.topFuncs || []) declOwner.set(fn, n.id);
    }
    const eSet = new Set(), eList = [];
    for (const n of nodes) {
      const byDst = new Map();
      for (const ident of goSymbolsByFile?.get(n.id)?.calls || []) {
        const owner = declOwner.get(ident);
        if (owner && owner !== n.id) pushTo(byDst, owner, ident);
      }
      for (const [dst, syms] of [...byDst.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        eSet.add(`${n.id}->${dst}`);
        eList.push([nIdx.get(n.id), nIdx.get(dst), [...new Set(syms)].sort((a, b) => a.localeCompare(b)).slice(0, 4)]);
      }
    }
    const scc = findSccCycles(eSet), mc = scc.cycles[0]?.length || 0;
    inner[pkg] = { k: "g", n: nodes.map((x) => [x.lbl, x.loc]), e: eList, c: scc.cycles.map((c) => c.map((id) => nIdx.get(id))), cn: scc.cycleNodes, mc };
    Object.assign(modMap.get(pkg), { files: nodes.length, w1: mc });
  }

  const kindOrder = { s: 0, w: 1, g: 2 };
  const ordered = [...modMap.values()].sort((a, b) =>
    (kindOrder[a.k] ?? 9) - (kindOrder[b.k] ?? 9) || (b.fi + b.fo) - (a.fi + a.fo) || a.id.localeCompare(b.id),
  );
  const oIdx = new Map(ordered.map((m, i) => [m.id, i]));
  const totalMods = ordered.length, cycleNodes = outerScc.cycleNodes;
  return {
    outer: {
      m: ordered.map((m) => [m.id, m.k, m.fi, m.fo, m.ni, m.no, m.files, m.w1, m.allCyc, cycSccOf.has(m.id) ? 1 : 0]),
      e: rawOuterEdges.map(([s, d, t]) => [oIdx.get(s), oIdx.get(d), t]),
      cycleNodes, cycleRate: totalMods > 0 ? Number(((cycleNodes / totalMods) * 100).toFixed(1)) : 0,
      netCount: rawOuterEdges.filter((x) => x[2] === 1).length,
    },
    inner,
  };
}

// Matches real debt/suppression markers without false-positives on domain identifiers like TODO_COLORS.
export const CODE_DEBT_RE = /(?:\/\/|\/\*)\s*(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable/g;
export const TEST_SKIP_RE = /\bt\.Skip(?:f|Now)?\s*\(|\b(?:it|test|describe)\.skip\b/g;
export const DEBT_MARKER_RE = /(?:\/\/|\/\*)\s*(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|\bt\.Skip\b|\b(?:it|test|describe)\.skip\b/g;

export const DUP_WINDOW = 12;
export const DUP_MIN_WINDOW_CHARS = 220;
export const DUP_MAX_IDIOM_FILES = 8;

const TRIVIAL_NORM_LINE_RE = /^(?:[{}[\](),;:]+|(?:package|import|export\s+type)\b.*|\}\s*else\s*\{|if\s+err\s*!=\s*nil\s*\{|return(?:\s+(?:nil|err|null|undefined|false|true))?;?)$/;

export function normalizeCodeLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("*/")) {
    return "";
  }
  const s = trimmed
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "STR")
    .replace(/\/\/.*$/, "")
    .replace(/\b\d+(?:\.\d+)?\b/g, "NUM")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || TRIVIAL_NORM_LINE_RE.test(s)) return "";
  return s;
}

function hashWindow64(text) {
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff; h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16; h2 ^= h2 >>> 13;
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function extractDupShingles(lines) {
  const norm = [];
  for (let i = 0; i < lines.length; i++) {
    const n = normalizeCodeLine(lines[i]);
    if (n) norm.push({ n, ln: i + 1 });
  }
  const normCount = norm.length, winCount = Math.max(0, normCount - DUP_WINDOW + 1);
  const hashes = Array.from({ length: winCount }), starts = new Int32Array(winCount), ends = new Int32Array(winCount);
  for (let i = 0; i < winCount; i++) {
    let joined = norm[i].n;
    for (let j = 1; j < DUP_WINDOW; j++) joined += "\n" + norm[i + j].n;
    starts[i] = norm[i].ln;
    ends[i] = norm[i + DUP_WINDOW - 1].ln;
    hashes[i] = joined.length >= DUP_MIN_WINDOW_CHARS ? hashWindow64(joined) : null;
  }
  return { normCount, hashes, starts, ends };
}

function mergeLineIntervals(intervals) {
  if (!intervals.length) return [];
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i], last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 2) { if (cur[1] > last[1]) last[1] = cur[1]; }
    else merged.push(cur.slice());
  }
  return merged;
}

export function fileKindLabel(filePath) {
  const { cat } = classifyFile(filePath);
  if (cat === "go_biz" || cat === "go_test") return "Go";
  if (cat === "server_biz") return "Server";
  return "Web";
}

export class DuplicationTracker {
  constructor() {
    this.files = new Map();
    this.hashIndex = new Map();
    this.fileDupCount = new Map();
    this.totalNormLines = 0;
    this.totalDupLines = 0;
  }

  updateFile(filePath, dupInfo) {
    const dirty = new Set();
    const prev = this.files.get(filePath);
    if (prev) {
      this.totalNormLines -= prev.normCount;
      this.totalDupLines -= this.fileDupCount.get(filePath) || 0;
      this.fileDupCount.delete(filePath);
      this.files.delete(filePath);
      for (const h of prev.uniqueHashes) {
        const set = this.hashIndex.get(h);
        if (!set) continue;
        const wasTracked = set.size <= DUP_MAX_IDIOM_FILES + 1;
        set.delete(filePath);
        if (set.size === 0) this.hashIndex.delete(h);
        else if (wasTracked || set.size <= DUP_MAX_IDIOM_FILES) for (const other of set) dirty.add(other);
      }
    }
    if (dupInfo && dupInfo.normCount > 0) {
      const uniqueHashes = new Set();
      for (let i = 0; i < dupInfo.hashes.length; i++) if (dupInfo.hashes[i]) uniqueHashes.add(dupInfo.hashes[i]);
      this.files.set(filePath, { ...dupInfo, uniqueHashes });
      this.totalNormLines += dupInfo.normCount;
      dirty.add(filePath);
      for (const h of uniqueHashes) {
        let set = this.hashIndex.get(h);
        if (!set) { set = new Set(); this.hashIndex.set(h, set); }
        set.add(filePath);
        if (set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES + 1) for (const other of set) dirty.add(other);
      }
    }
    for (const p of dirty) this._recalcFile(p);
  }

  _recalcFile(filePath) {
    const info = this.files.get(filePath);
    if (!info) return;
    const oldDup = this.fileDupCount.get(filePath) || 0;
    const { normCount, hashes } = info;
    if (hashes.length === 0) {
      if (oldDup !== 0) { this.totalDupLines -= oldDup; this.fileDupCount.set(filePath, 0); }
      return;
    }
    let newDup = 0, covered = null;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (!h) continue;
      const set = this.hashIndex.get(h);
      if (set && set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES) {
        if (!covered) covered = new Uint8Array(normCount);
        for (let j = i; j < i + DUP_WINDOW; j++) if (covered[j] === 0) { covered[j] = 1; newDup++; }
      }
    }
    if (newDup !== oldDup) { this.totalDupLines += newDup - oldDup; this.fileDupCount.set(filePath, newDup); }
  }

  getSummary() {
    const dupRate = this.totalNormLines > 0 ? Number(((this.totalDupLines / this.totalNormLines) * 100).toFixed(2)) : 0;
    return { dupLines: this.totalDupLines, normLines: this.totalNormLines, dupRate };
  }

  getTopPairs({ top = 15, filterFn = null } = {}) {
    const pairHashes = new Map();
    for (const [h, fileSet] of this.hashIndex.entries()) {
      if (fileSet.size < 2 || fileSet.size > DUP_MAX_IDIOM_FILES) continue;
      const arr = [...fileSet].sort((a, b) => a.localeCompare(b));
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i], b = arr[j];
          if (filterFn && !filterFn(a) && !filterFn(b)) continue;
          const key = `${a}\0${b}`;
          let hs = pairHashes.get(key);
          if (!hs) { hs = new Set(); pairHashes.set(key, hs); }
          hs.add(h);
        }
      }
    }
    const pairs = [];
    for (const [key, sharedHashes] of pairHashes.entries()) {
      const [fileA, fileB] = key.split("\0");
      const infoA = this.files.get(fileA), infoB = this.files.get(fileB);
      if (!infoA || !infoB) continue;
      const covA = new Uint8Array(infoA.normCount), covB = new Uint8Array(infoB.normCount);
      const spansA = [], spansB = [];
      let countA = 0, countB = 0;
      for (let i = 0; i < infoA.hashes.length; i++) {
        if (!infoA.hashes[i] || !sharedHashes.has(infoA.hashes[i])) continue;
        spansA.push([infoA.starts[i], infoA.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) if (covA[j] === 0) { covA[j] = 1; countA++; }
      }
      for (let i = 0; i < infoB.hashes.length; i++) {
        if (!infoB.hashes[i] || !sharedHashes.has(infoB.hashes[i])) continue;
        spansB.push([infoB.starts[i], infoB.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) if (covB[j] === 0) { covB[j] = 1; countB++; }
      }
      const dupLines = Math.min(countA, countB);
      if (dupLines < DUP_WINDOW) continue;
      const mergedA = mergeLineIntervals(spansA), mergedB = mergeLineIntervals(spansB);
      const bestA = mergedA.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedA[0]);
      const bestB = mergedB.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedB[0]);
      const minNorm = Math.max(1, Math.min(infoA.normCount, infoB.normCount));
      const similarity = Math.min(100, Math.round((dupLines / minNorm) * 100));
      const kindA = fileKindLabel(fileA), kindB = fileKindLabel(fileB);
      pairs.push({
        fileA, fileB, kind: kindA === kindB ? kindA : "Cross", dupLines, windows: sharedHashes.size,
        blocks: Math.min(mergedA.length, mergedB.length), similarity,
        sampleLineA: bestA[0], sampleEndA: bestA[1], sampleLineB: bestB[0], sampleEndB: bestB[1],
      });
    }
    pairs.sort((a, b) => b.dupLines - a.dupLines || b.similarity - a.similarity || a.fileA.localeCompare(b.fileA));
    return pairs.slice(0, top);
  }
}

export function classifyFile(filePath) {
  if (GENERATED_FILES.has(filePath)) return { cat: "other", isCode: false };
  if ((filePath.startsWith("backend/") || filePath.startsWith("cli/") || filePath.startsWith("desktop/")) && filePath.endsWith(".go")) {
    return { cat: filePath.endsWith("_test.go") ? "go_test" : "go_biz", isCode: true };
  }
  if (filePath.startsWith("tests/") && /\.(ts|tsx|js|mjs)$/.test(filePath)) return { cat: "server_test", isCode: true };
  if (filePath === "schema.ts") return { cat: "server_biz", isCode: true };
  if (filePath.startsWith("server/") && /\.(ts|tsx)$/.test(filePath)) {
    return { cat: /(\.test\.|\.spec\.)/.test(filePath) ? "server_test" : "server_biz", isCode: true };
  }
  if (filePath.startsWith("src/")) {
    if (/(\.test\.|\.spec\.)/.test(filePath) && /\.(ts|tsx|js|jsx)$/.test(filePath)) return { cat: "web_test", isCode: true };
    if (/\.(ts|tsx|css)$/.test(filePath)) return { cat: "web_biz", isCode: true };
  }
  return { cat: "other", isCode: false };
}

export function isBizNonCss(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "server_biz" || cat === "go_biz" || (cat === "web_biz" && !filePath.endsWith(".css"));
}
export function isComplexityTracked(filePath) { return BOOT_DOCS.has(filePath) || isBizNonCss(filePath); }
export function isTestFile(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "server_test" || cat === "web_test" || cat === "go_test";
}
export function isDebtTracked(filePath) {
  if (GENERATED_FILES.has(filePath)) return false;
  return filePath === "schema.ts" || filePath.startsWith("backend/") || filePath.startsWith("server/") || filePath.startsWith("src/") || filePath.startsWith("cli/") || filePath.startsWith("desktop/");
}

export function logicalModule(filePath) {
  const norm = filePath.replace(/\/+$/, "");
  if (norm === "schema" || norm === "schema.ts" || norm === "schema.js") return "schema";
  if (norm.startsWith("backend/internal/")) {
    const parts = norm.split("/");
    return parts.length >= 4 ? `backend/internal/${parts[2]}` : "backend/internal";
  }
  if (norm.startsWith("backend/")) {
    const parts = norm.split("/");
    return parts.length >= 3 ? `backend/${parts[1]}` : "backend";
  }
  if (norm === "backend") return "backend";
  if (norm.startsWith("server/")) {
    const parts = norm.split("/");
    return parts.length >= 3 ? `server/${parts[1]}` : "server";
  }
  if (norm === "server") return "server";
  if (norm.startsWith("src/features/")) {
    const parts = norm.split("/");
    if (parts.length >= 4) return `src/features/${parts[2]}`;
    if (parts.length === 3 && !/\.[a-z0-9]+$/i.test(parts[2])) return `src/features/${parts[2]}`;
    return "src/features";
  }
  if (norm.startsWith("src/")) {
    const parts = norm.split("/");
    if (parts.length >= 3) return `src/${parts[1]}`;
    if (parts.length === 2 && !/\.[a-z0-9]+$/i.test(parts[1])) return `src/${parts[1]}`;
    return "src";
  }
  if (norm.startsWith("cli/")) return "cli";
  if (norm.startsWith("desktop/")) return "desktop";
  return null;
}

export function topModule(filePath) {
  return logicalModule(filePath) || filePath.split("/")[0];
}

export function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return text.charCodeAt(text.length - 1) === 10 ? n - 1 : n;
}

export const countCodeDebtMarkers = (text) => (text ? (text.match(CODE_DEBT_RE)?.length || 0) : 0);
export const countTestSkips = (text) => (text ? (text.match(TEST_SKIP_RE)?.length || 0) : 0);
export function countDebtMarkers(text) {
  if (!text) return 0;
  const m = text.match(DEBT_MARKER_RE);
  return m ? m.length : 0;
}

function extractGoStats(filePath, lines) {
  const details = [], seenFuncKeys = new Map();
  let braceDepth = 0, inBlockComment = false, inRawString = false, activeFn = null, totalBranches = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!activeFn && !inBlockComment && !inRawString && braceDepth === 0 && /^func\s+/.test(raw)) {
      activeFn = { startLine: i, sigLine: raw, opened: false, branches: 0 };
    }
    if (!inBlockComment && !inRawString) {
      const mBr = raw.match(/\b(?:if|for|case|switch)\b/g);
      if (mBr) {
        totalBranches += mBr.length;
        if (activeFn) activeFn.branches += mBr.length;
      }
    }
    let inStr = null;
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j], next = raw[j + 1];
      if (inBlockComment) { if (ch === "*" && next === "/") { inBlockComment = false; j++; } continue; }
      if (inRawString) { if (ch === "`") inRawString = false; continue; }
      if (inStr) { if (ch === "\\") { j++; continue; } if (ch === inStr) inStr = null; continue; }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j++; continue; }
      if (ch === "`") { inRawString = true; continue; }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === "{") {
        braceDepth++;
        if (activeFn && !activeFn.opened && braceDepth === 1) activeFn.opened = true;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (activeFn && activeFn.opened && braceDepth === 0) {
          const flen = i - activeFn.startLine + 1;
          if (flen >= 100) {
            const sig = activeFn.sigLine.replace(/^func\s+/, "").replace(/\{.*$/, "").trim();
            const recvMatch = sig.match(/^\(([^)]+)\)\s*([A-Za-z_][A-Za-z0-9_]*)/);
            let name = "", keyName = "";
            if (recvMatch) {
              const recvTokens = recvMatch[1].trim().split(/\s+/);
              name = recvMatch[2];
              keyName = `${recvTokens[recvTokens.length - 1].replace(/^\*/, "")}.${name}`;
            } else {
              const fnMatch = sig.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
              name = fnMatch ? fnMatch[1] : sig.slice(0, 32);
              keyName = name;
            }
            const dup = seenFuncKeys.get(keyName) || 0;
            seenFuncKeys.set(keyName, dup + 1);
            details.push({
              key: `${filePath}::${dup > 0 ? `${keyName}#${dup + 1}` : keyName}`,
              lang: "Go", name, displayName: keyName, line: activeFn.startLine + 1, endLine: i + 1, loc: flen, branches: activeFn.branches,
            });
          }
          activeFn = null;
        }
      }
    }
    if (activeFn && !activeFn.opened && !inBlockComment && !inRawString && i - activeFn.startLine > 10) activeFn = null;
  }
  return { details, branches: totalBranches };
}

const TS_DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[<(]/;
const TS_ARROW_RE = /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)/;
const TS_METHOD_RE = /^\s{2}(?:(?:public|private|protected|readonly|static|override|async)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(/;
const TS_KW_IGNORE = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try", "do", "new", "typeof", "delete", "throw"]);
const TYPE_BRACE_PREFIX_RE = /[:|&<,(=[?;]/;

function extractTsLongFuncs(filePath, lines) {
  const isTsx = filePath.endsWith(".tsx"), results = [], seenKeys = new Map();
  let braceDepth = 0, inBlockComment = false, inTemplate = false, activeFn = null;
  const tplExprDepthStack = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], trimmed = raw.trim();
    if (!activeFn && !inBlockComment && !inTemplate) {
      let fnName = null, isComponent = false, isArrow = false;
      if (braceDepth === 0) {
        const m1 = TS_DECL_RE.exec(trimmed);
        if (m1) { fnName = m1[1]; isComponent = isTsx && /^[A-Z]/.test(fnName); }
        else {
          const m2 = TS_ARROW_RE.exec(trimmed);
          if (m2) { fnName = m2[1]; isArrow = true; isComponent = isTsx && /^[A-Z]/.test(fnName); }
        }
      } else if (braceDepth === 1 && !isTsx) {
        const m3 = TS_METHOD_RE.exec(raw);
        if (m3 && !TS_KW_IGNORE.has(m3[1]) && !trimmed.includes("=>")) fnName = m3[1];
      }
      if (fnName && !isComponent) {
        activeFn = {
          name: fnName, startLine: i, startDepth: braceDepth, isArrow, opened: false,
          sawParams: false, sawArrow: false, sigParenDepth: 0, sigAngleDepth: 0, typeBraceDepth: 0, lastSigChar: "", branches: 0,
        };
      }
    }
    if (activeFn && activeFn.opened && !inTemplate && !inBlockComment && /\b(if|for|while|case|switch|catch)\b/.test(trimmed)) activeFn.branches++;

    let inStr = null, inRegex = false, inRegexClass = false, prevNonWs = "";
    for (let j = 0; j < raw.length; j++) {
      const ch = raw[j], next = raw[j + 1];
      if (inBlockComment) { if (ch === "*" && next === "/") { inBlockComment = false; j++; } continue; }
      if (inTemplate) {
        if (ch === "\\") { j++; continue; }
        if (ch === "`") { inTemplate = false; prevNonWs = "`"; continue; }
        if (ch === "$" && next === "{") { tplExprDepthStack.push(braceDepth); braceDepth++; inTemplate = false; prevNonWs = "{"; j++; }
        continue;
      }
      if (inRegex) {
        if (ch === "\\") { j++; continue; }
        if (inRegexClass) { if (ch === "]") inRegexClass = false; continue; }
        if (ch === "[") { inRegexClass = true; continue; }
        if (ch === "/") { inRegex = false; prevNonWs = "/"; }
        continue;
      }
      if (inStr) {
        if (ch === "\\") { j++; continue; }
        if (ch === inStr) { inStr = null; prevNonWs = ch; if (activeFn && !activeFn.opened) activeFn.lastSigChar = '"'; }
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j++; continue; }
      if (ch === "/" && (prevNonWs === "" || "([{:;,=!&|?~+-*^".includes(prevNonWs))) { inRegex = true; inRegexClass = false; continue; }
      if (ch === '"' || ch === "'") { if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow) activeFn = null; inStr = ch; continue; }
      if (ch === "`") { if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow) activeFn = null; inTemplate = true; continue; }
      if (activeFn && !activeFn.opened && activeFn.isArrow && activeFn.sawArrow && !/\s/.test(ch) && ch !== "{") activeFn = null;

      if (activeFn && !activeFn.opened) {
        if (ch === "=" && next === ">") {
          if (activeFn.isArrow && activeFn.sigParenDepth === 0 && activeFn.typeBraceDepth === 0) activeFn.sawArrow = true;
          activeFn.lastSigChar = ">"; prevNonWs = ">"; j++; continue;
        }
        if (ch === "(") { activeFn.sigParenDepth++; activeFn.lastSigChar = "("; prevNonWs = "("; continue; }
        if (ch === ")") {
          if (activeFn.sigParenDepth > 0 && --activeFn.sigParenDepth === 0) activeFn.sawParams = true;
          activeFn.lastSigChar = ")"; prevNonWs = ")"; continue;
        }
        if (activeFn.sigParenDepth === 0 && activeFn.typeBraceDepth === 0) {
          if (ch === "<") { activeFn.sigAngleDepth++; activeFn.lastSigChar = "<"; prevNonWs = "<"; continue; }
          if (ch === ">" && activeFn.sigAngleDepth > 0) { activeFn.sigAngleDepth--; activeFn.lastSigChar = ">"; prevNonWs = ">"; continue; }
        }
        if (ch === "{") {
          braceDepth++;
          const isTypeLiteralBrace = activeFn.sigParenDepth > 0 || activeFn.sigAngleDepth > 0 || activeFn.typeBraceDepth > 0 ||
            (activeFn.isArrow && !activeFn.sawArrow) || (!activeFn.sawArrow && TYPE_BRACE_PREFIX_RE.test(activeFn.lastSigChar));
          if (isTypeLiteralBrace) { activeFn.typeBraceDepth++; activeFn.lastSigChar = "{"; }
          else if (braceDepth === activeFn.startDepth + 1) activeFn.opened = true;
          prevNonWs = "{"; continue;
        }
        if (ch === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          if (activeFn.typeBraceDepth > 0) activeFn.typeBraceDepth--;
          activeFn.lastSigChar = "}"; prevNonWs = "}"; continue;
        }
        if (!/\s/.test(ch)) { activeFn.lastSigChar = ch; prevNonWs = ch; }
        continue;
      }

      if (ch === "{") braceDepth++;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (tplExprDepthStack.length > 0 && braceDepth === tplExprDepthStack[tplExprDepthStack.length - 1]) {
          tplExprDepthStack.pop(); inTemplate = true; prevNonWs = "}"; continue;
        }
        if (activeFn && activeFn.opened && braceDepth <= activeFn.startDepth) {
          const flen = i - activeFn.startLine + 1;
          if (flen >= 100) {
            const dup = seenKeys.get(activeFn.name) || 0;
            seenKeys.set(activeFn.name, dup + 1);
            results.push({
              key: `${filePath}::${dup > 0 ? `${activeFn.name}#${dup + 1}` : activeFn.name}`,
              lang: fileKindLabel(filePath), name: activeFn.name, displayName: activeFn.name,
              line: activeFn.startLine + 1, endLine: i + 1, loc: flen, branches: activeFn.branches,
            });
          }
          activeFn = null;
        }
      }
      if (!/\s/.test(ch)) prevNonWs = ch;
    }
    if (activeFn && !activeFn.opened && !inTemplate && activeFn.sigParenDepth === 0 && activeFn.typeBraceDepth === 0 &&
      (trimmed.endsWith(";") || i - activeFn.startLine > 25)) activeFn = null;
  }
  return results;
}

function stripTsComments(text) {
  let out = "", inBlock = false, inLine = false, inStr = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], next = text[i + 1];
    if (inLine) { if (ch === "\n") { inLine = false; out += "\n"; } continue; }
    if (inBlock) { if (ch === "*" && next === "/") { inBlock = false; i++; } else if (ch === "\n") out += "\n"; continue; }
    if (inStr) { out += ch; if (ch === "\\") { if (next !== undefined) { out += next; i++; } continue; } if (ch === inStr) inStr = null; continue; }
    if (ch === "/" && next === "/") { inLine = true; continue; }
    if (ch === "/" && next === "*") { inBlock = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

export function analyzeSourceBuffer(filePath, buf, { includeSymbols = false } = {}) {
  if (!buf) return null;
  const bytes = buf.length;
  if (BOOT_DOCS.has(filePath)) {
    return {
      bytes, loc: 0, branches: 0, longFuncs: 0, edges: [], tsImports: [], tsRuntimeImports: [],
      states: 0, refs: 0, effects: 0, codeDebtCount: 0, testSkipCount: 0, debtCount: 0,
      httpRoutes: [], sqliteTables: [], funcDetails: [], goSymbols: null, dup: null,
    };
  }

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const loc = text.endsWith("\n") ? lines.length - 1 : lines.length;
  const edges = [];
  let funcDetails = [], tsImports = [], tsRuntimeImports = [];
  let states = 0, refs = 0, effects = 0, branches = 0, goSymbols = null;
  const codeDebtCount = isDebtTracked(filePath) ? countCodeDebtMarkers(text) : 0;
  const testSkipCount = isDebtTracked(filePath) && isTestFile(filePath) ? countTestSkips(text) : 0;
  const debtCount = isDebtTracked(filePath) ? countDebtMarkers(text) : 0;
  const httpRoutes = isBackendBiz(filePath) ? extractHttpRoutes(text) : [];
  const sqliteTables = isBackendBiz(filePath) ? extractSqliteTableNames(text, { includeVirtual: true }) : [];

  if (filePath.endsWith(".go") && !filePath.endsWith("_test.go")) {
    const goStats = extractGoStats(filePath, lines);
    funcDetails = goStats.details;
    branches = goStats.branches;
    if (includeSymbols) goSymbols = extractGoTopSymbols(text);
  } else if (filePath.endsWith(".ts") || filePath.endsWith(".tsx")) {
    funcDetails = extractTsLongFuncs(filePath, lines);
    const tsTok = analyzeTsTokens(filePath, text);
    branches = tsTok.branches;
    if (filePath.startsWith("src/")) {
      states = tsTok.states;
      refs = tsTok.refs;
      effects = tsTok.effects;
    }
    tsImports = tsTok.imports.filter((s) => s.startsWith(".") && !/\.css(?:\?|$)/.test(s));
    tsRuntimeImports = tsTok.runtimeImports.filter((s) => s.startsWith(".") && !/\.css(?:\?|$)/.test(s));

    const srcMod = logicalModule(filePath);
    if (srcMod) {
      const seen = new Set();
      for (const spec of tsImports) {
        const cleanSpec = spec.split(/[?#]/, 1)[0];
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), cleanSpec));
        const dstMod = logicalModule(resolved);
        if (dstMod && dstMod !== srcMod) {
          const key = `${srcMod}->${dstMod}`;
          if (!seen.has(key)) { seen.add(key); edges.push(key); }
        }
      }
    }
  }

  return {
    bytes, loc, branches, longFuncs: funcDetails.length, edges, tsImports, tsRuntimeImports,
    states, refs, effects, codeDebtCount, testSkipCount, debtCount,
    httpRoutes, sqliteTables, funcDetails, goSymbols, dup: extractDupShingles(lines),
  };
}

/**
 * Conserved system complexity index (mean of 4 conserved ratios; 1.0x healthy baseline, 1.5x overload).
 * Splitting files cannot wash away routes/tables, branches, cross-file import edges, or boot docs.
 */
export function computeComplexityIndex({ surface = 0, branches = 0, depEdges = 0, bootKB = 0 }) {
  const { surface: bS, branches: bB, depEdges: bD, bootKB: bK } = COMPLEXITY_BASE;
  return Number(((surface / bS + branches / bB + depEdges / bD + bootKB / bK) / 4).toFixed(3));
}
