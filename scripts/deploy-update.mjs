#!/usr/bin/env node
/**
 * Deploy trigger for the release pipeline (UC-32 consumer). Logs in as a
 * site admin, asks the server to apply the latest GitHub release — the same
 * one-click path the admin console uses — polls the durable update state
 * through the mid-update restart, and verifies the serving version.
 *
 * Environment:
 *   HEINOTE_DEPLOY_URL        base URL, e.g. https://heinote.example.com (required)
 *   HEINOTE_DEPLOY_HANDLE     admin handle (required)
 *   HEINOTE_DEPLOY_PASSWORD   admin password (required)
 *   HEINOTE_EXPECTED_TAG      tag the deploy must land on, e.g. v1.2.0 (optional)
 *   HEINOTE_DEPLOY_TIMEOUT_MS poll budget, default 600000 — npm ci on the host
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const env = process.env;
const BASE = (env.HEINOTE_DEPLOY_URL ?? "").replace(/\/+$/, "");
const HANDLE = env.HEINOTE_DEPLOY_HANDLE ?? "";
const PASSWORD = env.HEINOTE_DEPLOY_PASSWORD ?? "";
const SSH_HOST = (env.HEINOTE_DEPLOY_SSH ?? "").trim();
const CONTAINER = (env.HEINOTE_DEPLOY_CONTAINER ?? "heinote-heinote-1").trim();
const EXPECTED = env.HEINOTE_EXPECTED_TAG ?? "";
const ARCHIVE_PATH = env.HEINOTE_DEPLOY_ARCHIVE ? resolve(env.HEINOTE_DEPLOY_ARCHIVE) : "";
const TIMEOUT = Number(env.HEINOTE_DEPLOY_TIMEOUT_MS ?? 600_000);

const STEP_LABEL = {
  download: "下载产物", verify: "校验完整性", unpack: "解包", install: "安装依赖",
  switch: "切换版本", restart: "重启服务", check: "健康检查",
};

const fail = (message) => { console.error(`deploy: ${message}`); process.exit(1); };
const useSshMode = Boolean(SSH_HOST && ARCHIVE_PATH);
if (!BASE || (!useSshMode && (!HANDLE || !PASSWORD)))
  fail("Configure HEINOTE_DEPLOY_URL + (HEINOTE_DEPLOY_HANDLE & HEINOTE_DEPLOY_PASSWORD) or (HEINOTE_DEPLOY_SSH & HEINOTE_DEPLOY_ARCHIVE).");

const log = (line) => console.log(`deploy: ${line}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let cookie = "";
const call = async (path, options = {}) => {
  let response;
  try {
    response = await fetch(`${BASE}${path}`, {
      headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
      signal: AbortSignal.timeout(30_000),
      ...options,
    });
  } catch (error) {
    // Mark transport failures so the poll loop can tell a mid-restart
    // outage from a real HTTP answer.
    const wrapped = new Error(`${options.method ?? "GET"} ${path} unreachable: ${error instanceof Error ? error.message : String(error)}`);
    wrapped.transient = true;
    throw wrapped;
  }
  if (!response.ok) {
    let detail = "";
    try { detail = (await response.json())?.message ?? (await response.text()).slice(0, 200); }
    catch { /* not json */ }
    // 502/503/504 是边缘层在容器重启窗口的空口：和传输失败一样算
    // transient，让轮询继续等到站点回来，别把重启当部署失败。
    const error = new Error(`${options.method ?? "GET"} ${path} → ${response.status}${detail ? `：${detail}` : ""}`);
    if (response.status >= 502 && response.status <= 504) error.transient = true;
    throw error;
  }
  return response.status === 204 ? null : response.json();
};

const login = async () => {
  const response = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handle: HANDLE, password: PASSWORD }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`login → ${response.status}：${detail.slice(0, 200)}`);
  }
  // Node's fetch exposes set-cookie via getSetCookie(); the value is opaque,
  // forward it verbatim.
  const set = response.headers.getSetCookie?.() ?? [];
  const session = set.map((c) => c.split(";")[0]).find((c) => c.startsWith("notes_session="));
  if (!session) throw new Error("login succeeded but no notes_session cookie was issued");
  cookie = session;
};

