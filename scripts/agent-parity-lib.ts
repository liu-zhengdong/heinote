import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  AGENT_API_ROUTES,
  BROWSER_CONTENT_ROUTES,
  INFRASTRUCTURE_ROUTE_PREFIXES,
  TRACKED_CAPABILITY_GAPS,
  TRACKED_CLI_GAPS,
  TRACKED_DOC_GAPS,
  TRACKED_ROUTE_GAPS,
  WORKSPACE_CAPABILITIES,
  type AgentRouteSpec,
  type BrowserRouteSpec,
  type WorkspaceCapabilitySpec,
} from "../src/app/agent-capabilities";

export interface ScannedServerRoute {
  key: string;
  method: string;
  path: string;
  file: string;
}

export interface RepoParitySnapshot {
  serverRoutes: ScannedServerRoute[];
  cliCommands: Set<string>;
  mcpTools: Set<string>;
  agentApiDocNormalized: string;
  skillDoc: string;
}

export interface ParityRegistry {
  workspaceCapabilities: Record<string, WorkspaceCapabilitySpec>;
  agentApiRoutes: Record<string, AgentRouteSpec>;
  browserContentRoutes: Record<string, BrowserRouteSpec>;
  infrastructurePrefixes: readonly string[];
  trackedCapabilityGaps: readonly string[];
  trackedRouteGaps: readonly string[];
  trackedCliGaps: readonly string[];
  trackedDocGaps: readonly string[];
}

export interface ParityAuditReport {
  errors: string[];
  stats: {
    workspaceTotal: number;
    workspaceExposed: number;
    workspaceUiOnly: number;
    workspaceHumanOnly: number;
    workspaceGaps: number;
    agentRoutesTotal: number;
    agentRoutesWithCli: number;
    agentRoutesCliExempt: number;
    agentRoutesCliGaps: number;
    agentRoutesDocGaps: number;
    browserContentRoutesTotal: number;
    browserRouteGaps: number;
    cliCommandsTotal: number;
    mcpToolsTotal: number;
  };
  workspaceGaps: Array<{ name: string; spec: Extract<WorkspaceCapabilitySpec, { status: "gap" }> }>;
  browserRouteGaps: Array<{ route: string; spec: Extract<BrowserRouteSpec, { status: "gap" }> }>;
  cliGaps: Array<{ route: string; spec: Extract<AgentRouteSpec, { cliGap: string }> }>;
  docGaps: Array<{ route: string; reason: string }>;
}

function normalizeDocPlaceholders(text: string): string {
  return text
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ":param")
    .replace(/<[A-Za-z_][A-Za-z0-9_]*>/g, ":param")
    .replace(/\{[A-Za-z_][A-Za-z0-9_]*\}/g, ":param");
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isInfrastructureRoute(routePath: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => (
    prefix.endsWith("/")
      ? routePath.startsWith(prefix) || routePath === prefix.slice(0, -1)
      : routePath === prefix || routePath.startsWith(`${prefix}/`)
  ));
}

function sortedDiff(actual: readonly string[], tracked: readonly string[]): { added: string[]; removed: string[] } {
  const actualSet = new Set(actual);
  const trackedSet = new Set(tracked);
  return {
    added: actual.filter((item) => !trackedSet.has(item)).sort(),
    removed: tracked.filter((item) => !actualSet.has(item)).sort(),
  };
}

function docMentionsRoute(docNormalized: string, routePath: string, docPathOverride?: string): boolean {
  const candidates = new Set<string>();
  const addPath = (p: string) => {
    const norm = normalizeDocPlaceholders(p);
    candidates.add(norm);
    if (norm.startsWith("/api/v1/")) candidates.add(norm.slice("/api/v1".length));
  };
  addPath(routePath);
  if (docPathOverride) addPath(docPathOverride);
  for (const candidate of candidates) {
    if (docNormalized.includes(candidate)) return true;
  }
  return false;
}

