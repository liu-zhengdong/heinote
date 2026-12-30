#!/usr/bin/env node
/**
 * HeiNote Anti-Rot Ratchet Guard & Agent Complexity Hotspot Scanner.
 * Zero third-party dependencies. Shares analysis primitives with `collect.mjs` via `analyzer.mjs`.
 *
 * Usage:
 *   node scripts/health/check.mjs                     # Run hard ratchet gate against current workspace
 *   node scripts/health/check.mjs --hotspots [N]      # Print Top N complexity hotspots for Agent/human refactoring
 *   node scripts/health/check.mjs --hotspots --dir server --json
 *   node scripts/health/check.mjs --ratchet           # One-way tighten ratchet.json downward after refactoring
 *   node scripts/health/check.mjs --rsi-probe         # Run deterministic evolution probe
 *   node scripts/health/check.mjs --github-summary    # Run gate and append Markdown summary to $GITHUB_STEP_SUMMARY
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeSourceBuffer,
  buildModuleTopology,
  computeComplexityIndex,
  computeHubs,
  countDebtMarkers,
  countTsFileDepEdges,
  execGit,
  fileKindLabel,
  isBizNonCss,
  isDebtTracked,
  readFileIfFile,
} from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RATCHET_PATH = path.join(__dirname, "ratchet.json");

export const COMPAT_SUNSET_WARN_DAYS = 14;
export const DEFAULT_LIMITS = {
  newFileMaxLoc: 800,
  fileBuffer: 50,
  newFuncMaxLoc: 150,
  funcBuffer: 20,
  newComponentMaxStates: 25,
  stateBuffer: 3,
  agentsMdMaxKB: 24,
};

const COMPAT_SUNSET_FILE_RE = /^(?:backend|server|src|cli|desktop|scripts)\/.+\.(?:go|ts|tsx|mts|cts|js|jsx|mjs|cjs|sh)$/;
const COMPAT_SUNSET_TEST_RE = /(?:_test\.go|\.(?:test|spec)\.[^/]+|^tests\/|^scripts\/health\/check\.mjs$)/;
const COMPAT_SUNSET_MARKER_RE = /\bcompat\s*\(\s*sunset\s*:\s*([^)\s]+)\s*\)/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function formatLocalISODate(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getFullYear(), 4)}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function parseStrictISODateUTC(raw) {
  const m = ISO_DATE_RE.exec(String(raw || "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const utc = Date.UTC(y, mo - 1, d);
  const dt = new Date(utc);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? utc : null;
}

function extractLineCommentText(line, isShell) {
  const trimmed = line.trimStart();
  if (isShell) {
    if (trimmed.startsWith("#")) return trimmed;
    const idx = line.indexOf(" #");
    return idx >= 0 ? line.slice(idx + 1) : "";
  }
  if (/^(?:\/\/|\/\*|\*)/.test(trimmed)) return trimmed;
  const slashIdx = line.indexOf("//"), blockIdx = line.indexOf("/*");
  if (slashIdx >= 0 && (blockIdx < 0 || slashIdx < blockIdx)) return line.slice(slashIdx);
  return blockIdx >= 0 ? line.slice(blockIdx) : "";
}

export function scanCompatSunsets(rootDir, files, nowDate = formatLocalISODate()) {
  const todayStr = String(nowDate || formatLocalISODate()).trim();
  const todayUTC = parseStrictISODateUTC(todayStr) ?? parseStrictISODateUTC(formatLocalISODate());
  const markers = [];
  for (const rel of files) {
    const normRel = rel.replace(/\\/g, "/");
    if (!COMPAT_SUNSET_FILE_RE.test(normRel) || COMPAT_SUNSET_TEST_RE.test(normRel)) continue;
    const text = readFileIfFile(path.join(rootDir, normRel));
    if (text === null) continue;
    const isShell = normRel.endsWith(".sh");
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const comment = extractLineCommentText(lines[i], isShell);
      const m = comment && COMPAT_SUNSET_MARKER_RE.exec(comment);
      if (!m) continue;
      const sunset = m[1];
      const sunsetUTC = parseStrictISODateUTC(sunset);
      if (sunsetUTC === null) {
        markers.push({ file: normRel, line: i + 1, sunset, today: todayStr, status: "invalid", daysLeft: null });
        continue;
      }
      const daysLeft = Math.round((sunsetUTC - todayUTC) / 86_400_000);
      const status = daysLeft < 0 ? "expired" : daysLeft <= COMPAT_SUNSET_WARN_DAYS ? "soon" : "active";
      markers.push({ file: normRel, line: i + 1, sunset, today: todayStr, status, daysLeft });
    }
  }
  return markers;
}

function listWorkspaceFiles(rootDir) {
  return execGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 32 * 1024 * 1024 })
    .split("\0")
    .filter((s) => s && fs.existsSync(path.join(rootDir, s)));
}

/**
 * Scan current on-disk workspace (including unstaged edits and newly created files).
 */
