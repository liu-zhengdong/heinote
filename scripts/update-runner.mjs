#!/usr/bin/env node
/**
 * Detached update runner (UC-32). The web process spawns this script, which
 * downloads the release runtime archive, verifies it, unpacks to
 * versions/<tag>, runs npm ci, switches DATA_DIR/current, stops the parent
 * so the platform (Docker restart policy, or this script's respawn) brings
 * the new version up, then waits on /api/health and rolls back on failure.
 *
 * Environment (set by server/update.ts):
 *   HEINOTE_DATA_DIR            data directory (required)
 *   HEINOTE_UPDATE_ASSET        runtime archive download URL (required)
 *   HEINOTE_UPDATE_SHA256       expected digest, empty to skip verification
 *   HEINOTE_UPDATE_TAG          release tag, used as versions/<tag> (required)
 *   HEINOTE_UPDATE_PORT         service port for the post-restart health check
 *   HEINOTE_UPDATE_IN_CONTAINER "1" → Docker restarts the process; no respawn
 *   HEINOTE_RESPAWN_CWD         original runtime for rollback outside Docker
 *   HEINOTE_UPDATE_TEST_MODE    "no-restart" → skip exit/respawn/health wait
 */
import { spawnSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, readlinkSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { dirname, join, resolve } from "node:path";

const env = process.env;
const DATA_DIR = resolve(env.HEINOTE_DATA_DIR ?? "");
const ASSET = env.HEINOTE_UPDATE_ASSET ?? "";
const LOCAL_ARCHIVE = env.HEINOTE_UPDATE_LOCAL_ARCHIVE ? resolve(env.HEINOTE_UPDATE_LOCAL_ARCHIVE) : "";
const GITHUB_MIRROR = (env.HEINOTE_GITHUB_MIRROR ?? "").trim().replace(/\/+$/, "");
const SHA256 = env.HEINOTE_UPDATE_SHA256 ?? "";
const TAG = env.HEINOTE_UPDATE_TAG ?? "";
const PORT = Number(env.HEINOTE_UPDATE_PORT ?? 0);
const IN_CONTAINER = env.HEINOTE_UPDATE_IN_CONTAINER === "1";
const ORIGINAL = env.HEINOTE_RESPAWN_CWD;
const TEST_MODE = env.HEINOTE_UPDATE_TEST_MODE ?? "";
const PPID = Number(env.HEINOTE_UPDATE_PPID ?? 0);

if (!DATA_DIR || (!ASSET && !LOCAL_ARCHIVE) || !TAG) {
  console.error("update-runner: HEINOTE_DATA_DIR, HEINOTE_UPDATE_TAG, and HEINOTE_UPDATE_ASSET (or HEINOTE_UPDATE_LOCAL_ARCHIVE) are required.");
  process.exit(2);
}

const logDir = join(DATA_DIR, "update-log");
const versionsDir = join(DATA_DIR, "versions");
const statePath = join(logDir, "state.json");
const logPath = join(logDir, `update-${TAG}-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
mkdirSync(logDir, { recursive: true });

const logLine = (line) => {
  const text = `${new Date().toISOString()} ${line}\n`;
  try { writeFileSync(logPath, text, { flag: "a" }); } catch { /* logging must not kill the update */ }
  process.stderr.write(text);
};

/** Two runners for the same tag race over versions/<tag>: one's rmSync
 *  lands between the other's renameSync and health check and leaves an
 *  empty install (the stat-dist ENOENT incident, ISS-13). The API-level
 *  guard cannot see a runner spawned by docker exec, so the lock lives in
 *  the data dir and every spawn path respects it. */
const lockPath = join(logDir, "update.lock");
const acquireLock = () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let pid = 0;
      try { pid = Number(readFileSync(lockPath, "utf8")) || 0; } catch { /* unreadable — retry after break */ }
      if (pid && pidAlive(pid)) {
        console.error(`update-runner: another update (pid ${pid}) holds the lock`);
        process.exit(3);
      }
      try { rmSync(lockPath, { force: true }); } catch { /* someone else cleared it — retry */ }
    }
  }
  console.error("update-runner: could not acquire the update lock");
  process.exit(3);
};
const releaseLock = () => { try { if (readFileSync(lockPath, "utf8") === String(process.pid)) rmSync(lockPath); } catch { /* best effort */ } };
const state = (patch) => {
  let current = {};
  try { current = JSON.parse(readFileSync(statePath, "utf8")); } catch { /* torn or missing */ }
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...current, ...patch }));
  renameSync(tmp, statePath);
};
const step = (name) => { logLine(`step: ${name}`); state({ step: name }); };
const fail = (stepName, error) => {
  const message = error instanceof Error ? error.message : String(error);
  logLine(`failed at ${stepName}: ${message}`);
  state({ status: "failed", step: stepName, error: message, finishedAt: new Date().toISOString() });
};

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const run = (cmd, args, opts = {}) => {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} 退出码 ${result.status}：${(result.stderr || result.stdout || "").trim().slice(0, 500)}`);
  return result;
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const pidAlive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
};
acquireLock();
process.on("exit", releaseLock);

