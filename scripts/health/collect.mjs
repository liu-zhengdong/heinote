#!/usr/bin/env node
/**
 * HeiNote Anti-Rot & System Complexity Collector (zero third-party dependencies).
 * Scans first-parent commits on HEAD, tracks size/tests/CI, conserved AI complexity,
 * module coupling topology, performance benchmarks, and deterministic RSI summary.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseNodeArgs } from "node:util";
import {
  BOOT_DOCS, COMPLEXITY_BASE, DuplicationTracker, analyzeCouplingGraph, analyzeSourceBuffer,
  batchReadGitBlobs, classifyFile, computeComplexityIndex, countCodeDebtMarkers, countInnerFixCommits,
  countTestSkips, countTsFileDepEdges, execGit, fileKindLabel, isAdrOrRulesDoc, isBizNonCss,
  isComplexityTracked, isDebtTracked, isNonTestSource, isTestFile, logicalModule, median,
  readJsonFile, subsystemOf, topModule, tryExecGit,
} from "./analyzer.mjs";
import { measureEntryBundle } from "./bundle_budget.mjs";
import { churnLogArgs, isBulkSyncCommitSubject, isFixCommitSubject, parseChurnLog, recentBusinessChurn } from "./churn.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SITE_HEALTH_DIR = path.join(REPO_ROOT, "site/health");
export const SITE_HEALTH_JS_FILES = ["shared.js", "chart.js", "perf.js", "evo.js", "topology.js", "app.js"];

export function inlineHealthModules(siteDir = SITE_HEALTH_DIR) {
  const parts = SITE_HEALTH_JS_FILES.map((name) => {
    const src = fs.readFileSync(path.join(siteDir, name), "utf8");
    return src
      .replace(/^\s*import\s+[\s\S]*?\s+from\s+["']\.\/[^"']+["'];?\s*\n?/gm, "")
      .replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, "");
  });
  return `(() => {\n${parts.join("\n")}\n})();`;
}

function parseArgs(argv) {
  const s = { type: "string" }, b = { type: "boolean" };
  const { values: v } = parseNodeArgs({
    args: argv.slice(2),
    options: { out: s, "ci-cache": s, "bench-history": s, "skip-ci": b, inline: b, "ci-limit": s, repo: s },
  });
  const outDir = v.out ? path.resolve(v.out) : path.join(REPO_ROOT, "dist/health");
  return {
    outDir,
    ciCache: v["ci-cache"] ? path.resolve(v["ci-cache"]) : path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    benchHistory: v["bench-history"] ? path.resolve(v["bench-history"]) : path.join(outDir, "bench-history.json"),
    skipCI: Boolean(v["skip-ci"]),
    ciLimit: parseInt(v["ci-limit"], 10) || 100,
    inline: Boolean(v.inline),
    repoSlug: v.repo || "liu-zhengdong/heinote",
  };
}

export const CORE_BENCH_CPU_KEYS = [
  "SQLiteListPages300",
  "SQLiteLoadPageBlocks200",
  "FTS5Search300Pages",
  "CollabSnapshot200Blocks",
  "OTTransformBatch100",
  "HTTPListPages300",
];
export const CORE_BENCH_MEM_KEYS = [
  "SQLiteListPages300",
  "SQLiteLoadPageBlocks200",
  "FTS5Search300Pages",
];
export const BENCH_MEM_REGRESSION_THRESHOLD = 1.1;

export const hasCoreServerMeasurement = (srv) =>
  CORE_BENCH_CPU_KEYS.some((k) => srv?.[k]?.ns > 0) || CORE_BENCH_MEM_KEYS.some((k) => srv?.[k]?.bytes > 0);
export const hasCoreWebMeasurement = (w) =>
  Boolean(w && (w.bootTtiMs > 0 || w.switchMedianMs > 0 || w.bootHeapMB > 0));
const geoMean2 = (vals) => (vals.length ? Number(Math.pow(vals.reduce((a, b) => a * b, 1), 1 / vals.length).toFixed(2)) : null);

export function loadNormalizedBenchHistory(filePath) {
  const raw = readJsonFile(filePath), list = Array.isArray(raw?.records) ? raw.records : [];
  if (!list.length) return [];

  const baseSrv = list.find((r) => hasCoreServerMeasurement(r?.server))?.server || null;
  const baseWeb = list.find((r) => hasCoreWebMeasurement(r?.web))?.web || null;
  // Server heap allocation baselines are scoped per `memEpoch` (1 = legacy GC-aliased loop delta,
  // 2 = deterministic `--expose-gc` gross allocation) so ruler upgrades never invent false regressions.
  const baseMemByEpoch = new Map();
  for (const r of list) {
    if (!hasCoreServerMeasurement(r?.server)) continue;
    const ep = Number(r?.memEpoch) || 1;
    if (!baseMemByEpoch.has(ep)) baseMemByEpoch.set(ep, r.server);
  }
  let carriedSrv = null, carriedWeb = null, carriedMemEpoch = 1;

  return list.map((rec) => {
    const server = rec.server && typeof rec.server === "object" ? rec.server : {};
    const web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (hasCoreServerMeasurement(server)) {
      carriedSrv = server;
      carriedMemEpoch = Number(rec.memEpoch) || 1;
    }
    if (hasCoreWebMeasurement(web)) carriedWeb = web;
    const effSrv = carriedSrv || server, effWeb = carriedWeb || web;
    const baseMemSrv = baseMemByEpoch.get(carriedMemEpoch) || null;

    const perfRatios = [
      ...(baseSrv ? CORE_BENCH_CPU_KEYS.filter((k) => effSrv[k]?.ns > 0 && baseSrv[k]?.ns > 0).map((k) => effSrv[k].ns / baseSrv[k].ns) : []),
      ...(baseWeb ? ["bootTtiMs", "switchMedianMs"].filter((k) => effWeb[k] > 0 && baseWeb[k] > 0).map((k) => effWeb[k] / baseWeb[k]) : []),
    ];
    const memEntries = [
      ...(baseMemSrv ? CORE_BENCH_MEM_KEYS.filter((k) => effSrv[k]?.bytes > 0 && baseMemSrv[k]?.bytes > 0).map((k) => ({
        key: k, ratio: effSrv[k].bytes / baseMemSrv[k].bytes,
        baseBytes: baseMemSrv[k].bytes, curBytes: effSrv[k].bytes, deltaBytes: effSrv[k].bytes - baseMemSrv[k].bytes,
      })) : []),
      ...(baseWeb && effWeb.bootHeapMB > 0 && baseWeb.bootHeapMB > 0 ? [{
        key: "web:bootHeapMB", ratio: effWeb.bootHeapMB / baseWeb.bootHeapMB,
        baseBytes: Math.round(baseWeb.bootHeapMB * 1048576), curBytes: Math.round(effWeb.bootHeapMB * 1048576),
        deltaBytes: Math.round((effWeb.bootHeapMB - baseWeb.bootHeapMB) * 1048576),
      }] : []),
    ];
    const worstMem = memEntries.reduce((w, e) => (!w || e.ratio > w.ratio ? e : w), null);
    const memRegressions = memEntries
      .filter((e) => e.ratio > BENCH_MEM_REGRESSION_THRESHOLD)
      .sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key))
      .map((e) => ({
        key: e.key, ratio: Number(e.ratio.toFixed(2)), deltaPct: Number(((e.ratio - 1) * 100).toFixed(1)),
        baseBytes: e.baseBytes, curBytes: e.curBytes, deltaBytes: e.deltaBytes,
      }));

    return {
      hash: rec.hash || "", fullHash: rec.fullHash || rec.hash || "", tag: rec.tag || "",
      ts: Number(rec.ts) || 0, msg: rec.msg || "", env: rec.env || "", memEpoch: carriedMemEpoch,
      perfIdx: geoMean2(perfRatios), memIdx: geoMean2(memEntries.map((e) => e.ratio)),
      memWorstRatio: worstMem ? Number(worstMem.ratio.toFixed(2)) : null,
      memWorstKey: worstMem?.key ?? null,
      memWorstDeltaPct: worstMem ? Number(((worstMem.ratio - 1) * 100).toFixed(1)) : null,
      memRegressions, server, web,
    };
  });
}

const gitText = (args, cwd = REPO_ROOT) => execGit(cwd, args);
const tryGitText = (args, cwd = REPO_ROOT) => tryExecGit(cwd, args) ?? "";
function tryGhText(args) {
  try { return execFileSync("gh", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
  catch { return ""; }
}

const KNOWN_AUTHORS = {
  zhengdong: {
    id: "zhengdong", name: "政东", handle: "@liu-zhengdong",
    avatar: "https://github.com/liu-zhengdong.png?size=80", color: "#2383e2", initials: "政",
  },
};

function normAuthor(name, email) {
  const e = (email || "").toLowerCase(), n = (name || "").toLowerCase();
  if (e.includes("liuzhengdong") || e.includes("liu-zhengdong") || n.includes("l00937164") || n.includes("liuzhengdong")) {
    return "zhengdong";
  }
  return (name || "unknown").trim().toLowerCase().replace(/\s+/g, "-") || "unknown";
}

const countGoModDeps = (hash, rel) => tryGitText(["show", `${hash}:${rel}`]).split("\n").filter((ln) => /^\t\S+\s+v/.test(ln)).length;
function countNpmDeps(hash) {
  try { const pkg = JSON.parse(tryGitText(["show", `${hash}:package.json`])); return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length; }
  catch { return 0; }
}
const sumGrepCounts = (out, filterFn = null) => out.split("\n").reduce((sum, ln) => {
  const idx = ln.lastIndexOf(":"), n = idx > 0 && (!filterFn || filterFn(ln.slice(0, idx))) ? parseInt(ln.slice(idx + 1), 10) : NaN;
  return Number.isNaN(n) ? sum : sum + n;
}, 0);

function countTestsAndDebt(hash, fileAnalysis) {
  const goTests = sumGrepCounts(tryGitText(["grep", "-c", "-E", "^func Test", hash, "--", "backend/", "cli/", "desktop/"]), (f) => f.endsWith("_test.go"));
  const webTests = sumGrepCounts(tryGitText(["grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "src/"]), (f) => f.includes(".test.") || f.includes(".spec."));
  const serverTests = sumGrepCounts(tryGitText(["grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "tests/"]), (f) => f.includes(".test.") || f.includes(".spec."));
  let codeDebt = 0, testSkips = 0;
  for (const [p, info] of fileAnalysis.entries()) {
    if (!isDebtTracked(p)) continue;
    codeDebt += info.codeDebtCount || 0;
    testSkips += info.testSkipCount || 0;
  }
  const candOut = tryGitText([
    "grep", "-l", "-E", "TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|t\\.Skip|(it|test|describe)\\.skip",
    hash, "--", "backend/", "server/", "src/", "cli/", "desktop/", "schema.ts",
  ]);
  const extraSpecs = [], extraPaths = [];
  for (const line of candOut.split("\n")) {
    const idx = line.indexOf(":");
    const rel = (idx >= 0 ? line.slice(idx + 1) : line).trim();
    if (!rel || fileAnalysis.has(rel) || !isDebtTracked(rel) || !/\.(go|ts|tsx|js|jsx)$/.test(rel)) continue;
    extraSpecs.push(`${hash}:${rel}`);
    extraPaths.push(rel);
  }
  if (extraSpecs.length > 0) {
    const extraBlobs = batchReadGitBlobs(REPO_ROOT, extraSpecs, { strict: false });
    for (let i = 0; i < extraPaths.length; i++) {
      const buf = extraBlobs.get(extraSpecs[i]);
      if (!buf) continue;
      const txt = buf.toString("utf8");
      codeDebt += countCodeDebtMarkers(txt);
      if (isTestFile(extraPaths[i])) testSkips += countTestSkips(txt);
    }
  }
  return { goTests, webTests, serverTests, codeDebt, testSkips, debt: codeDebt + testSkips };
}

export const selectPublicProbeTargets = (candidates, compareFn, limit = 5) =>
  [...(candidates || [])].map((c) => ({ ...c, worse: false, last: -Infinity })).sort(compareFn).slice(0, limit).map((c) => {
    const m = String(c.path || "").match(/^(.*?):(\d+)$/);
    return { kind: c.kind, path: m ? m[1] : String(c.path || ""), line: m ? Number(m[2]) : 1, reason: c.reason, evidence: Array.isArray(c.evidence) ? c.evidence : [] };
  });

const CI_SKIPPED_CONCLUSIONS = new Set(["cancelled", "skipped"]);
const CI_FAILED_JOB_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

function stepDurationSec(step) {
  if (!step || step.conclusion === "skipped" || !step.started_at || !step.completed_at) return null;
  const s = Date.parse(step.started_at), e = Date.parse(step.completed_at);
  return Number.isFinite(s) && Number.isFinite(e) && e >= s ? Math.max(1, Math.round((e - s) / 1000)) : null;
}

export function extractCIJobDurations(jobs) {
  let serverSec = null, webSec = null, goSec = null;
  const failedJobs = [];
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const name = String(j?.name || "");
    if (CI_FAILED_JOB_CONCLUSIONS.has(j?.conclusion)) failedJobs.push(name || "unknown");
    if (!Array.isArray(j?.steps)) continue;
    if (/^test-web/i.test(name)) {
      const st = j.steps.find((s) => /vitest|unit test/i.test(s.name || ""));
      const d = stepDurationSec(st);
      if (d !== null) webSec = d;
    }
    if (/^test-server/i.test(name)) {
      const st = j.steps.find((s) => /server test/i.test(s.name || ""));
      const d = stepDurationSec(st);
      if (d !== null) serverSec = (serverSec ?? 0) + d;
    }
    if (/^test-go/i.test(name)) {
      const st = j.steps.find((s) => /go (vet|test)/i.test(s.name || ""));
      const d = stepDurationSec(st);
      if (d !== null) goSec = d;
    }
  }
  const totalSec = serverSec !== null || webSec !== null || goSec !== null ? (serverSec ?? 0) + (webSec ?? 0) + (goSec ?? 0) : null;
  return { serverSec, webSec, goSec, totalSec, failedJobs: failedJobs.sort() };
}

let cachedGithubToken;
const resolveGithubToken = () => (cachedGithubToken ??= process.env.GITHUB_TOKEN || process.env.GH_TOKEN || tryGhText(["auth", "token"]).trim() || "");

async function fetchGithubJSON(urlPath) {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "heinote-health-collector/2.0" };
  const tok = resolveGithubToken();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetch(`https://api.github.com/${urlPath}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

async function fetchRealCIDurations(repoSlug, cachePath, limit, validHashes) {
  const cache = readJsonFile(cachePath, {});
  const runsData = await fetchGithubJSON(`repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${Math.min(100, limit)}`);
  if (!runsData || !Array.isArray(runsData.workflow_runs)) {
    console.error("[health] GitHub Actions CI API unavailable; using cached CI durations only.");
    return cache;
  }
  let fetched = 0;
  const seen = new Set();
  for (const r of runsData.workflow_runs) {
    const conclusion = String(r?.conclusion || ""), sha = r?.head_sha;
    if (!conclusion || CI_SKIPPED_CONCLUSIONS.has(conclusion) || !sha || !validHashes.has(sha) || seen.has(sha)) continue;
    seen.add(sha);
    const existing = cache[sha];
    if (existing && existing.runId === r.id && existing.conclusion === conclusion && existing.durV === 2) continue;
    const jobsData = await fetchGithubJSON(`repos/${repoSlug}/actions/runs/${r.id}/jobs`);
    const { serverSec, webSec, goSec, totalSec, failedJobs } = extractCIJobDurations(jobsData?.jobs || []);
    if (totalSec !== null || conclusion !== "success") {
      cache[sha] = {
        runId: r.id, conclusion, ...(failedJobs.length ? { failedJobs } : {}),
        serverSec, webSec, goSec, totalSec, durV: 2, at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }
  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return cache;
}

function writeBrandAssets(repoRoot, outDir) {
  const brandDir = path.join(repoRoot, "public/brand");
  const copies = [
    ["favicon.ico", "favicon.ico"],
    ["heinote-icon-32.png", "favicon-32x32.png"],
    ["apple-touch-icon.png", "apple-touch-icon.png"],
    ["heinote-icon-192.png", "icon-192.png"],
  ];
  for (const [srcName, dstName] of copies) {
    const src = path.join(brandDir, srcName);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(outDir, dstName));
  }
  const favPngPath = path.join(brandDir, "heinote-icon-64.png");
  const faviconSvg = fs.existsSync(favPngPath)
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><clipPath id="emblemClip"><circle cx="32" cy="32" r="26"/></clipPath></defs><circle cx="32" cy="32" r="31" fill="#171918" stroke="#4f8a51" stroke-opacity="0.78" stroke-width="2"/><image href="data:image/png;base64,${fs.readFileSync(favPngPath).toString("base64")}" x="5" y="5" width="54" height="54" clip-path="url(#emblemClip)"/></svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><circle cx="32" cy="32" r="31" fill="#171918" stroke="#4f8a51" stroke-width="2"/><path d="M18 36.5h4.5l3.2-12.5 5.3 8.5 5.3-8.5 3.2 12.5H46" stroke="#6cc270" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  fs.writeFileSync(path.join(outDir, "favicon.svg"), faviconSvg, "utf8");
}

const pushWin = (arr, val, max = 20) => { arr.push(val); if (arr.length > max) arr.shift(); };

function countGuardRules(repoRoot) {
  const checkPath = path.join(repoRoot, "scripts/health/check.mjs"), testsDir = path.join(repoRoot, "tests");
  const rules = fs.existsSync(checkPath) ? new Set([...fs.readFileSync(checkPath, "utf8").matchAll(/rule:\s*["'`]([a-z0-9:_-]+)["'`]/gi)].map((m) => m[1])).size : 0;
  const guardTests = fs.existsSync(testsDir) ? fs.readdirSync(testsDir).filter((f) => /guard|parity|contract/i.test(f) && /\.(ts|mjs)$/.test(f)).length : 0;
  return rules + guardTests;
}

function computeRatchetHistoryStats(repoRoot, currentRatchet) {
  const cur = new Set(Object.keys(currentRatchet?.files || {})), seen = new Set(cur);
  const shas = tryGitText(["log", "-n", "100", "--format=%H", "--", "scripts/health/ratchet.json"], repoRoot).split("\n").map((s) => s.trim()).filter(Boolean);
  for (const sha of shas) {
    try { for (const k of Object.keys(JSON.parse(tryGitText(["show", `${sha}:scripts/health/ratchet.json`], repoRoot))?.files || {})) seen.add(k); }
    catch { /* ignore */ }
  }
  return { tightenCount100: shas.length, graduated: [...seen].filter((k) => !cur.has(k)).length };
}

