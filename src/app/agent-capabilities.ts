import type { WorkspaceActionsValue } from "./workspace-context";

/** Agent-Native Capability Registry & Parity Ratchet.
 *
 *  Every action added to `WorkspaceActionsValue` MUST be registered in
 *  `WORKSPACE_CAPABILITIES` (checked at compile time by `tsc --noEmit`), and
 *  every live `/api/v1/*`, `/mcp`, `skills/heinote/heinote`, and non-infra
 *  browser `/api/*` route is cross-checked by `tests/agent-parity.test.ts`
 *  during `npm test`. New capabilities cannot silently ship UI-only without an
 *  Agent API + CLI wrapper, or an explicit `ui_only` / `human_only` rationale. */

export type WorkspaceCapabilitySpec =
  | { status: "exposed"; apis: readonly string[]; cli: readonly string[]; mcp?: readonly string[]; note?: string }
  | { status: "ui_only"; reason: string }
  | { status: "human_only"; reason: string }
  | { status: "gap"; uc: string; reason: string; suggestedApi: string; suggestedCli: string };

export type AgentRouteSpec =
  | { cli: string; mcp?: string | null; docPath?: string; docGap?: string; note?: string }
  | { cli: null; cliExempt: string; mcp?: string | null; docPath?: string; docGap?: string }
  | { cli: null; cliGap: string; suggestedCli: string; mcp?: string | null; docPath?: string; docGap?: string };

export type BrowserRouteSpec =
  | { status: "exposed"; agentApi: string }
  | { status: "human_only"; reason: string }
  | { status: "gap"; uc: string; reason: string; suggestedApi: string; suggestedCli: string };