export function scanWorkspace(rootDir = DEFAULT_ROOT, opts = {}) {
  const files = opts.files || listWorkspaceFiles(rootDir);
  const bizFiles = new Map();
  const longFuncsMap = new Map();
  const webComponents = new Map();
  const tsImportsByFile = new Map();
  const tsRuntimeImportsByFile = new Map();
  const knownTsFiles = new Set();
  const goSymbolsByFile = new Map();
  const dupTracker = new DuplicationTracker();
  const edgeSet = new Set();
  const routeSet = new Set();
  const tableSet = new Set();
  let bootBytes = 0, agentsBytes = 0, debtMarkers = 0, branches = 0;
  const debtByFile = new Map();

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    const entry = readFileIfFile(abs, null);
    if (!entry) continue;
    const { stat, content: buf } = entry;

    if (BOOT_DOCS.has(rel)) {
      bootBytes += stat.size;
      if (rel === "AGENTS.md") agentsBytes = stat.size;
      continue;
    }

    const biz = isBizNonCss(rel);
    const debtTracked = isDebtTracked(rel) && /\.(go|ts|tsx|js|jsx)$/.test(rel);
    if (!biz && !debtTracked) continue;

    if (debtTracked && !biz) {
      const dm = countDebtMarkers(buf.toString("utf8"));
      if (dm > 0) { debtMarkers += dm; debtByFile.set(rel, dm); }
      continue;
    }

    const info = analyzeSourceBuffer(rel, buf, { includeSymbols: Boolean(opts.includeSymbols) });
    if (!info) continue;
    if (info.debtCount > 0) { debtMarkers += info.debtCount; debtByFile.set(rel, info.debtCount); }
    branches += info.branches || 0;
    for (const r of info.httpRoutes || []) routeSet.add(r);
    for (const t of info.sqliteTables || []) tableSet.add(t);

    bizFiles.set(rel, { path: rel, loc: info.loc, bytes: info.bytes, kind: fileKindLabel(rel) });
    if (rel.endsWith(".ts") || rel.endsWith(".tsx")) {
      knownTsFiles.add(rel);
      if (info.tsImports.length) tsImportsByFile.set(rel, info.tsImports);
      if (info.tsRuntimeImports.length) tsRuntimeImportsByFile.set(rel, info.tsRuntimeImports);
    }
    if (info.goSymbols) goSymbolsByFile.set(rel, info.goSymbols);
    if (info.dup) dupTracker.updateFile(rel, info.dup);

    for (const fn of info.funcDetails) longFuncsMap.set(fn.key, { ...fn, path: rel });
    if (info.states > 0 || info.effects > 0) {
      webComponents.set(rel, { path: rel, states: info.states, refs: info.refs || 0, effects: info.effects, loc: info.loc });
    }
    for (const e of info.edges) edgeSet.add(e);
  }

  let locSum = 0, locSqSum = 0, bigFilesCount = 0;
  for (const f of bizFiles.values()) {
    locSum += f.loc;
    locSqSum += f.loc * f.loc;
    if (f.loc >= 1000) bigFilesCount++;
  }
  const wFileLoc = locSum > 0 ? Math.round(locSqSum / locSum) : 0;
  const longFuncsCount = longFuncsMap.size;
  const couplingGraph = analyzeCouplingGraph(edgeSet);
  const couplingEdges = couplingGraph.coupling;
  const totalCouplingEdges = couplingGraph.totalEdges;
  const maxChainDepth = couplingGraph.maxDepth;
  const cycleNodes = couplingGraph.cycleNodes;
  const bootKB = Number((bootBytes / 1024).toFixed(1));
  const agentsKB = Number((agentsBytes / 1024).toFixed(1));
  const routes = routeSet.size, tables = tableSet.size, surface = routes + tables;
  const depEdges = countTsFileDepEdges(tsImportsByFile, knownTsFiles);
  const complexity = computeComplexityIndex({ surface, branches, depEdges, bootKB });
  const pkgHubs = computeHubs(edgeSet);
  const dupSummary = dupTracker.getSummary();
  const compatSunsets = scanCompatSunsets(rootDir, files, opts.nowDate);
  const topology = opts.includeSymbols
    ? buildModuleTopology({ bizFiles, edgeSet, tsImportsByFile, tsRuntimeImportsByFile, knownTsFiles, goSymbolsByFile })
    : null;

  return {
    summary: {
      complexity,
      surface,
      routes,
      tables,
      branches,
      depEdges,
      wFileLoc,
      longFuncs: longFuncsCount,
      bigFiles: bigFilesCount,
      couplingEdges,
      totalCouplingEdges,
      maxChainDepth,
      cycleNodes,
      bootKB,
      agentsKB,
      debtMarkers,
      bizFileCount: bizFiles.size,
      bizLoc: locSum,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
    },
    bizFiles,
    funcs: longFuncsMap,
    webComponents,
    edgeSet,
    netCouplingEdges: couplingGraph.netEdges,
    cycles: couplingGraph.cycles,
    mutualPairs: couplingGraph.mutualPairs,
    pkgHubs,
    debtByFile,
    dupTracker,
    compatSunsets,
    topology,
  };
}

