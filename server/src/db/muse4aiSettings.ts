import type Database from "better-sqlite3";

export function migrateMuse4aiSettings(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_muse4ai_settings (
      owner_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}