export const WORKSPACE_CAPABILITIES = {
  // ── UI navigation, viewport, tabs, cache & permission queries ───────────
  switchSpace: { status: "ui_only", reason: "Workspace sidebar active-space UI state; Agent endpoints target scopes explicitly" },
  activateSpace: { status: "ui_only", reason: "UI space hydration trigger on navigation" },
  ensureAllSpaces: { status: "ui_only", reason: "UI lazy hydration before cross-space pickers" },
  openLocatedPage: { status: "ui_only", reason: "UI navigation focus helper" },
  setSidebarSort: { status: "ui_only", reason: "Personal UI sidebar display preference" },
  refreshSpaces: { status: "ui_only", reason: "UI state reload helper" },
  selectPage: { status: "ui_only", reason: "UI active route/pane selection" },
  openInNewTab: { status: "ui_only", reason: "Browser multi-tab layout action" },
  openInRightSplit: { status: "ui_only", reason: "Browser split-pane layout action" },
  activateTab: { status: "ui_only", reason: "Browser tab focus switch" },
  togglePinTab: { status: "ui_only", reason: "Browser tab pin preference" },
  closeTab: { status: "ui_only", reason: "Browser tab close action" },
  closeOtherTabs: { status: "ui_only", reason: "Browser tab management action" },
  closeRightTabs: { status: "ui_only", reason: "Browser tab management action" },
  moveTab: { status: "ui_only", reason: "Browser tab drag reorder action" },
  toggleSplit: { status: "ui_only", reason: "Browser split-pane toggle" },
  focusPane: { status: "ui_only", reason: "Browser split-pane focus" },
  setSplitRatio: { status: "ui_only", reason: "Browser split-pane width ratio" },
  createPageInPane: { status: "ui_only", reason: "UI shortcut wrapper around createPage + pane selection" },
  loadPages: { status: "ui_only", reason: "Client lazy block-tree hydration (UC-48)" },
  loadHistory: { status: "ui_only", reason: "Client lazy history hydration (UC-56)" },
  saveNow: { status: "ui_only", reason: "Client sync flush trigger (⌘S)" },
  openGraph: { status: "ui_only", reason: "UI knowledge graph panel toggle" },
  closeGraph: { status: "ui_only", reason: "UI knowledge graph panel toggle" },
  spaceOf: { status: "ui_only", reason: "Client read-only derived helper" },
  canEdit: { status: "ui_only", reason: "Client UI permission guard" },
  canMovePage: { status: "ui_only", reason: "Client UI permission guard" },
  canOrderPage: { status: "ui_only", reason: "Client UI permission guard" },
  canShelvePage: { status: "ui_only", reason: "Client UI permission guard" },
  canTrashPage: { status: "ui_only", reason: "Client UI permission guard" },
  canRestorePage: { status: "ui_only", reason: "Client UI permission guard" },
  canDeletePage: { status: "ui_only", reason: "Client UI permission guard" },
  isFavorite: { status: "ui_only", reason: "Personal UI favorite check" },
  toggleFavorite: { status: "ui_only", reason: "Personal UI star toggle" },
  setFavorites: { status: "ui_only", reason: "Personal UI batch star toggle" },
  setPreference: { status: "ui_only", reason: "Personal UI layout/theme preference" },
  undo: { status: "ui_only", reason: "Local interactive editor/window undo stack (⌘Z)" },
  redo: { status: "ui_only", reason: "Local interactive editor/window redo stack (⌘⇧Z)" },
  canUndo: { status: "ui_only", reason: "Client undo availability state" },
  canRedo: { status: "ui_only", reason: "Client redo availability state" },
  checkpointHistory: { status: "ui_only", reason: "Client interactive undo coalescing boundary" },
  annotateHistory: { status: "ui_only", reason: "Client interactive undo focus annotation" },

  // ── Human-only safety & governance actions ──────────────────────────────
  deletePage: { status: "human_only", reason: "Permanent purge intentionally withheld from Agent tokens to prevent irreversible data loss" },
  deletePages: { status: "human_only", reason: "Permanent batch purge intentionally withheld from Agent tokens to prevent irreversible data loss" },
  ensureShareSpace: { status: "human_only", reason: "Member sharing/ACL administration belongs to human workspace owners" },
  stopSharing: { status: "human_only", reason: "Member sharing/ACL administration belongs to human workspace owners" },
  leaveShare: { status: "human_only", reason: "Member space membership exit belongs to human users" },
  knowledgeBases: { status: "human_only", reason: "Team knowledge-base administration belongs to human workspace owners/admins" },

  // ── Capabilities exposed to Agents ──────────────────────────────────────
  createPage: {
    status: "exposed",
    apis: ["POST /api/v1/pages", "POST /api/v1/databases"],
    cli: ["create-page", "db-create"],
    mcp: ["create_page"],
  },
  updatePage: {
    status: "exposed",
    apis: [
      "PATCH /api/v1/pages/:id",
      "PATCH /api/v1/databases/:id/rows/:rowId",
      "PATCH /api/v1/databases/:id/properties/:propertyId",
      "PATCH /api/v1/databases/:id/views/:viewId",
    ],
    cli: ["set-title", "set-app", "row-set", "db-prop", "db-view"],
    mcp: ["edit_page", "save_database_row"],
  },
  copyPageTo: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/copy"],
    cli: ["copy"],
  },
  applyBlockMutations: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/operations"],
    cli: ["ops", "append"],
    mcp: ["edit_page"],
  },
  commitWrites: {
    status: "exposed",
    apis: [
      "POST /api/v1/pages/:id/operations",
      "POST /api/v1/databases/:id/rows",
      "PATCH /api/v1/databases/:id/rows/:rowId",
    ],
    cli: ["ops", "row-create", "row-set"],
    mcp: ["edit_page", "save_database_row"],
  },
  commitPageOps: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/operations"],
    cli: ["ops", "append"],
    mcp: ["edit_page"],
  },
  checkpointPage: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/checkpoint"],
    cli: ["checkpoint"],
  },
  restoreVersion: {
    status: "exposed",
    apis: ["POST /api/v1/pages/:id/restore"],
    cli: ["restore"],
  },

  // ── Known Agent Parity Gaps (ratcheted: no new gaps allowed) ─────────────
  movePage: {
    status: "gap",
    uc: "UC-62 / UC-71",
    reason: "Browser uses POST /api/pages/:id/transfer; Agents have no /api/v1 move endpoint",
    suggestedApi: "POST /api/v1/pages/:id/move",
    suggestedCli: "heinote move <page-id> --parent <id|top>",
  },
  movePages: {
    status: "gap",
    uc: "UC-70 / UC-71",
    reason: "Batch reparenting/reordering has no /api/v1 endpoint",
    suggestedApi: "POST /api/v1/pages/move",
    suggestedCli: "heinote move <id...> --parent <id|top>",
  },
  groupPagesIntoDatabase: {
    status: "gap",
    uc: "UC-71",
    reason: "Batch grouping ordinary pages into a new database is browser-only",
    suggestedApi: "POST /api/v1/databases/from-pages",
    suggestedCli: "heinote db-from-pages <page-id...>",
  },
  convertDocumentToDatabase: {
    status: "gap",
    uc: "UC-71",
    reason: "In-place document -> database conversion is browser-only",
    suggestedApi: "POST /api/v1/pages/:id/convert",
    suggestedCli: "heinote convert <page-id> --to database",
  },
  convertDatabaseToDocument: {
    status: "gap",
    uc: "UC-71",
    reason: "In-place database -> document conversion is browser-only",
    suggestedApi: "POST /api/v1/pages/:id/convert",
    suggestedCli: "heinote convert <database-id> --to document",
  },
  setPageShelved: {
    status: "gap",
    uc: "UC-63",
    reason: "Shelving/archiving completed project trees is not exposed on /api/v1",
    suggestedApi: "PATCH /api/v1/pages/:id (or POST /api/v1/pages/:id/archive)",
    suggestedCli: "heinote archive <page-id> [--undo]",
  },
  setPagesShelved: {
    status: "gap",
    uc: "UC-63 / UC-70",
    reason: "Batch shelving is browser-only",
    suggestedApi: "POST /api/v1/pages/archive",
    suggestedCli: "heinote archive <page-id...>",
  },
  archivePage: {
    status: "gap",
    uc: "UC-08 / UC-70",
    reason: "Soft-delete (move to trash) is browser-only; safe undoable trash endpoint missing from /api/v1",
    suggestedApi: "POST /api/v1/pages/:id/trash",
    suggestedCli: "heinote trash <page-id>",
  },
  archivePages: {
    status: "gap",
    uc: "UC-70",
    reason: "Batch soft-delete is browser-only",
    suggestedApi: "POST /api/v1/pages/trash",
    suggestedCli: "heinote trash <page-id...>",
  },
  restorePage: {
    status: "gap",
    uc: "UC-08 / UC-70",
    reason: "Restore from trash is browser-only",
    suggestedApi: "POST /api/v1/pages/:id/untrash",
    suggestedCli: "heinote untrash <page-id>",
  },
  restorePages: {
    status: "gap",
    uc: "UC-70",
    reason: "Batch restore from trash is browser-only",
    suggestedApi: "POST /api/v1/pages/untrash",
    suggestedCli: "heinote untrash <page-id...>",
  },
  duplicatePage: {
    status: "gap",
    uc: "UC-08 / UC-70",
    reason: "Agent has POST /api/v1/pages/:id/copy across parents/spaces, no same-parent duplicate shorthand",
    suggestedApi: "POST /api/v1/pages/:id/copy",
    suggestedCli: "heinote duplicate <page-id>",
  },
} satisfies Record<keyof WorkspaceActionsValue, WorkspaceCapabilitySpec>;

