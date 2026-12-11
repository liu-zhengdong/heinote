import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { CLI_ASSETS_RELEASE_TAG, cliAssetName, pruneOldCliCache, resolveCliUpstreamBases } from "../server/cli-distribution.ts";
import { startServer } from "../server/index.ts";
import { buildCliBinaryTo, hostGoPlatform } from "./helpers/cli-bin.ts";
import { Browser } from "./helpers/github.ts";

const execFileAsync = promisify(execFile);

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function startUpstreamReleaseStub(
  t: TestContext,
  assets: Record<string, Buffer | { status: number; body?: Buffer | string }>,
) {
  const hits: Record<string, number> = {};
  const server = createServer((req, res) => {
    const name = decodeURIComponent((req.url ?? "/").replace(/^\/+/, ""));
    hits[name] = (hits[name] ?? 0) + 1;
    const entry = assets[name];
    if (!entry) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (!Buffer.isBuffer(entry)) {
      res.writeHead(entry.status);
      res.end(entry.body ?? "");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(entry);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  });
  return { baseUrl: `http://127.0.0.1:${port}`, hits };
}

test("ITEM-82 AC-02: server proxy-caches CLI binaries from upstream release, verifies SHA-256, serves install scripts, and prunes stale cache", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "heinote-cli-dist-"));
  t.after(async () => {
    assert.equal(dirname(resolve(dataDir)), resolve(tmpdir()));
    assert.ok(basename(resolve(dataDir)).startsWith("heinote-cli-dist-"));
    await rm(dataDir, { recursive: true, force: true });
  });

  const targetVersion = "0.1.80";
  const tag = `v${targetVersion}`;
  const asset = cliAssetName(tag, "linux", "amd64");
  const fakeBinary = Buffer.from("#!/bin/sh\necho heinote-0.1.80\n", "utf8");
  const fakeSha = sha256Hex(fakeBinary);
  const badAsset = cliAssetName(tag, "darwin", "amd64");

  const upstream = await startUpstreamReleaseStub(t, {
    [asset]: fakeBinary,
    [`${asset}.sha256`]: Buffer.from(`${fakeSha}  ${asset}\n`, "utf8"),
    [badAsset]: Buffer.from("corrupted-bytes", "utf8"),
    [`${badAsset}.sha256`]: Buffer.from(`${"0".repeat(64)}  ${badAsset}\n`, "utf8"),
  });

  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: targetVersion,
    cliDistribution: { releaseBaseUrl: upstream.baseUrl },
  });
  t.after(() => server.close());

  // 1. Overview manifest (no os/arch)
  const overview = await fetch(`${server.url}/api/v1/cli/manifest`);
  assert.equal(overview.status, 200);
  assert.equal(overview.headers.get("x-heinote-version"), targetVersion);
  const overviewJson = await overview.json() as { version: string; tag: string; platforms: string[] };
  assert.equal(overviewJson.version, targetVersion);
  assert.equal(overviewJson.tag, tag);
  assert.ok(overviewJson.platforms.includes("linux-amd64"));

  // 2. Targeted manifest fetches .sha256 once and caches it
  const m1 = await fetch(`${server.url}/api/v1/cli/manifest?os=linux&arch=amd64`);
  assert.equal(m1.status, 200);
  const m1Json = await m1.json() as { sha256: string; downloadUrl: string };
  assert.equal(m1Json.sha256, fakeSha);
  assert.equal(upstream.hits[`${asset}.sha256`], 1);

  const m2 = await fetch(`${server.url}/api/v1/cli/manifest?os=linux&arch=amd64`);
  assert.equal(m2.status, 200);
  assert.equal(upstream.hits[`${asset}.sha256`], 1, "second manifest call should hit disk cache");

  // 3. First download pulls from upstream, verifies SHA-256, and caches; second download hits disk cache
  const d1 = await fetch(`${server.url}${m1Json.downloadUrl}`);
  assert.equal(d1.status, 200);
  assert.equal(d1.headers.get("x-heinote-cli-sha256"), fakeSha);
  assert.deepEqual(Buffer.from(await d1.arrayBuffer()), fakeBinary);
  assert.equal(upstream.hits[asset], 1);

  const d2 = await fetch(`${server.url}${m1Json.downloadUrl}`);
  assert.equal(d2.status, 200);
  assert.deepEqual(Buffer.from(await d2.arrayBuffer()), fakeBinary);
  assert.equal(upstream.hits[asset], 1, "second download must be served from DATA_DIR/cli-cache");

  // 4. Corrupted upstream binary is rejected with 502 and never cached
  const badDl = await fetch(`${server.url}/api/v1/cli/download?os=darwin&arch=amd64`);
  assert.equal(badDl.status, 502);
  assert.equal(existsSync(join(dataDir, "cli-cache", tag, badAsset)), false);

  // 5. Install scripts point back at current origin
  const sh = await (await fetch(`${server.url}/api/v1/cli/install.sh`)).text();
  assert.match(sh, /\/api\/v1\/cli\/manifest/);
  assert.match(sh, /\/api\/v1\/cli\/download/);
  assert.ok(sh.includes(server.url));

  const ps1 = await (await fetch(`${server.url}/api/v1/cli/install.ps1`)).text();
  assert.match(ps1, /Get-FileHash/);
  assert.ok(ps1.includes(server.url));

  // 6. Stale version cache directories are cleaned up by pruneOldCliCache
  const oldCacheDir = join(dataDir, "cli-cache", "v0.1.70");
  await mkdir(oldCacheDir, { recursive: true });
  await writeFile(join(oldCacheDir, "old.bin"), "old");
  const removed = pruneOldCliCache(dataDir, targetVersion);
  assert.equal(removed, 1);
  assert.equal(existsSync(oldCacheDir), false);
  assert.equal(existsSync(join(dataDir, "cli-cache", tag, asset)), true);
});

