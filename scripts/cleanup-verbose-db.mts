/**
 * CLI cleanup script: drops legacy `verbose_*` triggers and `relay_verbose_details` /
 * `relay_production_verbose` tables from `data/relay.db` (or `RELAY_DB_PATH`), then
 * checkpoints WAL and runs `VACUUM` if no external server holds an exclusive lock.
 *
 * Usage: node --experimental-strip-types scripts/cleanup-verbose-db.mts
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const requireServer = createRequire(path.join(root, "server/package.json"));
const Database = requireServer("better-sqlite3");

const dbFile = process.env.RELAY_DB_PATH?.trim()
  ? path.resolve(process.env.RELAY_DB_PATH.trim())
  : path.join(root, "data", "relay.db");

if (!fs.existsSync(dbFile)) {
  console.error(`Database not found: ${dbFile}`);
  process.exit(1);
}

const sizeBefore = fs.statSync(dbFile).size;
console.log(`[cleanup] target=${dbFile} sizeBefore=${(sizeBefore / (1024 * 1024)).toFixed(2)} MB`);

const db = new Database(dbFile);
db.pragma("busy_timeout = 5000");

try {
  const triggers = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'verbose\\_%' ESCAPE '\\'",
    )
    .all() as Array<{ name: string }>;

  for (const trg of triggers) {
    db.exec(`DROP TRIGGER IF EXISTS "${trg.name.replace(/"/g, "\"\"")}"`);
    console.log(`[cleanup] dropped trigger ${trg.name}`);
  }

  const hasDetails = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_verbose_details'").get(),
  );
  const hasJournal = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_production_verbose'").get(),
  );

  if (process.argv.includes("--empty-only")) {
    if (hasDetails) {
      const info = db.prepare("DELETE FROM relay_verbose_details").run();
      console.log(`[cleanup] emptied relay_verbose_details (${info.changes} rows)`);
    }
    if (hasJournal) {
      const info = db.prepare("DELETE FROM relay_production_verbose").run();
      console.log(`[cleanup] emptied relay_production_verbose (${info.changes} rows)`);
    }
  } else if (process.argv.includes("--keep-journal-table")) {
    if (hasDetails) {
      db.exec("DROP TABLE IF EXISTS relay_verbose_details");
      console.log("[cleanup] dropped table relay_verbose_details");
    }
    if (hasJournal) {
      const info = db.prepare("DELETE FROM relay_production_verbose").run();
      console.log(`[cleanup] emptied relay_production_verbose (${info.changes} rows)`);
    }
  } else {
    if (hasDetails) {
      db.exec("DROP TABLE IF EXISTS relay_verbose_details");
      console.log("[cleanup] dropped table relay_verbose_details");
    }
    if (hasJournal) {
      db.exec("DROP TABLE IF EXISTS relay_production_verbose");
      console.log("[cleanup] dropped table relay_production_verbose");
    }
  }

  try {
    const walRes = db.pragma("wal_checkpoint(TRUNCATE)");
    console.log("[cleanup] wal_checkpoint(TRUNCATE):", JSON.stringify(walRes));
  } catch (err) {
    console.warn("[cleanup] wal_checkpoint failed:", err instanceof Error ? err.message : String(err));
  }

  try {
    db.exec("VACUUM");
    console.log("[cleanup] VACUUM succeeded");
  } catch (err) {
    console.warn(
      "[cleanup] VACUUM skipped (database locked by running server?):",
      err instanceof Error ? err.message : String(err),
    );
    process.exitCode = 2;
  }
} finally {
  db.close();
}

const sizeAfter = fs.statSync(dbFile).size;
console.log(`[cleanup] sizeAfter=${(sizeAfter / (1024 * 1024)).toFixed(2)} MB`);
