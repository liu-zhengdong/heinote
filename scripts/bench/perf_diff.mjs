#!/usr/bin/env node
/**
 * Deterministic same-machine Go core-package performance diff gate (zero third-party deps).
 *
 * Compares base vs head B/op and allocs/op on the same host (via temporary detached git worktree
 * for base) and blocks ONLY when a benchmark exceeds BOTH:
 *   - relative regression > maxPct (default 10%), AND
 *   - absolute floor >= minBytes (default 1024 B/op) OR >= minAllocs (default 5 allocs/op)
 *
 * Wall-clock ns/op is displayed for context only and never blocks, avoiding CI jitter false positives.
 *
 * Usage:
 *   node scripts/bench/perf_diff.mjs --base <git-ref> [--packages ./internal/store,...]
 *                                    [--benchtime 150ms] [--count 3]
 *                                    [--max-pct 10] [--min-bytes 1024] [--min-allocs 5]
 *                                    [--github-summary]
 *   node scripts/bench/perf_diff.mjs --compare base.txt head.txt [--github-summary]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BENCH_PACKAGES, parseBenchText } from "./run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

export const DEFAULT_THRESHOLDS = Object.freeze({
  maxPct: 10,
  minBytes: 1024,
  minAllocs: 5,
});

export const CORE_BENCH_PACKAGES = BENCH_PACKAGES;

const PACKAGE_IMPACT_MAP = [
  { prefix: "backend/internal/ot/", packages: ["./internal/ot", "./internal/store"] },
  { prefix: "backend/internal/store/", packages: ["./internal/store", "."] },
  { prefix: "backend/internal/db/", packages: ["./internal/store", "."] },
  { prefix: "backend/internal/collab/", packages: ["./internal/store", "."] },
  { prefix: "backend/internal/search/", packages: ["./internal/store", "."] },
  { prefix: "backend/internal/core/", packages: ["./internal/store", "."] },
  { prefix: "backend/internal/api/", packages: ["."] },
  { prefix: "backend/internal/httpx/", packages: ["."] },
  { prefix: "backend/internal/v1/", packages: ["."] },
  { prefix: "backend/internal/workspace/", packages: ["."] },
  { prefix: "backend/server.go", packages: ["."] },
  { prefix: "backend/bench_test.go", packages: ["."] },
];

const SELF_INFRA_FILES = new Set([
  "scripts/bench/perf_diff.mjs",
  "scripts/bench/perf_diff.test.mjs",
  "scripts/bench/run.mjs",
  ".github/workflows/perf-diff.yml",
]);

export function selectBenchPackages(changedFiles) {
  const selected = new Set();
  for (const raw of changedFiles || []) {
    const file = String(raw || "").replace(/\\/g, "/").trim();
    if (!file) continue;
    if (SELF_INFRA_FILES.has(file)) {
      for (const pkg of CORE_BENCH_PACKAGES) selected.add(pkg);
      continue;
    }
    if (!file.endsWith(".go")) continue;
    for (const rule of PACKAGE_IMPACT_MAP) {
      if (file.startsWith(rule.prefix)) {
        for (const pkg of rule.packages) selected.add(pkg);
      }
    }
  }
  return CORE_BENCH_PACKAGES.filter((pkg) => selected.has(pkg));
}

function evalMetric(baseVal, headVal, maxPct, minAbs) {
  if (!Number.isFinite(baseVal) || !Number.isFinite(headVal)) {
    return { delta: null, pct: null, exceedsPct: false, exceedsFloor: false, blocked: false };
  }
  const delta = headVal - baseVal;
  if (baseVal <= 0) {
    const blocked = delta >= minAbs;
    return { delta, pct: delta > 0 ? Infinity : 0, exceedsPct: delta > 0, exceedsFloor: delta >= minAbs, blocked };
  }
  const pct = (delta / baseVal) * 100;
  const exceedsPct = pct > maxPct;
  const exceedsFloor = delta >= minAbs;
  return { delta, pct, exceedsPct, exceedsFloor, blocked: exceedsPct && exceedsFloor };
}

export function evaluatePerfDiff(baseMap, headMap, thresholds = DEFAULT_THRESHOLDS) {
  const maxPct = Number.isFinite(thresholds?.maxPct) ? thresholds.maxPct : DEFAULT_THRESHOLDS.maxPct;
  const minBytes = Number.isFinite(thresholds?.minBytes) ? thresholds.minBytes : DEFAULT_THRESHOLDS.minBytes;
  const minAllocs = Number.isFinite(thresholds?.minAllocs) ? thresholds.minAllocs : DEFAULT_THRESHOLDS.minAllocs;

  const names = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort((a, b) => a.localeCompare(b));
  const rows = [];
  const blocked = [];

  for (const name of names) {
    const shortName = name.replace(/^Benchmark/, "");
    const base = baseMap.get(name) || null;
    const head = headMap.get(name) || null;
    if (!base && head) {
      rows.push({ name: shortName, status: "new", base, head, bytes: null, allocs: null, nsPct: null });
      continue;
    }
    if (base && !head) {
      rows.push({ name: shortName, status: "removed", base, head, bytes: null, allocs: null, nsPct: null });
      continue;
    }

    const bytes = evalMetric(base.bytes, head.bytes, maxPct, minBytes);
    const allocs = evalMetric(base.allocs, head.allocs, maxPct, minAllocs);
    const nsPct = base.ns > 0 && Number.isFinite(head.ns) ? ((head.ns - base.ns) / base.ns) * 100 : null;

    let status = "pass";
    const reasons = [];
    if (bytes.blocked) reasons.push(`B/op ${fmtPct(bytes.pct)} (${fmtSignedBytes(bytes.delta)})`);
    if (allocs.blocked) reasons.push(`allocs/op ${fmtPct(allocs.pct)} (${fmtSignedAllocs(allocs.delta)})`);
    if (reasons.length > 0) status = "block";
    else if (bytes.exceedsPct || allocs.exceedsPct) status = "below_floor";

    const row = { name: shortName, status, base, head, bytes, allocs, nsPct, reasons };
    rows.push(row);
    if (status === "block") blocked.push(row);
  }

  const comparableCount = rows.filter((r) => r.status !== "new" && r.status !== "removed").length;
  return {
    passed: blocked.length === 0,
    comparableCount,
    thresholds: { maxPct, minBytes, minAllocs },
    rows,
    blocked,
  };
}

function fmtBytes(b) {
  if (!Number.isFinite(b)) return "-";
  const abs = Math.abs(b);
  const sign = b < 0 ? "-" : "";
  if (abs >= 1024 * 1024) return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MB`;
  if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)} KB`;
  return `${sign}${Math.round(abs)} B`;
}

function fmtAllocs(a) {
  return Number.isFinite(a) ? Math.round(a).toLocaleString("en-US") : "-";
}

function fmtDuration(ns) {
  if (!Number.isFinite(ns)) return "-";
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(1)} µs`;
  return `${Math.round(ns)} ns`;
}

function fmtPct(pct) {
  if (!Number.isFinite(pct)) return pct === Infinity ? "+∞%" : "-";
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function fmtSignedBytes(b) {
  return Number.isFinite(b) ? `${b > 0 ? "+" : ""}${fmtBytes(b)}` : "-";
}

function fmtSignedAllocs(a) {
  if (!Number.isFinite(a)) return "-";
  const rounded = Math.round(a);
  return `${rounded > 0 ? "+" : ""}${rounded.toLocaleString("en-US")}`;
}

function statusBadge(status) {
  if (status === "block") return "❌ BLOCK";
  if (status === "below_floor") return "⚪ pass (below floor)";
  if (status === "new") return "🆕 new";
  if (status === "removed") return "➖ removed";
  return "✅ pass";
}

export function formatMarkdownSummary(result, meta = {}) {
  const { thresholds, rows, blocked, passed, comparableCount = 0 } = result;
  const gateLabel = !passed ? "FAIL" : comparableCount === 0 ? "PASS (no comparable benchmarks)" : "PASS";
  const lines = [
    "## HeiNote Core Package Deterministic Performance Diff",
    "",
    `- Gate status: **${gateLabel}**`,
    `- Blocking rule: relative regression \`>${thresholds.maxPct}%\` **AND** absolute delta \`≥${fmtBytes(thresholds.minBytes)}/op\` (for \`B/op\`) or \`≥${thresholds.minAllocs} allocs/op\` (for \`allocs/op\`). \`ns/op\` is informational only.`,
  ];
  if (meta.packages?.length) {
    lines.push(`- Packages: \`${meta.packages.join(" ")}\` (\`-benchtime=${meta.benchtime || "150ms"} -count=${meta.count || 3}\`)`);
  }
  if (meta.baseRef) lines.push(`- Base ref: \`${meta.baseRef}\` vs \`HEAD\``);
  lines.push("");

  if (rows.length === 0) {
    lines.push("_No benchmarks matched._");
    return lines.join("\n") + "\n";
  }

  lines.push("| Benchmark | B/op (base → head) | Δ B/op | allocs/op (base → head) | Δ allocs/op | ns/op (info) | Status |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | --- |");

  for (const r of rows) {
    if (r.status === "new") {
      lines.push(`| \`${r.name}\` | — → ${fmtBytes(r.head.bytes)} | — | — → ${fmtAllocs(r.head.allocs)} | — | ${fmtDuration(r.head.ns)} | ${statusBadge(r.status)} |`);
      continue;
    }
    if (r.status === "removed") {
      lines.push(`| \`${r.name}\` | ${fmtBytes(r.base.bytes)} → — | — | ${fmtAllocs(r.base.allocs)} → — | — | — | ${statusBadge(r.status)} |`);
      continue;
    }
    const bDelta = `${fmtPct(r.bytes.pct)} (${fmtSignedBytes(r.bytes.delta)})`;
    const aDelta = `${fmtPct(r.allocs.pct)} (${fmtSignedAllocs(r.allocs.delta)})`;
    const nsInfo = `${fmtDuration(r.base.ns)} → ${fmtDuration(r.head.ns)} (${fmtPct(r.nsPct)})`;
    lines.push(`| \`${r.name}\` | ${fmtBytes(r.base.bytes)} → ${fmtBytes(r.head.bytes)} | ${bDelta} | ${fmtAllocs(r.base.allocs)} → ${fmtAllocs(r.head.allocs)} | ${aDelta} | ${nsInfo} | ${statusBadge(r.status)} |`);
  }

  if (blocked.length > 0) {
    lines.push("", "### Blocking Regressions", "");
    for (const b of blocked) lines.push(`- \`${b.name}\`: ${b.reasons.join("; ")}`);
  }
  return lines.join("\n") + "\n";
}

function runGoBench(backendDir, packages, { benchtime, count }) {
  if (!packages.length || !fs.existsSync(backendDir)) return new Map();
  const args = [
    "test",
    "-run=^$",
    "-bench=.",
    "-benchmem",
    `-benchtime=${benchtime}`,
    `-count=${count}`,
    ...packages,
  ];
  console.error(`[perf-diff] (${path.basename(path.dirname(backendDir))}/backend) > go ${args.join(" ")}`);
  const res = spawnSync("go", args, {
    cwd: backendDir,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim().slice(-2000);
    throw new Error(`go test bench failed (exit ${res.status}):\n${detail}`);
  }
  return parseBenchText(res.stdout);
}

export function resolvePerfBase(rootDir, baseRef) {
  const options = { cwd: rootDir, encoding: "utf8", windowsHide: true };
  const parents = execFileSync("git", ["show", "-s", "--format=%P", "HEAD"], options).trim().split(" ");
  if (parents.length === 2) {
    const check = spawnSync("git", ["merge-base", "--is-ancestor", baseRef, parents[0]], options);
    if (check.status === 0) return { sha: parents[0], source: "HEAD^1 (merge parent)" };
  }
  const result = spawnSync("git", ["merge-base", baseRef, "HEAD"], options);
  if (result.error) throw result.error;
  if (result.status === 1) return { sha: "", source: "merge-base unavailable" };
  if (result.status !== 0) throw new Error(result.stderr);
  return { sha: result.stdout.trim(), source: "merge-base" };
}

export function listChangedFiles(rootDir, baseRef) {
  const out = execFileSync("git", ["diff", "--name-only", `${baseRef}...HEAD`], {
    cwd: rootDir,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function parseArgs(argv) {
  const opts = {
    base: "",
    compare: null,
    packages: null,
    benchtime: "150ms",
    count: 3,
    maxPct: DEFAULT_THRESHOLDS.maxPct,
    minBytes: DEFAULT_THRESHOLDS.minBytes,
    minAllocs: DEFAULT_THRESHOLDS.minAllocs,
    githubSummary: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (a === "--compare" && argv[i + 1] && argv[i + 2]) opts.compare = [argv[++i], argv[++i]];
    else if (a === "--packages" && argv[i + 1]) {
      opts.packages = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--benchtime" && argv[i + 1]) opts.benchtime = argv[++i];
    else if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--max-pct" && argv[i + 1]) opts.maxPct = Number(argv[++i]);
    else if (a === "--min-bytes" && argv[i + 1]) opts.minBytes = Number(argv[++i]);
    else if (a === "--min-allocs" && argv[i + 1]) opts.minAllocs = Number(argv[++i]);
    else if (a === "--github-summary") opts.githubSummary = true;
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

function emitOutput(result, meta, opts) {
  const md = formatMarkdownSummary(result, meta);
  if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md, "utf8");
  }
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else console.log(md);
  if (!result.passed) process.exitCode = 1;
}

function pkgExists(rootDir, pkg) {
  const rel = pkg === "." ? "" : pkg.replace(/^\.\//, "");
  return fs.existsSync(path.join(rootDir, "backend", rel));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const thresholds = { maxPct: opts.maxPct, minBytes: opts.minBytes, minAllocs: opts.minAllocs };

  if (opts.compare) {
    const baseText = fs.readFileSync(path.resolve(opts.compare[0]), "utf8");
    const headText = fs.readFileSync(path.resolve(opts.compare[1]), "utf8");
    const headMap = parseBenchText(headText);
    if (headMap.size === 0) {
      throw new Error(`Head benchmark file produced no results: ${opts.compare[1]}`);
    }
    const result = evaluatePerfDiff(parseBenchText(baseText), headMap, thresholds);
    emitOutput(result, { baseRef: opts.compare[0] }, opts);
    return;
  }

  if (!opts.base) {
    console.error("Usage: node scripts/bench/perf_diff.mjs --base <git-ref> | --compare <base.txt> <head.txt>");
    process.exit(2);
  }

  const resolvedBase = execFileSync("git", ["rev-parse", "--verify", `${opts.base}^{commit}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  let baseSha = resolvedBase;
  try {
    const mb = execFileSync("git", ["merge-base", resolvedBase, "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    if (mb) baseSha = mb;
  } catch {
    // keep resolvedBase
  }

  const packages = opts.packages && opts.packages.length > 0
    ? opts.packages
    : selectBenchPackages(listChangedFiles(REPO_ROOT, baseSha));

  if (packages.length === 0) {
    console.log("No core benchmark packages affected by diff; skipping performance diff.");
    if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "## HeiNote Core Package Deterministic Performance Diff\n\n- Gate status: **SKIP** (no core benchmark packages touched)\n",
        "utf8",
      );
    }
    return;
  }

  const tmpBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-perf-base-"));
  let worktreeAdded = false;
  try {
    execFileSync("git", ["worktree", "add", "--detach", "--force", tmpBaseDir, baseSha], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    worktreeAdded = true;

    const basePkgs = packages.filter((pkg) => pkgExists(tmpBaseDir, pkg));
    const headPkgs = packages.filter((pkg) => pkgExists(REPO_ROOT, pkg));

    const baseMap = runGoBench(path.join(tmpBaseDir, "backend"), basePkgs, opts);
    const headMap = runGoBench(path.join(REPO_ROOT, "backend"), headPkgs, opts);
    if (headMap.size === 0) {
      throw new Error(`Head benchmark run produced no results for packages: ${headPkgs.join(", ")}`);
    }

    const result = evaluatePerfDiff(baseMap, headMap, thresholds);
    emitOutput(result, {
      baseRef: baseSha.slice(0, 8),
      packages: headPkgs,
      benchtime: opts.benchtime,
      count: opts.count,
    }, opts);
  } finally {
    if (worktreeAdded) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", tmpBaseDir], {
          cwd: REPO_ROOT,
          stdio: "ignore",
          windowsHide: true,
        });
      } catch {
        // fallback cleanup
      }
    }
    fs.rmSync(tmpBaseDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error("[perf-diff] Fatal:", err.message || err);
    process.exit(1);
  }
}