test("ITEM-82 AC-03 & AC-04: explicit self-update and default silent background auto-update replace real Go binary safely", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "heinote-cli-selfupdate-"));
  t.after(async () => {
    assert.equal(dirname(resolve(workDir)), resolve(tmpdir()));
    assert.ok(basename(resolve(workDir)).startsWith("heinote-cli-selfupdate-"));
    await rm(workDir, { recursive: true, force: true });
  });

  const { os, arch, ext } = hostGoPlatform();
  const oldVersion = "0.1.78";
  const newVersion = "0.1.80";
  const tag = `v${newVersion}`;
  const assetName = cliAssetName(tag, os, arch);

  // Build two real Go binaries: v0.1.78 (old) and v0.1.80 (new).
  const oldBinTemplate = join(workDir, `heinote-old${ext}`);
  const newBinPath = join(workDir, `heinote-new${ext}`);
  buildCliBinaryTo(oldBinTemplate, oldVersion);
  buildCliBinaryTo(newBinPath, newVersion);
  const newBinBytes = await readFile(newBinPath);
  const newBinSha = sha256Hex(newBinBytes);

  const upstream = await startUpstreamReleaseStub(t, {
    [assetName]: newBinBytes,
    [`${assetName}.sha256`]: Buffer.from(`${newBinSha}  ${assetName}\n`, "utf8"),
  });

  const dataDir = join(workDir, "server-data");
  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: newVersion,
    cliDistribution: { releaseBaseUrl: upstream.baseUrl },
  });
  t.after(() => server.close());

  // Register user & mint a write token for real API calls
  const browser = new Browser(() => server.url);
  await browser.request("/api/auth/register", {
    method: "POST",
    body: { handle: "alice", displayName: "Alice", password: "Update-password-2026!" },
  });
  const tokenRes = await browser.request("/api/tokens", {
    method: "POST",
    body: { name: "AutoUpdateBot", access: "write" },
  });
  const token = String(tokenRes.body.token);

  // ── Part A (AC-03): explicit `heinote self-update` + SKILL.md sync ──
  const manualDir = join(workDir, "manual");
  const manualHome = join(workDir, "manual-home");
  await mkdir(manualDir, { recursive: true });
  await mkdir(manualHome, { recursive: true });
  const manualBin = join(manualDir, `heinote${ext}`);
  await copyFile(oldBinTemplate, manualBin);
  const skillTarget = join(manualDir, "SKILL.md");

  const verBefore = JSON.parse((await execFileAsync(manualBin, ["version", "--local"], { env: { ...process.env, HOME: manualHome } })).stdout);
  assert.equal(verBefore.version, oldVersion);

  const updateOut = JSON.parse((await execFileAsync(manualBin, ["self-update", "--skill-out", skillTarget], {
    env: { ...process.env, HOME: manualHome, HEINOTE_URL: server.url },
  })).stdout);
  assert.equal(updateOut.updated, true);
  assert.equal(updateOut.latestVersion, newVersion);
  assert.equal(updateOut.sha256, newBinSha);
  assert.equal(updateOut.skillSyncedTo, skillTarget);
  assert.match(await readFile(skillTarget, "utf8"), /小黑笔记 HTTP 接入/);

  const verAfter = JSON.parse((await execFileAsync(manualBin, ["version", "--local"], { env: { ...process.env, HOME: manualHome } })).stdout);
  assert.equal(verAfter.version, newVersion);

  // ── Part B (AC-04): default silent background auto-update on normal command ──
  const autoDir = join(workDir, "auto");
  const autoHome = join(workDir, "auto-home");
  await mkdir(autoDir, { recursive: true });
  await mkdir(autoHome, { recursive: true });
  const autoBin = join(autoDir, `heinote${ext}`);
  await copyFile(oldBinTemplate, autoBin);

  // Normal command: returns clean JSON immediately, spawns silent background self-update.
  const spacesRes = await execFileAsync(autoBin, ["spaces"], {
    env: { ...process.env, HOME: autoHome, HEINOTE_URL: server.url, HEINOTE_TOKEN: token },
  });
  const spacesJson = JSON.parse(spacesRes.stdout);
  assert.ok(Array.isArray(spacesJson) && spacesJson.length >= 1, "stdout must stay pure JSON without update noise");

  // Wait briefly for the detached background update child process to finish replacing `autoBin`.
  const deadline = Date.now() + 8000;
  let observedVersion = oldVersion;
  while (Date.now() < deadline) {
    try {
      const check = JSON.parse((await execFileAsync(autoBin, ["version", "--local"], {
        env: { ...process.env, HOME: autoHome },
      })).stdout);
      observedVersion = check.version;
      if (observedVersion === newVersion) break;
    } catch {
      // Transient retry if binary is mid-rename on some filesystems
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.equal(observedVersion, newVersion, "default silent auto-update should upgrade binary to match server version");

  // ── Part C (AC-04 opt-out): HEINOTE_AUTO_UPDATE=0 disables background auto-update ──
  const optOutDir = join(workDir, "optout");
  const optOutHome = join(workDir, "optout-home");
  await mkdir(optOutDir, { recursive: true });
  await mkdir(optOutHome, { recursive: true });
  const optOutBin = join(optOutDir, `heinote${ext}`);
  await copyFile(oldBinTemplate, optOutBin);

  await execFileAsync(optOutBin, ["spaces"], {
    env: { ...process.env, HOME: optOutHome, HEINOTE_URL: server.url, HEINOTE_TOKEN: token, HEINOTE_AUTO_UPDATE: "0" },
  });
  await new Promise((r) => setTimeout(r, 350));
  const optOutVer = JSON.parse((await execFileAsync(optOutBin, ["version", "--local"], {
    env: { ...process.env, HOME: optOutHome },
  })).stdout);
  assert.equal(optOutVer.version, oldVersion, "HEINOTE_AUTO_UPDATE=0 must prevent automatic replacement");

  // ── Part D (Agent UX): doctor + --compact + --quiet + help --json ──
  const docRes = await execFileAsync(manualBin, ["--compact", "-q", "doctor"], {
    env: { ...process.env, HOME: manualHome, HEINOTE_URL: server.url, HEINOTE_TOKEN: token },
  });
  assert.equal(docRes.stderr.trim(), "", "-q must silence HTTP status stderr lines");
  assert.ok(!docRes.stdout.trim().includes("\n"), "--compact must emit single-line JSON");
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  assert.equal(docJson.authValid, true);
  assert.equal(docJson.serverVersion, newVersion);
  assert.ok(docJson.spacesCount >= 1);

  const helpJson = JSON.parse((await execFileAsync(manualBin, ["help", "--json", "--compact"], {
    env: { ...process.env, HOME: manualHome },
  })).stdout);
  assert.ok(Array.isArray(helpJson.commands) && helpJson.commands.length >= 73);
});

