import type { Express } from "express";
import { CHANGELOG_RELEASES, type ChangelogCategory, type ChangelogItem, type ChangelogRelease } from "./changelog-content.ts";

export type { ChangelogCategory, ChangelogItem, ChangelogRelease };

export interface ChangelogResponse {
  currentVersion: string;
  fromVersion: string | null;
  toVersion: string;
  totalReleases: number;
  displayedReleases: number;
  rangeStart: string | null;
  rangeEnd: string | null;
  releases: ChangelogRelease[];
}

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;

export function normalizeVersion(raw: string | undefined | null): string {
  return String(raw ?? "").trim().replace(/^v/i, "");
}

function parseSemver(raw: string): { major: number; minor: number; patch: number; pre: string } | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(normalizeVersion(raw));
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? "" };
}

/** Returns > 0 when a > b, < 0 when a < b, 0 when equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return normalizeVersion(a).localeCompare(normalizeVersion(b));
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

export function selectChangelogReleases(options: {
  releases?: readonly ChangelogRelease[];
  currentVersion: string;
  from?: string;
  to?: string;
  limit?: number;
}): ChangelogResponse {
  const all = options.releases ?? CHANGELOG_RELEASES;
  const currentVersion = normalizeVersion(options.currentVersion);
  const fromVersion = normalizeVersion(options.from) || null;
  const toVersion = normalizeVersion(options.to) || currentVersion;
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(Math.floor(rawLimit), MAX_LIMIT)
    : DEFAULT_LIMIT;

  const hasValidFrom = Boolean(fromVersion && parseSemver(fromVersion));
  const hasValidTo = Boolean(toVersion && parseSemver(toVersion));

  const matched = all.filter((release) => {
    if (hasValidTo && compareSemver(release.version, toVersion) > 0) return false;
    if (hasValidFrom && compareSemver(release.version, fromVersion!) <= 0) return false;
    return true;
  });

  const sliced = matched.slice(0, limit);
  const rangeEnd = sliced[0]?.version ?? null;
  const rangeStart = sliced[sliced.length - 1]?.version ?? null;

  return {
    currentVersion,
    fromVersion,
    toVersion,
    totalReleases: matched.length,
    displayedReleases: sliced.length,
    rangeStart,
    rangeEnd,
    releases: sliced,
  };
}

export function mergeChangelogReleases(
  primary: readonly ChangelogRelease[],
  extra: readonly ChangelogRelease[] | null | undefined,
): ChangelogRelease[] {
  if (!extra || extra.length === 0) return [...primary];
  const byVersion = new Map<string, ChangelogRelease>();
  for (const item of primary) {
    byVersion.set(normalizeVersion(item.version), item);
  }
  for (const item of extra) {
    byVersion.set(normalizeVersion(item.version), item);
  }
  return [...byVersion.values()].sort((a, b) => compareSemver(b.version, a.version));
}

export function attachChangelogRoute(app: Express, options: {
  getCurrentVersion: () => string;
  releases?: readonly ChangelogRelease[];
  getExtraReleases?: () => Promise<readonly ChangelogRelease[] | null>;
}): void {
  app.get("/api/changelog", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      const from = typeof req.query.from === "string" ? req.query.from : undefined;
      const to = typeof req.query.to === "string" ? req.query.to : undefined;
      const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : undefined;
      const extra = options.getExtraReleases ? await options.getExtraReleases() : null;
      const base = options.releases ?? CHANGELOG_RELEASES;
      const releases = extra && extra.length > 0 ? mergeChangelogReleases(base, extra) : base;
      res.json(selectChangelogReleases({
        releases,
        currentVersion: options.getCurrentVersion(),
        from,
        to,
        limit,
      }));
    } catch (error) {
      next(error);
    }
  });
}
