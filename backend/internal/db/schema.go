package db

// LatestVersion matches server/migrations/index.ts LATEST_VERSION.
const LatestVersion = 23

// CoreDDL defines all baseline tables and indexes created for a fresh notes.sqlite.
// Column names, constraints, defaults, and index names match the TypeScript Store
// byte-for-byte so existing databases open seamlessly without conversion.
const CoreDDL = `
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  handle TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  password TEXT NOT NULL,
  site_role TEXT NOT NULL,
  created_at TEXT,
  storage_limit INTEGER,
  team_creation_limit INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0,
  disabled_at TEXT,
  last_login_at TEXT,
  last_active_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions(
  hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires INTEGER NOT NULL,
  token_id TEXT,
  embed_origin TEXT,
  created_at TEXT,
  last_seen_at TEXT,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS spaces(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS members(
  space_id TEXT NOT NULL REFERENCES spaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  PRIMARY KEY(space_id, user_id)
);

CREATE TABLE IF NOT EXISTS invitations(
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  inviter_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invitations_user ON invitations(user_id, status);

CREATE TABLE IF NOT EXISTS records(
  scope TEXT NOT NULL,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY(scope, collection, id)
);
CREATE INDEX IF NOT EXISTS records_page ON records(scope, collection, json_extract(value, '$.page'));
CREATE INDEX IF NOT EXISTS records_parent ON records(scope, collection, json_extract(value, '$.parent_id'));
CREATE INDEX IF NOT EXISTS records_memo_kind ON records(scope, collection, json_extract(value, '$.kind'), json_extract(value, '$.created_at'));
CREATE INDEX IF NOT EXISTS records_todo_completed ON records(scope, collection, json_extract(value, '$.kind'), json_extract(value, '$.completed_at'));

CREATE TABLE IF NOT EXISTS tokens(
  id TEXT PRIMARY KEY,
  hash TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  display_name TEXT,
  avatar TEXT,
  access TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  embed INTEGER NOT NULL DEFAULT 0,
  admin_read INTEGER NOT NULL DEFAULT 0,
  allowed_scopes TEXT,
  device_id TEXT,
  device_name TEXT,
  webhook_url TEXT,
  webhook_secret TEXT,
  webhook_events TEXT NOT NULL DEFAULT '["chat.mention"]',
  webhook_enabled INTEGER NOT NULL DEFAULT 0,
  webhook_shared_trigger INTEGER NOT NULL DEFAULT 1,
  webhook_fail_count INTEGER NOT NULL DEFAULT 0,
  webhook_paused_reason TEXT,
  webhook_last_status INTEGER,
  webhook_last_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tokens_device ON tokens(user_id, device_id);

CREATE TABLE IF NOT EXISTS token_events(
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES tokens(id),
  action TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_title TEXT NOT NULL,
  version_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS token_events_token ON token_events(token_id, created_at);

CREATE TABLE IF NOT EXISTS shares(
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  slug TEXT,
  user_id TEXT NOT NULL REFERENCES users(id),
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  allow_join INTEGER NOT NULL DEFAULT 1,
  chat_mode TEXT NOT NULL DEFAULT 'open',
  presentation TEXT NOT NULL DEFAULT 'share'
);

CREATE TABLE IF NOT EXISTS requests(
  user_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT,
  PRIMARY KEY(user_id, request_id)
);

CREATE TABLE IF NOT EXISTS agent_auth_requests(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  display_name TEXT,
  avatar TEXT,
  avatar_data TEXT,
  requested_scopes TEXT,
  device_id TEXT,
  device_name TEXT,
  access TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  user_id TEXT REFERENCES users(id),
  token_id TEXT REFERENCES tokens(id),
  granted_token TEXT,
  webhook_url TEXT,
  webhook_events TEXT,
  granted_webhook_secret TEXT,
  created_at TEXT NOT NULL,
  expires INTEGER NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_auth_requests_status ON agent_auth_requests(status);

CREATE TABLE IF NOT EXISTS files(
  scope TEXT NOT NULL,
  path TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT,
  PRIMARY KEY(scope, path)
);

CREATE TABLE IF NOT EXISTS avatars(
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  path TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_bases(
  space_id TEXT PRIMARY KEY REFERENCES spaces(id),
  home_page_id TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL,
  archived INTEGER NOT NULL CHECK(archived IN (0, 1)),
  sort TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  created_at TEXT NOT NULL,
  storage_limit INTEGER
);

CREATE TABLE IF NOT EXISTS site_settings(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_identities(
  provider TEXT NOT NULL,
  provider_user_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  login TEXT NOT NULL,
  PRIMARY KEY(provider, provider_user_id),
  UNIQUE(user_id, provider)
);

CREATE TABLE IF NOT EXISTS import_jobs(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  result TEXT,
  done INTEGER NOT NULL,
  total INTEGER NOT NULL,
  created INTEGER NOT NULL,
  target_scope TEXT,
  parent_id TEXT,
  title TEXT,
  total_bytes INTEGER,
  part_size INTEGER,
  part_count INTEGER,
  received_parts TEXT,
  uploaded_bytes INTEGER,
  sha256 TEXT,
  archive_path TEXT,
  options_json TEXT,
  actor_json TEXT,
  updated_at INTEGER,
  dismissed INTEGER NOT NULL DEFAULT 0
);
`

