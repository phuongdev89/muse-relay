import type Database from "better-sqlite3";

export function initMuse4aiPrivateSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_muse4ai_private_turns (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      thread_id TEXT REFERENCES relay_conversations(id) ON DELETE CASCADE,
      recipient TEXT NOT NULL,
      account TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      client_request_id TEXT NOT NULL,
      params TEXT NOT NULL,
      attachment_ids TEXT,
      remote_job_id TEXT,
      remote_conversation_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'done', 'failed')),
      output TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      next_poll_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS relay_muse4ai_private_timeline_idx
      ON relay_muse4ai_private_turns (owner_id, thread_id, recipient, created_at, id);
    CREATE INDEX IF NOT EXISTS relay_muse4ai_private_due_idx
      ON relay_muse4ai_private_turns (next_poll_ms, created_at, id)
      WHERE status IN ('pending', 'claimed');
    CREATE UNIQUE INDEX IF NOT EXISTS relay_muse4ai_private_active_idx
      ON relay_muse4ai_private_turns (owner_id, recipient, COALESCE(thread_id, ''))
      WHERE status IN ('pending', 'claimed');
    CREATE UNIQUE INDEX IF NOT EXISTS relay_muse4ai_private_request_idx
      ON relay_muse4ai_private_turns (owner_id, recipient, COALESCE(thread_id, ''), client_request_id);
    CREATE VIEW IF NOT EXISTS relay_private_timeline_messages AS
      SELECT id, owner_id, recipient, action, params, status, attempts, created_at,
        expires_at, claim_expires_at, claim_muse_id, json_extract(params, '$.thread_id') AS thread_id,
        NULL AS transport, NULL AS transport_note
      FROM relay_messages
      UNION ALL
      SELECT id, owner_id, recipient, 'chat', params,
        CASE status WHEN 'claimed' THEN 'processing' ELSE status END,
        0, created_at, NULL, NULL, NULL, thread_id, 'muse4ai',
        CASE WHEN status IN ('pending', 'claimed') THEN error END
      FROM relay_muse4ai_private_turns;
  `);
}
