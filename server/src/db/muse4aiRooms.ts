import type Database from "better-sqlite3";

export function migrateMuse4aiRooms(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_m4a_rooms (
      group_id TEXT PRIMARY KEY REFERENCES relay_groups(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS relay_m4a_room_members (
      group_id TEXT NOT NULL REFERENCES relay_m4a_rooms(group_id) ON DELETE CASCADE,
      account_id TEXT NOT NULL COLLATE NOCASE,
      name TEXT NOT NULL,
      PRIMARY KEY (group_id, account_id)
    );
    CREATE TABLE IF NOT EXISTS relay_v3_room_posts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      sender_kind TEXT NOT NULL CHECK (sender_kind IN ('owner', 'muse')),
      sender_name TEXT NOT NULL,
      sender_recipient TEXT,
      turn INTEGER NOT NULL,
      chain_id TEXT NOT NULL,
      text TEXT NOT NULL,
      params TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relay_v3_room_posts_group_idx
      ON relay_v3_room_posts(group_id, owner_id, seq);

    CREATE TABLE IF NOT EXISTS relay_v3_room_deliveries (
      id TEXT PRIMARY KEY,
      post_seq INTEGER NOT NULL REFERENCES relay_v3_room_posts(seq) ON DELETE CASCADE,
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      name TEXT NOT NULL,
      account TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      refs TEXT NOT NULL,
      conversation_id TEXT,
      request_json TEXT,
      uploaded_refs TEXT NOT NULL DEFAULT '[]',
      job_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','processing','done','failed','blocked')),
      lease_token TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      result TEXT,
      error TEXT,
      finished_at TEXT,
      UNIQUE (post_seq, recipient)
    );
    CREATE INDEX IF NOT EXISTS relay_v3_room_deliveries_queue_idx
      ON relay_v3_room_deliveries(status, next_at, lease_until);
    CREATE INDEX IF NOT EXISTS relay_v3_room_deliveries_connection_idx
      ON relay_v3_room_deliveries(group_id, owner_id, connection_id);
    CREATE INDEX IF NOT EXISTS relay_v3_room_deliveries_pair_idx
      ON relay_v3_room_deliveries(group_id, owner_id, recipient, post_seq);

    CREATE TABLE IF NOT EXISTS relay_v3_room_pair_state (
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      account TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      delivered_through INTEGER NOT NULL,
      PRIMARY KEY (group_id, owner_id, recipient)
    );

    CREATE VIEW IF NOT EXISTS relay_room_timeline_posts AS
      SELECT message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at
        FROM relay_group_posts
      UNION ALL
      SELECT COALESCE(d.id, p.id), p.group_id, p.owner_id, p.sender_kind, p.sender_name,
             p.turn, p.id, p.created_at
        FROM relay_v3_room_posts p
        LEFT JOIN relay_v3_room_deliveries d ON d.post_seq = p.seq
       WHERE d.id IS NOT NULL OR p.sender_kind = 'owner';

    CREATE VIEW IF NOT EXISTS relay_room_timeline_messages AS
      SELECT id, owner_id, recipient, action, status, params, claim_muse_id, created_at
        FROM relay_messages
      UNION ALL
      SELECT COALESCE(d.id, p.id), p.owner_id, COALESCE(d.recipient, p.owner_id), 'chat',
             CASE WHEN d.status = 'blocked' THEN 'failed' ELSE COALESCE(d.status, 'done') END,
             CASE WHEN d.id IS NULL THEN json_set(p.params, '$.transport', 'muse4ai')
                  ELSE json_set(p.params, '$.transport', 'muse4ai', '$.reference_file_paths', json(d.refs)) END,
             NULL, p.created_at
        FROM relay_v3_room_posts p
        LEFT JOIN relay_v3_room_deliveries d ON d.post_seq = p.seq
       WHERE d.id IS NOT NULL OR p.sender_kind = 'owner';

    CREATE VIEW IF NOT EXISTS relay_room_timeline_results AS
      SELECT message_id, status, output, error, worker_chat_id, runner_id, muse_id, created_at
        FROM relay_results
      UNION ALL
      SELECT id, CASE WHEN status = 'done' THEN 'done' ELSE 'failed' END,
             result, error, NULL, NULL, NULL, finished_at
        FROM relay_v3_room_deliveries
       WHERE status IN ('done', 'failed', 'blocked');
  `);
  const columns = db.prepare("PRAGMA table_info(relay_v3_room_deliveries)").all() as { name: string }[];
  if (!columns.some(({ name }) => name === "native")) {
    db.exec("ALTER TABLE relay_v3_room_deliveries ADD COLUMN native INTEGER NOT NULL DEFAULT 0");
  }
}
