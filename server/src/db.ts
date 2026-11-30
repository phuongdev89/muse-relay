// ---- local SQLite store (lô 1 DB local, chốt 29/11) --------------------------
// data/relay.db holds everything that is server-private and never touched by
// Edge Functions: relay_api_keys (+key_secret), relay_api_usage and the
// per-key last_used_at stamp. The Supabase copies of those two tables stay in
// place (frozen, additive-only — no new writes) and are snapshot-imported once
// per boot so existing keys survive the cutover. The relay queue
// (relay_messages/relay_results/...) stays on Supabase by design — Muse trusts
// it as the immutable middleman — and must never grow inside this file.

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { serviceRestAllRows } from "./supabase.js";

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

db.exec(`
  CREATE TABLE IF NOT EXISTS relay_api_keys (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    key_secret TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT,
    expires_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_relay_api_keys_owner
    ON relay_api_keys(owner_id);

  CREATE TABLE IF NOT EXISTS relay_api_usage (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    key_id TEXT,
    endpoint TEXT NOT NULL,
    model TEXT,
    status INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    error TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_relay_api_usage_owner_created
    ON relay_api_usage(owner_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_relay_api_usage_key
    ON relay_api_usage(key_id);

  CREATE TABLE IF NOT EXISTS relay_tools (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    definition_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_relay_tools_owner
    ON relay_tools(owner_id, updated_at);

  CREATE TABLE IF NOT EXISTS relay_tool_runs (
    id TEXT PRIMARY KEY,
    tool_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    params_json TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_relay_tool_runs_tool
    ON relay_tool_runs(tool_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_relay_tool_runs_owner
    ON relay_tool_runs(owner_id, created_at);

  CREATE TABLE IF NOT EXISTS relay_tool_projects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    tool_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    openai_agent_id TEXT NOT NULL,
    muse_recipients_json TEXT NOT NULL,
    state_json TEXT NOT NULL DEFAULT '{}',
    state_revision INTEGER NOT NULL DEFAULT 0,
    rr_cursors_json TEXT NOT NULL DEFAULT '{"image":0,"video":0,"chat":0}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_relay_tool_projects_owner_tool
    ON relay_tool_projects(owner_id, tool_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS relay_tool_generation_jobs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    scene_index INTEGER NOT NULL,
    node_type TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    expected_count INTEGER NOT NULL DEFAULT 1,
    results_json TEXT NOT NULL DEFAULT '[]',
    jobs_meta_json TEXT NOT NULL DEFAULT '[]',
    last_state_revision INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_relay_tool_gen_jobs_proj_status
    ON relay_tool_generation_jobs(project_id, status, created_at DESC);
`);

function ensureColumn(table: string, column: string, definitionSql: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
  }
}

ensureColumn("relay_tool_projects", "state_revision", "INTEGER NOT NULL DEFAULT 0");
ensureColumn(
  "relay_tool_generation_jobs",
  "last_state_revision",
  "INTEGER NOT NULL DEFAULT 0",
);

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
      "UPDATE relay_tool_generation_jobs SET status = 'failed', error = 'server_restarted', updated_at = ? WHERE status = 'running'",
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

// ---- boot backfill from Supabase --------------------------------------------
// One snapshot import per boot: existing keys (incl. key_secret) must survive
// the cutover, and usage history keeps the dashboard windows meaningful.
// Local last_used_at is intentionally not overwritten. Usage imports the last
// 90 days (the retention window); ids already present are ignored — usage rows
// are immutable once written.

interface SupabaseKeyRow {
  id: string;
  owner_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  key_secret: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
}

interface SupabaseUsageRow {
  id: string;
  owner_id: string;
  key_id: string | null;
  endpoint: string;
  model: string | null;
  status: number;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
  created_at: string;
}

const upsertKeyStmt = db.prepare(`
  INSERT INTO relay_api_keys
    (id, owner_id, name, prefix, key_hash, key_secret, created_at,
     last_used_at, revoked_at, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    owner_id = excluded.owner_id,
    name = excluded.name,
    prefix = excluded.prefix,
    key_hash = excluded.key_hash,
    key_secret = excluded.key_secret,
    created_at = excluded.created_at,
    revoked_at = excluded.revoked_at,
    expires_at = excluded.expires_at
`);

const importUsageStmt = db.prepare(`
  INSERT OR IGNORE INTO relay_api_usage
    (id, owner_id, key_id, endpoint, model, status, latency_ms,
     prompt_tokens, completion_tokens, error, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/**
 * Snapshot-imports the frozen Supabase copies of relay_api_keys and
 * relay_api_usage into the local store. Never throws — a failed import logs a
 * warning and the server keeps serving from local data.
 */
export async function syncFromSupabase(): Promise<void> {
  try {
    const keys = await serviceRestAllRows<SupabaseKeyRow>(
      "relay_api_keys?select=id,owner_id,name,prefix,key_hash,key_secret,created_at,last_used_at,revoked_at,expires_at",
    );
    if (keys) {
      const tx = db.transaction((rows: SupabaseKeyRow[]) => {
        for (const row of rows) {
          upsertKeyStmt.run(
            row.id,
            row.owner_id,
            row.name,
            row.prefix,
            row.key_hash,
            row.key_secret,
            row.created_at,
            row.last_used_at,
            row.revoked_at,
            row.expires_at,
          );
        }
      });
      tx(keys);
      console.log(`[db] synced ${keys.length} api keys from Supabase`);
    } else {
      console.warn("[db] api key backfill skipped (Supabase lookup failed)");
    }
  } catch (err) {
    console.warn("[db] api key backfill failed:", err);
  }

  try {
    const since = new Date(
      Date.now() - 90 * 86_400_000,
    ).toISOString();
    const usage = await serviceRestAllRows<SupabaseUsageRow>(
      `relay_api_usage?select=id,owner_id,key_id,endpoint,model,status,latency_ms,prompt_tokens,completion_tokens,error,created_at&created_at=gte.${encodeURIComponent(since)}`,
    );
    if (usage) {
      let imported = 0;
      const tx = db.transaction((rows: SupabaseUsageRow[]) => {
        for (const row of rows) {
          imported += Number(
            importUsageStmt.run(
              row.id,
              row.owner_id,
              row.key_id,
              row.endpoint,
              row.model,
              row.status,
              row.latency_ms,
              row.prompt_tokens,
              row.completion_tokens,
              row.error,
              row.created_at,
            ).changes,
          );
        }
      });
      tx(usage);
      console.log(
        `[db] synced ${imported}/${usage.length} usage rows from Supabase (90d window)`,
      );
    } else {
      console.warn("[db] usage backfill skipped (Supabase lookup failed)");
    }
  } catch (err) {
    console.warn("[db] usage backfill failed:", err);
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
  });
  tx();
}

/**
 * Detaches local SQLite tool projects referencing a deleted OpenAI agent id.
 */
export function cleanupOpenAIAgentLocalData(ownerId: string, agentId: string): void {
  const normId = agentId.trim().toLowerCase();
  const nowIso = new Date().toISOString();
  db.prepare(
    "UPDATE relay_tool_projects SET openai_agent_id = '', updated_at = ? WHERE owner_id = ? AND LOWER(openai_agent_id) = ?",
  ).run(nowIso, ownerId, normId);
}
