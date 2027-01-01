#!/usr/bin/env node
/**
 * Computes a deterministic 16-hex SHA-256 fingerprint of the Android native shell
 * sources under `android/`. Used as the single source of truth across:
 *   - `scripts/build-android.mjs` -> Android BuildConfig.SHELL_FINGERPRINT
 *   - `vite.config.ts`            -> <meta name="heinote-android-shell" ...>
 *   - `scripts/package-runtime.mjs` / `scripts/build-desktop.mjs` / `scripts/dev.mjs`
 *
 * Excludes Gradle build outputs, IDE caches, docs, and test-only files so pure
 * web/backend releases or unit-test tweaks do not prompt phone APK reinstalls.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const IGNORED_DIRS = new Set([
  ".gradle",
  ".idea",
  ".kotlin",
  "build",
  "debug",
  "release",
  "test",
  "androidTest",
]);

const IGNORED_FILES = new Set([
  ".DS_Store",
  "README.md",
  "local.properties",
]);

function collectFiles(baseDir, currentDir, out) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      collectFiles(baseDir, join(currentDir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (IGNORED_FILES.has(entry.name) || entry.name.endsWith(".iml")) continue;
    const fullPath = join(currentDir, entry.name);
    const rel = relative(baseDir, fullPath).replaceAll("\\", "/");
    out.push({ rel, fullPath });
  }
}

export function computeAndroidShellFingerprint(rootDir = DEFAULT_ROOT) {
  const androidDir = join(rootDir, "android");
  if (!existsSync(androidDir)) return "";
  const files = [];
  collectFiles(androidDir, androidDir, files);
  if (files.length === 0) return "";
  const hash = createHash("sha256");
  for (const { rel, fullPath } of files) {
    const content = readFileSync(fullPath);
    hash.update(rel);
    hash.update("\0");
    hash.update(String(content.length));
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.stdout.write(computeAndroidShellFingerprint(DEFAULT_ROOT));
}
