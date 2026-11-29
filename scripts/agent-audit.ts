import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { auditAgentParity } from "./agent-parity-lib.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const jsonMode = process.argv.includes("--json");
const strictMode = process.argv.includes("--strict");

const report = auditAgentParity(repoRoot);

if (jsonMode) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const { stats, errors, workspaceGaps, browserRouteGaps, cliGaps, docGaps } = report;
  console.log("=== HeiNote Agent-Native Parity Audit ===");
  console.log(
    `Workspace actions: ${stats.workspaceTotal} total `
    + `(exposed=${stats.workspaceExposed}, ui_only=${stats.workspaceUiOnly}, human_only=${stats.workspaceHumanOnly}, gaps=${stats.workspaceGaps})`,
  );
  console.log(
    `Agent /api/v1 routes: ${stats.agentRoutesTotal} total `
    + `(cli=${stats.agentRoutesWithCli}, cli_exempt=${stats.agentRoutesCliExempt}, cli_gaps=${stats.agentRoutesCliGaps}, doc_gaps=${stats.agentRoutesDocGaps})`,
  );
  console.log(
    `Browser content routes: ${stats.browserContentRoutesTotal} total (gaps=${stats.browserRouteGaps}) | `
    + `CLI cmds: ${stats.cliCommandsTotal} | MCP tools: ${stats.mcpToolsTotal}`,
  );

  if (workspaceGaps.length) {
    console.log(`\n-- Capability Gaps (${workspaceGaps.length}) --`);
    for (const { name, spec } of workspaceGaps) {
      console.log(`  [CAP] ${name} (${spec.uc}) -> ${spec.suggestedApi} | ${spec.suggestedCli}`);
    }
  }

  if (browserRouteGaps.length) {
    console.log(`\n-- Browser Content Route Gaps (${browserRouteGaps.length}) --`);
    for (const { route, spec } of browserRouteGaps) {
      console.log(`  [API] ${route} (${spec.uc}) -> ${spec.suggestedApi} | ${spec.suggestedCli}`);
    }
  }

  if (cliGaps.length) {
    console.log(`\n-- CLI Ergonomics Gaps on Existing /api/v1 Routes (${cliGaps.length}) --`);
    for (const { route, spec } of cliGaps) {
      console.log(`  [CLI] ${route} -> heinote ${spec.suggestedCli}`);
    }
  }

  if (docGaps.length) {
    console.log(`\n-- Agent API Doc Gaps (${docGaps.length}) --`);
    for (const { route, reason } of docGaps) {
      console.log(`  [DOC] ${route} -> ${reason}`);
    }
  }

  if (errors.length) {
    console.error(`\n[PARITY ERRORS: ${errors.length}]`);
    for (const error of errors) console.error(`  ✗ ${error}`);
  } else {
    console.log("\n✓ Registry, docs, CLI, MCP, and zero-growth ratchet are all in sync.");
  }
}

if (
  report.errors.length > 0
  || (strictMode && (report.workspaceGaps.length > 0 || report.browserRouteGaps.length > 0 || report.cliGaps.length > 0 || report.docGaps.length > 0))
) {
  process.exit(1);
}