function skillMentionsCli(skillDoc: string, cli: string): boolean {
  const escaped = escapeRegex(cli);
  const direct = new RegExp(`(?:heinote\\s+|\\\`)` + escaped + `(?:\\b|\\s|\\\`|$)`);
  if (direct.test(skillDoc)) return true;
  // Also allow slash shorthand on lines starting with `heinote `, e.g. `heinote imports / import-status <id> / import-cancel <id>`.
  const slashLine = new RegExp(`^heinote\\s+[^\\n]*/\\s*` + escaped + `(?:\\b|\\s|$)`, "m");
  return slashLine.test(skillDoc);
}

/** Extracts top-level Go function bodies (`func name(...) { ... }`) for init() reachability analysis. */
function parseTopLevelGoFunctions(src: string): Array<{ name: string; body: string }> {
  const fns: Array<{ name: string; body: string }> = [];
  const lines = src.split("\n");
  let braceDepth = 0;
  let inBlockComment = false;
  let inRawString = false;
  let active: { name: string; startLine: number; opened: boolean } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!active && !inBlockComment && !inRawString && braceDepth === 0) {
      const m = /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(raw);
      if (m) active = { name: m[1], startLine: i, opened: false };
    }
    let inStr: string | null = null;
    for (let j = 0; j < raw.length; j += 1) {
      const ch = raw[j];
      const next = raw[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") { inBlockComment = false; j += 1; }
        continue;
      }
      if (inRawString) {
        if (ch === "`") inRawString = false;
        continue;
      }
      if (inStr) {
        if (ch === "\\") { j += 1; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; j += 1; continue; }
      if (ch === "`") { inRawString = true; continue; }
      if (ch === '"' || ch === "'") { inStr = ch; continue; }
      if (ch === "{") {
        braceDepth += 1;
        if (active && !active.opened && braceDepth === 1) active.opened = true;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (active && active.opened && braceDepth === 0) {
          fns.push({ name: active.name, body: lines.slice(active.startLine, i + 1).join("\n") });
          active = null;
        }
      }
    }
  }
  return fns;
}

/** Collects CLI subcommands registered via `register("...")` reachable from any `func init()` in `cli/*.go`. */
function scanReachableCliCommands(cliDir: string): Set<string> {
  const cliFiles = readdirSync(cliDir)
    .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
    .sort();
  const initBodies: string[] = [];
  const fnBodies = new Map<string, string[]>();
  for (const file of cliFiles) {
    const cliSrc = readFileSync(join(cliDir, file), "utf8");
    for (const fn of parseTopLevelGoFunctions(cliSrc)) {
      if (fn.name === "init") {
        initBodies.push(fn.body);
      } else {
        const list = fnBodies.get(fn.name) ?? [];
        list.push(fn.body);
        fnBodies.set(fn.name, list);
      }
    }
  }

  const cliCommands = new Set<string>();
  const visited = new Set<string>();
  const queue: string[] = [...initBodies];
  while (queue.length > 0) {
    const body = queue.shift()!;
    for (const match of body.matchAll(/\bregister\(\s*"([^"]+)"/g)) {
      cliCommands.add(match[1]);
    }
    for (const call of body.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
      const callee = call[1];
      if (callee === "register" || visited.has(callee) || !fnBodies.has(callee)) continue;
      visited.add(callee);
      for (const nextBody of fnBodies.get(callee)!) queue.push(nextBody);
    }
  }
  return cliCommands;
}

const WS_UPGRADE_ROUTES = new Set([
  "GET /api/collaboration",
  "GET /api/v1/runner/ws",
  "GET /api/v1/runners/ws",
]);

function walkGoFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkGoFiles(full));
    else if (name.endsWith(".go") && !name.endsWith("_test.go")) out.push(full);
  }
  return out;
}

function stripGoComments(src: string): string {
  let out = "";
  let inBlock = false;
  let inLine = false;
  let inStr: string | null = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLine) {
      if (ch === "\n") { inLine = false; out += "\n"; }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") { inBlock = false; i += 1; }
      else if (ch === "\n") out += "\n";
      continue;
    }
    if (inStr) {
      out += ch;
      if (inStr !== "`" && ch === "\\") {
        if (next !== undefined) { out += next; i += 1; }
        continue;
      }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "/") { inLine = true; continue; }
    if (ch === "/" && next === "*") { inBlock = true; i += 1; continue; }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; out += ch; continue; }
    out += ch;
  }
  return out;
}