/** Every `/api/v1/*` HTTP endpoint implemented in `server/*.ts` MUST appear here
 *  with its ergonomic CLI command, doc path, and MCP parity status. */
export const AGENT_API_ROUTES: Record<string, AgentRouteSpec> = {
  // ── Auth bootstrap (UC-41) ──
  "POST /api/v1/auth/requests": { cli: "auth-request" },
  "GET /api/v1/auth/requests/:id": { cli: "auth-request" },

  // ── Search & Pages ──
  "GET /api/v1/search": { cli: "search", mcp: "search" },
  "GET /api/v1/pages": { cli: "pages", mcp: "list_pages", docPath: "/pages" },
  "POST /api/v1/pages": { cli: "create-page", mcp: "create_page", docPath: "/pages" },
  "GET /api/v1/pages/:id": { cli: "page", mcp: "read_page", docPath: "/pages/:id" },
  "GET /api/v1/pages/:id/markdown": { cli: "markdown", mcp: "read_page", docPath: "/pages/:id/markdown" },
  "PATCH /api/v1/pages/:id": { cli: "set-title", mcp: "edit_page", docPath: "/pages/:id" },
  "POST /api/v1/pages/:id/copy": { cli: "copy", docPath: "/pages/:id/copy" },
  "POST /api/v1/pages/:id/operations": { cli: "ops", mcp: "edit_page", docPath: "/pages/:id/operations" },
  "GET /api/v1/pages/:id/proposals": { cli: "proposals" },
  "POST /api/v1/pages/:id/enable": { cli: "enable", docPath: "/pages/:id/enable" },
  "GET /api/v1/pages/:id/versions": { cli: "versions", docPath: "/pages/:id/versions" },
  "GET /api/v1/pages/:id/events": {
    cli: null,
    cliGap: "Timeline events endpoint exists on /api/v1 but has no dedicated CLI subcommand",
    suggestedCli: "events",
    docPath: "/pages/:id/events",
    docGap: "Endpoint exists in server/index.ts but is missing from docs/agent-api.md",
  },
  "POST /api/v1/pages/:id/checkpoint": { cli: "checkpoint", docPath: "/pages/:id/checkpoint" },
  "POST /api/v1/pages/:id/restore": { cli: "restore", docPath: "/pages/:id/restore" },

  // ── Databases ──
  "POST /api/v1/databases": { cli: "db-create", docPath: "/databases" },
  "GET /api/v1/databases/:id": { cli: "db", mcp: "read_page", docPath: "/databases/:id" },
  "POST /api/v1/databases/:id/properties": { cli: "db-prop", docPath: "/databases/:id/properties" },
  "PATCH /api/v1/databases/:id/properties/:propertyId": { cli: "db-prop", docPath: "/databases/:id/properties/:propertyId" },
  "POST /api/v1/databases/:id/views": { cli: "db-view", docPath: "/databases/:id/views" },
  "PATCH /api/v1/databases/:id/views/:viewId": { cli: "db-view", docPath: "/databases/:id/views/:viewId" },
  "POST /api/v1/databases/:id/rows": { cli: "row-create", mcp: "save_database_row", docPath: "/databases/:id/rows" },
  "PATCH /api/v1/databases/:id/rows/:rowId": { cli: "row-set", mcp: "save_database_row", docPath: "/databases/:id/rows/:rowId" },
  "DELETE /api/v1/databases/:id/rows/:rowId": {
    cli: null,
    cliGap: "Deleting (trashing) a database row exists on /api/v1 but has no CLI subcommand",
    suggestedCli: "row-delete",
    docPath: "/databases/:id/rows/:rowId",
  },
  "POST /api/v1/databases/:id/query": { cli: "db-query", mcp: "query_database", docPath: "/databases/:id/query" },

  // ── Files & Bulk Imports ──
  "PUT /api/v1/files/:scope": { cli: "upload", docPath: "/files/:scope" },
  "GET /api/v1/files/:scope": { cli: "download", docPath: "/files/:scope" },
  "POST /api/v1/imports": { cli: "import" },
  "PUT /api/v1/imports/:id/parts/:index": { cli: "import" },
  "POST /api/v1/imports/:id/complete": { cli: "import" },
  "GET /api/v1/imports": { cli: "imports" },
  "GET /api/v1/imports/:id": { cli: "import-status" },
  "DELETE /api/v1/imports/:id": { cli: "import-cancel" },
  "POST /api/v1/imports/:id/dismiss": {
    cli: null,
    cliExempt: "Web UI notification dismiss action for completed/failed import banners",
  },

  // ── Memos (UC-64) ──
  "GET /api/v1/memos": { cli: "memos", mcp: "list_memos", docPath: "/memos" },
  "POST /api/v1/memos": { cli: "memo-add", mcp: "save_memo", docPath: "/memos" },
  "PATCH /api/v1/memos/:id": {
    cli: null,
    cliGap: "Updating an existing memo exists on /api/v1 and MCP save_memo, but lacks a CLI subcommand",
    suggestedCli: "memo-edit",
    mcp: "save_memo",
    docPath: "/memos/:id",
  },
  "DELETE /api/v1/memos/:id": {
    cli: null,
    cliGap: "Soft-deleting a memo exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-delete",
    docPath: "/memos/:id",
  },
  "POST /api/v1/memos/:id/restore": {
    cli: null,
    cliGap: "Restoring a trashed memo exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-restore",
    docPath: "/memos/:id/restore",
  },
  "POST /api/v1/memos/:id/promote": {
    cli: null,
    cliGap: "Promoting a memo into a workspace document exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-promote",
    docPath: "/memos/:id/promote",
  },
  "GET /api/v1/memos/tags": { cli: "memo-tags", docPath: "/memos/tags" },
  "PUT /api/v1/memos/tags/pinned": {
    cli: null,
    cliGap: "Pinning memo tags exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-tag-pin",
    docPath: "/memos/tags/pinned",
  },
  "POST /api/v1/memos/tags/rename": {
    cli: null,
    cliGap: "Renaming memo tags exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-tag-rename",
    docPath: "/memos/tags/rename",
  },
  "POST /api/v1/memos/tags/delete": {
    cli: null,
    cliGap: "Deleting memo tags exists on /api/v1 without a CLI subcommand",
    suggestedCli: "memo-tag-delete",
    docPath: "/memos/tags/delete",
  },

  // ── Embedded Workspace Host Session (UC-58) ──
  "POST /api/v1/embed/tickets": {
    cli: null,
    cliExempt: "Host-backend iframe ticket minting endpoint (server-to-server integration, not a CLI task)",
  },
  "GET /api/v1/embed/session": {
    cli: null,
    cliExempt: "Browser iframe top-level navigation handshake endpoint (requires Sec-Fetch-Dest: iframe)",
  },
};

