#!/usr/bin/env node
/**
 * Local launcher for the pure-Go HeiNote backend.
 *
 * Modes:
 *   node --env-file-if-exists=.env scripts/dev.mjs          # Build/start Go backend + Vite HMR dev proxy
 *   node --env-file-if-exists=.env scripts/dev.mjs --start  # Build/start standalone Go backend (production/dist)
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeAndroidShellFingerprint } from "./android-shell-fingerprint.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BACKEND_DIR = join(ROOT, "backend");
const BIN_PATH = join(ROOT, ".cache", process.platform === "win32" ? "heinote-server.exe" : "heinote-server");

function readPkgMeta() {
  try {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const rawRepo = pkg.repository;
    const repo = typeof rawRepo === "string" ? rawRepo : (rawRepo?.url ?? "");
    const rawAuthor = pkg.author;
    const contact =
      typeof rawAuthor === "string"
        ? (/<([^>\s]+@[^>\s]+)>/.exec(rawAuthor)?.[1] ?? "")
        : (rawAuthor?.email ?? "");
    return { version: pkg.version ?? "dev", repo, contact };
  } catch {
    return { version: "dev", repo: "", contact: "" };
  }
}

function buildBackendBinary() {
  const explicit = process.env.HEINOTE_GO_BIN?.trim();
  if (explicit && existsSync(resolve(explicit))) return resolve(explicit);
  mkdirSync(dirname(BIN_PATH), { recursive: true });
  const tmpOut = `${BIN_PATH}.tmp-${process.pid}`;
  try {
    execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", tmpOut, "./cmd/heinote-server"], {
      cwd: BACKEND_DIR,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0" },
    });
    renameSync(tmpOut, BIN_PATH);
    return BIN_PATH;
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
}

async function runProd(binPath, meta) {
  const child = spawn(binPath, [], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      APP_VERSION: process.env.APP_VERSION || meta.version,
      APP_REPOSITORY: process.env.APP_REPOSITORY || meta.repo,
      APP_CONTACT: process.env.APP_CONTACT || meta.contact,
      HEINOTE_ANDROID_SHELL_FINGERPRINT: process.env.HEINOTE_ANDROID_SHELL_FINGERPRINT || computeAndroidShellFingerprint(ROOT),
    },
  });
  const forward = (sig) => {
    if (child.exitCode === null) child.kill(sig);
  };
  process.on("SIGINT", () => forward("SIGINT"));
  process.on("SIGTERM", () => forward("SIGTERM"));
  const code = await new Promise((resolveExit) => child.once("exit", (c) => resolveExit(c ?? 0)));
  process.exit(code);
}

async function runDev(binPath, meta) {
  const host = process.env.HOST || "0.0.0.0";
  const port = process.env.PORT || "3000";

  const goChild = spawn(binPath, [], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "inherit"],
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: "0",
      BUILD_ID: "dev",
      HEINOTE_SERVE_STATIC: "false",
      APP_VERSION: process.env.APP_VERSION || meta.version,
      APP_REPOSITORY: process.env.APP_REPOSITORY || meta.repo,
      APP_CONTACT: process.env.APP_CONTACT || meta.contact,
      HEINOTE_ANDROID_SHELL_FINGERPRINT: process.env.HEINOTE_ANDROID_SHELL_FINGERPRINT || computeAndroidShellFingerprint(ROOT),
      HEINOTE_EXIT_ON_STDIN_EOF: "1",
    },
  });

  const backendUrl = await new Promise((resolveUrl, rejectUrl) => {
    let stdout = "";
    const timer = setTimeout(() => {
      goChild.kill("SIGKILL");
      rejectUrl(new Error("Go backend failed to start within 15s"));
    }, 15_000);
    goChild.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Go backend exited early (${code})`));
    });
    goChild.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      stdout += text;
      const m = /^HeiNote:\s+(https?:\/\/\S+)/m.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
  });

  console.log(`[dev] Go backend listening on ${backendUrl}`);

  const viteBin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "vite.cmd" : "vite");
  const viteChild = spawn(viteBin, ["--host", host, "--port", port, "--strictPort"], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...process.env,
      HEINOTE_DEV_BACKEND: backendUrl,
    },
  });

  let shuttingDown = false;
  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (viteChild.exitCode === null) viteChild.kill("SIGTERM");
    if (goChild.exitCode === null) goChild.kill("SIGTERM");
    setTimeout(() => process.exit(exitCode), 500).unref();
  };

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  goChild.once("exit", (code) => shutdown(code ?? 1));
  viteChild.once("exit", (code) => shutdown(code ?? 0));
}

const isProd = process.argv.includes("--start");
const meta = readPkgMeta();
const binPath = buildBackendBinary();
if (isProd) {
  await runProd(binPath, meta);
} else {
  await runDev(binPath, meta);
}
