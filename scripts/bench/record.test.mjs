import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadBenchHistory, mergeBenchRecord } from "./record.mjs";

test("loadBenchHistory and mergeBenchRecord backfill CatScoop custom metrics from server metrics", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "heinote-bench-record-"));
  try {
    const file = path.join(dir, "bench-history.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        records: [{ hash: "abc1234", ts: 100, server: { readPage: { ns: 1200, bytes: 64 } }, web: {} }],
      }),
    );

    const loaded = loadBenchHistory(file);
    assert.deepEqual(loaded.records[0].custom, { readPage: { ns: 1200, bytes: 64 } });

    const merged = mergeBenchRecord(loaded, {
      hash: "def5678",
      ts: 200,
      server: { searchFts: { ns: 800, bytes: 32 } },
      web: { firstRenderMs: 42 },
    });
    assert.equal(merged.records.length, 2);
    assert.deepEqual(merged.records[1].custom, { searchFts: { ns: 800, bytes: 32 } });
    assert.deepEqual(merged.records[1].server, { searchFts: { ns: 800, bytes: 32 } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