/** Non-infrastructure browser `/api/*` endpoints that operate on content/trees
 *  rather than auth, admin, realtime record sync, or public sharing. Every new
 *  content route outside `/api/v1/*` must be registered here. */
export const BROWSER_CONTENT_ROUTES: Record<string, BrowserRouteSpec> = {
  "POST /api/pages/:id/transfer": {
    status: "gap",
    uc: "UC-62 / UC-71",
    reason: "Moves a page/subtree across parents or spaces (and into/out of databases), not yet exposed on /api/v1",
    suggestedApi: "POST /api/v1/pages/:id/move",
    suggestedCli: "heinote move <page-id> --parent <id|top>",
  },
  "POST /api/pages/:id/purge": {
    status: "human_only",
    reason: "Permanent background purge of trashed trees is intentionally restricted to authenticated human sessions",
  },
  "GET /api/knowledge-bases/operations/:requestId": {
    status: "human_only",
    reason: "Team knowledge-base migration status belongs to human administrators",
  },
  "POST /api/knowledge-bases": {
    status: "human_only",
    reason: "Team knowledge-base provisioning belongs to human administrators",
  },
  "PATCH /api/knowledge-bases/:id": {
    status: "human_only",
    reason: "Team knowledge-base settings belong to human administrators",
  },
  "POST /api/knowledge-bases/:id/archive": {
    status: "human_only",
    reason: "Team knowledge-base archiving belongs to human administrators",
  },
  "POST /api/knowledge-bases/:id/transfer": {
    status: "human_only",
    reason: "Team knowledge-base ownership transfer belongs to human owners",
  },
};