export function buildInitialRatchet(scan, limits = DEFAULT_LIMITS) {
  const files = {};
  for (const f of [...scan.bizFiles.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.loc > limits.newFileMaxLoc) files[f.path] = f.loc;
  }
  const funcs = {};
  for (const fn of [...scan.funcs.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (fn.loc >= limits.newFuncMaxLoc) funcs[fn.key] = fn.loc;
  }
  const webStates = {};
  for (const c of [...scan.webComponents.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (c.states >= limits.newComponentMaxStates) webStates[c.path] = c.states;
  }
  return {
    version: 1,
    limits: {
      ...limits,
      maxCouplingEdges: scan.summary.couplingEdges,
      maxChainDepth: scan.summary.maxChainDepth,
      maxCycleNodes: scan.summary.cycleNodes,
      maxDebtMarkers: scan.summary.debtMarkers,
    },
    files,
    funcs,
    webStates,
  };
}

export function evaluateRatchet(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...ratchet.limits };
  const baseFiles = ratchet.files || {};
  const baseFuncs = ratchet.funcs || {};
  const baseStates = ratchet.webStates || {};
  const violations = [], warnings = [], improvements = [];

  for (const f of scan.bizFiles.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFiles, f.path)) {
      const base = baseFiles[f.path], maxAllowed = base + lim.fileBuffer;
      if (f.loc > maxAllowed) {
        violations.push({
          rule: "legacy-file-growth", target: f.path, actual: f.loc, limit: maxAllowed, baseline: base,
          message: `${f.path} 膨胀至 ${f.loc} 行，超过存量水位 ${base}（+${lim.fileBuffer} 缓冲 = ${maxAllowed}）；请拆分后再合入`,
        });
      } else if (f.loc <= lim.newFileMaxLoc) {
        improvements.push(`文件 ${f.path} 已瘦身至 ${f.loc} 行（可从存量豁免移除）`);
      } else if (f.loc <= base - 50) {
        improvements.push(`文件 ${f.path} 已瘦身 ${base} -> ${f.loc} 行`);
      }
    } else if (f.loc > lim.newFileMaxLoc) {
      violations.push({
        rule: "new-file-size", target: f.path, actual: f.loc, limit: lim.newFileMaxLoc,
        message: `新增业务文件 ${f.path} 达 ${f.loc} 行，超过新文件上限 ${lim.newFileMaxLoc} 行；请按职责拆模块`,
      });
    }
  }
  for (const oldPath of Object.keys(baseFiles)) {
    if (!scan.bizFiles.has(oldPath)) improvements.push(`存量巨石 ${oldPath} 已删除或拆分（可移除水位）`);
  }

  for (const fn of scan.funcs.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFuncs, fn.key)) {
      const base = baseFuncs[fn.key], maxAllowed = base + lim.funcBuffer;
      if (fn.loc > maxAllowed) {
        violations.push({
          rule: "legacy-func-growth", target: `${fn.path}:${fn.line}`, actual: fn.loc, limit: maxAllowed, baseline: base,
          message: `${fn.path}:${fn.line} ${fn.displayName}() 膨胀至 ${fn.loc} 行，超过水位 ${base}（+${lim.funcBuffer} 缓冲 = ${maxAllowed}）`,
        });
      } else if (fn.loc < lim.newFuncMaxLoc) {
        improvements.push(`函数 ${fn.displayName}() 已拆至 ${fn.loc} 行（可移除豁免）`);
      } else if (fn.loc <= base - 30) {
        improvements.push(`函数 ${fn.displayName}() 已瘦身 ${base} -> ${fn.loc} 行`);
      }
    } else if (fn.loc >= lim.newFuncMaxLoc) {
      violations.push({
        rule: "new-long-func", target: `${fn.path}:${fn.line}`, actual: fn.loc, limit: lim.newFuncMaxLoc - 1,
        message: `新增超长 ${fn.lang} 函数 ${fn.path}:${fn.line} ${fn.displayName}() 达 ${fn.loc} 行（上限 < ${lim.newFuncMaxLoc} 行）`,
      });
    }
  }
  for (const oldKey of Object.keys(baseFuncs)) {
    if (!scan.funcs.has(oldKey)) improvements.push(`存量长函数 ${oldKey} 已拆解或移除（可收紧水位）`);
  }

  for (const c of scan.webComponents.values()) {
    if (Object.prototype.hasOwnProperty.call(baseStates, c.path)) {
      const base = baseStates[c.path], maxAllowed = base + lim.stateBuffer;
      if (c.states > maxAllowed) {
        violations.push({
          rule: "legacy-web-state-growth", target: c.path, actual: c.states, limit: maxAllowed, baseline: base,
          message: `${c.path} 状态数增至 ${c.states} 个 useState，超过水位 ${base}（+${lim.stateBuffer} 缓冲 = ${maxAllowed}）；请抽自定义 hook 或子组件`,
        });
      } else if (c.states < lim.newComponentMaxStates) {
        improvements.push(`组件 ${c.path} 状态已降至 ${c.states} 个（可移除豁免）`);
      } else if (c.states <= base - 4) {
        improvements.push(`组件 ${c.path} 状态已缩减 ${base} -> ${c.states}`);
      }
    } else if (c.states >= lim.newComponentMaxStates) {
      violations.push({
        rule: "new-web-state-overload", target: c.path, actual: c.states, limit: lim.newComponentMaxStates - 1,
        message: `新增高状态组件 ${c.path} 含 ${c.states} 个 useState（上限 < ${lim.newComponentMaxStates} 个）`,
      });
    }
  }
  for (const oldPath of Object.keys(baseStates)) {
    if (!scan.webComponents.has(oldPath)) improvements.push(`高状态组件 ${oldPath} 已拆解或移除（可收紧水位）`);
  }

  if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges > lim.maxCouplingEdges) {
    violations.push({
      rule: "coupling-edges", target: "src/* & backend/*", actual: scan.summary.couplingEdges, limit: lim.maxCouplingEdges,
      message: `净跨模块耦合边增至 ${scan.summary.couplingEdges} 条（水位上限 ${lim.maxCouplingEdges} 条，总边 ${scan.summary.totalCouplingEdges}），请勿引入新的横向或反向耦合`,
    });
  } else if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges < lim.maxCouplingEdges) {
    improvements.push(`净跨模块耦合边减少 ${lim.maxCouplingEdges} -> ${scan.summary.couplingEdges}（总边 ${scan.summary.totalCouplingEdges}）`);
  }

  if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth > lim.maxChainDepth) {
    violations.push({
      rule: "chain-depth", target: "src/* & backend/*", actual: scan.summary.maxChainDepth, limit: lim.maxChainDepth,
      message: `跨模块最长依赖链深度增至 ${scan.summary.maxChainDepth} 层（水位上限 ${lim.maxChainDepth} 层），请避免继续拉深模块调用链`,
    });
  } else if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth < lim.maxChainDepth) {
    improvements.push(`跨模块依赖链深度缩减 ${lim.maxChainDepth} -> ${scan.summary.maxChainDepth} 层`);
  }

  if (typeof lim.maxCycleNodes === "number" && scan.summary.cycleNodes > lim.maxCycleNodes) {
    violations.push({
      rule: "cycle-nodes", target: "src/* & backend/*", actual: scan.summary.cycleNodes, limit: lim.maxCycleNodes,
      message: `循环依赖节点数增至 ${scan.summary.cycleNodes} 个（水位上限 ${lim.maxCycleNodes} 个），请勿将新模块拉入循环依赖环`,
    });
  } else if (typeof lim.maxCycleNodes === "number" && scan.summary.cycleNodes < lim.maxCycleNodes) {
    improvements.push(`循环依赖节点数减少 ${lim.maxCycleNodes} -> ${scan.summary.cycleNodes} 个`);
  }

  if (typeof lim.agentsMdMaxKB === "number" && scan.summary.agentsKB > lim.agentsMdMaxKB) {
    violations.push({
      rule: "agents-md-size", target: "AGENTS.md", actual: scan.summary.agentsKB, limit: lim.agentsMdMaxKB,
      message: `AGENTS.md 膨胀至 ${scan.summary.agentsKB} KB（上限 ${lim.agentsMdMaxKB} KB）；请删旧写新控制开机规则税`,
    });
  }

  if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers > lim.maxDebtMarkers) {
    violations.push({
      rule: "debt-markers", target: "src/, backend/, cli/, desktop/", actual: scan.summary.debtMarkers, limit: lim.maxDebtMarkers,
      message: `放水/债务标记（TODO/FIXME/HACK/@ts-ignore/eslint-disable/skip）增至 ${scan.summary.debtMarkers} 处（水位上限 ${lim.maxDebtMarkers} 处）`,
    });
  } else if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers < lim.maxDebtMarkers) {
    improvements.push(`放水/债务标记减少 ${lim.maxDebtMarkers} -> ${scan.summary.debtMarkers}`);
  }

  for (const m of scan.compatSunsets || []) {
    if (m.status === "invalid") {
      violations.push({ rule: "compat-sunset-invalid", target: `${m.file}:${m.line}`, actual: m.sunset, limit: "YYYY-MM-DD", message: `${m.file}:${m.line} compat(sunset: ${m.sunset}) 日期格式无效` });
    } else if (m.status === "expired") {
      violations.push({ rule: "compat-sunset-expired", target: `${m.file}:${m.line}`, actual: m.daysLeft, limit: 0, message: `${m.file}:${m.line} 历史兼容代码已于 ${m.sunset} 到期（超期 ${Math.abs(m.daysLeft)} 天），请及时清理` });
    } else if (m.status === "soon") {
      warnings.push({ rule: "compat-sunset-soon", target: `${m.file}:${m.line}`, actual: m.daysLeft, limit: COMPAT_SUNSET_WARN_DAYS, message: `${m.file}:${m.line} 兼容代码将于 ${m.sunset} 退役（剩余 ${m.daysLeft} 天）` });
    }
  }

  return { passed: violations.length === 0, violations, warnings, improvements };
}

