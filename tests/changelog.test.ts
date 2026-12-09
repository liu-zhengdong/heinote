import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startServer } from "../server/index.ts";
import { compareSemver, selectChangelogReleases, type ChangelogRelease } from "../server/changelog.ts";

const SAMPLE_RELEASES: ChangelogRelease[] = [
  { version: "0.1.90", date: "2026-12-09", items: [{ category: "feature", text: "桌面无密码首启" }] },
  { version: "0.1.89", date: "2026-12-09", items: [{ category: "feature", text: "桌面一键热更新" }] },
  { version: "0.1.88", date: "2026-12-09", items: [{ category: "improvement", text: "优化待办样式" }] },
  { version: "0.1.87", date: "2026-12-09", items: [{ category: "fix", text: "修复 GB18030 导入" }] },
  { version: "0.1.86", date: "2026-12-09", items: [{ category: "feature", text: "推出桌面端安装包" }] },
];

test("selectChangelogReleases filters (from, to] range and respects limit", () => {
  assert.ok(compareSemver("0.1.90", "0.1.89") > 0);
  assert.ok(compareSemver("0.1.10", "0.1.9") > 0);
  assert.equal(compareSemver("v0.1.90", "0.1.90"), 0);

  const range = selectChangelogReleases({
    releases: SAMPLE_RELEASES,
    currentVersion: "0.1.90",
    from: "0.1.87",
    to: "0.1.90",
  });
  assert.equal(range.totalReleases, 3);
  assert.equal(range.displayedReleases, 3);
  assert.equal(range.rangeStart, "0.1.88");
  assert.equal(range.rangeEnd, "0.1.90");
  assert.deepEqual(range.releases.map((r) => r.version), ["0.1.90", "0.1.89", "0.1.88"]);

  const capped = selectChangelogReleases({
    releases: SAMPLE_RELEASES,
    currentVersion: "0.1.90",
    from: "0.1.85",
    to: "0.1.90",
    limit: 2,
  });
  assert.equal(capped.totalReleases, 5);
  assert.equal(capped.displayedReleases, 2);
  assert.equal(capped.rangeStart, "0.1.89");
  assert.equal(capped.rangeEnd, "0.1.90");
});

test("GET /api/changelog serves embedded history and range slices without auth", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-changelog-"));
  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: "0.1.90",
  });
  t.after(async () => {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const fullRes = await fetch(`${server.url}/api/changelog`);
  assert.equal(fullRes.status, 200);
  const full = await fullRes.json() as {
    currentVersion: string;
    totalReleases: number;
    displayedReleases: number;
    releases: ChangelogRelease[];
  };
  assert.equal(full.currentVersion, "0.1.90");
  assert.ok(full.totalReleases >= 40);
  assert.equal(full.displayedReleases, 40);
  assert.equal(full.releases[0].version, "0.1.90");

  const deltaRes = await fetch(`${server.url}/api/changelog?from=0.1.86&to=0.1.90`);
  assert.equal(deltaRes.status, 200);
  const delta = await deltaRes.json() as {
    totalReleases: number;
    rangeStart: string;
    rangeEnd: string;
    releases: ChangelogRelease[];
  };
  assert.equal(delta.totalReleases, 4);
  assert.equal(delta.rangeStart, "0.1.87");
  assert.equal(delta.rangeEnd, "0.1.90");
  assert.deepEqual(delta.releases.map((r) => r.version), ["0.1.90", "0.1.89", "0.1.88", "0.1.87"]);
});
