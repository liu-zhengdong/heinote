import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeTsTokens } from "./ts_scan.mjs";
import { analyzeSourceBuffer, buildModuleTopology, extractHttpRoutes, extractSqliteTableNames } from "./analyzer.mjs";
import { summarizeConservedWindow, summarizeRecentChurn } from "./churn.mjs";
import { evaluateSemanticReviewWarning } from "./review_warn.mjs";
import { collectProbeCandidates, compareProbeCandidates } from "./rsi_probe.mjs";
import { extractCIJobDurations, inlineHealthModules, loadNormalizedBenchHistory, selectPublicProbeTargets } from "./collect.mjs";
import { scanCompatSunsets } from "./check.mjs";

test("ts_scan separates runtime imports from import type and counts control-flow branches", () => {
  const src = [
    `import type { Foo } from "./types";`,
    `import { type Bar, helper } from "./util";`,
    `import { run } from "./runner";`,
    `export function demo(x: number) {`,
    `  if (x > 0) return x > 10 ? helper(x) : run(x);`,
    `  for (let i = 0; i < 3; i++) { if (i === 1) break; }`,
    `  return 0;`,
    `}`,
  ].join("\n");
  const info = analyzeTsTokens("src/features/demo/a.ts", src);
  assert.deepEqual(info.imports, ["./types", "./util", "./runner"]);
  assert.deepEqual(info.runtimeImports, ["./util", "./runner"]);
  assert.equal(info.branches, 4);
});

test("analyzer extracts Express & Go ServeMux HTTP routes, SQLite tables, and two-level module topology with type-cycle isolation", () => {
  const srv = `
    app.get("/api/v1/pages", () => {});
    router.post("/api/v1/memos", () => {});
    db.exec("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY); CREATE VIRTUAL TABLE fts_docs USING fts5(body);");
  `;
  assert.deepEqual(extractHttpRoutes(srv), ["GET /api/v1/pages", "POST /api/v1/memos"]);
  const goSrv = `mux.HandleFunc("GET /api/v1/pages/{id}", h)\nmux.HandleFunc("DELETE /api/v1/todos/{id}", h)\n`;
  assert.deepEqual(extractHttpRoutes(goSrv), ["DELETE /api/v1/todos/:id", "GET /api/v1/pages/:id"]);
  assert.deepEqual(extractSqliteTableNames(srv, { includeVirtual: true }), ["fts_docs", "records"]);

  const bizFiles = new Map([
    ["src/core/a.ts", { loc: 40 }],
    ["src/core/b.ts", { loc: 50 }],
  ]);
  const aInfo = analyzeSourceBuffer("src/core/a.ts", Buffer.from(`import { b } from "./b";\nexport const a = () => b();\n`));
  const bInfo = analyzeSourceBuffer("src/core/b.ts", Buffer.from(`import type { A } from "./a";\nexport const b = () => 1;\n`));
  const topo = buildModuleTopology({
    bizFiles,
    edgeSet: new Set(),
    tsImportsByFile: new Map([["src/core/a.ts", aInfo.tsImports], ["src/core/b.ts", bInfo.tsImports]]),
    tsRuntimeImportsByFile: new Map([["src/core/a.ts", aInfo.tsRuntimeImports], ["src/core/b.ts", bInfo.tsRuntimeImports]]),
    knownTsFiles: new Set(["src/core/a.ts", "src/core/b.ts"]),
    goSymbolsByFile: new Map(),
  });
  assert.equal(topo.inner["src/core"].rc.length, 0, "type-only cycle must not be flagged as runtime cycle");
  assert.equal(topo.inner["src/core"].ac.length, 1, "all-import graph should still report type cycle for reference");
});

