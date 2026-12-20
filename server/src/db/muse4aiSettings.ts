import type Database from "better-sqlite3";

export function migrateMuse4aiSettings(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_muse4ai_settings (
      owner_id TEXT PRIMARY KEY,
      origin TEXT NOT NULL,
      encrypted_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS relay_muse4ai_account_modes (
      owner_id TEXT NOT NULL,
      origin TEXT NOT NULL,
      account_id TEXT NOT NULL,
      chat INTEGER NOT NULL CHECK (chat IN (0, 1)),
      image INTEGER NOT NULL CHECK (image IN (0, 1)),
      video INTEGER NOT NULL CHECK (video IN (0, 1)),
      PRIMARY KEY (owner_id, origin, account_id)
    );
  `);
}
