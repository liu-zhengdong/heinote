#!/usr/bin/env node
/**
 * Prunes older `heinote-cli-<tag>-*` assets from the dedicated `cli-assets`
 * GitHub Release so it stays well below GitHub's 1,000-asset-per-release limit.
 *
 * Usage:
 *   node scripts/prune-cli-release-assets.mjs --repo owner/repo [--release-tag cli-assets] [--keep 40] [--keep-tag v0.1.102] [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CLI_ASSET_RE = /^heinote-cli-(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(?:darwin|linux|windows)-(?:amd64|arm64)(?:\.exe)?(?:\.sha256)?$/;

function normalizeTag(raw) {
  const clean = String(raw ?? "").trim().replace(/^v/i, "");
  return clean ? `v${clean}` : "";
}

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(v ?? "").trim().replace(/^v/i, ""));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
}

function compareVersionsDesc(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return String(b).localeCompare(String(a));
  if (pa.major !== pb.major) return pb.major - pa.major;
  if (pa.minor !== pb.minor) return pb.minor - pa.minor;
  if (pa.patch !== pb.patch) return pb.patch - pa.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return -1;
  if (!pb.pre) return 1;
  return pb.pre.localeCompare(pa.pre);
}

/**
 * Selects CLI release assets whose version tag falls outside the newest
 * `keepVersions` semver tags (plus an optional `keepTag` override).
 * Non-matching asset filenames are ignored and never selected for deletion.
 */
export function selectPrunableCliAssets(assets, options = {}) {
  const keepVersions = options.keepVersions ?? 40;
  if (!Number.isInteger(keepVersions) || keepVersions < 1) {
    throw new Error(`keepVersions must be a positive integer, got: ${keepVersions}`);
  }
  const keepTag = normalizeTag(options.keepTag ?? "");

  const matched = [];
  const tags = new Set();
  for (const asset of assets ?? []) {
    const name = String(asset?.name ?? "");
    const m = CLI_ASSET_RE.exec(name);
    if (!m) continue;
    const tag = m[1];
    tags.add(tag);
    matched.push({ asset, tag, name });
  }

  const sortedTags = Array.from(tags).sort(compareVersionsDesc);
  const keepSet = new Set(sortedTags.slice(0, keepVersions));
  if (keepTag) keepSet.add(keepTag);

  return matched
    .filter((item) => !keepSet.has(item.tag))
    .sort((a, b) => compareVersionsDesc(a.tag, b.tag) || a.name.localeCompare(b.name))
    .map((item) => item.asset);
}

function parseArgs(argv) {
  let repo = (process.env.GH_REPO ?? "").trim();
  let releaseTag = "cli-assets";
  let keepVersions = 40;
  let keepTag = "";
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo" && argv[i + 1]) {
      repo = argv[++i].trim();
    } else if (arg === "--release-tag" && argv[i + 1]) {
      releaseTag = argv[++i].trim();
    } else if (arg === "--keep" && argv[i + 1]) {
      const raw = argv[++i].trim();
      if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid --keep value: ${raw}`);
      }
      keepVersions = Number(raw);
    } else if (arg === "--keep-tag" && argv[i + 1]) {
      keepTag = argv[++i].trim();
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!repo) {
    throw new Error("Missing --repo <owner/repo> (or GH_REPO env var).");
  }
  return { repo, releaseTag, keepVersions, keepTag, dryRun };
}

function runGh(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
}

function main() {
  const { repo, releaseTag, keepVersions, keepTag, dryRun } = parseArgs(process.argv.slice(2));
  const releaseId = runGh([
    "api",
    `repos/${repo}/releases/tags/${encodeURIComponent(releaseTag)}`,
    "--jq",
    ".id",
  ]);
  if (!releaseId) {
    throw new Error(`Release ${releaseTag} not found in ${repo}.`);
  }

  const assetsRaw = runGh([
    "api",
    "--paginate",
    `repos/${repo}/releases/${releaseId}/assets?per_page=100`,
    "--jq",
    ".[] | {id, name}",
  ]);

  const assets = assetsRaw
    ? assetsRaw
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

  const prunable = selectPrunableCliAssets(assets, { keepVersions, keepTag });
  if (dryRun) {
    console.log(`[dry-run] ${releaseTag} has ${assets.length} total assets; ${prunable.length} would be pruned (keep=${keepVersions}).`);
    return;
  }

  for (const asset of prunable) {
    runGh(["api", "-X", "DELETE", `repos/${repo}/releases/assets/${asset.id}`]);
  }
  console.log(`Pruned ${prunable.length} old CLI asset(s) from ${releaseTag} (kept newest ${keepVersions} versions, ${assets.length - prunable.length} remaining).`);
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main();
}