test("churn, review_warn, compat sunset, bench memRegressions, and rsi_probe produce deterministic signals", () => {
  const commits = [
    { sha: "111", subject: "feat: add foo", files: [["src/core/x.ts", "src/core/x.ts", 120, 0]] },
    { sha: "222", subject: "fix: patch foo", files: [["src/core/x.ts", "src/core/x.ts", 15, 30]] },
    { sha: "333", subject: "fix: patch foo again", files: [["src/core/x.ts", "src/core/x.ts", 12, 25]] },
  ];
  const churn = summarizeRecentChurn(commits);
  assert.equal(churn.get("src/core/x.ts").fixCount, 2);
  assert.equal(churn.get("src/core/x.ts").reworkCount, 2);

  const conserved = summarizeConservedWindow(commits, (p) => p.startsWith("src/"));
  assert.equal(conserved.mass20, 92);
  assert.ok(conserved.churnRate > 30);

  const warn = evaluateSemanticReviewWarning({
    baseRef: "main", baseCommit: "abc", netBizLoc: 900, addedBizLoc: 950, deletedBizLoc: 50,
    testAdd: 100, testNetLoc: 100, addedRoutes: ["GET /a", "POST /b"], addedTables: ["new_tbl"],
    adrDocs: ["AGENTS.md"], topSubsystems: [{ name: "server", net: 900 }], topTestFiles: [], recentNearCap: [],
  });
  assert.ok(warn && warn.reasons.length >= 4);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-collect-test-"));
  try {
    fs.mkdirSync(path.join(dir, "backend/internal/v1"), { recursive: true });
    fs.writeFileSync(path.join(dir, "backend/internal/v1/legacy.go"), "// compat(sunset: 2026-01-01)\npackage v1\n", "utf8");
    const markers = scanCompatSunsets(dir, ["backend/internal/v1/legacy.go"], "2026-01-10");
    assert.equal(markers.length, 1);
    assert.equal(markers[0].status, "expired");

    const benchPath = path.join(dir, "bench.json");
    fs.writeFileSync(benchPath, JSON.stringify({
      version: 1,
      records: [
        { hash: "aaa", ts: 100, server: { SQLiteListPages300: { ns: 1000, bytes: 1000 } } },
        { hash: "bbb", ts: 200, server: { SQLiteListPages300: { ns: 1000, bytes: 1400 } } },
        { hash: "ccc", ts: 300, memEpoch: 2, server: { SQLiteListPages300: { ns: 900, bytes: 50000 } } },
        { hash: "ddd", ts: 400, memEpoch: 2, server: { SQLiteListPages300: { ns: 900, bytes: 70000 } } },
      ],
    }));
    const norm = loadNormalizedBenchHistory(benchPath);
    assert.equal(norm[1].memWorstRatio, 1.4);
    assert.equal(norm[1].memRegressions.length, 1);
    assert.equal(norm[2].memWorstRatio, 1);
    assert.equal(norm[2].memRegressions.length, 0);
    assert.equal(norm[3].memWorstRatio, 1.4);
    assert.equal(norm[3].memRegressions.length, 1);

    const { candidates } = collectProbeCandidates({
      benchHistory: norm,
      files: new Map([["src/core/x.ts", { loc: 300 }]]),
      ratchet: { limits: { fileBuffer: 50, newFileMaxLoc: 800 }, files: {} },
      result: { passed: true, violations: [], warnings: [], improvements: [] },
      churn,
    });
    const pub = selectPublicProbeTargets(candidates, compareProbeCandidates, 5);
    assert.ok(pub.some((t) => t.kind === "bench-mem-regression"));
    assert.ok(pub.some((t) => t.kind === "rework-hotspot"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CI job duration extractor and inlineHealthModules bundle cleanly", () => {
  const dur = extractCIJobDurations([
    { name: "test-web", conclusion: "success", steps: [{ name: "Run web unit tests (Vitest)", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:12Z" }] },
    { name: "test-server (1)", conclusion: "success", steps: [{ name: "Run server test shard 1/3", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:30Z" }] },
    { name: "test-server (2)", conclusion: "success", steps: [{ name: "Run server test shard 2/3", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:25Z" }] },
    { name: "test-go", conclusion: "success", steps: [{ name: "Run Go vet & tests (CLI & Desktop)", started_at: "2026-01-01T00:00:00Z", completed_at: "2026-01-01T00:00:18Z" }] },
  ]);
  assert.equal(dur.webSec, 12);
  assert.equal(dur.serverSec, 55);
  assert.equal(dur.goSec, 18);
  assert.equal(dur.totalSec, 85);

  const bundled = inlineHealthModules();
  assert.ok(bundled.includes("drawHeroChart"));
  assert.ok(bundled.includes("renderEvoCabin"));
  assert.ok(bundled.includes("renderTopologyCard"));
  assert.ok(!/^\s*import\s+.*from\s+["']\.\//m.test(bundled));
});
