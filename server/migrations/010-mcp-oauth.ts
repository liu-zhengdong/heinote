import type { DatabaseSync } from "node:sqlite";

export const MCP_OAUTH_DDL = `
  CREATE TABLE IF NOT EXISTS oauth_clients(
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    token_endpoint_auth_method TEXT NOT NULL,
    secret_hash TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_auth_requests(
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    state TEXT,
    scope TEXT NOT NULL,
    resource TEXT,
    code_challenge TEXT NOT NULL,
    code_challenge_method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_codes(
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id),
    redirect_uri TEXT NOT NULL,
    access TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT,
    code_challenge TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    token_id TEXT REFERENCES tokens(id),
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_grants(
    token_id TEXT PRIMARY KEY REFERENCES tokens(id),
    client_id TEXT NOT NULL,
    refresh_hash TEXT UNIQUE NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT,
    access_expires INTEGER NOT NULL,
    refresh_expires INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_oauth_auth_requests_expires ON oauth_auth_requests(expires);
  CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires);
  CREATE INDEX IF NOT EXISTS idx_oauth_grants_client ON oauth_grants(client_id);
`;

/** UC-69: OAuth 2.1 tables for remote MCP authorization (DCR clients,
 *  pending browser consent requests, one-time PKCE auth codes, and refresh
 *  token grants bound to `tokens.id`). */
export default {
  version: 10,
  description: "OAuth 2.1 远程 MCP 授权表（客户端、授权请求、授权码与刷新令牌）",
  migrate(db: DatabaseSync) {
    db.exec(MCP_OAUTH_DDL);
  },
};
