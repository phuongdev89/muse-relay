import type Database from "better-sqlite3";

export function migrateDeskProduction(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_desk_production_sessions (
      project_id TEXT PRIMARY KEY REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      id TEXT NOT NULL UNIQUE,
      launch_id TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      group_id TEXT REFERENCES relay_groups(id) ON DELETE SET NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'stop_pending', 'stopped')),
      expires_ms INTEGER NOT NULL,
      challenge TEXT,
      previous_challenge TEXT,
      command_sequence INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS relay_desk_production_launches (
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      launch_id TEXT NOT NULL,
      PRIMARY KEY (project_id, launch_id)
    );

    CREATE TABLE IF NOT EXISTS relay_desk_production_commands (
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('pause', 'resume', 'stop')),
      requested_ms INTEGER NOT NULL,
      resolved_ms INTEGER,
      PRIMARY KEY (project_id, session_id, sequence)
    );

    CREATE TABLE IF NOT EXISTS relay_desk_production_inbox (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES relay_tool_projects(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      group_id TEXT NOT NULL REFERENCES relay_groups(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      can_produce INTEGER NOT NULL CHECK (can_produce IN (0, 1)),
      authorized_sequence INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      claimed_ms INTEGER,
      completed_ms INTEGER,
      paused_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS relay_desk_production_message_effects (
      message_id TEXT NOT NULL REFERENCES relay_desk_production_inbox(id) ON DELETE CASCADE,
      request_hash TEXT NOT NULL,
      PRIMARY KEY (message_id, request_hash)
    );

    CREATE INDEX IF NOT EXISTS idx_relay_desk_production_inbox
      ON relay_desk_production_inbox(session_id, created_at, id);
  `);
}
