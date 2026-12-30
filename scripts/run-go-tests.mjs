#!/usr/bin/env node
/**
 * Runs `go vet ./...` and `go test ./...` across all Go modules (backend, cli, desktop).
 */
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MODULES = ["backend", "cli", "desktop"];

for (const mod of MODULES) {
  const cwd = join(ROOT, mod);
  for (const args of [["vet", "./..."], ["test", "-count=1", "./..."]]) {
    console.log(`[test:go] (${mod}) go ${args.join(" ")}`);
    const res = spawnSync("go", args, { cwd, stdio: "inherit" });
    if (res.error) throw res.error;
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
}
