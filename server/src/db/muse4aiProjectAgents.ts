import type Database from "better-sqlite3";

export function migrateMuse4aiProjectAgents(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_m4a_project_rosters (
      project_id TEXT PRIMARY KEY REFERENCES relay_projects(id) ON DELETE CASCADE,
      account_ids_json TEXT NOT NULL
    )
  `);
}

export function readMuse4aiProjectRoster(db: Database.Database, projectId: string): Set<string> | null {
  const row = db.prepare("SELECT account_ids_json FROM relay_m4a_project_rosters WHERE project_id = ?")
    .get(projectId) as { account_ids_json: string } | undefined;
  return row ? new Set<string>(JSON.parse(row.account_ids_json)) : null;
}

export function writeMuse4aiProjectRoster(db: Database.Database, projectId: string, ids: string[]): void {
  db.prepare(`
    INSERT INTO relay_m4a_project_rosters (project_id, account_ids_json) VALUES (?, ?)
    ON CONFLICT(project_id) DO UPDATE SET account_ids_json = excluded.account_ids_json
  `).run(projectId, JSON.stringify(ids));
}