const PurgeQueueDDL = `
CREATE TABLE IF NOT EXISTS purge_queue(
  scope TEXT NOT NULL,
  root_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(scope, root_id)
);
`

const DeltaDDL = `
CREATE TABLE IF NOT EXISTS record_seq(
  scope TEXT NOT NULL,
  collection TEXT NOT NULL,
  seq INTEGER NOT NULL,
  pruned_before INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope, collection)
);
CREATE TABLE IF NOT EXISTS record_changes(
  scope TEXT NOT NULL,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope, collection, id)
);
CREATE INDEX IF NOT EXISTS record_changes_seq ON record_changes(scope, collection, seq);
`

const DeltaTriggers = `
DROP TRIGGER IF EXISTS record_seq_insert;
DROP TRIGGER IF EXISTS record_seq_update;
DROP TRIGGER IF EXISTS record_seq_delete;
CREATE TRIGGER record_seq_insert AFTER INSERT ON records BEGIN
  UPDATE record_seq SET seq=seq+1 WHERE scope=NEW.scope AND collection=NEW.collection;
  INSERT INTO record_seq(scope,collection,seq) SELECT NEW.scope,NEW.collection,1
    WHERE NOT EXISTS(SELECT 1 FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection);
  UPDATE record_changes SET seq=(SELECT seq FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection), deleted=0
    WHERE scope=NEW.scope AND collection=NEW.collection AND id=NEW.id;
  INSERT INTO record_changes SELECT NEW.scope,NEW.collection,NEW.id,(SELECT seq FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection),0
    WHERE NOT EXISTS(SELECT 1 FROM record_changes WHERE scope=NEW.scope AND collection=NEW.collection AND id=NEW.id);
END;
CREATE TRIGGER record_seq_update AFTER UPDATE ON records BEGIN
  UPDATE record_seq SET seq=seq+1 WHERE scope=NEW.scope AND collection=NEW.collection;
  INSERT INTO record_seq(scope,collection,seq) SELECT NEW.scope,NEW.collection,1
    WHERE NOT EXISTS(SELECT 1 FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection);
  UPDATE record_changes SET seq=(SELECT seq FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection), deleted=0
    WHERE scope=NEW.scope AND collection=NEW.collection AND id=NEW.id;
  INSERT INTO record_changes SELECT NEW.scope,NEW.collection,NEW.id,(SELECT seq FROM record_seq WHERE scope=NEW.scope AND collection=NEW.collection),0
    WHERE NOT EXISTS(SELECT 1 FROM record_changes WHERE scope=NEW.scope AND collection=NEW.collection AND id=NEW.id);
END;
CREATE TRIGGER record_seq_delete AFTER DELETE ON records BEGIN
  UPDATE record_seq SET seq=seq+1 WHERE scope=OLD.scope AND collection=OLD.collection;
  INSERT INTO record_seq(scope,collection,seq) SELECT OLD.scope,OLD.collection,1
    WHERE NOT EXISTS(SELECT 1 FROM record_seq WHERE scope=OLD.scope AND collection=OLD.collection);
  UPDATE record_changes SET seq=(SELECT seq FROM record_seq WHERE scope=OLD.scope AND collection=OLD.collection), deleted=1
    WHERE scope=OLD.scope AND collection=OLD.collection AND id=OLD.id;
  INSERT INTO record_changes SELECT OLD.scope,OLD.collection,OLD.id,(SELECT seq FROM record_seq WHERE scope=OLD.scope AND collection=OLD.collection),1
    WHERE NOT EXISTS(SELECT 1 FROM record_changes WHERE scope=OLD.scope AND collection=OLD.collection AND id=OLD.id);
END;
`

