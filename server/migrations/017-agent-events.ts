import type { DatabaseSync } from "node:sqlite";

export const AGENT_EVENTS_DDL = `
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
`;

/** Persistent bounded event log for Agent SSE streams and offline replay
 *  (covers chat, database rows, memos, and todos with monotonic `seq` cursors). */
export default {
  version: 17,
  description: "新增持久化 Agent 事件日志表（agent_events）以支持跨重启 SSE 游标续接与多类业务事件订阅",
  migrate(db: DatabaseSync) {
    db.exec(AGENT_EVENTS_DDL);
  },
};
