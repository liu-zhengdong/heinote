import assert from "node:assert/strict";
import test from "node:test";
import { evaluatePerfDiff, formatMarkdownSummary, selectBenchPackages } from "./perf_diff.mjs";
import { parseBenchText } from "./run.mjs";

test("selectBenchPackages maps changed files to affected Go benchmark packages", () => {
  assert.deepEqual(selectBenchPackages(["src/app/App.tsx", "README.md"]), []);
  assert.deepEqual(selectBenchPackages(["backend/internal/ot/text.go"]), ["./internal/ot", "./internal/store"]);
  assert.deepEqual(selectBenchPackages(["backend/internal/store/records.go"]), ["./internal/store", "."]);
  assert.deepEqual(selectBenchPackages(["backend/internal/api/records.go"]), ["."]);
  assert.deepEqual(selectBenchPackages(["scripts/bench/perf_diff.mjs"]), ["./internal/ot", "./internal/store", "."]);
});

test("evaluatePerfDiff blocks only when both relative pct and absolute floor are exceeded", () => {
  const base = parseBenchText([
    "BenchmarkFast-12     1000   100000 ns/op   10000 B/op   100 allocs/op",
    "BenchmarkTiny-12     1000    10000 ns/op     200 B/op     2 allocs/op",
    "BenchmarkJitter-12   1000   100000 ns/op   20000 B/op    50 allocs/op",
  ].join("\n"));
  const head = parseBenchText([
    "BenchmarkFast-12     1000   105000 ns/op   12000 B/op   102 allocs/op",
    "BenchmarkTiny-12     1000    11000 ns/op     400 B/op     4 allocs/op",
    "BenchmarkJitter-12   1000   250000 ns/op   20000 B/op    50 allocs/op",
  ].join("\n"));

  const res = evaluatePerfDiff(base, head);
  assert.equal(res.passed, false);
  assert.equal(res.blocked.length, 1);
  assert.equal(res.blocked[0].name, "Fast");

  const tiny = res.rows.find((r) => r.name === "Tiny");
  assert.equal(tiny?.status, "below_floor");

  const jitter = res.rows.find((r) => r.name === "Jitter");
  assert.equal(jitter?.status, "pass");

  const md = formatMarkdownSummary(res, { baseRef: "base1234", packages: ["./internal/store"] });
  assert.match(md, /Gate status: \*\*FAIL\*\*/);
  assert.match(md, /`Fast`/);

  const onlyNew = evaluatePerfDiff(new Map(), head);
  assert.equal(onlyNew.passed, true);
  assert.equal(onlyNew.comparableCount, 0);
  assert.match(formatMarkdownSummary(onlyNew), /PASS \(no comparable benchmarks\)/);
});