const ScopeUsageDDL = `
CREATE TABLE IF NOT EXISTS scope_usage(
  scope TEXT PRIMARY KEY,
  records_bytes INTEGER NOT NULL DEFAULT 0,
  docs_bytes INTEGER NOT NULL DEFAULT 0,
  archives_bytes INTEGER NOT NULL DEFAULT 0
);
`

const ScopeUsageTriggers = `
DROP TRIGGER IF EXISTS scope_usage_records_insert;
DROP TRIGGER IF EXISTS scope_usage_records_update;
DROP TRIGGER IF EXISTS scope_usage_records_delete;
DROP TRIGGER IF EXISTS scope_usage_docs_insert;
DROP TRIGGER IF EXISTS scope_usage_docs_update;
DROP TRIGGER IF EXISTS scope_usage_docs_delete;
DROP TRIGGER IF EXISTS scope_usage_archives_insert;
DROP TRIGGER IF EXISTS scope_usage_archives_update;
DROP TRIGGER IF EXISTS scope_usage_archives_delete;

CREATE TRIGGER scope_usage_records_insert AFTER INSERT ON records BEGIN
  UPDATE scope_usage SET records_bytes = records_bytes + COALESCE(LENGTH(NEW.value), 0) WHERE scope = NEW.scope;
  INSERT INTO scope_usage(scope, records_bytes) SELECT NEW.scope, COALESCE(LENGTH(NEW.value), 0)
    WHERE NOT EXISTS(SELECT 1 FROM scope_usage WHERE scope = NEW.scope);
END;
CREATE TRIGGER scope_usage_records_update AFTER UPDATE ON records BEGIN
  UPDATE scope_usage SET records_bytes = MAX(0, records_bytes - COALESCE(LENGTH(OLD.value), 0)) WHERE scope = OLD.scope;
  UPDATE scope_usage SET records_bytes = records_bytes + COALESCE(LENGTH(NEW.value), 0) WHERE scope = NEW.scope;
  INSERT INTO scope_usage(scope, records_bytes) SELECT NEW.scope, COALESCE(LENGTH(NEW.value), 0)
    WHERE NOT EXISTS(SELECT 1 FROM scope_usage WHERE scope = NEW.scope);
END;
CREATE TRIGGER scope_usage_records_delete AFTER DELETE ON records BEGIN
  UPDATE scope_usage SET records_bytes = MAX(0, records_bytes - COALESCE(LENGTH(OLD.value), 0)) WHERE scope = OLD.scope;
END;
`

const SemanticCollabDDL = `
CREATE TABLE IF NOT EXISTS collaboration_pages(
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  pruned_before INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope, page_id)
);
CREATE TABLE IF NOT EXISTS collaboration_ops(
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  epoch TEXT NOT NULL,
  request_id TEXT,
  actor_id TEXT,
  ops TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(scope, page_id, seq)
);
CREATE INDEX IF NOT EXISTS collaboration_ops_created ON collaboration_ops(scope, page_id, created_at);
`

const MCPOAuthDDL = `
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
`

const ShareJoinRequestsDDL = `
CREATE TABLE IF NOT EXISTS share_join_requests(
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  page_id TEXT NOT NULL,
  requester_id TEXT NOT NULL REFERENCES users(id),
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  granted_role TEXT,
  resolved_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires INTEGER NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_share_join_owner_status ON share_join_requests(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_share_join_requester_page ON share_join_requests(requester_id, page_id, status);
CREATE INDEX IF NOT EXISTS idx_share_join_share ON share_join_requests(share_id, status);
`

