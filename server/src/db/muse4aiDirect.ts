import type Database from "better-sqlite3";

export function migrateMuse4aiDirect(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_m4a_direct_channels (
      owner_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      conversation_id TEXT,
      PRIMARY KEY (owner_id, agent_id)
    );
    CREATE TABLE IF NOT EXISTS relay_m4a_direct_turns (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'image', 'video')),
      attachments TEXT NOT NULL,
      account TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'failed')),
      remote_job_id TEXT,
      result TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      next_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE (owner_id, agent_id, request_id),
      FOREIGN KEY (owner_id, agent_id) REFERENCES relay_m4a_direct_channels ON DELETE CASCADE
    );
    DROP INDEX IF EXISTS relay_m4a_direct_active;
    CREATE INDEX IF NOT EXISTS relay_m4a_direct_channel_pending
      ON relay_m4a_direct_turns(owner_id, agent_id) WHERE state = 'pending';
    CREATE INDEX IF NOT EXISTS relay_m4a_direct_due
      ON relay_m4a_direct_turns(next_at) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS relay_m4a_direct_references (
      id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      PRIMARY KEY (id, owner_id, agent_id, connection_id)
    );
  `);
  const columns = db.prepare("PRAGMA table_info(relay_m4a_direct_turns)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "kind")) {
    db.exec(`ALTER TABLE relay_m4a_direct_turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'
      CHECK (kind IN ('chat', 'image', 'video'))`);
  }
}