function normalizeGoRoutePath(rawPath: string): string {
  return rawPath.replace(/\{([A-Za-z_][A-Za-z0-9_]*)(?:\.\.\.)?\}/g, ":$1");
}

function extractGoStringConsts(cleanSrc: string): Map<string, string> {
  const consts = new Map<string, string>();
  for (const m of cleanSrc.matchAll(/\bconst\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]+)"/g)) {
    consts.set(m[1], m[2]);
  }
  for (const block of cleanSrc.matchAll(/\bconst\s*\(([\s\S]*?)\)/g)) {
    for (const m of block[1].matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]+)"/gm)) {
      consts.set(m[1], m[2]);
    }
  }
  return consts;
}

function extractBalancedBraceBlock(src: string, openBraceIndex: number): string {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = openBraceIndex; i < src.length; i += 1) {
    const ch = src[i];
    if (inStr) {
      if (inStr !== "`" && ch === "\\") { i += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(openBraceIndex + 1, i);
    }
  }
  return "";
}

function resolveGoStringList(rawList: string, consts: Map<string, string>): string[] {
  const items: string[] = [];
  for (const part of rawList.split(",")) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('"') && token.endsWith('"')) items.push(token.slice(1, -1));
    else if (consts.has(token)) items.push(consts.get(token)!);
  }
  return items;
}

