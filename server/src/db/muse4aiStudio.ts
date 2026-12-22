import type Database from "better-sqlite3";
import { legacyHelperEnabled } from "../env.js";

export function migrateMuse4aiStudioRoster(db: Database.Database): void {
  db.transaction(() => {
    const columns = db.prepare("PRAGMA table_info(relay_tool_projects)").all() as { name: string }[];
    if (!columns.some(({ name }) => name === "m4a_account_ids_json")) {
      // NULL means all accounts in this owner's current Muse4AI directory.
      db.exec("ALTER TABLE relay_tool_projects ADD COLUMN m4a_account_ids_json TEXT");
    }

    if (legacyHelperEnabled) return;
    // An empty M4A roster requires a new selection. NULL would allow every account.
    db.exec(`
      UPDATE relay_tool_projects
      SET m4a_account_ids_json = COALESCE(m4a_account_ids_json, '[]'),
          muse_recipients_json = '[]',
          rr_cursors_json = '{"image":0,"video":0,"chat":0}'
      WHERE muse_recipients_json <> '[]';

      UPDATE relay_cinema_managers
      SET controller_recipient = NULL,
          secondary_controller_recipient = NULL,
          enabled = CASE WHEN controller_recipient IS NOT NULL THEN 0 ELSE enabled END,
          status = CASE WHEN status = 'running' THEN 'paused' ELSE status END
      WHERE controller_recipient IS NOT NULL OR secondary_controller_recipient IS NOT NULL OR status = 'running';
    `);
  }).immediate();
}
