#!/usr/bin/env node
/**
 * Appends or merges Go/Web benchmark snapshots into a lightweight commit-keyed
 * `bench-history.json` consumed by CatScoop (`catscoop export --bench-file`).
 *
 * Usage:
 *   node scripts/bench/record.mjs --history dist/health/bench-history.json --run-go [--count 3] [--benchtime 250ms]
 *   node scripts/bench/record.mjs --history dist/health/bench-history.json --should-run-web [--force]
 *   node scripts/bench/record.mjs --history bench-history.json --go-file before.txt --web-file web.json
 *   node scripts/bench/record.mjs --history bench-history.json --run-go --run-web --web-soft-fail
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBenchText } from "./run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const WEB_WATCH_PATHS = [
  "src/",
  "schema.ts",
  "schema-dsl.ts",
  "schema-dsl.browser.ts",
  "package.json",
  "vite.config.ts",
  "index.html",
];

function isNativeGoMetrics(go) {
  if (!go || typeof go !== "object") return false;
  return Object.values(go).some((v) => Number.isFinite(Number(v?.bytes)) || Number.isFinite(Number(v?.allocs)));
}

function isLegacyOnlyRecord(rec) {
  if (!rec || typeof rec !== "object") return false;
  const hasWeb = rec.web && typeof rec.web === "object" && Object.keys(rec.web).length > 0;
  if (hasWeb || rec.webAttempted) return false;
  return !isNativeGoMetrics(rec.go);
}

function normalizeNativeRecord(rec) {
  const { custom: _dropCustom, ...rest } = rec;
  const go = isNativeGoMetrics(rec.go) ? rec.go : {};
  const web = rec.web && typeof rec.web === "object" ? rec.web : {};
  return { ...rest, go, web };
}

function dedupeByHash(list) {
  const byKey = new Map();
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const key = r.fullHash || r.hash;
    if (!key) continue;
    byKey.set(key, r);
  }
  return [...byKey.values()].sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

export function goSummaryToMap(text) {
  const parsed = parseBenchText(text);
  const out = {};
  for (const [fullName, s] of parsed) {
    const key = fullName.replace(/^Benchmark/, "");
    out[key] = {
      ns: Math.round(s.ns),
      ...(s.bytes !== null ? { bytes: Math.round(s.bytes) } : {}),
      ...(s.allocs !== null ? { allocs: Math.round(s.allocs) } : {}),
      ...(s.mbps !== null ? { mbps: Number(s.mbps.toFixed(2)) } : {}),
    };
  }
  return out;
}

export function loadBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { version: 2, records: [], legacyRecords: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && Array.isArray(raw.records)) {
      const legacy = Array.isArray(raw.legacyRecords) ? [...raw.legacyRecords] : [];
      const active = [];
      for (const rec of raw.records) {
        if (isLegacyOnlyRecord(rec)) {
          legacy.push(rec);
        } else {
          active.push(normalizeNativeRecord(rec));
        }
      }
      return {
        version: 2,
        records: dedupeByHash(active),
        legacyRecords: dedupeByHash(legacy),
      };
    }
  } catch {
    // ignore corrupt cache and start fresh
  }
  return { version: 2, records: [], legacyRecords: [] };
}

export function mergeBenchRecord(history, entry) {
  const baseLegacy = Array.isArray(history?.legacyRecords) ? [...history.legacyRecords] : [];
  const records = [];
  for (const rec of Array.isArray(history?.records) ? history.records : []) {
    if (isLegacyOnlyRecord(rec)) baseLegacy.push(rec);
    else records.push(normalizeNativeRecord(rec));
  }

  const incomingGo = isNativeGoMetrics(entry.go) ? entry.go : {};
  const incomingWeb = entry.web && typeof entry.web === "object" ? entry.web : {};
  const idx = records.findIndex(
    (r) => (entry.fullHash && r.fullHash === entry.fullHash) || r.hash === entry.hash,
  );
  if (idx >= 0) {
    const prev = records[idx];
    records[idx] = {
      ...prev,
      ...entry,
      go: { ...prev.go, ...incomingGo },
      web: { ...prev.web, ...incomingWeb },
    };
  } else {
    records.push({
      hash: entry.hash,
      fullHash: entry.fullHash || entry.hash,
      tag: entry.tag || "",
      ts: entry.ts || Math.floor(Date.now() / 1000),
      msg: entry.msg || "",
      env: entry.env || "",
      go: incomingGo,
      web: incomingWeb,
      ...(entry.webAttempted ? { webAttempted: true } : {}),
    });
  }
  return {
    version: 2,
    records: dedupeByHash(records),
    legacyRecords: dedupeByHash(baseLegacy),
  };
}

const lastWebAttempt = (history) =>
  history.records.findLast((r) => r.webAttempted || Object.keys(r.web || {}).length > 0);

export function shouldRunWebBench(history, { force, webChangedSinceLast, commitsSinceLast, minCommits = 5 }) {
  const last = lastWebAttempt(history);
  if (force === true || !last) return true;
  // Retry failed attempts after cooldown even without further Web changes.
  return commitsSinceLast >= minCommits && (!Object.keys(last.web || {}).length || webChangedSinceLast === true);
}

function webGate(history, opts) {
  const last = lastWebAttempt(history);
  if (opts.force || !last) return true;
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: REPO_ROOT,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const range = `${last.fullHash || last.hash}..${opts.ref}`;
  try {
    const commitsSinceLast = Number(git("rev-list", "--count", range).trim());
    const files = git("diff", "--name-only", range, "--", ...WEB_WATCH_PATHS).trim();
    return shouldRunWebBench(history, { ...opts, commitsSinceLast, webChangedSinceLast: files.length > 0 });
  } catch (err) {
    console.warn("[bench-record] Cannot compare Web history, skipping automatic sample:", err.message);
    return false;
  }
}

function readGitCommitMeta(ref = "HEAD") {
  const raw = execFileSync("git", ["show", "-s", "--format=%H%n%h%n%ct%n%s", ref], {
    cwd: REPO_ROOT,
    windowsHide: true,
    encoding: "utf8",
  }).trim();
  const [fullHash = "", hash = "", ct = "0", msg = ""] = raw.split(/\r?\n/);
  let tag = "";
  try {
    tag = execFileSync("git", ["describe", "--tags", "--exact-match", ref], {
      cwd: REPO_ROOT,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    tag = "";
  }
  return { fullHash, hash, ts: Number(ct) || Math.floor(Date.now() / 1000), msg, tag };
}

function detectEnvLabel() {
  const cpu = os.cpus()?.[0]?.model?.trim() || "";
  const host = process.env.GITHUB_ACTIONS === "true" ? "CI" : cpu.replace(/\s+/g, " ").slice(0, 24);
  return host ? `${process.platform}/${process.arch} · ${host}` : `${process.platform}/${process.arch}`;
}

function parseArgs(argv) {
  const opts = {
    history: path.join(REPO_ROOT, "dist/health/bench-history.json"),
    goFile: "",
    webFile: "",
    runGo: false,
    runWeb: false,
    webGate: false,
    webSoftFail: false,
    webBuildFailed: false,
    force: false,
    minCommits: 5,
    count: 3,
    benchtime: "250ms",
    skipIfPresent: false,
    normalizeOnly: false,
    ref: "HEAD",
    env: "",
    tag: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--history" && argv[i + 1]) opts.history = path.resolve(argv[++i]);
    else if (a === "--go-file" && argv[i + 1]) opts.goFile = path.resolve(argv[++i]);
    else if (a === "--web-file" && argv[i + 1]) opts.webFile = path.resolve(argv[++i]);
    else if (a === "--run-go" || a === "--run-server") opts.runGo = true;
    else if (a === "--run-web") opts.runWeb = true;
    else if (a === "--should-run-web") opts.webGate = true;
    else if (a === "--web-soft-fail") opts.webSoftFail = true;
    else if (a === "--web-build-failed") opts.webBuildFailed = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--min-commits" && argv[i + 1]) {
      opts.minCommits = Number(argv[++i]);
      if (!Number.isInteger(opts.minCommits) || opts.minCommits < 0) throw new Error("Invalid --min-commits");
    } else if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--benchtime" && argv[i + 1]) opts.benchtime = argv[++i];
    else if (a === "--benchms" && argv[i + 1]) opts.benchtime = `${Math.max(50, Number(argv[++i]) || 250)}ms`;
    else if (a === "--skip-if-present") opts.skipIfPresent = true;
    else if (a === "--normalize-only") opts.normalizeOnly = true;
    else if (a === "--ref" && argv[i + 1]) opts.ref = argv[++i];
    else if (a === "--env" && argv[i + 1]) opts.env = argv[++i];
    else if (a === "--tag" && argv[i + 1]) opts.tag = argv[++i];
  }
  return opts;
}

function readWebMetrics(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const metrics = raw.metrics || raw || {};
  return Object.fromEntries(Object.entries(metrics).filter(([, v]) => Number.isFinite(v)));
}

const GO_BENCH_TIMEOUT_MS = 300_000;
const WEB_BENCH_TIMEOUT_MS = 120_000;

function runGoBenchToTemp(count, benchtime) {
  const tmpFile = path.join(os.tmpdir(), `heinote-go-bench-${Date.now()}.txt`);
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(__dirname, "run.mjs"), "--count", String(count), "--benchtime", benchtime, "--save", tmpFile],
      { windowsHide: true, cwd: REPO_ROOT, stdio: "inherit", timeout: GO_BENCH_TIMEOUT_MS },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`go benchmark exit ${res.status ?? res.signal}`);
    return goSummaryToMap(fs.readFileSync(tmpFile, "utf8"));
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function runWebBenchToTemp() {
  const tmpFile = path.join(os.tmpdir(), `heinote-web-bench-${Date.now()}.json`);
  try {
    const res = spawnSync(
      process.execPath,
      [path.join(__dirname, "web_perf.mjs"), "--save", tmpFile],
      { windowsHide: true, cwd: REPO_ROOT, stdio: "inherit", timeout: WEB_BENCH_TIMEOUT_MS },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`web benchmark exit ${res.status ?? res.signal}`);
    return readWebMetrics(tmpFile);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const history = loadBenchHistory(opts.history);

  if (opts.normalizeOnly) {
    if (!fs.existsSync(opts.history)) return;
    fs.mkdirSync(path.dirname(opts.history), { recursive: true });
    fs.writeFileSync(opts.history, JSON.stringify(history, null, 2) + "\n", "utf8");
    return;
  }

  if (opts.webGate) {
    console.log(webGate(history, opts));
    return;
  }

  const meta = readGitCommitMeta(opts.ref);
  if (opts.skipIfPresent) {
    const existing = history.records.find(
      (r) => r.fullHash === meta.fullHash || r.hash === meta.hash,
    );
    const hasGo = existing && existing.go && Object.keys(existing.go).length > 0;
    const hasWeb = existing && existing.web && Object.keys(existing.web).length > 0;
    if ((!opts.runGo || hasGo) && (!opts.runWeb || hasWeb)) {
      console.log(`[bench-record] Commit ${meta.hash} already recorded in ${opts.history}; skipping.`);
      return;
    }
  }

  let goMetrics = {};
  if (opts.goFile) {
    goMetrics = goSummaryToMap(fs.readFileSync(opts.goFile, "utf8"));
  } else if (opts.runGo) {
    goMetrics = runGoBenchToTemp(opts.count, opts.benchtime);
  }

  let webMetrics = {};
  let webAttempted = opts.webBuildFailed;
  if (opts.webFile) {
    webMetrics = readWebMetrics(opts.webFile);
  } else if (opts.runWeb) {
    webAttempted = true;
    try {
      webMetrics = runWebBenchToTemp();
    } catch (err) {
      if (!opts.webSoftFail) throw err;
      console.warn("[bench-record] Web benchmark soft-failed:", err.message || err);
    }
  }

  if (Object.keys(goMetrics).length === 0 && Object.keys(webMetrics).length === 0 && !webAttempted) {
    console.error("[bench-record] Nothing to record. Pass --run-go/--run-web or --go-file/--web-file.");
    process.exit(1);
  }

  const next = mergeBenchRecord(history, {
    ...meta,
    tag: opts.tag || meta.tag,
    env: opts.env || detectEnvLabel(),
    go: goMetrics,
    web: webMetrics,
    ...(webAttempted ? { webAttempted: true } : {}),
  });

  fs.mkdirSync(path.dirname(opts.history), { recursive: true });
  fs.writeFileSync(opts.history, JSON.stringify(next, null, 2) + "\n", "utf8");
  console.log(
    `[bench-record] Recorded ${meta.hash} (${Object.keys(goMetrics).length} Go, ${Object.keys(webMetrics).length} Web metrics; total ${next.records.length} snapshots) -> ${opts.history}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
