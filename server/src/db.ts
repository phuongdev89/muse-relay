// ---- Local SQLite store -----------------------------------------------------
// data/relay.db is the single authoritative local store for the Gateway:
// owner auth, API keys & usage metering, relay queues/messages/results, groups,
// conversations, patches, tool projects, and gateway file metadata.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { initSchema } from "./db/schema.js";

export { initSchema };

function resolveDbPath(): string {
  const override = process.env.RELAY_DB_PATH?.trim();
  if (override) return path.resolve(override);
  // tsx dev: server/src → <repo>/data; docker: server/dist → /app/data
  // (docker-compose mounts ./data:/app/data).
  return path.resolve(import.meta.dirname, "../../data/relay.db");
}

export const dbPath = resolveDbPath();
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");
db.pragma("synchronous = NORMAL");
db.pragma("foreign_keys = ON");

initSchema(db);

/**
 * Marks any leftover queued/running tool runs as failed on startup so
 * runs interrupted by a server crash or restart never remain stuck forever.
 */
export function failStaleToolRuns(): number {
  const res = db
    .prepare(
      "UPDATE relay_tool_runs SET status = 'failed', error = 'server_restarted', updated_at = ? WHERE status IN ('queued', 'running')",
    )
    .run(new Date().toISOString());
  return Number(res.changes);
}

/**
 * Marks any leftover running generation jobs as failed on startup so
 * jobs interrupted by a server crash or restart never remain stuck as running.
 */
export function failStaleGenerationJobs(): number {
  const res = db
    .prepare(
      "UPDATE relay_tool_generation_jobs SET status = 'failed', error = 'server_restarted', updated_at = ? WHERE status IN ('queued', 'running') AND desk_launch_json IS NULL",
    )
    .run(new Date().toISOString());
  return Number(res.changes);
}

const staleToolRuns = failStaleToolRuns();
if (staleToolRuns > 0) {
  console.warn(`[db] marked ${staleToolRuns} interrupted tool run(s) as failed`);
}

const staleGenerationJobs = failStaleGenerationJobs();
if (staleGenerationJobs > 0) {
  console.warn(
    `[db] marked ${staleGenerationJobs} interrupted generation job(s) as failed`,
  );
}

const staleOpenaiConvLocks = db
  .prepare(
    "UPDATE relay_openai_conversations SET active_job_id = NULL, updated_at = ? WHERE active_job_id IS NOT NULL",
  )
  .run(new Date().toISOString());
if (Number(staleOpenaiConvLocks.changes) > 0) {
  console.warn(
    `[db] cleared ${staleOpenaiConvLocks.changes} interrupted OpenAI conversation lock(s)`,
  );
}

// ---- usage insert (gateway metering, replaces the relay_api_usage POST) -----

export interface UsageInsert {
  ownerId: string;
  keyId: string;
  endpoint: string;
  model: string | null;
  status: number;
  latencyMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
  error: string | null;
}