const waitForExit = async (pid, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(250);
  }
  return false;
};

const waitForHealth = async (port, timeoutMs, child, version) => {
  const deadline = Date.now() + timeoutMs;
  const url = `http://127.0.0.1:${port}/api`;
  while (Date.now() < deadline) {
    if (child && !pidAlive(child.pid)) return false;
    try {
      const signal = AbortSignal.timeout(2_000);
      if ((await fetch(`${url}/health`, { signal })).ok) {
        if (!version) return true;
        const live = await (await fetch(`${url}/version`, { signal })).json();
        return live.version === version.replace(/^v/i, "");
      }
    } catch { /* still starting */ }
    await sleep(500);
  }
  return false;
};

/** Newest notes-pre-migration-*.sqlite the migration layer produced. */
const newestMigrationSnapshot = () => {
  try {
    const names = readdirSync(logDir).filter((name) => /^notes-pre-migration-\d+-.*\.sqlite$/.test(name)).sort();
    return names.length ? join(logDir, names[names.length - 1]) : null;
  } catch { return null; }
};

/** Rolls current back and restores the pre-migration database snapshot. */
const rollback = (previousLink, priorSnapshot) => {
  const link = join(DATA_DIR, "current");
  try {
    if (previousLink && existsSync(previousLink)) {
      rmSync(link, { force: true });
      symlinkSync(previousLink, link, "dir");
    } else {
      rmSync(link, { force: true });
    }
    logLine(`current rolled back to ${previousLink ?? "built-in"}`);
  } catch (error) { logLine(`rollback of current failed: ${error}`); }
  const snapshot = newestMigrationSnapshot();
  if (snapshot && snapshot !== priorSnapshot) {
    try {
      const databasePath = join(DATA_DIR, "notes.sqlite");
      run("cp", [snapshot, databasePath]);
      for (const side of ["-wal", "-shm"]) rmSync(`${databasePath}${side}`, { force: true });
      logLine(`database restored from ${snapshot}`);
    } catch (error) { logLine(`database snapshot restore failed: ${error}`); }
  }
};

