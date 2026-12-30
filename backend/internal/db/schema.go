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