/** Explicit infrastructure route prefixes exempted from `BROWSER_CONTENT_ROUTES`.
 *  Any non-`/api/v1/*` route outside these prefixes triggers a parity error
 *  until registered in `BROWSER_CONTENT_ROUTES`. */
export const INFRASTRUCTURE_ROUTE_PREFIXES: readonly string[] = [
  "/api/health",
  "/api/version",
  "/api/session",
  "/api/auth/",
  "/api/oauth/",
  "/api/admin/",
  "/api/account/",
  "/api/users",
  "/api/spaces",
  "/api/invitations",
  "/api/records/",
  "/api/collaboration/",
  "/api/files/",
  "/api/tokens",
  "/api/shares",
  "/api/public/",
  "/api/proposals",
];

/** Frozen zero-growth ratchet: tests fail if any NEW gap is added or removed
 *  without consciously updating the baseline (shrinking is encouraged!). */
export const TRACKED_CAPABILITY_GAPS: readonly (keyof WorkspaceActionsValue)[] = [
  "archivePage",
  "archivePages",
  "convertDatabaseToDocument",
  "convertDocumentToDatabase",
  "duplicatePage",
  "groupPagesIntoDatabase",
  "movePage",
  "movePages",
  "restorePage",
  "restorePages",
  "setPageShelved",
  "setPagesShelved",
];

export const TRACKED_ROUTE_GAPS: readonly string[] = [
  "POST /api/pages/:id/transfer",
];

export const TRACKED_CLI_GAPS: readonly string[] = [
  "DELETE /api/v1/databases/:id/rows/:rowId",
  "DELETE /api/v1/memos/:id",
  "GET /api/v1/pages/:id/events",
  "PATCH /api/v1/memos/:id",
  "POST /api/v1/memos/:id/promote",
  "POST /api/v1/memos/:id/restore",
  "POST /api/v1/memos/tags/delete",
  "POST /api/v1/memos/tags/rename",
  "PUT /api/v1/memos/tags/pinned",
];

export const TRACKED_DOC_GAPS: readonly string[] = [
  "GET /api/v1/pages/:id/events",
];
