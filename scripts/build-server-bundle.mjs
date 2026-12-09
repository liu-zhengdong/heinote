#!/usr/bin/env node
/**
 * Bundles the HeiNote Node 24 server into a self-contained app directory that
 * runs directly with plain `node server/index.mjs` (no `tsx`, no `node_modules`,
 * and no native `sharp` binary required).
 *
 * Usage:
 *   node scripts/build-server-bundle.mjs [--out <dir>] [--skip-client-build]
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  let outDir = join(ROOT, "release", "desktop-app-bundle");
  let skipClientBuild = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out" && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (arg === "--skip-client-build") {
      skipClientBuild = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { outDir, skipClientBuild };
}

export async function buildServerBundle({ outDir, skipClientBuild = false }) {
  if (!skipClientBuild || !existsSync(join(ROOT, "dist", "index.html"))) {
    const build = spawnSync("npm", ["run", "build"], {
      cwd: ROOT,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (build.status !== 0) {
      throw new Error(`npm run build failed with exit code ${build.status ?? 1}`);
    }
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "server"), { recursive: true });
  mkdirSync(join(outDir, "scripts"), { recursive: true });

  const cjsRequireShim = [
    'import { createRequire as __heinoteCreateRequire } from "node:module";',
    "const require = __heinoteCreateRequire(import.meta.url);",
  ].join("\n");

  const entries = [
    { input: join(ROOT, "server", "index.ts"), output: join(outDir, "server", "index.mjs") },
    { input: join(ROOT, "server", "import-worker.ts"), output: join(outDir, "server", "import-worker.mjs") },
  ];

  for (const entry of entries) {
    const bundle = await rolldown({
      input: entry.input,
      platform: "node",
      external: [
        /^node:/,
        "sharp",
        "vite",
        "tsx",
        // Optional native/dev helpers referenced by ws/express/etc.
        "bufferutil",
        "utf-8-validate",
        "fsevents",
      ],
    });
    try {
      await bundle.write({
        file: entry.output,
        format: "esm",
        banner: cjsRequireShim,
        codeSplitting: false,
      });
    } finally {
      await bundle.close();
    }
  }

  cpSync(join(ROOT, "dist"), join(outDir, "dist"), { recursive: true });
  if (existsSync(join(ROOT, "public"))) {
    cpSync(join(ROOT, "public"), join(outDir, "public"), { recursive: true });
  }
  if (existsSync(join(ROOT, "scripts", "update-runner.mjs"))) {
    cpSync(join(ROOT, "scripts", "update-runner.mjs"), join(outDir, "scripts", "update-runner.mjs"));
  }

  const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const minimalPkg = {
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    type: "module",
    repository: rootPkg.repository,
  };
  writeFileSync(join(outDir, "package.json"), `${JSON.stringify(minimalPkg, null, 2)}\n`, "utf8");
  return outDir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const out = await buildServerBundle(args);
  console.log(`Server bundle ready: ${out}`);
}