function buildRsiSummary({ repoRoot, fileLines, topBigFiles, fixHotspots, benchHistory, probeTargets = [], ratchet }) {
  const lim = ratchet?.limits || {}, fileBuffer = typeof lim.fileBuffer === "number" ? lim.fileBuffer : 50;
  const files = Object.entries(ratchet?.files || {})
    .map(([p, base]) => { const loc = fileLines.get(p) || 0, limit = base + fileBuffer; return { path: p, loc, base, limit, headroom: limit - loc }; })
    .sort((a, b) => a.headroom - b.headroom || b.loc - a.loc);
  const { tightenCount100, graduated } = computeRatchetHistoryStats(repoRoot, ratchet);
  const webBenchCount = benchHistory.filter((r) => r?.web && Object.keys(r.web).length > 0).length;
  const benchTotal = benchHistory.length;
  const benchRegressions = Array.isArray(benchHistory.at(-1)?.memRegressions) ? benchHistory.at(-1).memRegressions : [];
  const adrDir = path.join(repoRoot, "docs/adr");
  const adrs = fs.existsSync(adrDir) ? fs.readdirSync(adrDir).filter((f) => f.endsWith(".md")).length : 0;

  return {
    ratchet: {
      graduated, exemptFiles: files.length, monoliths: topBigFiles.length,
      headroomZero: files.filter((f) => f.headroom <= 5).length,
      tightenCount100, files: files.slice(0, 8), fileBuffer,
      maxDebtMarkers: typeof lim.maxDebtMarkers === "number" ? lim.maxDebtMarkers : null,
    },
    benchRegressions, targets: probeTargets, fixHotspots,
    meta: {
      guardRules: countGuardRules(repoRoot), adrs, webBenchCount, benchTotal,
      webBenchCoverage: benchTotal > 0 ? Number(((webBenchCount / benchTotal) * 100).toFixed(1)) : 0,
    },
  };
}

