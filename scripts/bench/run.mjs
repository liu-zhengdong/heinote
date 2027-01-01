#!/usr/bin/env node
/**
 * Go hot-path benchmark runner and before/after comparator (zero third-party deps).
 * Output format is standard `go test -bench -benchmem` so files also work with `benchstat`.
 *
 * Usage:
 *   node scripts/bench/run.mjs [--count 3] [--bench .] [--benchtime 250ms] [--save before.txt]
 *   node scripts/bench/run.mjs --compare before.txt after.txt
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
export const BACKEND_DIR = path.join(ROOT, "backend");

export const BENCH_PACKAGES = Object.freeze([
  "./internal/ot",
  "./internal/store",
  ".",
]);

const BENCH_LINE_RE =
  /^(Benchmark\S+?)(?:-\d+)?\s+(\d+)\s+([0-9.]+)\s+ns\/op(?:\s+([0-9.]+)\s+MB\/s)?(?:\s+([0-9.]+)\s+B\/op)?(?:\s+([0-9.]+)\s+allocs\/op)?/;

function median(vals) {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function parseBenchText(text) {
  const groups = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const m = rawLine.trim().match(BENCH_LINE_RE);
    if (!m) continue;
    const name = m[1];
    const entry = {
      ns: Number(m[3]),
      mbps: m[4] ? Number(m[4]) : null,
      bytes: m[5] ? Number(m[5]) : null,
      allocs: m[6] ? Number(m[6]) : null,
    };
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(entry);
  }
  const summary = new Map();
  for (const [name, samples] of groups) {
    summary.set(name, {
      runs: samples.length,
      ns: median(samples.map((s) => s.ns)),
      mbps: samples[0].mbps !== null ? median(samples.map((s) => s.mbps)) : null,
      bytes: samples[0].bytes !== null ? median(samples.map((s) => s.bytes)) : null,
      allocs: samples[0].allocs !== null ? median(samples.map((s) => s.allocs)) : null,
    });
  }
  return summary;
}

function fmtDuration(ns) {
  if (ns >= 1e6) return `${(ns / 1e6).toFixed(2)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toFixed(1)} µs`;
  return `${ns.toFixed(0)} ns`;
}

function fmtBytes(b) {
  if (b === null || !Number.isFinite(b)) return "-";
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${b.toFixed(0)} B`;
}

function fmtAllocs(a) {
  if (a === null || !Number.isFinite(a)) return "-";
  return Math.round(a).toLocaleString("en-US");
}

function fmtDelta(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return "-";
  if (before === 0) return after === 0 ? "0.0%" : "+∞%";
  const pct = ((after - before) / Math.abs(before)) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function parseArgs(argv) {
  const opts = {
    count: 3,
    bench: ".",
    benchtime: "250ms",
    packages: [...BENCH_PACKAGES],
    save: "",
    compare: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--count" && argv[i + 1]) opts.count = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--bench" && argv[i + 1]) opts.bench = argv[++i];
    else if (a === "--benchtime" && argv[i + 1]) opts.benchtime = argv[++i];
    else if (a === "--packages" && argv[i + 1]) {
      opts.packages = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--save" && argv[i + 1]) opts.save = path.resolve(argv[++i]);
    else if (a === "--compare" && argv[i + 1] && argv[i + 2]) {
      opts.compare = [path.resolve(argv[++i]), path.resolve(argv[++i])];
    }
  }
  return opts;
}

function printSummaryTable(summary) {
  console.log("\n=== HeiNote Go Hot-Path Benchmark Summary (Median) ===");
  const header = [
    "Benchmark".padEnd(36),
    "CPU/op".padStart(11),
    "Mem/op".padStart(11),
    "Allocs/op".padStart(11),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const [name, s] of summary) {
    console.log(
      [
        name.replace(/^Benchmark/, "").padEnd(36),
        fmtDuration(s.ns).padStart(11),
        fmtBytes(s.bytes).padStart(11),
        fmtAllocs(s.allocs).padStart(11),
      ].join("  "),
    );
  }
}

function runCompare(beforePath, afterPath) {
  const before = parseBenchText(fs.readFileSync(beforePath, "utf8"));
  const after = parseBenchText(fs.readFileSync(afterPath, "utf8"));
  const names = [...new Set([...before.keys(), ...after.keys()])];

  console.log(`\n=== Benchmark Delta: ${beforePath} -> ${afterPath} ===`);
  const header = [
    "Benchmark".padEnd(34),
    "CPU (old -> new)".padStart(23),
    "ΔCPU".padStart(8),
    "Mem (old -> new)".padStart(23),
    "ΔMem".padStart(8),
    "ΔAllocs".padStart(8),
  ].join("  ");
  console.log(header);
  console.log("-".repeat(header.length));

  for (const name of names) {
    const b = before.get(name);
    const a = after.get(name);
    if (!b || !a) {
      console.log(`${name.replace(/^Benchmark/, "").padEnd(34)}  N/A (missing)`);
      continue;
    }
    console.log(
      [
        name.replace(/^Benchmark/, "").padEnd(34),
        `${fmtDuration(b.ns)} -> ${fmtDuration(a.ns)}`.padStart(23),
        fmtDelta(b.ns, a.ns).padStart(8),
        `${fmtBytes(b.bytes)} -> ${fmtBytes(a.bytes)}`.padStart(23),
        fmtDelta(b.bytes, a.bytes).padStart(8),
        fmtDelta(b.allocs, a.allocs).padStart(8),
      ].join("  "),
    );
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.compare) {
    runCompare(opts.compare[0], opts.compare[1]);
    return;
  }

  const args = [
    "test",
    "-run=^$",
    `-bench=${opts.bench}`,
    `-benchtime=${opts.benchtime}`,
    `-count=${opts.count}`,
    "-benchmem",
    ...opts.packages,
  ];
  console.log(`> (backend) go ${args.join(" ")}`);
  let stdout = "";
  const code = await new Promise((resolve) => {
    const child = spawn("go", args, {
      windowsHide: true,
      cwd: BACKEND_DIR,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
    });
    child.on("close", (status) => resolve(status ?? 1));
    child.on("error", (err) => {
      console.error("[bench] spawn failed:", err.message);
      resolve(1);
    });
  });
  if (code !== 0) process.exit(code);

  const summary = parseBenchText(stdout);
  if (summary.size === 0) {
    console.error("[bench] No Go benchmark lines matched.");
    process.exit(1);
  }
  printSummaryTable(summary);

  if (opts.save) {
    fs.mkdirSync(path.dirname(opts.save), { recursive: true });
    fs.writeFileSync(opts.save, stdout, "utf8");
    console.log(`\nSaved raw Go benchmark output -> ${opts.save}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error("[bench] Fatal:", err.message || err);
    process.exit(1);
  });
}