test("CLI distribution resolves cli-assets first, falls back to version tag only on 404, and propagates non-404 errors", async (t) => {
  assert.deepEqual(
    resolveCliUpstreamBases({ releaseBaseUrl: "https://mirror.example/cli/", repository: "https://github.com/o/r" }, "v0.1.90", "https://env.example/cli"),
    ["https://mirror.example/cli"],
  );
  assert.deepEqual(
    resolveCliUpstreamBases({ releaseBaseUrl: "", repository: "https://github.com/o/r/" }, "v0.1.90", "https://env.example/cli"),
    [
      `https://github.com/o/r/releases/download/${CLI_ASSETS_RELEASE_TAG}`,
      "https://github.com/o/r/releases/download/v0.1.90",
    ],
  );
  assert.deepEqual(
    resolveCliUpstreamBases({ repository: "https://github.com/o/r" }, "v0.1.90", "https://env.example/cli/"),
    ["https://env.example/cli"],
  );
  assert.deepEqual(
    resolveCliUpstreamBases({}, "v0.1.90", ""),
    [],
  );

  const dataDir = await mkdtemp(join(tmpdir(), "heinote-cli-upstream-"));
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  const targetVersion = "0.1.90";
  const tag = `v${targetVersion}`;
  const linuxAsset = cliAssetName(tag, "linux", "amd64");
  const linuxBin = Buffer.from("cli-assets-linux-bin", "utf8");
  const linuxSha = sha256Hex(linuxBin);

  const darwinAsset = cliAssetName(tag, "darwin", "amd64");
  const darwinBin = Buffer.from("legacy-tag-darwin-bin", "utf8");
  const darwinSha = sha256Hex(darwinBin);

  const winAsset = cliAssetName(tag, "windows", "amd64");
  const winLegacyBin = Buffer.from("legacy-win-bin", "utf8");
  const winLegacySha = sha256Hex(winLegacyBin);

  const winArmAsset = cliAssetName(tag, "windows", "arm64");

  const prefixCliAssets = `owner/repo/releases/download/${CLI_ASSETS_RELEASE_TAG}`;
  const prefixLegacyTag = `owner/repo/releases/download/${tag}`;

  const upstream = await startUpstreamReleaseStub(t, {
    [`${prefixCliAssets}/${linuxAsset}`]: linuxBin,
    [`${prefixCliAssets}/${linuxAsset}.sha256`]: Buffer.from(`${linuxSha}  ${linuxAsset}\n`, "utf8"),
    [`${prefixLegacyTag}/${darwinAsset}`]: darwinBin,
    [`${prefixLegacyTag}/${darwinAsset}.sha256`]: Buffer.from(`${darwinSha}  ${darwinAsset}\n`, "utf8"),
    [`${prefixCliAssets}/${winAsset}.sha256`]: { status: 500, body: "upstream boom" },
    [`${prefixLegacyTag}/${winAsset}`]: winLegacyBin,
    [`${prefixLegacyTag}/${winAsset}.sha256`]: Buffer.from(`${winLegacySha}  ${winAsset}\n`, "utf8"),
  });

  const server = await startServer({
    dataDir,
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: targetVersion,
    cliDistribution: {
      repository: `${upstream.baseUrl}/owner/repo`,
      releaseBaseUrl: "",
    },
  });
  t.after(() => server.close());

  // 1. Primary path: served from cli-assets with zero hits on legacy tag
  const linuxDl = await fetch(`${server.url}/api/v1/cli/download?os=linux&arch=amd64`);
  assert.equal(linuxDl.status, 200);
  assert.deepEqual(Buffer.from(await linuxDl.arrayBuffer()), linuxBin);
  assert.equal(upstream.hits[`${prefixCliAssets}/${linuxAsset}.sha256`], 1);
  assert.equal(upstream.hits[`${prefixCliAssets}/${linuxAsset}`], 1);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${linuxAsset}.sha256`], undefined);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${linuxAsset}`], undefined);

  // 2. Fallback path: 404 on cli-assets transparently falls back to legacy version tag
  const darwinDl = await fetch(`${server.url}/api/v1/cli/download?os=darwin&arch=amd64`);
  assert.equal(darwinDl.status, 200);
  assert.deepEqual(Buffer.from(await darwinDl.arrayBuffer()), darwinBin);
  assert.equal(upstream.hits[`${prefixCliAssets}/${darwinAsset}.sha256`], 1);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${darwinAsset}.sha256`], 1);
  assert.equal(upstream.hits[`${prefixCliAssets}/${darwinAsset}`], 1);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${darwinAsset}`], 1);

  // 3. Non-404 error on cli-assets fails immediately with 502 without falling back
  const winManifest = await fetch(`${server.url}/api/v1/cli/manifest?os=windows&arch=amd64`);
  assert.equal(winManifest.status, 502);
  const winJson = await winManifest.json() as { code: string };
  assert.equal(winJson.code, "cli_upstream_failed");
  assert.equal(upstream.hits[`${prefixCliAssets}/${winAsset}.sha256`], 1);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${winAsset}.sha256`], undefined);

  // 4. Missing on both cli-assets and legacy tag returns 404 cli_asset_not_found
  const missingManifest = await fetch(`${server.url}/api/v1/cli/manifest?os=windows&arch=arm64`);
  assert.equal(missingManifest.status, 404);
  const missingJson = await missingManifest.json() as { code: string };
  assert.equal(missingJson.code, "cli_asset_not_found");
  assert.equal(upstream.hits[`${prefixCliAssets}/${winArmAsset}.sha256`], 1);
  assert.equal(upstream.hits[`${prefixLegacyTag}/${winArmAsset}.sha256`], 1);
});

test("Bundled local CLI binary without .sha256 sidecar serves manifest and download completely offline", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "heinote-cli-local-"));
  t.after(async () => {
    assert.equal(dirname(resolve(workDir)), resolve(tmpdir()));
    assert.ok(basename(resolve(workDir)).startsWith("heinote-cli-local-"));
    await rm(workDir, { recursive: true, force: true });
  });

  const targetVersion = "0.1.112";
  const tag = `v${targetVersion}`;
  const hostAsset = cliAssetName(tag, "darwin", "arm64");
  const localBinDir = join(workDir, "app-cli");
  await mkdir(localBinDir, { recursive: true });

  const localBinV1 = Buffer.from("bundled-signed-cli-v1", "utf8");
  const localShaV1 = sha256Hex(localBinV1);
  const localBinPath = join(localBinDir, hostAsset);
  await writeFile(localBinPath, localBinV1);

  let upstreamCalls = 0;
  const server = await startServer({
    dataDir: join(workDir, "data"),
    port: 0,
    host: "127.0.0.1",
    serveStatic: false,
    appVersion: targetVersion,
    cliDistribution: {
      localBinDir,
      releaseBaseUrl: "http://127.0.0.1:1/unreachable",
      fetchImpl: (async () => {
        upstreamCalls += 1;
        throw new Error("offline upstream");
      }) as typeof fetch,
    },
  });
  t.after(() => server.close());

  // 1. Manifest + download succeed offline using the bundled binary without any .sha256 file.
  const m1 = await fetch(`${server.url}/api/v1/cli/manifest?os=darwin&arch=arm64`);
  assert.equal(m1.status, 200);
  const m1Json = await m1.json() as { sha256: string; downloadUrl: string };
  assert.equal(m1Json.sha256, localShaV1);
  assert.equal(upstreamCalls, 0);

  const d1 = await fetch(`${server.url}${m1Json.downloadUrl}`);
  assert.equal(d1.status, 200);
  assert.equal(d1.headers.get("x-heinote-cli-sha256"), localShaV1);
  assert.deepEqual(Buffer.from(await d1.arrayBuffer()), localBinV1);
  assert.equal(upstreamCalls, 0);

  // 2. Replacing the local binary invalidates the in-memory SHA memoization automatically.
  const localBinV2 = Buffer.from("bundled-signed-cli-v2-updated-bytes", "utf8");
  const localShaV2 = sha256Hex(localBinV2);
  await writeFile(localBinPath, localBinV2);

  const m2 = await fetch(`${server.url}/api/v1/cli/manifest?os=darwin&arch=arm64`);
  assert.equal(m2.status, 200);
  const m2Json = await m2.json() as { sha256: string };
  assert.equal(m2Json.sha256, localShaV2);
  assert.equal(upstreamCalls, 0);

  // 3. Another platform not present locally still attempts upstream and reports 502 when offline.
  const other = await fetch(`${server.url}/api/v1/cli/manifest?os=linux&arch=amd64`);
  assert.equal(other.status, 502);
  assert.equal(upstreamCalls, 1);
});