const status = async () => call("/api/admin/update-status");
const version = (tag) => tag.replace(/^v/i, "");

const probeDirectUpload = async () => {
  try {
    // Empty probe without tag/sha headers: pre-upload hosts immediately answer
    // 404 in milliseconds, while upload-capable hosts validate headers and answer
    // 400 without touching disk. Avoids streaming ~11 MiB into a 404 endpoint.
    const response = await fetch(`${BASE}/api/admin/update-upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        ...(cookie ? { cookie } : {}),
      },
      body: new Uint8Array(0),
      signal: AbortSignal.timeout(15_000),
    });
    return response.status !== 404;
  } catch {
    return false;
  }
};

const uploadArchive = async (tag, archivePath) => {
  const supported = await probeDirectUpload();
  if (!supported) return { unsupported: true };
  const bytes = readFileSync(archivePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sizeMb = (bytes.length / (1024 * 1024)).toFixed(2);
  log(`uploading ${tag} runtime archive directly (${sizeMb} MiB, sha256 ${sha256.slice(0, 12)}…)`);
  const response = await fetch(`${BASE}/api/admin/update-upload`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-HeiNote-Update-Tag": tag,
      "X-HeiNote-Update-Sha256": sha256,
      ...(cookie ? { cookie } : {}),
    },
    body: bytes,
    signal: AbortSignal.timeout(180_000),
  });
  if (response.status === 404 || response.status === 413) return { unsupported: true };
  if (!response.ok) {
    let detail = "";
    try { detail = (await response.json())?.message ?? (await response.text()).slice(0, 200); }
    catch { /* not json */ }
    throw new Error(`POST /api/admin/update-upload → ${response.status}${detail ? `：${detail}` : ""}`);
  }
  return { unsupported: false, state: await response.json() };
};

const waitForPublishedRelease = async (deadline) => {
  let warned = false;
  while (Date.now() < deadline) {
    const check = await call("/api/admin/update-check");
    if (!EXPECTED) return check;
    if (check.newer && version(check.tag) === version(EXPECTED) && check.asset) return check;
    if (!warned) {
      warned = true;
      log(`waiting for GitHub Release ${EXPECTED} to publish (latest currently ${check.tag ?? "none"})…`);
    }
    await sleep(5000);
  }
  fail(`timed out waiting for GitHub Release ${EXPECTED} to publish.`);
};

const readPublicVersion = async () => {
  const response = await fetch(`${BASE}/api/version`, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    const error = new Error(`GET /api/version → ${response.status}`);
    if (response.status >= 502 && response.status <= 504) error.transient = true;
    throw error;
  }
  return response.json();
};

const sshRun = (remoteCmd, opts = {}) => {
  const res = spawnSync("ssh", ["-o", "ConnectTimeout=15", "-o", "BatchMode=yes", SSH_HOST, remoteCmd], {
    encoding: "utf8",
    ...opts,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`ssh ${SSH_HOST} failed (exit ${res.status ?? 1}): ${(res.stderr || res.stdout || "").trim().slice(0, 400)}`);
  }
  return res.stdout ?? "";
};

const deployViaSsh = async () => {
  if (!EXPECTED) fail("HEINOTE_EXPECTED_TAG is required for SSH deploy.");
  if (!existsSync(ARCHIVE_PATH)) fail(`Archive not found: ${ARCHIVE_PATH}`);

  const current = await readPublicVersion();
  log(`server reports v${current.version} (via ${BASE}/api/version)`);
  if (version(current.version) === version(EXPECTED)) {
    log(`already running ${EXPECTED}; nothing to deploy`);
    return;
  }

  const bytes = readFileSync(ARCHIVE_PATH);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const sizeMb = (bytes.length / (1024 * 1024)).toFixed(2);
  const uploadDir = `/app/data/versions/.upload-ssh-${Date.now()}`;
  const remoteArchive = `${uploadDir}/runtime.tar.gz`;

  // Verify target container runs the pure-Go image before streaming & applying.
  const hasGoBinary = sshRun(
    `docker exec ${CONTAINER} sh -c 'if [ -x /app/heinote-server ] || [ -x /app/data/current/heinote-server ]; then echo yes; else echo no; fi'`,
  ).trim();
  if (hasGoBinary !== "yes") {
    fail(
      `Container ${CONTAINER} is still running the legacy Node.js image without /app/heinote-server. `
      + "Upgrade the container image once (docker compose pull && docker compose up -d, or rebuild with docker compose up -d --build); "
      + "DATA_DIR upgrades in place, and subsequent releases use pure-Go hot updates.",
    );
  }

  log(`streaming ${EXPECTED} runtime (${sizeMb} MiB, sha256 ${sha256.slice(0, 12)}…) to ${SSH_HOST}:${CONTAINER}`);
  const uploadRes = spawnSync(
    "ssh",
    [
      "-o", "ConnectTimeout=15",
      "-o", "BatchMode=yes",
      SSH_HOST,
      `docker exec -i ${CONTAINER} sh -c 'mkdir -p "${uploadDir}" && cat > "${remoteArchive}"'`,
    ],
    { input: bytes, maxBuffer: 10 * 1024 * 1024 },
  );
  if (uploadRes.error) throw uploadRes.error;
  if (uploadRes.status !== 0) {
    throw new Error(`SSH upload failed (exit ${uploadRes.status ?? 1}): ${(uploadRes.stderr?.toString() || "").trim().slice(0, 400)}`);
  }

  // Launch the container's built-in pure-Go update runner detached (zero Node required).
  const sq = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;
  sshRun(
    `docker exec -d`
    + ` -e HEINOTE_DATA_DIR=/app/data`
    + ` -e HEINOTE_UPDATE_LOCAL_ARCHIVE=${sq(remoteArchive)}`
    + ` -e HEINOTE_UPDATE_SHA256=${sq(sha256)}`
    + ` -e HEINOTE_UPDATE_TAG=${sq(EXPECTED)}`
    + ` -e HEINOTE_UPDATE_PORT=3000`
    + ` -e HEINOTE_UPDATE_IN_CONTAINER=1`
    + ` ${CONTAINER} sh -c 'BIN=/app/heinote-server; [ -x /app/data/current/heinote-server ] && BIN=/app/data/current/heinote-server; exec "$BIN" --apply-update --pre-backup'`,
  );
  log(`pure-Go update runner started detached on ${SSH_HOST}:${CONTAINER}`);

  const deadline = Date.now() + TIMEOUT;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const live = await readPublicVersion();
      if (version(live.version) === version(EXPECTED)) {
        log(`deployed ${EXPECTED}; server now reports v${live.version}`);
        return;
      }
    } catch {
      // Container restarting or edge 502/503/504 — keep polling.
    }
    try {
      const rawState = sshRun(`docker exec ${CONTAINER} cat /app/data/update-log/state.json 2>/dev/null || true`).trim();
      if (rawState) {
        const next = JSON.parse(rawState);
        const line = `${next.status}${next.step ? `:${next.step}` : ""}${next.version ? ` ${next.version}` : ""}`;
        if (line !== last) {
          last = line;
          log(`state → ${next.status}${next.step ? ` ${STEP_LABEL[next.step] ?? next.step}` : ""}`);
        }
        if (next.status === "failed" && version(next.version ?? "") === version(EXPECTED)) {
          fail(`update failed at ${next.step ?? "unknown"}: ${next.error ?? "no detail"}`);
        }
      }
    } catch {
      // Container restarting — ignore transient docker exec error.
    }
    await sleep(2500);
  }
  fail(`timed out waiting for ${BASE}/api/version to report ${EXPECTED}`);
};

const main = async () => {
  if (useSshMode) {
    await deployViaSsh();
    return;
  }
  await login();
  log(`logged in as ${HANDLE}`);

  const current = await call("/api/admin/about");
  log(`server reports v${current.version}`);
  if (EXPECTED && version(current.version) === version(EXPECTED)) {
    log(`already running ${EXPECTED}; nothing to deploy`);
    return;
  }

  const deadline = Date.now() + TIMEOUT;
  let state = null;

  if (ARCHIVE_PATH && EXPECTED && existsSync(ARCHIVE_PATH)) {
    try {
      const uploaded = await uploadArchive(EXPECTED, ARCHIVE_PATH);
      if (!uploaded.unsupported) {
        state = uploaded.state;
        log(`direct upload accepted (pid ${state?.pid ?? "?"})`);
      } else {
        log("server does not support /api/admin/update-upload yet; falling back to GitHub Release pull");
      }
    } catch (error) {
      const running = await status().catch(() => null);
      if (running?.status === "running" && version(running.version) === version(EXPECTED)) {
        state = running;
        log(`an update to ${running.version} is already running; watching it`);
      } else {
        log(`direct upload failed (${error instanceof Error ? error.message : String(error)}); falling back to GitHub Release pull`);
      }
    }
  }

  if (!state) {
    const check = ARCHIVE_PATH
      ? await waitForPublishedRelease(deadline)
      : await call("/api/admin/update-check");
    if (!check.newer) { log(`already latest (${check.tag}); nothing to deploy`); return; }
    if (EXPECTED && version(check.tag) !== version(EXPECTED))
      fail(`latest release is ${check.tag} but the pipeline expected ${EXPECTED}; refusing to deploy a different version.`);
    if (!check.asset) fail(`release ${check.tag} carries no runtime archive; the release step must attach it.`);
    log(`update available: ${check.tag} — applying`);

    try { state = await call("/api/admin/update-apply", { method: "POST" }); }
    catch (error) {
      // A run already in flight may be this tag from a retried deploy — adopt
      // it instead of failing outright.
      const running = await status().catch(() => null);
      if (running?.status === "running" && (!EXPECTED || version(running.version) === version(EXPECTED))) {
        state = running;
        log(`an update to ${running.version} is already running; watching it`);
      } else throw error;
    }
    log(`update started (pid ${state.pid ?? "?"})`);
  }

  // Poll through the restart window: the server is briefly unreachable while
  // Docker brings it back, so a fetch error means "still going", not failure.
  let last = "";
  while (Date.now() < deadline) {
    try {
      const next = await status();
      const line = `${next.status}${next.step ? `:${next.step}` : ""}${next.version ? ` ${next.version}` : ""}`;
      if (line !== last) { last = line; log(`state → ${next.status}${next.step ? ` ${STEP_LABEL[next.step] ?? next.step}` : ""}`); }
      if (next.status === "failed") fail(`update failed at ${next.step ?? "unknown"}: ${next.error ?? "no detail"} — see DATA_DIR/update-log/ on the host`);
      if (next.status === "applied") {
        // Health passed but the edge may still be flipping over; retry.
        let about = null;
        for (let attempt = 0; attempt < 5 && !about; attempt += 1) {
          try { about = await call("/api/admin/about"); }
          catch (error) { if (!error?.transient) throw error; await sleep(3000); }
        }
        if (!about) continue;
        if (version(about.version) === version(next.version)) {
          log(`deployed ${next.version}; server now reports v${about.version}`);
          return;
        }
        fail(`update applied ${next.version} but the server reports v${about.version}; check DATA_DIR/update-log/`);
      }
    } catch (error) {
      // The server is down mid-restart: a transport error means "still
      // going"; an HTTP answer (login expired, auth lost) is real trouble.
      if (!error?.transient) throw error;
    }
    await sleep(3000);
  }
  fail(`no applied state within ${TIMEOUT / 1000}s; check DATA_DIR/update-log/ on the host`);
};

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