const insertUsageStmt = db.prepare(`
  INSERT INTO relay_api_usage
    (id, owner_id, key_id, endpoint, model, status, latency_ms,
     prompt_tokens, completion_tokens, error, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/** Synchronous insert — single writer (this server process), safe inside the
 * response 'finish' handler. */
export function insertUsageRow(row: UsageInsert): void {
  insertUsageStmt.run(
    randomUUID(),
    row.ownerId,
    row.keyId,
    row.endpoint,
    row.model,
    row.status,
    row.latencyMs,
    row.promptTokens,
    row.completionTokens,
    row.error,
    new Date().toISOString(),
  );
}

// ---- last_used_at (local, throttled to one write per key per minute) --------

const LAST_USED_WRITE_INTERVAL_MS = 60_000;
const lastUsedWrites = new Map<string, number>();

export function touchKeyLastUsed(keyId: string): void {
  const nowMs = Date.now();
  if (nowMs - (lastUsedWrites.get(keyId) ?? 0) < LAST_USED_WRITE_INTERVAL_MS) {
    return;
  }
  lastUsedWrites.set(keyId, nowMs);
  try {
    db.prepare("UPDATE relay_api_keys SET last_used_at = ? WHERE id = ?").run(
      new Date(nowMs).toISOString(),
      keyId,
    );
  } catch (err) {
    console.error("last_used_at update failed:", err);
  }
}

// ---- nightly maintenance: prune usage > 90d + snapshot the DB file ----------

const USAGE_RETENTION_DAYS = 90;
const BACKUPS_TO_KEEP = 14;
const backupsDir = path.join(path.dirname(dbPath), "backups");

function pruneOldUsage(): number {
  const cutoff = new Date(
    Date.now() - USAGE_RETENTION_DAYS * 86_400_000,
  ).toISOString();
  return Number(
    db.prepare("DELETE FROM relay_api_usage WHERE created_at < ?").run(cutoff)
      .changes,
  );
}

async function backupNow(): Promise<string> {
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace(/T/, "-")
    .replace(/:/g, "");
  const dest = path.join(backupsDir, `relay-${stamp}.db`);
  await db.backup(dest);
  const backups = fs
    .readdirSync(backupsDir)
    .filter((name) => /^relay-\d{4}-\d{2}-\d{2}-\d{6}\.db$/.test(name))
    .sort();
  for (const stale of backups.slice(
    0,
    Math.max(0, backups.length - BACKUPS_TO_KEEP),
  )) {
    fs.rmSync(path.join(backupsDir, stale), { force: true });
  }
  return dest;
}

/** Boot + nightly: prune usage rows past retention, snapshot the DB file. */
export function startMaintenance(): void {
  const run = async (label: string): Promise<void> => {
    try {
      const pruned = pruneOldUsage();
      const dest = await backupNow();
      console.log(
        `[db] maintenance (${label}): pruned ${pruned} usage rows, backup -> ${dest}`,
      );
    } catch (err) {
      console.error(`[db] maintenance (${label}) failed:`, err);
    }
  };
  setTimeout(() => void run("boot"), 5_000).unref();
  setInterval(() => void run("nightly"), 24 * 3_600_000).unref();
}

/**
 * Deletes/detaches local SQLite records referencing a deleted Muse recipient
 * (tool runs and tool project member lists).
 */
export function cleanupMuseLocalData(ownerId: string, recipient: string): void {
  const normRec = recipient.trim().toLowerCase();
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare(
      "DELETE FROM relay_tool_runs WHERE owner_id = ? AND LOWER(recipient) = ?",
    ).run(ownerId, normRec);

    const projects = db
      .prepare("SELECT id, muse_recipients_json FROM relay_tool_projects WHERE owner_id = ?")
      .all(ownerId) as Array<{ id: string; muse_recipients_json: string }>;
    const upd = db.prepare(
      "UPDATE relay_tool_projects SET muse_recipients_json = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
    );
    for (const p of projects) {
      let list: unknown;
      try {
        list = JSON.parse(p.muse_recipients_json);
      } catch {
        continue;
      }
      if (!Array.isArray(list)) continue;
      const filtered = list.filter(
        (item) => typeof item !== "string" || item.trim().toLowerCase() !== normRec,
      );
      if (filtered.length !== list.length) {
        upd.run(JSON.stringify(filtered), nowIso, p.id, ownerId);
      }
    }
    db.prepare(
      "UPDATE relay_cinema_managers SET controller_recipient = NULL, updated_at = ? WHERE owner_id = ? AND LOWER(controller_recipient) = ?",
    ).run(nowIso, ownerId, normRec);

    db.prepare(
      "UPDATE relay_cinema_managers SET secondary_controller_recipient = NULL, updated_at = ? WHERE owner_id = ? AND LOWER(secondary_controller_recipient) = ?",
    ).run(nowIso, ownerId, normRec);

    db.prepare(
      "DELETE FROM relay_agent_generation_attempts WHERE owner_id = ? AND LOWER(recipient) = ?",
    ).run(ownerId, normRec);

    db.prepare(
      "DELETE FROM relay_muse_notifications WHERE owner_id = ? AND LOWER(recipient) = ?",
    ).run(ownerId, normRec);

    db.prepare(
      "DELETE FROM relay_message_progress WHERE owner_id = ? AND LOWER(recipient) = ?",
    ).run(ownerId, normRec);
  });
  tx();
}

/**
 * Detaches local SQLite tool projects and secondary controllers referencing a deleted OpenAI agent id.
 */
export function cleanupOpenAIAgentLocalData(ownerId: string, agentId: string): void {
  const normId = agentId.trim().toLowerCase();
  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      "UPDATE relay_tool_projects SET openai_agent_id = '', updated_at = ? WHERE owner_id = ? AND LOWER(openai_agent_id) = ?",
    ).run(nowIso, ownerId, normId);
    db.prepare(
      "UPDATE relay_cinema_managers SET secondary_openai_agent_id = NULL, updated_at = ? WHERE owner_id = ? AND LOWER(secondary_openai_agent_id) = ?",
    ).run(nowIso, ownerId, normId);
  })();
}

/**
 * Truncates the WAL file and closes the SQLite connection cleanly during
 * graceful server shutdown.
 */
export function closeDb(): void {
  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } catch (err) {
    console.warn("[db] wal_checkpoint on close failed:", err);
  }
  db.close();
}