function scanGoRoutesFromSource(cleanSrc: string, relFile: string, addRoute: (method: string, path: string, file: string) => void): void {
  const consts = extractGoStringConsts(cleanSrc);

  // 1. Direct literal Go 1.22 ServeMux patterns: "GET /api/..."
  for (const m of cleanSrc.matchAll(/"(GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[^"\s]+)"/g)) {
    addRoute(m[1], m[2], relFile);
  }

  // 2. Method + local const prefix concat: "GET " + peerPath + "/identity" or "POST " + base
  for (const m of cleanSrc.matchAll(/"(GET|POST|PUT|PATCH|DELETE)\s+"\s*\+\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*\+\s*"([^"]*)")?/g)) {
    const prefix = consts.get(m[2]);
    if (prefix && prefix.startsWith("/api/")) {
      addRoute(m[1], prefix + (m[3] ?? ""), relFile);
    }
  }

  // 3. `for _, v := range []string{...} { ... }` loops over HTTP methods or API path prefixes.
  for (const loopMatch of cleanSrc.matchAll(/\bfor\s+_\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*range\s+\[\]string\{([^}]+)\}\s*\{/g)) {
    const loopVar = loopMatch[1];
    const values = resolveGoStringList(loopMatch[2], consts);
    const body = extractBalancedBraceBlock(cleanSrc, loopMatch.index! + loopMatch[0].length - 1);
    if (!values.length || !body) continue;

    if (values.every((v) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(v))) {
      const re = new RegExp(`\\b${escapeRegex(loopVar)}\\s*\\+\\s*"\\s+(\\/api\\/[^"\\s]+)"`, "g");
      for (const m of body.matchAll(re)) {
        for (const method of values) addRoute(method, m[1], relFile);
      }
      continue;
    }

    if (values.every((v) => v.startsWith("/api/"))) {
      const concatRe = new RegExp(`"(GET|POST|PUT|PATCH|DELETE)\\s+"\\s*\\+\\s*${escapeRegex(loopVar)}(?:\\s*\\+\\s*"([^"]*)")?`, "g");
      for (const m of body.matchAll(concatRe)) {
        for (const prefix of values) addRoute(m[1], prefix + (m[2] ?? ""), relFile);
      }
      // Handle `bind("METHOD", "/suffix", fn)` inside prefix loops (e.g. workspace/files.go).
      // Exclude `if prefix == "/api/files" { ... }` guard block when scanning outer bindings.
      const guardedBlocks: Array<{ onlyPrefix: string; block: string }> = [];
      let outerBody = body;
      const ifRe = new RegExp(`\\bif\\s+${escapeRegex(loopVar)}\\s*==\\s*"([^"]+)"\\s*\\{`, "g");
      for (const im of body.matchAll(ifRe)) {
        const inner = extractBalancedBraceBlock(body, im.index! + im[0].length - 1);
        guardedBlocks.push({ onlyPrefix: im[1], block: inner });
        outerBody = outerBody.replace(inner, "");
      }
      const addBindCalls = (snippet: string, prefixes: string[]) => {
        for (const bm of snippet.matchAll(/\bbind\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*"([^"]+)"\s*,\s*([^)]+)\)/g)) {
          let suffix = bm[2];
          if (bm[1] === "GET" && suffix === "/{scope}/{id}" && bm[3].includes("getUpload")) {
            suffix = "/uploads/{id}";
          }
          for (const prefix of prefixes) addRoute(bm[1], prefix + suffix, relFile);
        }
      };
      addBindCalls(outerBody, values);
      for (const g of guardedBlocks) {
        if (values.includes(g.onlyPrefix)) addBindCalls(g.block, [g.onlyPrefix]);
      }
    }
  }

  // 4. `route("METHOD", "subpath", isAgentBool, fn)` & admin GET map (workspace/admin.go).
  if (cleanSrc.includes('prefix := "/api/admin/"') && cleanSrc.includes('prefix = "/api/v1/admin/"')) {
    for (const m of cleanSrc.matchAll(/\broute\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*"([^"]+)"\s*,\s*(true|false)\b/g)) {
      const prefix = m[3] === "true" ? "/api/v1/admin/" : "/api/admin/";
      addRoute(m[1], prefix + m[2], relFile);
    }
    const mapMatch = /\bmap\[string\]adminHandler\s*\{/.exec(cleanSrc);
    if (mapMatch) {
      const mapBody = extractBalancedBraceBlock(cleanSrc, mapMatch.index + mapMatch[0].length - 1);
      for (const m of mapBody.matchAll(/"([^"]+)"\s*:/g)) {
        addRoute("GET", "/api/admin/" + m[1], relFile);
        addRoute("GET", "/api/v1/admin/" + m[1], relFile);
      }
    }
  }

  // 5. `map[string]appHandler` with `const root = "/api/v1/pages/{id}/"` (federation/app_connections.go).
  const appMapMatch = /\bmap\[string\]appHandler\s*\{/.exec(cleanSrc);
  const rootConst = consts.get("root");
  if (appMapMatch && rootConst && rootConst.startsWith("/api/")) {
    const mapBody = extractBalancedBraceBlock(cleanSrc, appMapMatch.index + appMapMatch[0].length - 1);
    for (const m of mapBody.matchAll(/"(GET|POST|PUT|PATCH|DELETE)\s+([^"]+)"\s*:/g)) {
      addRoute(m[1], rootConst + m[2], relFile);
    }
  }
}