const PageChatDDL = `
CREATE TABLE IF NOT EXISTS page_messages(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  author_user_id TEXT NOT NULL,
  author_token_id TEXT,
  author_name TEXT NOT NULL,
  author_avatar TEXT,
  source TEXT NOT NULL DEFAULT 'workspace',
  body TEXT NOT NULL DEFAULT '',
  mentions_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  reply_to_id TEXT,
  quote_block_id TEXT,
  quote_preview TEXT,
  quote_snapshot_json TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  pinned_at TEXT,
  pinned_by TEXT,
  edited_at TEXT,
  agent_hop INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_page_messages_scope_page_created ON page_messages(scope, page_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_page_messages_scope_page_pinned ON page_messages(scope, page_id, pinned, pinned_at);
CREATE INDEX IF NOT EXISTS idx_page_messages_scope_created ON page_messages(scope, created_at);

CREATE TABLE IF NOT EXISTS page_message_reactions(
  message_id TEXT NOT NULL REFERENCES page_messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_page_message_reactions_msg ON page_message_reactions(message_id);

CREATE TABLE IF NOT EXISTS page_chat_reads(
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  last_read_at TEXT NOT NULL,
  last_read_message_id TEXT,
  PRIMARY KEY(user_id, scope, page_id)
);
CREATE INDEX IF NOT EXISTS idx_page_chat_reads_user ON page_chat_reads(user_id, scope);
`

const WebhooksDDL = `
CREATE TABLE IF NOT EXISTS webhook_deliveries(
  id TEXT PRIMARY KEY,
  token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT '',
  page_id TEXT NOT NULL DEFAULT '',
  message_id TEXT,
  target_url TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  duration_ms INTEGER,
  error_message TEXT,
  response_excerpt TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_token ON webhook_deliveries(token_id, created_at DESC);
`

const AdminGovernanceDDL = `
CREATE TABLE IF NOT EXISTS login_events(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_events_user ON login_events(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_events_created ON login_events(created_at DESC);

CREATE TABLE IF NOT EXISTS user_daily_activity(
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  web_hits INTEGER NOT NULL DEFAULT 0,
  agent_hits INTEGER NOT NULL DEFAULT 0,
  last_at TEXT NOT NULL,
  PRIMARY KEY(user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_user_daily_activity_day ON user_daily_activity(day);

CREATE TABLE IF NOT EXISTS admin_audit_logs(
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_handle TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_label TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);
`

const AgentEventsDDL = `
CREATE TABLE IF NOT EXISTS agent_events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  scope TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  actor_token_id TEXT,
  target_token_id TEXT,
  resource_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_events_scope_seq ON agent_events(scope, seq);
CREATE INDEX IF NOT EXISTS idx_agent_events_type_seq ON agent_events(event_type, seq);
CREATE INDEX IF NOT EXISTS idx_agent_events_created ON agent_events(created_at);
`

const PeerIdentityDDL = `
CREATE TABLE IF NOT EXISTS user_identity_keys(
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_identities(
  public_key_hash TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issuer_origin TEXT NOT NULL,
  remote_handle TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_peer_identities_user ON peer_identities(user_id);
`

