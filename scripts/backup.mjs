#!/usr/bin/env node
/**
 * Creates a consistent snapshot backup of DATA_DIR (SQLite VACUUM INTO + attachments)
 * by invoking the Go server's built-in `--backup` command.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const callerCwd = process.cwd();
const dataDir = process.env.DATA_DIR
  ? resolve(callerCwd, process.env.DATA_DIR)
  : resolve(ROOT, "data");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const target = process.argv[2]
  ? resolve(callerCwd, process.argv[2])
  : resolve(ROOT, "backups", `notes-${stamp}`);

const prebuilt = [
  process.env.HEINOTE_GO_BIN,
  join(ROOT, "heinote-server"),
  join(ROOT, "backend", "bin", "heinote-server"),
  join(ROOT, ".cache", "heinote-server"),
].find((p) => p && existsSync(p));

const env = { ...process.env, DATA_DIR: dataDir };
const res = prebuilt
  ? spawnSync(prebuilt, ["--backup", target], { cwd: ROOT, env, stdio: "inherit" })
  : spawnSync("go", ["run", "./cmd/heinote-server", "--backup", target], { cwd: join(ROOT, "backend"), env, stdio: "inherit" });

if (res.error) throw res.error;
process.exit(res.status ?? 1);