export function computeRatcheted(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...ratchet.limits };
  const next = {
    version: ratchet.version || 1,
    limits: {
      ...lim,
      maxCouplingEdges: typeof lim.maxCouplingEdges === "number" ? Math.min(lim.maxCouplingEdges, scan.summary.couplingEdges) : scan.summary.couplingEdges,
      maxChainDepth: typeof lim.maxChainDepth === "number" ? Math.min(lim.maxChainDepth, scan.summary.maxChainDepth) : scan.summary.maxChainDepth,
      maxCycleNodes: typeof lim.maxCycleNodes === "number" ? Math.min(lim.maxCycleNodes, scan.summary.cycleNodes) : scan.summary.cycleNodes,
      maxDebtMarkers: typeof lim.maxDebtMarkers === "number" ? Math.min(lim.maxDebtMarkers, scan.summary.debtMarkers) : scan.summary.debtMarkers,
    },
    files: {}, funcs: {}, webStates: {},
  };
  let tightened = 0;
  if (next.limits.maxCouplingEdges < lim.maxCouplingEdges) tightened++;
  if (next.limits.maxChainDepth < lim.maxChainDepth) tightened++;
  if (next.limits.maxCycleNodes < lim.maxCycleNodes) tightened++;
  if (next.limits.maxDebtMarkers < lim.maxDebtMarkers) tightened++;

  for (const [p, base] of Object.entries(ratchet.files || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.bizFiles.get(p);
    if (!cur || cur.loc <= lim.newFileMaxLoc) { tightened++; continue; }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.files[p] = nv;
  }
  for (const [k, base] of Object.entries(ratchet.funcs || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.funcs.get(k);
    if (!cur || cur.loc < lim.newFuncMaxLoc) { tightened++; continue; }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.funcs[k] = nv;
  }
  for (const [p, base] of Object.entries(ratchet.webStates || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.webComponents.get(p);
    if (!cur || cur.states < lim.newComponentMaxStates) { tightened++; continue; }
    const nv = Math.min(base, cur.states);
    if (nv < base) tightened++;
    next.webStates[p] = nv;
  }
  return { next, tightened };
}

export function buildHotspotReport(scan, { top = 15, dir = "" } = {}) {
  const prefix = dir ? dir.replace(/^\.\/+/, "").replace(/\/+$/, "") : "";
  const matchDir = (p) => !prefix || p === prefix || p.startsWith(prefix + "/");
  const hotspots = [];
  for (const fn of scan.funcs.values()) {
    if (!matchDir(fn.path)) continue;
    hotspots.push({
      kind: fn.lang === "Go" ? "go-func" : fn.lang === "Server" ? "srv-func" : "web-func",
      location: `${fn.path}:${fn.line}-${fn.endLine}`, path: fn.path, line: fn.line, endLine: fn.endLine,
      symbol: `${fn.displayName}()`, loc: fn.loc, branches: fn.branches,
      metric: `${fn.loc} 行 · ${fn.branches} 分支`, score: fn.loc + fn.branches * 4,
    });
  }
  for (const c of scan.webComponents.values()) {
    if (!matchDir(c.path) || c.states + c.effects < 12) continue;
    hotspots.push({
      kind: "web-state", location: `${c.path}:1`, path: c.path, line: 1, symbol: path.basename(c.path),
      states: c.states, effects: c.effects, loc: c.loc,
      metric: `${c.states} state · ${c.effects} effect (${c.loc} 行)`, score: c.states * 14 + c.effects * 10,
    });
  }
  hotspots.sort((a, b) => b.score - a.score);
  return {
    summary: scan.summary,
    filterDir: prefix || null,
    hotspots: hotspots.slice(0, top),
    monoliths: [...scan.bizFiles.values()].filter((f) => matchDir(f.path)).sort((a, b) => b.loc - a.loc).slice(0, top),
    pkgHubs: scan.pkgHubs.filter((h) => matchDir(h.pkg)).slice(0, Math.min(top, 10)),
    cycles: scan.cycles || [],
    mutualPairs: (scan.mutualPairs || []).filter((pair) => {
      if (!prefix) return true;
      const [a, b] = pair.split(" <-> ");
      return matchDir(a) || matchDir(b);
    }),
    duplicates: scan.dupTracker ? scan.dupTracker.getTopPairs({ top: Math.min(top, 15), filterFn: matchDir }) : [],
  };
}

function formatGithubSummary(scan, result, ratchet) {
  const s = scan.summary, lim = ratchet.limits || DEFAULT_LIMITS;
  const lines = [
    "## Anti-Rot & AI Complexity Gate", "",
    `- Gate status: **${result.passed ? "PASS" : "FAIL"}**`,
    `- System complexity: \`${s.complexity.toFixed(3)}x\` (surface \`${s.surface}\` [routes \`${s.routes}\` + tables \`${s.tables}\`], branches \`${s.branches}\`, depEdges \`${s.depEdges}\`, net coupling \`${s.couplingEdges}/${lim.maxCouplingEdges}\` [total \`${s.totalCouplingEdges}\`], chain depth \`${s.maxChainDepth}/${lim.maxChainDepth ?? "-"}\`, cycle nodes \`${s.cycleNodes}/${lim.maxCycleNodes ?? "-"}\`, \`AGENTS.md\` \`${s.agentsKB}/${lim.agentsMdMaxKB} KB\`)`,
    `- Monolith files (≥1,000 LOC): \`${s.bigFiles}\` · Cross-file duplication: \`${(s.dupRate ?? 0).toFixed(1)}%\` (\`${s.dupLines ?? 0}\` norm lines) · Debt markers: \`${s.debtMarkers}/${lim.maxDebtMarkers}\``,
  ];
  if (result.violations.length > 0) {
    lines.push("", "### Violations", "", ...result.violations.map((v) => `- [${v.rule}] ${v.message}`));
  }
  if (result.warnings.length > 0) {
    lines.push("", "### Warnings", "", ...result.warnings.map((w) => `- [${w.rule}] ${w.message}`));
  }
  if (result.improvements.length > 0) {
    lines.push("", "### Improvements (run `npm run health:ratchet` to lock lower baseline)", "", ...result.improvements.slice(0, 10).map((imp) => `- ${imp}`));
  }
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv) {
  const opts = { mode: "check", top: 15, dir: "", json: false, githubSummary: false, ratchetPath: DEFAULT_RATCHET_PATH };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hotspots") { opts.mode = "hotspots"; if (argv[i + 1] && /^\d+$/.test(argv[i + 1])) opts.top = parseInt(argv[++i], 10); }
    else if (a === "--ratchet") opts.mode = "ratchet";
    else if (a === "--init-ratchet") opts.mode = "init-ratchet";
    else if (a === "--rsi-probe") opts.mode = "rsi-probe";
    else if (a === "--dir" && argv[i + 1]) opts.dir = argv[++i];
    else if (a === "--top" && argv[i + 1]) opts.top = parseInt(argv[++i], 10) || 15;
    else if (a === "--json") opts.json = true;
    else if (a === "--github-summary") opts.githubSummary = true;
    else if (a === "--ratchet-file" && argv[i + 1]) opts.ratchetPath = path.resolve(argv[++i]);
  }
  return opts;
}

async function runCli() {
  const t0 = Date.now(), opts = parseCliArgs(process.argv);
  if (opts.mode === "rsi-probe") {
    const { runProbe } = await import("./rsi_probe.mjs");
    process.exit(runProbe(DEFAULT_ROOT, DEFAULT_RATCHET_PATH, process.argv.slice(2)));
  }

  const scan = scanWorkspace(DEFAULT_ROOT);
  if (opts.mode === "init-ratchet") {
    const base = buildInitialRatchet(scan, DEFAULT_LIMITS);
    fs.writeFileSync(opts.ratchetPath, JSON.stringify(base, null, 2) + "\n", "utf8");
    console.log(`[health-guard] Initialized ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (files=${Object.keys(base.files).length}, funcs=${Object.keys(base.funcs).length}, edges=${base.limits.maxCouplingEdges})`);
    return;
  }
  if (opts.mode === "hotspots") {
    const report = buildHotspotReport(scan, { top: opts.top, dir: opts.dir });
    if (opts.json) { console.log(JSON.stringify(report, null, 2)); return; }
    const s = report.summary;
    console.log(
      `HeiNote Complexity Radar${report.filterDir ? ` [${report.filterDir}]` : ""} (${Date.now() - t0}ms)\n` +
      `  系统复杂度 ${s.complexity.toFixed(3)}x | 表面积 ${s.surface} (路由${s.routes}+表${s.tables}) | 分支 ${s.branches} | 细依赖 ${s.depEdges} | 加权文件 ${s.wFileLoc} 行 | 净耦合 ${s.couplingEdges} (总${s.totalCouplingEdges}) | 环节点 ${s.cycleNodes} | 重复 ${(s.dupRate ?? 0).toFixed(1)}% | AGENTS.md ${s.agentsKB} KB\n`,
    );
    console.log(`Top ${report.hotspots.length} 复杂度病灶（推荐优先拆分）:`);
    report.hotspots.forEach((h, idx) => console.log(`  ${String(idx + 1).padStart(2, " ")}. [${h.kind.padEnd(9)}] ${h.location}  ${h.symbol}  ->  ${h.metric}`));
    console.log(`\nTop ${Math.min(10, report.monoliths.length)} 巨石文件:`);
    report.monoliths.slice(0, 10).forEach((f, idx) => console.log(`  ${String(idx + 1).padStart(2, " ")}. [${f.kind.padEnd(6)}] ${f.path}  (${f.loc} 行)`));
    return;
  }
  if (!fs.existsSync(opts.ratchetPath)) { console.error(`[health-guard] Missing ratchet file: ${opts.ratchetPath}`); process.exit(1); }
  const ratchet = JSON.parse(fs.readFileSync(opts.ratchetPath, "utf8"));

  if (opts.mode === "ratchet") {
    const evalRes = evaluateRatchet(scan, ratchet);
    const { next, tightened } = computeRatcheted(scan, ratchet);
    if (tightened === 0) console.log(`[health-guard] 水位已是最新，无需收紧 (${Date.now() - t0}ms).`);
    else {
      fs.writeFileSync(opts.ratchetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
      console.log(`[health-guard] 已单向收紧 ${tightened} 项水位并写入 ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (${Date.now() - t0}ms).`);
    }
    if (!evalRes.passed) {
      console.error(`[health-guard] 注意：当前仍有 ${evalRes.violations.length} 项超标（棘轮绝不自动抬高水位）：`);
      for (const v of evalRes.violations) console.error(`  ✗ ${v.message}`);
      process.exit(1);
    }
    return;
  }

  const result = evaluateRatchet(scan, ratchet), s = scan.summary;
  if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatGithubSummary(scan, result, ratchet), "utf8");
  }
  if (opts.json) {
    console.log(JSON.stringify({ summary: s, ...result }, null, 2));
    if (!result.passed) process.exit(1);
    return;
  }
  const ms = Date.now() - t0;
  if (result.passed) {
    console.log(
      `[health-guard] PASS (${ms}ms) · 复杂度 ${s.complexity.toFixed(3)}x (表面积${s.surface} · 分支${s.branches} · 细依赖${s.depEdges}) | 加权文件 ${s.wFileLoc} 行 | 巨石 ${s.bigFiles} | 净耦合 ${s.couplingEdges}/${ratchet.limits.maxCouplingEdges} (总${s.totalCouplingEdges}) | 链深 ${s.maxChainDepth}/${ratchet.limits.maxChainDepth ?? "-"} | 环节点 ${s.cycleNodes}/${ratchet.limits.maxCycleNodes ?? "-"} | 重复 ${(s.dupRate ?? 0).toFixed(1)}% | AGENTS.md ${s.agentsKB}/${ratchet.limits.agentsMdMaxKB}KB | 债务标记 ${s.debtMarkers}/${ratchet.limits.maxDebtMarkers}`,
    );
    for (const w of result.warnings) console.log(`  ⚠ [${w.rule}] ${w.message}`);
    if (result.improvements.length > 0) {
      console.log(`[health-guard] 检测到 ${result.improvements.length} 项瘦身进展，可运行 \`npm run health:ratchet\` 单向锁死新水位：`);
      for (const imp of result.improvements.slice(0, 5)) console.log(`  ↓ ${imp}`);
    }
    return;
  }
  console.error(`[health-guard] FAIL (${ms}ms) · 发现 ${result.violations.length} 项防腐化门禁违例：`);
  for (const v of result.violations) console.error(`  ✗ [${v.rule}] ${v.message}`);
  console.error("提示：运行 `npm run health:hotspots` 定位具体拆分点。");
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runCli().catch((err) => { console.error(err); process.exit(1); });
