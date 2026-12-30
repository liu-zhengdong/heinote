import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadBenchHistory, mergeBenchRecord } from "./record.mjs";

const RECORD_SCRIPT = fileURLToPath(new URL("./record.mjs", import.meta.url));

test("loadBenchHistory and mergeBenchRecord map server latency into CatScoop go metrics without Node heap bytes", () => {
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
            memEpoch: 2,
            server: { readPage: { ns: 1200, bytes: 64000, samples: 3 } },
            web: {},
          },
        ],
      }),
    );

    const loaded = loadBenchHistory(file);
    assert.deepEqual(loaded.records[0].go, { readPage: { ns: 1200 } });
    assert.equal(loaded.records[0].go.readPage.bytes, undefined);
    assert.equal(loaded.records[0].server.readPage.bytes, 64000);
    assert.equal(loaded.records[0].memEpoch, 2);

    const merged = mergeBenchRecord(loaded, {
      hash: "def5678",
      ts: 200,
      server: { searchFts: { ns: 800, bytes: 32000 } },
      web: { firstRenderMs: 42 },
    });
    assert.equal(merged.records.length, 2);
    assert.deepEqual(merged.records[1].go, { searchFts: { ns: 800 } });
    assert.equal(merged.records[1].go.searchFts.bytes, undefined);
    assert.deepEqual(merged.records[1].server, { searchFts: { ns: 800, bytes: 32000 } });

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