function scanMcpTools(repoRoot: string): Set<string> {
  const mcpDir = join(repoRoot, "backend", "internal", "mcp");
  const mcpTools = new Set<string>();
  if (!existsSync(mcpDir)) return mcpTools;
  const files = readdirSync(mcpDir)
    .filter((name) => /^mcp_tools.*\.go$/.test(name) && !name.endsWith("_test.go"))
    .sort();
  for (const file of files) {
    const clean = stripGoComments(readFileSync(join(mcpDir, file), "utf8"));
    for (const block of clean.matchAll(/return\s+\[\]mcpToolDef\s*\{/g)) {
      const body = extractBalancedBraceBlock(clean, block.index! + block[0].length - 1);
      for (const m of body.matchAll(/\bname:\s*"([a-z][a-z0-9_]*)"/g)) {
        mcpTools.add(m[1]);
      }
    }
  }
  return mcpTools;
}

/** Scans Go server routes, CLI subcommands, MCP tools, and onboarding docs from `repoRoot`. */
export function scanRepoParity(repoRoot: string): RepoParitySnapshot {
  const backendInternalDir = join(repoRoot, "backend", "internal");
  const routeMap = new Map<string, ScannedServerRoute>();
  const addRoute = (method: string, rawPath: string, file: string) => {
    const path = normalizeGoRoutePath(rawPath);
    if (!path.startsWith("/api/")) return;
    const key = `${method} ${path}`;
    if (WS_UPGRADE_ROUTES.has(key) || routeMap.has(key)) return;
    routeMap.set(key, { key, method, path, file });
  };

  for (const fullPath of walkGoFiles(backendInternalDir)) {
    const relFile = relative(repoRoot, fullPath).replaceAll("\\", "/");
    const clean = stripGoComments(readFileSync(fullPath, "utf8"));
    scanGoRoutesFromSource(clean, relFile, addRoute);
  }

  const serverRoutes = [...routeMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  const cliCommands = scanReachableCliCommands(join(repoRoot, "cli"));
  const mcpTools = scanMcpTools(repoRoot);

  const agentApiDocNormalized = normalizeDocPlaceholders(readFileSync(join(repoRoot, "docs/agent-api.md"), "utf8"));
  const skillDoc = readFileSync(join(repoRoot, "skills/heinote/SKILL.md"), "utf8");

  return { serverRoutes, cliCommands, mcpTools, agentApiDocNormalized, skillDoc };
}

/** Cross-checks live repo scan against the declared Agent capability registry and ratchet. */
export function evaluateAgentParity(
  snapshot: RepoParitySnapshot,
  registry: ParityRegistry = {
    workspaceCapabilities: WORKSPACE_CAPABILITIES,
    agentApiRoutes: AGENT_API_ROUTES,
    browserContentRoutes: BROWSER_CONTENT_ROUTES,
    infrastructurePrefixes: INFRASTRUCTURE_ROUTE_PREFIXES,
    trackedCapabilityGaps: TRACKED_CAPABILITY_GAPS,
    trackedRouteGaps: TRACKED_ROUTE_GAPS,
    trackedCliGaps: TRACKED_CLI_GAPS,
    trackedDocGaps: TRACKED_DOC_GAPS,
  },
): ParityAuditReport {
  const errors: string[] = [];
  const liveRouteMap = new Map<string, ScannedServerRoute>();
  for (const route of snapshot.serverRoutes) liveRouteMap.set(route.key, route);

  const liveAgentRoutes = snapshot.serverRoutes.filter((r) => r.path.startsWith("/api/v1/"));
  const liveAgentRouteKeys = new Set(liveAgentRoutes.map((r) => r.key));
  const liveNonInfraBrowserRoutes = snapshot.serverRoutes.filter(
    (r) => !r.path.startsWith("/api/v1/") && !isInfrastructureRoute(r.path, registry.infrastructurePrefixes),
  );
  const liveNonInfraKeys = new Set(liveNonInfraBrowserRoutes.map((r) => r.key));

  // 1. Check all live `/api/v1/*` routes exist in AGENT_API_ROUTES, docs, CLI, SKILL.md.
  const mappedMcpTools = new Set<string>();
  let agentRoutesWithCli = 0;
  let agentRoutesCliExempt = 0;
  const cliGaps: Array<{ route: string; spec: Extract<AgentRouteSpec, { cliGap: string }> }> = [];
  const docGaps: Array<{ route: string; reason: string }> = [];

  for (const route of liveAgentRoutes) {
    const spec = registry.agentApiRoutes[route.key];
    if (!spec) {
      errors.push(`Unregistered Agent API route "${route.key}" (${route.file}) — register it in AGENT_API_ROUTES (src/app/agent-capabilities.ts) with a CLI command, doc path, or cliExempt rationale.`);
      continue;
    }
    const routePathOnly = route.path;
    const documented = docMentionsRoute(snapshot.agentApiDocNormalized, routePathOnly, spec.docPath);
    if (spec.docGap) {
      if (documented) {
        errors.push(`Doc gap resolved for "${route.key}" — remove docGap from AGENT_API_ROUTES and tighten TRACKED_DOC_GAPS.`);
      } else {
        docGaps.push({ route: route.key, reason: spec.docGap });
      }
    } else if (!documented) {
      errors.push(`Agent API route "${route.key}" is missing from docs/agent-api.md.`);
    }
    if (spec.mcp) {
      if (!snapshot.mcpTools.has(spec.mcp)) {
        errors.push(`AGENT_API_ROUTES["${route.key}"].mcp references unknown MCP tool "${spec.mcp}" (not in backend/internal/mcp/mcp_tools*.go).`);
      } else {
        mappedMcpTools.add(spec.mcp);
      }
    }
    if (spec.cli !== null) {
      agentRoutesWithCli += 1;
      if (!snapshot.cliCommands.has(spec.cli)) {
        errors.push(`AGENT_API_ROUTES["${route.key}"].cli references unknown CLI command "${spec.cli}" (not in cli/main.go).`);
      }
      if (!skillMentionsCli(snapshot.skillDoc, spec.cli)) {
        errors.push(`CLI command "${spec.cli}" (for "${route.key}") is missing from skills/heinote/SKILL.md.`);
      }
    } else if ("cliExempt" in spec) {
      agentRoutesCliExempt += 1;
    } else {
      cliGaps.push({ route: route.key, spec });
    }
  }

  for (const routeKey of Object.keys(registry.agentApiRoutes)) {
    if (!liveAgentRouteKeys.has(routeKey)) {
      errors.push(`Stale entry in AGENT_API_ROUTES: "${routeKey}" no longer exists in backend/internal/**/*.go.`);
    }
  }

  // 2. Check every non-infrastructure browser `/api/*` route is registered in BROWSER_CONTENT_ROUTES.
  const browserRouteGaps: Array<{ route: string; spec: Extract<BrowserRouteSpec, { status: "gap" }> }> = [];
  for (const route of liveNonInfraBrowserRoutes) {
    const spec = registry.browserContentRoutes[route.key];
    if (!spec) {
      errors.push(`Unregistered non-infra browser route "${route.key}" (${route.file}) — either expose an /api/v1 counterpart + register in BROWSER_CONTENT_ROUTES, mark human_only, or register a tracked gap.`);
      continue;
    }
    if (spec.status === "exposed" && !liveAgentRouteKeys.has(spec.agentApi)) {
      errors.push(`BROWSER_CONTENT_ROUTES["${route.key}"].agentApi references missing /api/v1 route "${spec.agentApi}".`);
    }
    if (spec.status === "gap") browserRouteGaps.push({ route: route.key, spec });
  }
  for (const routeKey of Object.keys(registry.browserContentRoutes)) {
    if (!liveNonInfraKeys.has(routeKey)) {
      errors.push(`Stale entry in BROWSER_CONTENT_ROUTES: "${routeKey}" no longer exists in backend/internal/**/*.go.`);
    }
  }

  // 3. Validate WORKSPACE_CAPABILITIES references (exposed APIs, CLIs, MCP tools) and count buckets.
  let workspaceExposed = 0;
  let workspaceUiOnly = 0;
  let workspaceHumanOnly = 0;
  const workspaceGaps: Array<{ name: string; spec: Extract<WorkspaceCapabilitySpec, { status: "gap" }> }> = [];

  for (const [name, spec] of Object.entries(registry.workspaceCapabilities)) {
    if (spec.status === "ui_only") {
      workspaceUiOnly += 1;
      continue;
    }
    if (spec.status === "human_only") {
      workspaceHumanOnly += 1;
      continue;
    }
    if (spec.status === "gap") {
      workspaceGaps.push({ name, spec });
      continue;
    }
    workspaceExposed += 1;
    for (const api of spec.apis) {
      if (!liveAgentRouteKeys.has(api)) {
        errors.push(`WORKSPACE_CAPABILITIES.${name}.apis references unknown /api/v1 route "${api}".`);
      }
    }
    for (const cli of spec.cli) {
      if (!snapshot.cliCommands.has(cli)) {
        errors.push(`WORKSPACE_CAPABILITIES.${name}.cli references unknown CLI command "${cli}" in cli/main.go.`);
      }
      if (!skillMentionsCli(snapshot.skillDoc, cli)) {
        errors.push(`WORKSPACE_CAPABILITIES.${name}.cli "${cli}" is missing from skills/heinote/SKILL.md.`);
      }
    }
    for (const mcp of spec.mcp ?? []) {
      if (!snapshot.mcpTools.has(mcp)) {
        errors.push(`WORKSPACE_CAPABILITIES.${name}.mcp references unknown MCP tool "${mcp}" in backend/internal/mcp/mcp_tools*.go.`);
      } else {
        mappedMcpTools.add(mcp);
      }
    }
  }

  // 4. Check every MCP tool in backend/internal/mcp/mcp_tools*.go is tracked in the registry.
  for (const tool of snapshot.mcpTools) {
    if (!mappedMcpTools.has(tool)) {
      errors.push(`MCP tool "${tool}" from backend/internal/mcp/mcp_tools*.go is not mapped by any entry in AGENT_API_ROUTES or WORKSPACE_CAPABILITIES.`);
    }
  }

  // 5. Enforce zero-growth ratchets on capability gaps, route gaps, and CLI gaps.
  const capDiff = sortedDiff(workspaceGaps.map((g) => g.name), registry.trackedCapabilityGaps);
  if (capDiff.added.length) {
    errors.push(`New UI-only capability gap(s) detected without Agent API parity: ${capDiff.added.join(", ")}. Add /api/v1 endpoint + CLI wrapper instead of expanding TRACKED_CAPABILITY_GAPS.`);
  }
  if (capDiff.removed.length) {
    errors.push(`Capability gap(s) resolved (${capDiff.removed.join(", ")}) — please remove them from TRACKED_CAPABILITY_GAPS to tighten the ratchet.`);
  }

  const routeDiff = sortedDiff(browserRouteGaps.map((g) => g.route), registry.trackedRouteGaps);
  if (routeDiff.added.length) {
    errors.push(`New browser content route gap(s) detected: ${routeDiff.added.join(", ")}. Expose an /api/v1 endpoint instead of expanding TRACKED_ROUTE_GAPS.`);
  }
  if (routeDiff.removed.length) {
    errors.push(`Route gap(s) resolved (${routeDiff.removed.join(", ")}) — please remove them from TRACKED_ROUTE_GAPS.`);
  }

  const cliDiff = sortedDiff(cliGaps.map((g) => g.route), registry.trackedCliGaps);
  if (cliDiff.added.length) {
    errors.push(`New /api/v1 route(s) lack a heinote CLI subcommand: ${cliDiff.added.join(", ")}. Add ergonomic CLI subcommands in cli/main.go.`);
  }
  if (cliDiff.removed.length) {
    errors.push(`CLI gap(s) resolved (${cliDiff.removed.join(", ")}) — please remove them from TRACKED_CLI_GAPS.`);
  }

  const docDiff = sortedDiff(docGaps.map((g) => g.route), registry.trackedDocGaps);
  if (docDiff.added.length) {
    errors.push(`New undocumented /api/v1 route(s) detected: ${docDiff.added.join(", ")}. Document them in docs/agent-api.md.`);
  }
  if (docDiff.removed.length) {
    errors.push(`Doc gap(s) resolved (${docDiff.removed.join(", ")}) — please remove them from TRACKED_DOC_GAPS.`);
  }

  return {
    errors,
    stats: {
      workspaceTotal: Object.keys(registry.workspaceCapabilities).length,
      workspaceExposed,
      workspaceUiOnly,
      workspaceHumanOnly,
      workspaceGaps: workspaceGaps.length,
      agentRoutesTotal: liveAgentRoutes.length,
      agentRoutesWithCli,
      agentRoutesCliExempt,
      agentRoutesCliGaps: cliGaps.length,
      agentRoutesDocGaps: docGaps.length,
      browserContentRoutesTotal: liveNonInfraBrowserRoutes.length,
      browserRouteGaps: browserRouteGaps.length,
      cliCommandsTotal: snapshot.cliCommands.size,
      mcpToolsTotal: snapshot.mcpTools.size,
    },
    workspaceGaps,
    browserRouteGaps,
    cliGaps,
    docGaps,
  };
}

export function auditAgentParity(repoRoot: string): ParityAuditReport {
  return evaluateAgentParity(scanRepoParity(repoRoot));
}