const PublicShareSiteIndexDDL = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_shares_slug ON shares(slug) WHERE slug IS NOT NULL;
`

const RemoteMountsDDL = `
CREATE TABLE IF NOT EXISTS space_mount_links(
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE NOT NULL,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  root_page_id TEXT,
  space_kind TEXT NOT NULL DEFAULT 'space' CHECK(space_kind IN ('knowledge_base', 'database', 'space')),
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  default_role TEXT NOT NULL DEFAULT 'editor' CHECK(default_role IN ('editor', 'viewer')),
  require_approval INTEGER NOT NULL DEFAULT 1 CHECK(require_approval IN (0, 1)),
  allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_space_mount_links_space ON space_mount_links(space_id);

CREATE TABLE IF NOT EXISTS mount_join_requests(
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES space_mount_links(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_origin TEXT NOT NULL,
  peer_public_key_hash TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected', 'cancelled', 'revoked')),
  granted_role TEXT CHECK(granted_role IN ('editor', 'viewer')),
  resolved_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires INTEGER NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mount_join_requests_owner ON mount_join_requests(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_mount_join_requests_space ON mount_join_requests(space_id, status);

CREATE TABLE IF NOT EXISTS mount_grants(
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  link_id TEXT REFERENCES space_mount_links(id) ON DELETE SET NULL,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_origin TEXT NOT NULL,
  peer_public_key_hash TEXT NOT NULL,
  allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mount_grants_space_user ON mount_grants(space_id, user_id);
CREATE INDEX IF NOT EXISTS idx_mount_grants_peer_origin ON mount_grants(peer_origin, revoked_at);

CREATE TABLE IF NOT EXISTS remote_mounts(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  remote_origin TEXT NOT NULL,
  remote_space_id TEXT NOT NULL,
  remote_root_page_id TEXT,
  space_name TEXT NOT NULL,
  space_kind TEXT NOT NULL DEFAULT 'space' CHECK(space_kind IN ('knowledge_base', 'database', 'space')),
  remote_role TEXT NOT NULL DEFAULT 'editor' CHECK(remote_role IN ('owner', 'admin', 'editor', 'viewer')),
  remote_user_id TEXT NOT NULL,
  mount_token TEXT NOT NULL,
  allow_agent INTEGER NOT NULL DEFAULT 0 CHECK(allow_agent IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, remote_origin, remote_space_id)
);
CREATE INDEX IF NOT EXISTS idx_remote_mounts_user ON remote_mounts(user_id);
`

const AppConnectionsDDL = `
CREATE TABLE IF NOT EXISTS app_connections (
  id TEXT PRIMARY KEY,
  app_page_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  methods_json TEXT NOT NULL,
  headers_json TEXT NOT NULL,
  allow_public INTEGER NOT NULL DEFAULT 0,
  cache_seconds INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL DEFAULT 15000,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(app_page_id, name)
);
CREATE INDEX IF NOT EXISTS idx_app_connections_app ON app_connections(app_page_id, scope);

CREATE TABLE IF NOT EXISTS app_sync_jobs (
  id TEXT PRIMARY KEY,
  app_page_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  connection_name TEXT NOT NULL,
  path TEXT NOT NULL,
  method TEXT NOT NULL DEFAULT 'GET',
  body_json TEXT,
  database_id TEXT NOT NULL,
  mapping_json TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL DEFAULT 5,
  enabled INTEGER NOT NULL DEFAULT 1,
  owner_user_id TEXT NOT NULL,
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_summary TEXT,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_sync_jobs_app ON app_sync_jobs(app_page_id, scope);
CREATE INDEX IF NOT EXISTS idx_app_sync_jobs_due ON app_sync_jobs(enabled, next_run_at);
`

const AgentRunnersDDL = `
CREATE TABLE IF NOT EXISTS runner_agents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  agent_key TEXT NOT NULL,
  adapter TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT 'spark',
  protocol TEXT NOT NULL DEFAULT 'acp',
  shared_trigger INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(user_id, device_id, agent_key)
);
CREATE INDEX IF NOT EXISTS idx_runner_agents_user ON runner_agents(user_id);
`

const SearchIndexDDL = `
CREATE TABLE IF NOT EXISTS search_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_cursors(
  scope TEXT NOT NULL,
  collection TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(scope, collection)
);

CREATE TABLE IF NOT EXISTS search_pages(
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'document',
  parent_id TEXT,
  share_space_id TEXT,
  icon TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  purging INTEGER NOT NULL DEFAULT 0,
  shelved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  completed_at TEXT,
  title TEXT NOT NULL DEFAULT '',
  folded_title TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  folded_tags TEXT NOT NULL DEFAULT '',
  linked_page_ids_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY(scope, page_id)
);
CREATE INDEX IF NOT EXISTS search_pages_scope_kind ON search_pages(scope, kind);
CREATE INDEX IF NOT EXISTS search_pages_page_id ON search_pages(page_id);

CREATE TABLE IF NOT EXISTS search_blocks(
  rowid INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  record_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  block_id TEXT NOT NULL,
  folded_text TEXT NOT NULL DEFAULT '',
  file_name_folded TEXT NOT NULL DEFAULT '',
  UNIQUE(scope, record_id)
);
CREATE INDEX IF NOT EXISTS search_blocks_page ON search_blocks(scope, page_id);

CREATE VIRTUAL TABLE IF NOT EXISTS search_blocks_fts USING fts5(
  folded_text,
  file_name_folded,
  content='search_blocks',
  content_rowid='rowid',
  tokenize='trigram case_sensitive 1'
);

CREATE TABLE IF NOT EXISTS search_refs(
  scope TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  ref_page_id TEXT NOT NULL,
  PRIMARY KEY(scope, source_kind, source_id, ref_page_id)
);
CREATE INDEX IF NOT EXISTS search_refs_target ON search_refs(ref_page_id, scope);
CREATE INDEX IF NOT EXISTS search_refs_source ON search_refs(scope, source_kind, source_id);

CREATE TABLE IF NOT EXISTS search_chat(
  rowid INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  page_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT '',
  folded_text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS search_chat_scope_page ON search_chat(scope, page_id, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS search_chat_fts USING fts5(
  folded_text,
  content='search_chat',
  content_rowid='rowid',
  tokenize='trigram case_sensitive 1'
);

CREATE TABLE IF NOT EXISTS search_chat_queue(
  message_id TEXT PRIMARY KEY,
  deleted INTEGER NOT NULL DEFAULT 0
);
`

const SearchIndexTriggers = `
DROP TRIGGER IF EXISTS search_blocks_fts_ai;
DROP TRIGGER IF EXISTS search_blocks_fts_ad;
DROP TRIGGER IF EXISTS search_blocks_fts_au;
CREATE TRIGGER search_blocks_fts_ai AFTER INSERT ON search_blocks BEGIN
  INSERT INTO search_blocks_fts(rowid, folded_text, file_name_folded)
  VALUES (new.rowid, new.folded_text, new.file_name_folded);
END;
CREATE TRIGGER search_blocks_fts_ad AFTER DELETE ON search_blocks BEGIN
  INSERT INTO search_blocks_fts(search_blocks_fts, rowid, folded_text, file_name_folded)
  VALUES ('delete', old.rowid, old.folded_text, old.file_name_folded);
END;
CREATE TRIGGER search_blocks_fts_au AFTER UPDATE OF folded_text, file_name_folded ON search_blocks BEGIN
  INSERT INTO search_blocks_fts(search_blocks_fts, rowid, folded_text, file_name_folded)
  VALUES ('delete', old.rowid, old.folded_text, old.file_name_folded);
  INSERT INTO search_blocks_fts(rowid, folded_text, file_name_folded)
  VALUES (new.rowid, new.folded_text, new.file_name_folded);
END;

DROP TRIGGER IF EXISTS search_chat_fts_ai;
DROP TRIGGER IF EXISTS search_chat_fts_ad;
DROP TRIGGER IF EXISTS search_chat_fts_au;
CREATE TRIGGER search_chat_fts_ai AFTER INSERT ON search_chat BEGIN
  INSERT INTO search_chat_fts(rowid, folded_text) VALUES (new.rowid, new.folded_text);
END;
CREATE TRIGGER search_chat_fts_ad AFTER DELETE ON search_chat BEGIN
  INSERT INTO search_chat_fts(search_chat_fts, rowid, folded_text) VALUES ('delete', old.rowid, old.folded_text);
END;
CREATE TRIGGER search_chat_fts_au AFTER UPDATE OF folded_text ON search_chat BEGIN
  INSERT INTO search_chat_fts(search_chat_fts, rowid, folded_text) VALUES ('delete', old.rowid, old.folded_text);
  INSERT INTO search_chat_fts(rowid, folded_text) VALUES (new.rowid, new.folded_text);
END;

DROP TRIGGER IF EXISTS search_page_messages_ai;
DROP TRIGGER IF EXISTS search_page_messages_au;
DROP TRIGGER IF EXISTS search_page_messages_ad;
CREATE TRIGGER search_page_messages_ai AFTER INSERT ON page_messages BEGIN
  UPDATE search_chat_queue SET deleted=0 WHERE message_id=NEW.id;
  INSERT INTO search_chat_queue(message_id, deleted) SELECT NEW.id, 0
    WHERE NOT EXISTS(SELECT 1 FROM search_chat_queue WHERE message_id=NEW.id);
END;
CREATE TRIGGER search_page_messages_au AFTER UPDATE OF scope, page_id, body, quote_preview ON page_messages BEGIN
  UPDATE search_chat_queue SET deleted=0 WHERE message_id=NEW.id;
  INSERT INTO search_chat_queue(message_id, deleted) SELECT NEW.id, 0
    WHERE NOT EXISTS(SELECT 1 FROM search_chat_queue WHERE message_id=NEW.id);
END;
CREATE TRIGGER search_page_messages_ad AFTER DELETE ON page_messages BEGIN
  UPDATE search_chat_queue SET deleted=1 WHERE message_id=OLD.id;
  INSERT INTO search_chat_queue(message_id, deleted) SELECT OLD.id, 1
    WHERE NOT EXISTS(SELECT 1 FROM search_chat_queue WHERE message_id=OLD.id);
END;
`