const downloadFromUrl = async (url, target, timeoutMs) => {
  const response = await fetch(url, { headers: { "User-Agent": "heinote-updater", Accept: "application/octet-stream" }, signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(target));
};

const downloadAsset = async (target) => {
  if (GITHUB_MIRROR && ASSET.startsWith("https://github.com/")) {
    const mirroredUrl = `${GITHUB_MIRROR}/${ASSET}`;
    try {
      logLine(`downloading via mirror: ${GITHUB_MIRROR}`);
      await downloadFromUrl(mirroredUrl, target, 45_000);
      return;
    } catch (error) {
      logLine(`mirror download failed (${error instanceof Error ? error.message : String(error)}); falling back to direct GitHub URL`);
      rmSync(target, { force: true });
    }
  }
  await downloadFromUrl(ASSET, target, 120_000);
};

const stop = async (pid) => {
  if (!pidAlive(pid)) return;
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  if (!await waitForExit(pid, 30_000)) throw new Error("等待服务退出超时");
};

// Use the selected runtime's entry point and dependencies. process.argv points
// at the old checkout and omits the --import tsx required by server/index.ts.
const respawn = (cwd) => {
  if (IN_CONTAINER || !ORIGINAL) return;
  const goBin = join(cwd, "heinote-server");
  const child = existsSync(goBin)
    ? spawn(goBin, [], { detached: true, stdio: "ignore", cwd, env: { ...env, DATA_DIR, PORT: String(PORT) } })
    : spawn(process.execPath, ["--import", "tsx", "server/index.ts"], {
      detached: true, stdio: "ignore", cwd, env: { ...env, DATA_DIR, PORT: String(PORT) },
    });
  child.on("error", (error) => logLine(`respawn failed: ${error.message}`));
  child.unref();
  logLine(`respawned: ${cwd} (pid ${child.pid})`);
  return child;
};

const main = async () => {
  state({ status: "running", version: TAG, pid: process.pid, startedAt: new Date().toISOString() });
  mkdirSync(versionsDir, { recursive: true });
  const staging = mkdtempSync(join(versionsDir, ".stage-"));
  let currentStep = LOCAL_ARCHIVE ? "verify" : "download";
  try {
    let archive;
    if (LOCAL_ARCHIVE) {
      if (!existsSync(LOCAL_ARCHIVE)) throw new Error(`直传更新包不存在：${LOCAL_ARCHIVE}`);
      archive = LOCAL_ARCHIVE;
      logLine(`using locally uploaded archive ${archive}`);
    } else {
      step("download");
      archive = join(staging, "runtime" + (ASSET.includes("tar.gz") ? ".tar.gz" : ".zip"));
      await downloadAsset(archive);
      logLine(`downloaded ${archive}`);
    }

    currentStep = "verify";
    step("verify");
    if (SHA256) {
      const actual = sha256File(archive);
      if (actual !== SHA256) throw new Error(`SHA-256 校验失败：期望 ${SHA256}，实际 ${actual}`);
      logLine("sha256 verified");
    }

    currentStep = "unpack";
    step("unpack");
    const unpacked = join(staging, "unpacked");
    mkdirSync(unpacked, { recursive: true });
    if (archive.endsWith(".zip")) run("unzip", ["-q", "-o", archive, "-d", unpacked]);
    else run("tar", ["-xzf", archive, "-C", unpacked]);
    const manifest = JSON.parse(readFileSync(join(unpacked, "runtime-manifest.json"), "utf8"));
    if (manifest.version !== TAG.replace(/^v/i, "") && manifest.version !== TAG)
      throw new Error(`产物版本 ${manifest.version} 与发布标签 ${TAG} 不一致。`);

    currentStep = "install";
    step("install");
    if (env.HEINOTE_UPDATE_SKIP_NPM === "1" || existsSync(join(unpacked, "heinote-server"))) {
      logLine("npm ci skipped (pure-Go binary or test mode)");
    } else {
      run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], { cwd: unpacked, timeout: 300_000 });
      logLine("npm ci done");
    }

    currentStep = "switch";
    step("switch");
    const versionDir = join(versionsDir, TAG);
    rmSync(versionDir, { recursive: true, force: true });
    renameSync(unpacked, versionDir);
    const link = join(DATA_DIR, "current");
    const previousLink = existsSync(link) ? readlinkSync(link) : null;
    const staged = join(DATA_DIR, `.current-${process.pid}`);
    rmSync(staged, { force: true });
    symlinkSync(versionDir, staged, "dir");
    renameSync(staged, link);
    logLine(`current -> ${versionDir}`);

    if (TEST_MODE === "no-restart") {
      state({ status: "applied", step: "switch", version: TAG, previousLink, finishedAt: new Date().toISOString() });
      logLine("test mode: applied without restart");
      return;
    }

    currentStep = "restart";
    step("restart");
    const priorSnapshot = newestMigrationSnapshot();
    await stop(PPID);
    const child = respawn(versionDir);

    currentStep = "check";
    step("check");
    const healthy = PORT ? await waitForHealth(PORT, 300_000, child, TAG) : true;
    if (!healthy) {
      logLine("health or version check failed; rolling back");
      await stop(child?.pid);
      rollback(previousLink, priorSnapshot);
      const restored = respawn(ORIGINAL);
      const recovered = PORT ? await waitForHealth(PORT, 120_000, restored) : true;
      fail("check", `新版本启动失败，已回滚。旧版本恢复${recovered ? "成功" : "状态未知"}。`);
      process.exit(1);
    }
    // Health passed: the older version directory is no longer needed.
    if (previousLink && previousLink.startsWith(versionsDir)) rmSync(previousLink, { recursive: true, force: true });
    state({ status: "applied", step: "check", version: TAG, finishedAt: new Date().toISOString() });
    logLine(`updated to ${TAG}`);
  } catch (error) {
    fail(currentStep, error);
    process.exit(1);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (LOCAL_ARCHIVE) {
      const parent = dirname(LOCAL_ARCHIVE);
      if (parent.startsWith(versionsDir) && parent !== versionsDir) {
        rmSync(parent, { recursive: true, force: true });
      }
    }
  }
};

await main();
