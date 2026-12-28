/**
 * Deterministic read-only evolution probe for HeiNote (zero external dependencies).
 * Shared by `collect.mjs` (3rd Observatory cabin: 进化闭环) and `check.mjs --rsi-probe`.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classifyFile, countLines, execGit, isNonTestSource, median, tryExecGit } from "./analyzer.mjs";
import { DEFAULT_LIMITS, buildHotspotReport, evaluateRatchet, scanWorkspace } from "./check.mjs";
import { hasCoreServerMeasurement, hasCoreWebMeasurement, loadNormalizedBenchHistory } from "./collect.mjs";
import { churnLogArgs, parseChurnLog, recentBusinessChurn, summarizeConservedWindow } from "./churn.mjs";
import { collectServerRoutes } from "./review_warn.mjs";

const RECENT_FIX_LIMIT = 3, RECENT_REWORK_LIMIT = 2, SMALL_FILE_LOC = 200, STALE_DAYS = 8, STALE_COMMITS = 12, SAME_FLOAT_EPS = 0.5;
export const CONSERVED_MASS20_WARN = 6000;
export const CONSERVED_CHURN_RATE_WARN = 15;
export const CONSERVED_CHURN_MIN_ADD = 300;
export const CONSERVED_ROUTES20_WARN = 8;
export const CI_SERVER_MEDIAN_WARN_SEC = 180;
export const CI_TOTAL_MEDIAN_WARN_SEC = 300;
export const CI_DURATION_MIN_SAMPLES = 3;
const CI_DURATION_WINDOW = 5;

const LAYER = {
  "ratchet-violation": 0, "bench-mem-regression": 1, "ci-duration-regression": 1,
  "monitor-stale": 2, "collection-integrity": 2, "rework-hotspot": 3, "conserved-spike": 3,
  "compat-sunset-soon": 4, "ratchet-tighten": 4,
};
const LAYER_PRIORITY = { "bench-mem-regression": 0, "ci-duration-regression": 1 };
const medianOf = (nums) => (nums.length % 2 ? median(nums) : Math.round(median(nums)));
const git = (root, ...args) => execGit(root, args, { maxBuffer: 32 * 1024 * 1024 });
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const readJsonStrict = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const fingerprintOf = (kind, key) => createHash("sha256").update(`${kind}:${key}`).digest("hex").slice(0, 20);
const baseline = "scripts/health/ratchet.json";

export function collectRecentFixChurn(root, { logOverride, commits } = {}) {
  const summary = recentBusinessChurn(commits ?? (logOverride ?? git(root, ...churnLogArgs)), classifyFile);
  for (const file of summary.keys()) if (!fs.existsSync(path.join(root, file))) summary.delete(file);
  return summary;
}

function churnEntry(churn, file) {
  const v = churn?.get?.(file);
  if (v == null) return { fixCount: 0, reworkCount: 0 };
  if (typeof v === "number") return { fixCount: v, reworkCount: 0 };
  return { fixCount: Number(v.fixCount) || 0, reworkCount: Number(v.reworkCount) || 0, lastFixSha: v.lastFixSha };
}

export function collectConservedWindow(root, parsedCommits) {
  const base = summarizeConservedWindow(parsedCommits, isNonTestSource);
  const oldRev = tryExecGit(root, ["rev-parse", "--verify", "--quiet", "HEAD~20^{commit}"])?.trim();
  const oldSet = oldRev ? new Set(collectServerRoutes(root, { commit: oldRev })) : null;
  const routesDelta20 = oldSet ? collectServerRoutes(root).filter((r) => !oldSet.has(r)).length : 0;
  return { ...base, routesDelta20 };
}

export const isMeasuredBenchRecord = (rec, domain) =>
  domain === "Server" ? hasCoreServerMeasurement(rec.server) : hasCoreWebMeasurement(rec.web);

function monitorStatus({ now = Date.now(), benchMeta, ciMeta, missingL1 = [] }) {
  const reasons = [], evidence = [], notes = [];
  const stale = (id, msg) => { reasons.push(id); evidence.push(msg); };
  const age = (src, at) => {
    const days = (now - at) / 86400000;
    if (!Number.isFinite(at) || at <= 0) stale(`${src}:time`, `${src} 样本时间戳无效`);
    else if (days > STALE_DAYS) stale(`${src}:age`, `${src} 样本过旧（距今 ${days.toFixed(1)} 天）`);
  };
  for (const name of missingL1 || []) stale(`l1:missing:${name}`, `缺少 L1 数据源 --${name}，对应探针已失活`);
  const errors = { missing: "基准历史文件缺失", unparsable: "基准历史文件无法解析", "not-array": "基准历史记录结构无效", empty: "基准历史为空，缺少可用样本" };
  if (benchMeta && benchMeta.status !== "ok") stale(`bench:${benchMeta.status}`, errors[benchMeta.status]);
  for (const { domain, record, lag } of benchMeta?.samples || []) {
    if (!record) {
      if (domain === "Server") stale(`${domain}:missing`, `${domain} 缺少有效基准测量`);
      else notes.push(`${domain} 基准暂未采集`);
      continue;
    }
    age(domain, record.ts * 1000);
    const note = `${domain} 基准落后当前 HEAD ${lag} 个提交`;
    if (lag === null) stale(`${domain}:hash`, `${domain} 基准提交无法定位`);
    else if (lag > STALE_COMMITS) stale(`${domain}:lag`, note);
    else if (lag > 0) notes.push(note);
  }
  if (ciMeta?.empty) stale("ci:empty", "CI 缓存为空，无可用样本");
  else if (ciMeta) age("CI", ciMeta.latestAt);
  return { reasons, evidence, notes };
}

export function normalizeProbeState(state) {
  const reported = new Map();
  for (const [fp, v] of isObject(state?.reported) ? Object.entries(state.reported) : []) {
    if (typeof v === "number") reported.set(fp, { at: v });
    else if (isObject(v)) reported.set(fp, { at: Number(v.at) || 0, kind: v.kind || "", key: v.key || "", facts: isObject(v.facts) ? v.facts : undefined });
  }
  return reported;
}

const DETERIORATED_BY_KIND = {
  "bench-mem-regression": (prev, cur) => Object.entries(cur.deltas || {}).some(([key, delta]) => {
    const prior = prev.deltas?.[key];
    return prior === undefined || delta > prior + SAME_FLOAT_EPS;
  }),
  "ci-duration-regression": (prev, cur) =>
    (Number(cur.medianServerSec) || 0) >= (Number(prev.medianServerSec) || 0) + 15 ||
    (Number(cur.medianTotalSec) || 0) >= (Number(prev.medianTotalSec) || 0) + 20,
  "rework-hotspot": (prev, cur) =>
    (Number(cur.reworkCount) || 0) > (Number(prev.reworkCount) || 0) ||
    (Number(cur.fixCount) || 0) >= (Number(prev.fixCount) || 0) + 2 ||
    (cur.left !== null && prev.left !== null && cur.left < prev.left),
  "ratchet-violation": (prev, cur) => (cur.count || 0) > (prev.count || 0),
  "conserved-spike": (prev, cur) =>
    (Number(cur.mass20) || 0) >= (Number(prev.mass20) || 0) + 1000 ||
    (Number(cur.churnRate) || 0) >= (Number(prev.churnRate) || 0) + 5,
};

const STRENGTH_BY_KIND = {
  "rework-hotspot": (f) => [f.reworkCount || 0, f.fixCount || 0, (f.merged || []).length],
  "conserved-spike": (f) => [(f.triggers || []).length, Math.max(0, (f.mass20 || 0) - CONSERVED_MASS20_WARN) + (f.routesDelta20 || 0) * 200],
  "ratchet-violation": (f) => [f.count || 0, 0],
  "bench-mem-regression": (f) => [f.deltaPct || 0, 0],
  "ci-duration-regression": (f) => [Math.max(0, (f.medianServerSec || 0) - CI_SERVER_MEDIAN_WARN_SEC) + Math.max(0, (f.medianTotalSec || 0) - CI_TOTAL_MEDIAN_WARN_SEC), f.medianTotalSec || 0],
  "collection-integrity": (f) => [f.badCount || 0, 0],
  "monitor-stale": (f) => [(f.reasons || []).length, 0],
  "ratchet-tighten": (f) => [(f.improvements || []).length, 0],
};

export function collectProbeCandidates({
  cache = {}, benchHistory = [], files, ratchet, result, churn,
  hotspots = new Set(), maxHeadroom = 15, now = Date.now(),
  benchMeta = null, ciMeta = null, missingL1 = [], conserved = null,
}) {
  const candidates = [], violations = new Map();
  const add = (kind, file, reason, evidence, nextStep, key = file, facts = {}, verify = null) => {
    const c = { kind, key, layer: LAYER[kind] ?? 9, fingerprint: fingerprintOf(kind, key), path: file, reason, evidence, verify: verify || ["npm run health:check"], nextStep, facts };
    candidates.push(c);
    return c;
  };

  for (const v of result.violations || []) {
    const target = v.target || baseline, file = v.file || target;
    if (!violations.has(file)) violations.set(file, add("ratchet-violation", target, v.rule, [], "修复门禁违规并复测", file, { rules: [], targets: [file], count: 0 }));
    const hit = violations.get(file);
    hit.evidence.push(v.message);
    hit.facts.rules.push(v.rule);
    hit.facts.count++;
  }
  for (const w of result.warnings || []) {
    if (w.rule === "compat-sunset-soon") {
      add(w.rule, w.target, "兼容代码即将退役", [w.message], "核对兼容期限和调用方", w.target, { daysLeft: w.actual });
    }
  }

  const memRegressions = Array.isArray(benchHistory?.at?.(-1)?.memRegressions) ? benchHistory.at(-1).memRegressions : [];
  if (memRegressions.length > 0) {
    const worst = memRegressions[0];
    add("bench-mem-regression", "scripts/bench/server_bench.ts",
      `核心基准 ${worst.key} 内存分配回归 +${worst.deltaPct.toFixed(1)}%（单项最差）`,
      memRegressions.map((r) => `${r.key}: ${r.baseBytes} -> ${r.curBytes} B/op (${r.ratio.toFixed(2)}x, +${r.deltaPct.toFixed(1)}%)`),
      "定位堆分配增涨提交并运行 npm run bench 复核", `bench-mem:${worst.key}`,
      { deltas: Object.fromEntries(memRegressions.map((r) => [r.key, r.deltaPct])), worst: worst.key, deltaPct: worst.deltaPct }, ["npm run bench"]);
  }

  const monitor = monitorStatus({ now, benchMeta, ciMeta, missingL1 });
  if (monitor.reasons.length > 0) {
    add("monitor-stale", "scripts/health/collect.mjs", "巡检数据缺失或过旧，本次结果不能当作健康结论",
      monitor.evidence, "检查 CI/基准采样链路并重跑采集", "monitor", { reasons: monitor.reasons });
  }

  const recentRuns = Object.values(cache || {}).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 20);
  const successRuns = recentRuns.filter((r) => !r.conclusion || r.conclusion === "success");
  const badRuns = successRuns.filter((r) => !((r.serverSec > 0) && (r.webSec > 0)));
  if (badRuns.length) {
    add("collection-integrity", "scripts/health/collect.mjs", "近期 CI 测试耗时缺测或为零",
      badRuns.map((r) => `Run ${r.runId} Server=${r.serverSec} Web=${r.webSec} Go=${r.goSec}`), "核对 Actions 步骤与采集规则", "collection",
      { badCount: badRuns.length, latestAt: Math.max(...badRuns.map((r) => Date.parse(r.at) || 0), 0) }, [`gh run view ${badRuns[0].runId}`]);
  }

  const measuredRuns = successRuns.filter((r) => r.serverSec > 0 && r.webSec > 0).slice(0, CI_DURATION_WINDOW);
  if (measuredRuns.length >= CI_DURATION_MIN_SAMPLES) {
    const medianServerSec = medianOf(measuredRuns.map((r) => r.serverSec));
    const medianWebSec = medianOf(measuredRuns.map((r) => r.webSec));
    const medianTotalSec = medianOf(measuredRuns.map((r) => (r.totalSec ?? (r.serverSec + r.webSec + (r.goSec || 0)))));
    if (medianServerSec > CI_SERVER_MEDIAN_WARN_SEC || medianTotalSec > CI_TOTAL_MEDIAN_WARN_SEC) {
      add("ci-duration-regression", ".github/workflows/ci.yml",
        `近 ${measuredRuns.length} 次 CI 测试中位耗时偏高（Server ${medianServerSec}s / 累计 ${medianTotalSec}s）`,
        [
          `近 ${measuredRuns.length} 次中位数：Server ${medianServerSec}s · Web ${medianWebSec}s · 累计 ${medianTotalSec}s`,
          ...measuredRuns.map((r) => `Run ${r.runId}: Srv=${r.serverSec}s Web=${r.webSec}s Go=${r.goSec ?? 0}s`),
        ],
        "排查慢测试热点、重复启动或低效夹具并优化", "ci-duration",
        { medianServerSec, medianWebSec, medianTotalSec, sampleCount: measuredRuns.length },
        [`gh run view ${measuredRuns[0].runId}`, "npm run health:check"]);
    }
  }

  const hotspotFiles = new Set(hotspots || []), groups = new Map();
  for (const [file, info] of files) {
    const loc = info?.loc ?? 0;
    const limit = Object.hasOwn(ratchet.files || {}, file)
      ? ratchet.files[file] + (ratchet.limits?.fileBuffer ?? DEFAULT_LIMITS.fileBuffer)
      : (ratchet.limits?.newFileMaxLoc ?? DEFAULT_LIMITS.newFileMaxLoc);
    const left = limit - loc;
    const { fixCount, reworkCount, lastFixSha } = churnEntry(churn, file);
    const tight = !file.endsWith(".css") && left >= 0 && left <= maxHeadroom;
    const isHotspot = hotspotFiles.has(file);
    if (!((fixCount >= RECENT_FIX_LIMIT || reworkCount >= RECENT_REWORK_LIMIT) && (loc >= SMALL_FILE_LOC || isHotspot || tight)) && !violations.has(file)) continue;
    const signals = [tight && "headroom-tight", isHotspot && "complexity"].filter(Boolean);
    const evidence = [
      `${file} 近 100 提交修复 ${fixCount} 次 · 返修 ${reworkCount} 次 · 余量 ${left} 行`,
      ...(tight ? [`接近上限（余量 ${left} 行）`] : []),
      ...(isHotspot ? ["复杂度 Top 热点文件"] : []),
    ];
    if (violations.has(file)) { violations.get(file).evidence.push(...evidence); continue; }
    const reason = signals.length > 1 ? "同一文件高频返修且余量紧张/复杂度偏高" : fixCount < RECENT_FIX_LIMIT ? "同一文件短期反复重写返工" : "同一文件多次修复";
    const group = groups.get(lastFixSha);
    if (group) {
      if (group.key !== lastFixSha) {
        group.key = lastFixSha;
        group.fingerprint = fingerprintOf(group.kind, lastFixSha);
        group.reason = "同一修复提交涉及多个返修热点";
        group.evidence = [group.evidence.join(" · ")];
      }
      group.evidence.push(evidence.join(" · "));
      group.facts.fixCount = Math.max(group.facts.fixCount, fixCount);
      group.facts.reworkCount = Math.max(group.facts.reworkCount, reworkCount);
      group.facts.left = Math.min(group.facts.left, left);
      continue;
    }
    const verify = lastFixSha ? ["git show --stat " + lastFixSha] : ["git log -100 --stat -- " + JSON.stringify(file)];
    const hit = add("rework-hotspot", file, reason, evidence, "复查修复与重写记录、回归用例与职责拆分",
      file, { fixCount, reworkCount, left, merged: signals }, verify);
    if (lastFixSha) groups.set(lastFixSha, hit);
  }

  if (conserved) {
    const checks = [
      [(conserved.mass20 || 0) >= CONSERVED_MASS20_WARN, "mass20", `近 20 提交非测试源码净增 +${conserved.mass20} 行（阈值 ≥${CONSERVED_MASS20_WARN}）`],
      [(conserved.churnRate || 0) >= CONSERVED_CHURN_RATE_WARN && (conserved.winBizAdd || 0) >= CONSERVED_CHURN_MIN_ADD, "churnRate", `近 20 提交短期覆写率 ${conserved.churnRate}%（新增 ${conserved.winBizAdd} 行内重删 ${conserved.winShortDel} 行，阈值 ≥${CONSERVED_CHURN_RATE_WARN}%）`],
      [(conserved.routesDelta20 || 0) >= CONSERVED_ROUTES20_WARN, "routes20", `近 20 提交新增 HTTP 路由 +${conserved.routesDelta20} 条（阈值 ≥${CONSERVED_ROUTES20_WARN}）`],
    ].filter(([hit]) => hit);
    if (checks.length) {
      const triggers = checks.map(([, id]) => id);
      add("conserved-spike", "scripts/health/collect.mjs", `近 20 提交守恒量陡增（${triggers.join(" / ")}），疑似横向增量膨胀或高频返工`,
        checks.map(([, , msg]) => msg), "复盘近期 20 笔提交的净增来源、重复抽象与返工热点并优先做减法", "conserved-window",
        { mass20: conserved.mass20 || 0, churnRate: conserved.churnRate || 0, routesDelta20: conserved.routesDelta20 || 0, triggers });
    }
  }

  if (result.improvements?.length) {
    add("ratchet-tighten", baseline, "发现可收紧的水位", result.improvements,
      "复核后运行 npm run health:ratchet", result.improvements.join("\n"), { improvements: result.improvements });
  }
  return { candidates, monitor };
}

export function compareProbeCandidates(a, b) {
  if (a.layer !== b.layer) return a.layer - b.layer;
  const p = (LAYER_PRIORITY[a.kind] ?? 9) - (LAYER_PRIORITY[b.kind] ?? 9);
  if (p) return p;
  if (a.worse !== b.worse) return Number(b.worse) - Number(a.worse);
  if (a.last !== b.last) return a.last - b.last;
  const sa = STRENGTH_BY_KIND[a.kind]?.(a.facts) || [0, 0], sb = STRENGTH_BY_KIND[b.kind]?.(b.facts) || [0, 0];
  for (let i = 0; i < sa.length; i++) if ((sb[i] || 0) - (sa[i] || 0)) return (sb[i] || 0) - (sa[i] || 0);
  return String(a.path).localeCompare(String(b.path)) || String(a.key).localeCompare(String(b.key));
}

export function evaluateRsiProbe(input) {
  const { state = {}, cooldown = 0, head, now = Date.now() } = input;
  const { candidates, monitor } = collectProbeCandidates({ ...input, now });
  const reported = normalizeProbeState(state), nowMs = Number.isFinite(now) ? now : Date.now();
  const eligible = candidates.filter((c) => {
    const prev = reported.get(c.fingerprint);
    c.worse = Boolean(prev?.facts && DETERIORATED_BY_KIND[c.kind]?.(prev.facts, c.facts || {}));
    c.last = prev?.at ?? -Infinity;
    return !prev || cooldown <= 0 || nowMs - prev.at >= cooldown || c.worse;
  });
  eligible.sort(compareProbeCandidates);
  const selected = eligible[0];
  if (!selected) return null;
  const nextState = {
    ...(isObject(state) ? state : {}), schemaVersion: 2,
    reported: { ...state.reported, [selected.fingerprint]: { at: nowMs, kind: selected.kind, key: selected.key, facts: selected.facts } },
  };
  return {
    report: {
      schemaVersion: 2, head, runnerUpCount: eligible.length - 1,
      candidate: {
        kind: selected.kind, fingerprint: selected.fingerprint, path: selected.path,
        reason: selected.reason, evidence: [...selected.evidence, ...monitor.notes], verify: selected.verify,
        nextStep: selected.nextStep,
      },
    },
    nextState,
  };
}

export function benchLagFromGit(root, benchHistory) {
  const hash = benchHistory?.at?.(-1)?.fullHash || benchHistory?.at?.(-1)?.hash;
  if (!hash) return null;
  try {
    const n = Number(git(root, "rev-list", "--first-parent", "--count", `${hash}..HEAD`).trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch { return null; }
}

export function collectCiMeta(cache) {
  const values = cache && typeof cache === "object" ? Object.values(cache) : [];
  return values.length === 0 ? { empty: true } : { empty: false, latestAt: Math.max(...values.map((r) => Date.parse(r?.at) || 0), 0) };
}

export function collectBenchHistoryMeta(benchPath, root) {
  if (!benchPath) return null;
  const meta = { history: [] };
  if (!fs.existsSync(benchPath)) return { ...meta, status: "missing" };
  let raw;
  try { raw = readJsonStrict(benchPath); } catch { return { ...meta, status: "unparsable" }; }
  if (!isObject(raw) || !Array.isArray(raw.records) || !raw.records.every(isObject)) return { ...meta, status: "not-array" };
  const history = loadNormalizedBenchHistory(benchPath);
  if (!history.length) return { ...meta, status: "empty" };
  const samples = ["Server", "Web"].map((domain) => {
    const record = history.findLast((r) => isMeasuredBenchRecord(r, domain));
    return { domain, record, lag: record ? benchLagFromGit(root, [record]) : null };
  });
  return { status: "ok", samples, history };
}

export function runProbe(root, defaultRatchet, args) {
  const s = { type: "string" };
  const { values: opts } = parseArgs({
    args,
    options: { "rsi-probe": { type: "boolean" }, "ratchet-file": s, "ci-cache": s, "bench-history": s, state: s, "cooldown-days": s, "max-headroom": s },
  });
  const cooldown = (Number(opts["cooldown-days"] ?? 14) || 0) * 86400000;
  const maxHeadroom = Number(opts["max-headroom"] ?? 15) || 15;
  const ratchet = readJsonStrict(opts["ratchet-file"] ?? defaultRatchet);
  const ciPath = opts["ci-cache"] === "none" ? null : (opts["ci-cache"] || (fs.existsSync(path.join(root, "dist/health/ci-cache.json")) ? path.join(root, "dist/health/ci-cache.json") : null));
  const benchPath = opts["bench-history"] === "none" ? null : (opts["bench-history"] || (fs.existsSync(path.join(root, "dist/health/bench-history.json")) ? path.join(root, "dist/health/bench-history.json") : null));
  const cache = ciPath ? readJsonStrict(ciPath) : {};
  const benchMeta = collectBenchHistoryMeta(benchPath, root);
  const state = opts.state && fs.existsSync(opts.state) ? readJsonStrict(opts.state) : {};

  const scan = scanWorkspace(root), files = new Map(scan.bizFiles);
  const parsedCommits = parseChurnLog(git(root, ...churnLogArgs)).reverse();
  const churn = collectRecentFixChurn(root, { commits: parsedCommits });
  const conserved = collectConservedWindow(root, parsedCommits);
  for (const [file, entry] of churn) {
    if ((entry.fixCount >= RECENT_FIX_LIMIT || entry.reworkCount >= RECENT_REWORK_LIMIT) && file.endsWith(".css")) {
      files.set(file, { loc: countLines(fs.readFileSync(path.join(root, file), "utf8")) });
    }
  }
  const evaluated = evaluateRsiProbe({
    head: git(root, "rev-parse", "--short", "HEAD").trim(),
    cache, benchHistory: benchMeta?.history || [], files, ratchet, result: evaluateRatchet(scan, ratchet), churn, maxHeadroom,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    benchMeta, ciMeta: ciPath ? collectCiMeta(cache) : null, conserved, state, cooldown,
  });
  if (!evaluated) return 1;
  process.stdout.write(JSON.stringify(evaluated.report, null, 2) + "\n");
  return 0;
}