async function main() {
  const t0 = Date.now(), args = parseArgs(process.argv);
  const fields = gitText(["log", "--first-parent", "--reverse", "--format=@@@%H%x00%h%x00%at%x00%an%x00%ae%x00%s%x00%b", "--numstat", "-z"]).split("\0");
  const commitsRaw = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    if (field.startsWith("@@@")) {
      commitsRaw.push({ hash: field.slice(3), short: fields[++i], ts: Number(fields[++i]), authorRaw: fields[++i], emailRaw: fields[++i], subject: fields[++i], body: fields[++i] || "", files: [] });
      continue;
    }
    const match = field.match(/^\n?([\d-]+)\t([\d-]+)\t([\s\S]*)$/);
    if (!match) continue;
    const [, a, d, p] = match;
    commitsRaw.at(-1).files.push([Number(a) || 0, Number(d) || 0, p ? null : fields[++i], p || fields[++i]]);
  }

  const validHashes = new Set(commitsRaw.map((c) => c.hash));
  const blobSpecs = [];
  for (const c of commitsRaw) for (const [, , , newP] of c.files) if (isComplexityTracked(newP)) blobSpecs.push(`${c.hash}:${newP}`);
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(REPO_ROOT, blobSpecs);
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const ciMap = args.skipCI ? readJsonFile(args.ciCache, {}) : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit, validHashes);
  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map(), fileAnalysis = new Map(), knownTsFiles = new Set(), tsImportsByFile = new Map();
  const subsystemLines = new Map(), serverRoutesByFile = new Map(), sqliteTablesByFile = new Map();
  const dupTracker = new DuplicationTracker();

  let curNpmDeps = 0, curGoDeps = 0, curServerTests = 0, curWebTests = 0, curGoTests = 0, curDebt = 0, curCodeDebt = 0, curTestSkips = 0;
  const n = commitsRaw.length, sampleIndices = new Set([n - 1]);
  for (let i = 0; i < n; i += 10) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);

  const fixWindow = [], reworkWindow = [], recentBizFilesWindow = [], wsBytesWindow = [], bizNetWindow = [], churnWindow = [], adrWindow = [];
  const lastTouchIdx = new Map(), records = [];
  const rawChurn = gitText(churnLogArgs);
  const recentChurn = recentBusinessChurn(rawChurn, classifyFile);

  const clearTracked = (p) => {
    fileAnalysis.delete(p); serverRoutesByFile.delete(p); sqliteTablesByFile.delete(p);
    knownTsFiles.delete(p); tsImportsByFile.delete(p); dupTracker.updateFile(p, null);
  };
  const setTracked = (p, info) => {
    fileAnalysis.set(p, info);
    if (info.httpRoutes?.length) serverRoutesByFile.set(p, info.httpRoutes); else serverRoutesByFile.delete(p);
    if (info.sqliteTables?.length) sqliteTablesByFile.set(p, info.sqliteTables); else sqliteTablesByFile.delete(p);
    if (!BOOT_DOCS.has(p)) {
      dupTracker.updateFile(p, info.dup);
      if (p.endsWith(".ts") || p.endsWith(".tsx")) {
        knownTsFiles.add(p);
        if (info.tsImports?.length) tsImportsByFile.set(p, info.tsImports); else tsImportsByFile.delete(p);
      }
    }
  };

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0, deletedCode = 0, bizAdd = 0, bizDel = 0, shortDel = 0, adrChanged = false, commitWorksetBytes = 0;
    let touchedPkg = false, touchedGoMod = false;
    const modules = new Set(), commitSubDelta = new Map(), touchedBizFiles = new Set(), touchedNonTestFiles = new Set();

    const addSub = (p, delta) => {
      if (!delta || !isNonTestSource(p)) return;
      const sub = subsystemOf(p);
      subsystemLines.set(sub, Math.max(0, (subsystemLines.get(sub) || 0) + delta));
      commitSubDelta.set(sub, (commitSubDelta.get(sub) || 0) + delta);
    };

    for (const [a, d, oldP, newP] of c.files) {
      if (isAdrOrRulesDoc(newP) || (oldP && isAdrOrRulesDoc(oldP))) adrChanged = true;
      const isRename = oldP !== null && fileLines.has(oldP);
      const prevLoc = isRename ? fileLines.get(oldP) : (fileLines.get(newP) || 0);
      const nextVal = Math.max(0, prevLoc + a - d);
      if (isRename) {
        addSub(oldP, -prevLoc); addSub(newP, nextVal);
        if (lastTouchIdx.has(oldP)) { lastTouchIdx.set(newP, lastTouchIdx.get(oldP)); lastTouchIdx.delete(oldP); }
        fileLines.delete(oldP); clearTracked(oldP);
      } else addSub(newP, nextVal - prevLoc);
      if (nextVal === 0) fileLines.delete(newP); else fileLines.set(newP, nextVal);

      if (isNonTestSource(newP)) {
        bizAdd += a; bizDel += d;
        const prevTouch = lastTouchIdx.get(newP);
        if (prevTouch !== undefined && idx - prevTouch <= 15 && d > 0) shortDel += d;
        touchedNonTestFiles.add(newP);
      }
      if (isComplexityTracked(newP)) {
        const buf = blobs.get(`${c.hash}:${newP}`) ?? null;
        if (!buf) clearTracked(newP);
        else {
          const info = analyzeSourceBuffer(newP, buf);
          setTracked(newP, info);
          if (!BOOT_DOCS.has(newP)) commitWorksetBytes += info.bytes;
        }
      }
      const { cat, isCode } = classifyFile(newP);
      if (isCode) { addedCode += a; deletedCode += d; modules.add(topModule(newP)); }
      if (cat === "server_biz" || cat === "web_biz" || cat === "go_biz") touchedBizFiles.add(newP);
      if (newP === "package.json") touchedPkg = true;
      if (newP === "backend/go.mod" || newP === "cli/go.mod" || newP === "desktop/go.mod") touchedGoMod = true;
    }
    for (const f of touchedNonTestFiles) lastTouchIdx.set(f, idx);

    if (idx === 0 || touchedPkg) curNpmDeps = countNpmDeps(c.hash);
    if (idx === 0 || touchedGoMod) curGoDeps = countGoModDeps(c.hash, "backend/go.mod") + countGoModDeps(c.hash, "cli/go.mod") + countGoModDeps(c.hash, "desktop/go.mod");
    const curTables = new Set([...sqliteTablesByFile.values()].flat()).size;
    if (sampleIndices.has(idx)) {
      const snap = countTestsAndDebt(c.hash, fileAnalysis);
      curServerTests = snap.serverTests; curWebTests = snap.webTests; curGoTests = snap.goTests;
      curCodeDebt = snap.codeDebt; curTestSkips = snap.testSkips; curDebt = snap.debt;
    }

    let serverBiz = 0, serverTest = 0, webBiz = 0, webTest = 0, goBiz = 0, goTest = 0;
    let bigFiles = 0, maxLoc = 0, maxFile = "", bizNonCssSum = 0, bizNonCssSqSum = 0;
    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "server_biz") serverBiz += ln;
      else if (cat === "server_test") serverTest += ln;
      else if (cat === "go_biz") goBiz += ln;
      else if (cat === "go_test") goTest += ln;
      else if (cat === "web_biz") webBiz += ln;
      else if (cat === "web_test") webTest += ln;
      if (cat === "server_biz" || cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) {
        bizNonCssSum += ln; bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      }
    }

    let totalLongFuncs = 0, bootBytes = 0, serverBranches = 0, webBranches = 0, goBranches = 0;
    const edgeSet = new Set(), modSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) bootBytes += info.bytes;
      else {
        totalLongFuncs += info.longFuncs;
        const { cat } = classifyFile(p);
        if (cat === "server_biz") serverBranches += info.branches || 0;
        else if (cat === "go_biz") goBranches += info.branches || 0;
        else webBranches += info.branches || 0;
        const m = logicalModule(p);
        if (m) modSet.add(m);
        for (const e of info.edges) edgeSet.add(e);
      }
    }
    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const moduleCount = modSet.size;
    const cycleRate = moduleCount > 0 ? Number(((couplingGraph.cycleNodes / moduleCount) * 100).toFixed(1)) : 0;
    const branches = serverBranches + webBranches + goBranches;
    const depEdges = countTsFileDepEdges(tsImportsByFile, knownTsFiles);
    const routes = new Set([...serverRoutesByFile.values()].flat()).size;
    const surface = routes + curTables;
    const bootKB = Number((bootBytes / 1024).toFixed(1));
    const complexity = computeComplexityIndex({ surface, branches, depEdges, bootKB });
    const dupSummary = dupTracker.getSummary();

    if (commitWorksetBytes > 0 && !isBulkSyncCommitSubject(c.subject)) pushWin(wsBytesWindow, commitWorksetBytes);
    const cogTokK = Number(((bootBytes / 2.4 + median(wsBytesWindow) / 3.5) / 1000).toFixed(1));
    const wsKB = Number((commitWorksetBytes / 1024).toFixed(1));
    const bizLoc = serverBiz + webBiz + goBiz, testLoc = serverTest + webTest + goTest, totalLoc = bizLoc + testLoc;
    const testRatio = bizLoc > 0 ? Number(((testLoc / bizLoc) * 100).toFixed(1)) : 0;

    const subj = c.subject || "", isFix = isFixCommitSubject(subj);
    const isRefactor = /^(refactor|chore|cleanup|simplify)(\(|:|\s)/i.test(subj) || addedCode - deletedCode < -80;
    const isRework = isFix && [...touchedBizFiles].some((f) => recentBizFilesWindow.some((prev) => prev.has(f)));
    pushWin(recentBizFilesWindow, touchedBizFiles);
    pushWin(fixWindow, isFix ? 1 : 0);
    pushWin(reworkWindow, isRework ? 1 : 0);
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));
    const reworkRate = Number(((reworkWindow.reduce((s, v) => s + v, 0) / reworkWindow.length) * 100).toFixed(1));

    const bizNet = bizAdd - bizDel;
    pushWin(bizNetWindow, bizNet);
    const mass20 = bizNetWindow.reduce((s, v) => s + v, 0);
    pushWin(adrWindow, adrChanged ? 1 : 0);
    pushWin(churnWindow, { bizAdd, shortDel });
    const winBizAdd = churnWindow.reduce((s, x) => s + x.bizAdd, 0);
    const winShortDel = churnWindow.reduce((s, x) => s + x.shortDel, 0);
    const churnRate = winBizAdd > 0 ? Number(Math.min(100, (winShortDel / winBizAdd) * 100).toFixed(1)) : 0;

    const modDeltaEntries = [...commitSubDelta.entries()].filter(([, dv]) => Math.abs(dv) >= 20);
    const modDelta = modDeltaEntries.length ? Object.fromEntries(modDeltaEntries) : null;
    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) authors[aid] = { id: aid, name: c.authorRaw || aid, handle: "", avatar: "", color: "#0f7b6c", initials: (c.authorRaw || aid).slice(0, 1).toUpperCase() };

    const ci = ciMap[c.hash] || null;
    records.push({
      i: idx + 1, hash: c.hash, h: c.short, ts: c.ts, a: aid, s: subj,
      add: addedCode, del: deletedCode, net: addedCode - deletedCode, files: c.files.length, mods: modules.size,
      serverBiz, serverTest, webBiz, webTest, goBiz, goTest, total: totalLoc, testRatio, bigFiles, maxLoc, maxFile,
      tables: curTables, deps: curNpmDeps + curGoDeps, npmDeps: curNpmDeps, goDeps: curGoDeps,
      tests: curServerTests + curWebTests + curGoTests, serverTests: curServerTests, webTests: curWebTests, goTests: curGoTests,
      debt: curDebt, codeDebt: curCodeDebt, testSkips: curTestSkips,
      fixRate, reworkRate, isFix, isRework, isRefactor,
      complexity, branches, serverBranches, webBranches, goBranches, depEdges,
      wFileLoc, longFuncs: totalLongFuncs, coupling: couplingGraph.coupling, totalCoupling: couplingGraph.totalEdges,
      chainDepth: couplingGraph.maxDepth, cycleNodes: couplingGraph.cycleNodes, moduleCount, cycleRate,
      bootKB, wsKB, cogTokK, dupRate: dupSummary.dupRate, dupLines: dupSummary.dupLines,
      bizNet, mass20, routes, surface, adrChanged, adrChanges20: adrWindow.reduce((s, v) => s + v, 0),
      churnRate, innerFixes: countInnerFixCommits(c.body), ...(modDelta ? { modDelta } : {}),
      testSec: ci ? ci.totalSec : null, serverTestSec: ci ? ci.serverSec : null, webTestSec: ci ? ci.webSec : null, goTestSec: ci ? ci.goSec : null,
      ciRunId: ci ? ci.runId : null, ciConclusion: ci ? (ci.conclusion || "success") : null,
      ...(ci?.failedJobs?.length ? { ciFailedJobs: ci.failedJobs } : {}),
    });
  }

  const topBigFiles = [...fileLines.entries()]
    .filter(([p, ln]) => isBizNonCss(p) && ln >= 1000)
    .map(([p, loc]) => ({ path: p, loc, kind: fileKindLabel(p) }))
    .sort((a, b) => b.loc - a.loc);

  const funcHotspots = [], branchHotspots = [], webStateHotspots = [];
  for (const [p, info] of fileAnalysis.entries()) {
    for (const fn of info.funcDetails || []) {
      const kind = fn.lang === "Go" ? "Go 函数" : fn.lang === "Server" ? "服务端函数" : "前端函数";
      funcHotspots.push({ kind, path: p, line: fn.line, label: `${fn.displayName}()`, metric: `${fn.loc.toLocaleString("zh-CN")} 行`, score: fn.loc + fn.branches * 2, severity: fn.loc >= 350 ? "high" : "med" });
    }
    if (!BOOT_DOCS.has(p) && (info.branches || 0) >= 120) {
      const k = fileKindLabel(p);
      branchHotspots.push({ kind: `${k} 分支`, path: p, line: 1, label: p.split("/").pop(), metric: `${info.branches} 分支 · ${info.loc} 行`, score: info.branches * 2, severity: info.branches >= 220 ? "high" : "med" });
    }
    const totalStates = info.states + (info.refs || 0);
    if (totalStates + info.effects >= 15) {
      webStateHotspots.push({ kind: "Web 状态", path: p, line: 1, label: p.split("/").pop(), metric: `${info.states} state · ${info.refs || 0} ref · ${info.effects} effect`, score: (totalStates + info.effects) * 12, severity: totalStates >= 25 ? "high" : "med" });
    }
  }
  const byScore = (a, b) => b.score - a.score;
  const complexityHotspots = [...funcHotspots.sort(byScore).slice(0, 6), ...branchHotspots.sort(byScore).slice(0, 6), ...webStateHotspots.sort(byScore).slice(0, 4)].sort(byScore).slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });
  const fixHotspots = [...recentChurn.entries()]
    .filter(([p, v]) => (v.fixCount > 0 || v.reworkCount > 0) && fileLines.has(p))
    .map(([p, v]) => ({ path: p, fixCount: v.fixCount, reworkCount: v.reworkCount, totalCount: v.totalCount, loc: fileLines.get(p) || 0 }))
    .sort((a, b) => b.reworkCount - a.reworkCount || b.fixCount - a.fixCount || b.totalCount - a.totalCount || a.path.localeCompare(b.path))
    .slice(0, 8);

  const benchHistory = loadNormalizedBenchHistory(args.benchHistory);
  let bundle = null;
  try {
    const b = measureEntryBundle(path.join(REPO_ROOT, "dist"));
    bundle = {
      entryJsGzipKB: Number(b.entryJsGzipKB.toFixed(1)),
      entryCssGzipKB: Number(b.entryCssGzipKB.toFixed(1)),
      jsChunks: b.entryFiles.filter((f) => f.kind === "js").length,
      cssChunks: b.entryFiles.filter((f) => f.kind === "css").length,
    };
  } catch { bundle = null; }

  const { collectProbeCandidates, compareProbeCandidates, collectCiMeta, collectBenchHistoryMeta, collectConservedWindow } = await import("./rsi_probe.mjs");
  const { buildHotspotReport, evaluateRatchet, scanWorkspace } = await import("./check.mjs");
  const ratchet = readJsonFile(path.join(REPO_ROOT, "scripts/health/ratchet.json"), { version: 1, limits: { fileBuffer: 50 }, files: {} });
  const scan = scanWorkspace(REPO_ROOT, { includeSymbols: true }), files = new Map(scan.bizFiles);
  for (const [f, e] of recentChurn) if (f.endsWith(".css") && (e.fixCount >= 3 || e.reworkCount >= 2) && fileLines.has(f)) files.set(f, { loc: fileLines.get(f) });
  const { candidates } = collectProbeCandidates({
    cache: ciMap, benchHistory, files, ratchet, result: evaluateRatchet(scan, ratchet), churn: recentChurn,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    ciMeta: args.skipCI ? null : collectCiMeta(ciMap), benchMeta: collectBenchHistoryMeta(args.benchHistory, REPO_ROOT),
    conserved: collectConservedWindow(REPO_ROOT, parseChurnLog(rawChurn).reverse()),
  });
  const rsi = buildRsiSummary({ repoRoot: REPO_ROOT, fileLines, topBigFiles, fixHotspots, benchHistory, probeTargets: selectPublicProbeTargets(candidates, compareProbeCandidates), ratchet });
  const subsystemLocs = Object.fromEntries([...subsystemLines.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]));
  const ciMeasuredCount = records.filter((r) => r.testSec !== null).length;
  const ciFailedCount = records.filter((r) => r.ciConclusion && r.ciConclusion !== "success").length;

  const payload = {
    repo: args.repoSlug, branch: "main", generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount, ciFailedCount, benchCount: benchHistory.length, benchHistory, bundle,
    complexityBaseline: COMPLEXITY_BASE, authors: Object.values(authors), subsystemLocs,
    topBigFiles: topBigFiles.slice(0, 15), complexityHotspots, topDuplicates, rsi, topology: scan.topology, commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  writeBrandAssets(REPO_ROOT, args.outDir);
  fs.writeFileSync(path.join(args.outDir, "metrics.json"), JSON.stringify(payload), "utf8");

  const css = fs.readFileSync(path.join(SITE_HEALTH_DIR, "health.css"), "utf8");
  const tpl = fs.readFileSync(path.join(SITE_HEALTH_DIR, "index.html"), "utf8");
  let html = tpl;
  if (args.inline) {
    const inlineData = JSON.stringify(payload).replace(/<\//g, "<\\/");
    const bundledJs = inlineHealthModules(SITE_HEALTH_DIR).replace(/<\//g, "<\\/");
    html = html
      .replace(/<!--__HEALTH_STYLE_START__-->[\s\S]*?<!--__HEALTH_STYLE_END__-->/, () => `<style>\n${css}\n</style>`)
      .replace(/<!--__HEALTH_SCRIPT_START__-->[\s\S]*?<!--__HEALTH_SCRIPT_END__-->/, () => `<script>\nwindow.__HEALTH_INLINE_DATA__ = ${inlineData};\n${bundledJs}\n</script>`);
  } else {
    fs.writeFileSync(path.join(args.outDir, "health.css"), css, "utf8");
    for (const name of SITE_HEALTH_JS_FILES) fs.copyFileSync(path.join(SITE_HEALTH_DIR, name), path.join(args.outDir, name));
  }
  fs.writeFileSync(path.join(args.outDir, "index.html"), html, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2), last = records.at(-1);
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings, ${benchHistory.length} bench, ${args.inline ? "inline" : "split"}) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (surface=${last.surface}[r${last.routes}+t${last.tables}], branches=${last.branches}, depEdges=${last.depEdges}, boot=${last.bootKB}KB, wFile=${last.wFileLoc}, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} (Srv ${last.serverTests} / Web ${last.webTests} / Go ${last.goTests}) | BigFiles=${last.bigFiles} | Rework20=${last.reworkRate}% | Debt=${last.codeDebt}+${last.testSkips}skips`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error("[health] Fatal:", err); process.exit(1); });
}
