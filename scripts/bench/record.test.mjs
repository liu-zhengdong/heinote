import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { goSummaryToMap, loadBenchHistory, mergeBenchRecord, shouldRunWebBench } from "./record.mjs";

const RECORD_SCRIPT = fileURLToPath(new URL("./record.mjs", import.meta.url));

test("goSummaryToMap parses standard go test -bench -benchmem output with bytes and allocs", () => {
  const sample = [
    "BenchmarkSQLiteListPages300-12   1200   186108 ns/op   83320 B/op   27 allocs/op",
    "BenchmarkSQLiteListPages300-12   1230   187182 ns/op   83320 B/op   27 allocs/op",
    "BenchmarkSQLiteListPages300-12   1150   210926 ns/op   83324 B/op   27 allocs/op",
  ].join("\n");
  assert.deepEqual(goSummaryToMap(sample), {
    SQLiteListPages300: { ns: 187182, bytes: 83320, allocs: 27 },
  });
});

test("loadBenchHistory and mergeBenchRecord preserve native Go bytes/allocs and keep legacy server compatibility", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-bench-record-"));
  try {
    const file = path.join(dir, "bench-history.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        records: [
          {
            hash: "abc1234",
            ts: 100,
            server: { readPage: { ns: 1200, bytes: 64000 } },
            web: {},
          },
        ],
      }),
    );

    const loaded = loadBenchHistory(file);
    assert.deepEqual(loaded.records[0].go, { readPage: { ns: 1200 } });
    assert.equal(loaded.records[0].go.readPage.bytes, undefined);

    const merged = mergeBenchRecord(loaded, {
      hash: "def5678",
      ts: 200,
      go: { SQLiteListPages300: { ns: 187000, bytes: 83320, allocs: 27 } },
      web: { bootTtiMs: 420, scrollFps: 60 },
      webAttempted: true,
    });
    assert.equal(merged.records.length, 2);
    assert.deepEqual(merged.records[1].go, { SQLiteListPages300: { ns: 187000, bytes: 83320, allocs: 27 } });
    assert.deepEqual(merged.records[1].web, { bootTtiMs: 420, scrollFps: 60 });
    assert.equal(merged.records[1].webAttempted, true);

    const norm = spawnSync(process.execPath, [RECORD_SCRIPT, "--history", file, "--normalize-only"], {
      encoding: "utf8",
    });
    assert.equal(norm.status, 0, norm.stderr);
    const rewritten = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(rewritten.records[0].go, { readPage: { ns: 1200 } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldRunWebBench gates sampling by cooldown, web diff, and failed attempt retry", () => {
  const empty = { version: 1, records: [] };
  assert.equal(shouldRunWebBench(empty, { commitsSinceLast: 0, webChangedSinceLast: false }), true);

  const okHistory = { version: 1, records: [{ hash: "a", ts: 1, web: { bootTtiMs: 300 } }] };
  assert.equal(shouldRunWebBench(okHistory, { commitsSinceLast: 3, webChangedSinceLast: true }), false);
  assert.equal(shouldRunWebBench(okHistory, { commitsSinceLast: 5, webChangedSinceLast: false }), false);
  assert.equal(shouldRunWebBench(okHistory, { commitsSinceLast: 5, webChangedSinceLast: true }), true);
  assert.equal(shouldRunWebBench(okHistory, { force: true, commitsSinceLast: 0, webChangedSinceLast: false }), true);

  const failedHistory = { version: 1, records: [{ hash: "b", ts: 2, web: {}, webAttempted: true }] };
  assert.equal(shouldRunWebBench(failedHistory, { commitsSinceLast: 5, webChangedSinceLast: false }), true);
});
