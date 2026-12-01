#!/usr/bin/env -S npx --prefix server tsx
/**
 * 2-way Rollback Insurance CLI — pushes local SQLite delta rows created or
 * updated since `--since` (or any rows newer/missing on Supabase) back to
 * Supabase PostgREST in topological parent-first order.
 *
 * Enforces Muse Handbook & Gateway invariants:
 *   - Checks FREEZE_SUBMIT and active `processing` counts before syncing
 *   - Never regresses `relay_muses.patch_seq` (keeps max(remote, local))
 *   - Never overwrites newer `last_claim_at` / `last_result_at` timestamps
 *   - Never overwrites existing `relay_results` or `relay_patch_results` rows
 *   - Never regresses terminal `relay_messages` / `relay_patches` statuses
 *
 * Usage:
 *   npx --prefix server tsx scripts/sync-delta-to-supabase.ts [options]
 *
 * Options:
 *   --since <ISO>     Only push rows created/updated at or after this ISO timestamp
 *   --dry-run         Compute delta and verify invariants without writing to Supabase
 *   --verify-freeze   Check FREEZE_SUBMIT and processing=0 state, then exit
 *   --force           Proceed even if local rows are still in `processing` state
 *   --db <path>       Path to SQLite database (default: RELAY_DB_PATH or data/relay.db)
 *   --help, -h        Show this help message
 */

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { initSchema } from "../server/src/db/schema.js";
import { env } from "../server/src/env.js";

type SqliteDatabase = Parameters<typeof initSchema>[0];
type SqliteConstructor = new (
  filename: string,
  options?: { readonly?: boolean },
) => SqliteDatabase;

const requireFromServer = createRequire(
  new URL("../server/package.json", import.meta.url),
);
const Database = requireFromServer("better-sqlite3") as SqliteConstructor;

const PAGE_SIZE = 1000;
const MAX_PAGES = 1000;
const UPSERT_BATCH_SIZE = 200;

interface CliOptions {
  sinceIso: string | null;
  sinceMs: number | null;
  dryRun: boolean;
  verifyFreeze: boolean;
  force: boolean;
  help: boolean;
  dbPath: string;
}

interface TableSyncStats {
  table: string;
  candidates: number;
  upserted: number;
  skipped: number;
  note?: string;
}

function defaultDbPath(): string {
  const override = process.env.RELAY_DB_PATH?.trim();
  if (override) return path.resolve(override);
  return path.resolve(import.meta.dirname, "../data/relay.db");
}

function printHelp(): void {
  console.log(`Usage: npx --prefix server tsx scripts/sync-delta-to-supabase.ts [options]

Push delta rows from local SQLite back to Supabase PostgREST (rollback insurance).

Options:
  --since <ISO>     Only consider rows created/updated at or after <ISO> timestamp
  --dry-run         Inspect and report delta counts without writing to Supabase
  --verify-freeze   Verify FREEZE_SUBMIT and processing=0 across relay_messages
                    and relay_patches, then exit (0 = clean, 1 = processing > 0)
  --force           Proceed even if processing > 0 in relay_messages or relay_patches
  --db <path>       Source SQLite database file (default: RELAY_DB_PATH or data/relay.db)
  --help, -h        Show this help message and exit

Environment variables (loaded from .env):
  SUPABASE_URL          Required
  SUPABASE_SECRET_KEY   Required service-role key
  FREEZE_SUBMIT         Recommended "true" before rollback sync`);
}

function parseArgs(argv: string[]): CliOptions {
  let sinceIso: string | null = null;
  let sinceMs: number | null = null;
  let dryRun = false;
  let verifyFreeze = false;
  let force = false;
  let help = false;
  let dbPath = defaultDbPath();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--verify-freeze") {
      verifyFreeze = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--since") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--since requires an ISO-8601 timestamp");
      }
      const parsed = Date.parse(next);
      if (Number.isNaN(parsed)) {
        throw new Error(`Invalid --since timestamp: ${next}`);
      }
      sinceIso = next;
      sinceMs = parsed;
      i += 1;
    } else if (arg.startsWith("--since=")) {
      const val = arg.slice("--since=".length).trim();
      const parsed = Date.parse(val);
      if (!val || Number.isNaN(parsed)) {
        throw new Error(`Invalid --since timestamp: ${val}`);
      }
      sinceIso = val;
      sinceMs = parsed;
    } else if (arg === "--db") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--db requires a file path argument");
      }
      dbPath = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--db=")) {
      const val = arg.slice("--db=".length).trim();
      if (!val) throw new Error("--db= requires a non-empty path");
      dbPath = path.resolve(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { sinceIso, sinceMs, dryRun, verifyFreeze, force, help, dbPath };
}

function isMissingTableResponse(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status === 400 || status === 406) {
    return (
      bodyText.includes("PGRST205") ||
      bodyText.includes("42P01") ||
      bodyText.includes("Could not find the table") ||
      bodyText.includes("does not exist")
    );
  }
  return false;
}

async function fetchRemoteRows(
  supabaseUrl: string,
  secretKey: string,
  table: string,
  select: string,
  order: string,
  optional = false,
): Promise<{ present: boolean; rows: Record<string, unknown>[] }> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const url = `${supabaseUrl}/rest/v1/${table}?select=${encodeURIComponent(select)}&order=${encodeURIComponent(order)}&limit=${PAGE_SIZE}&offset=${offset}`;
    const res = await fetch(url, {
      method: "GET",
      headers: {
        apikey: secretKey,
        Authorization: `Bearer ${secretKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (optional && page === 0 && isMissingTableResponse(res.status, text)) {
        return { present: false, rows: [] };
      }
      throw new Error(
        `Supabase GET failed for ${table} (HTTP ${res.status}): ${text.slice(0, 300)}`,
      );
    }

    const batch = (await res.json()) as unknown;
    if (!Array.isArray(batch)) {
      throw new Error(`Unexpected non-array response from Supabase for ${table}`);
    }
    rows.push(...(batch as Record<string, unknown>[]));
    if (batch.length < PAGE_SIZE) {
      return { present: true, rows };
    }
  }
  throw new Error(`Pagination limit exceeded for ${table}`);
}

async function postBatchToSupabase(
  supabaseUrl: string,
  secretKey: string,
  table: string,
  onConflict: string,
  rows: Record<string, unknown>[],
  resolution: "merge-duplicates" | "ignore-duplicates",
): Promise<void> {
  for (let i = 0; i < rows.length; i += UPSERT_BATCH_SIZE) {
    const batch = rows.slice(i, i + UPSERT_BATCH_SIZE);
    const url = `${supabaseUrl}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        apikey: secretKey,
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        Prefer: `resolution=${resolution},return=minimal`,
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `Supabase upsert failed for ${table} (HTTP ${res.status}): ${text.slice(0, 400)}`,
      );
    }
  }
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  return Boolean(row);
}

function parseTsMs(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function rowModifiedSince(
  row: Record<string, unknown>,
  tsFields: readonly string[],
  sinceMs: number | null,
): boolean {
  if (sinceMs === null) return true;
  for (const field of tsFields) {
    const ms = parseTsMs(row[field]);
    if (ms !== null && ms >= sinceMs) return true;
  }
  return false;
}

function maxIsoTimestamp(a: unknown, b: unknown): string | null {
  const sa = typeof a === "string" && a.trim() ? a : null;
  const sb = typeof b === "string" && b.trim() ? b : null;
  if (!sa) return sb;
  if (!sb) return sa;
  const ma = Date.parse(sa);
  const mb = Date.parse(sb);
  if (!Number.isFinite(ma)) return sb;
  if (!Number.isFinite(mb)) return sa;
  return ma >= mb ? sa : sb;
}

function minIsoTimestamp(a: unknown, b: unknown): string | null {
  const sa = typeof a === "string" && a.trim() ? a : null;
  const sb = typeof b === "string" && b.trim() ? b : null;
  if (!sa) return sb;
  if (!sb) return sa;
  const ma = Date.parse(sa);
  const mb = Date.parse(sb);
  if (!Number.isFinite(ma)) return sb;
  if (!Number.isFinite(mb)) return sa;
  return ma <= mb ? sa : sb;
}

function isStrictlyNewer(candidate: unknown, baseline: unknown): boolean {
  const mc = parseTsMs(candidate);
  if (mc === null) return false;
  const mb = parseTsMs(baseline);
  if (mb === null) return true;
  return mc > mb;
}

function maxNullableInt(a: unknown, b: unknown): number | null {
  const na = a === null || a === undefined ? null : Number(a);
  const nb = b === null || b === undefined ? null : Number(b);
  const validA = na !== null && Number.isFinite(na) ? Math.trunc(na) : null;
  const validB = nb !== null && Number.isFinite(nb) ? Math.trunc(nb) : null;
  if (validA === null) return validB;
  if (validB === null) return validA;
  return Math.max(validA, validB);
}

function parseJsonField(val: unknown, fallback: unknown): unknown {
  if (val === null || val === undefined) return fallback;
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function parseNullableJsonField(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val !== "string") return val;
  try {
    return JSON.parse(val);
  } catch {
    return null;
  }
}

function toBool(val: unknown): boolean {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  if (typeof val === "string") return val === "1" || val.toLowerCase() === "true";
  return false;
}

function stableNormalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableNormalize(v)).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableNormalize(rec[k])}`).join(",")}}`;
}

function normalizeForCompare(row: Record<string, unknown>, tsKeys: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    if (tsKeys.has(k) && typeof v === "string") {
      const ms = Date.parse(v);
      out[k] = Number.isFinite(ms) ? ms : v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function rowsDiffer(
  localPayload: Record<string, unknown>,
  remoteRow: Record<string, unknown>,
  tsKeys: readonly string[] = ["created_at"],
): boolean {
  const tsSet = new Set(tsKeys);
  const a = normalizeForCompare(localPayload, tsSet);
  const subsetRemote: Record<string, unknown> = {};
  for (const key of Object.keys(a)) {
    subsetRemote[key] = remoteRow[key] ?? null;
  }
  const b = normalizeForCompare(subsetRemote, tsSet);
  return stableNormalize(a) !== stableNormalize(b);
}

interface FreezeReport {
  freezeSubmitEnv: boolean;
  localProcessingMessages: number;
  localProcessingPatches: number;
  remoteProcessingMessages: number | null;
  remoteProcessingPatches: number | null;
}

async function inspectFreezeState(
  db: SqliteDatabase,
  checkRemote: boolean,
): Promise<FreezeReport> {
  const localMsgRow = tableExists(db, "relay_messages")
    ? (db
        .prepare("SELECT COUNT(*) AS cnt FROM relay_messages WHERE status = 'processing'")
        .get() as { cnt: number })
    : { cnt: 0 };
  const localPatchRow = tableExists(db, "relay_patches")
    ? (db
        .prepare("SELECT COUNT(*) AS cnt FROM relay_patches WHERE status = 'processing'")
        .get() as { cnt: number })
    : { cnt: 0 };

  let remoteProcessingMessages: number | null = null;
  let remoteProcessingPatches: number | null = null;

  if (checkRemote && env.supabaseUrl && env.supabaseSecretKey) {
    try {
      const [mRes, pRes] = await Promise.all([
        fetchRemoteRows(
          env.supabaseUrl,
          env.supabaseSecretKey,
          "relay_messages",
          "id",
          "id.asc",
        ).catch(() => null),
        fetchRemoteRows(
          env.supabaseUrl,
          env.supabaseSecretKey,
          "relay_patches",
          "id",
          "id.asc",
        ).catch(() => null),
      ]);
      // Use targeted status=eq.processing query for accuracy & speed
      const countStatusProcessing = async (table: string): Promise<number | null> => {
        const res = await fetch(
          `${env.supabaseUrl}/rest/v1/${table}?select=id&status=eq.processing`,
          {
            method: "GET",
            headers: {
              apikey: env.supabaseSecretKey!,
              Authorization: `Bearer ${env.supabaseSecretKey!}`,
              Accept: "application/json",
            },
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (!res.ok) return null;
        const data = (await res.json()) as unknown;
        return Array.isArray(data) ? data.length : null;
      };
      void mRes;
      void pRes;
      [remoteProcessingMessages, remoteProcessingPatches] = await Promise.all([
        countStatusProcessing("relay_messages"),
        countStatusProcessing("relay_patches"),
      ]);
    } catch {
      // remote check is best-effort for --verify-freeze
    }
  }

  return {
    freezeSubmitEnv: env.freezeSubmit,
    localProcessingMessages: Number(localMsgRow.cnt),
    localProcessingPatches: Number(localPatchRow.cnt),
    remoteProcessingMessages,
    remoteProcessingPatches,
  };
}

function printFreezeReport(report: FreezeReport): void {
  console.log("Freeze & processing state:");
  console.log(`  FREEZE_SUBMIT (.env)           : ${report.freezeSubmitEnv ? "true" : "false"}`);
  console.log(`  Local processing messages      : ${report.localProcessingMessages}`);
  console.log(`  Local processing patches       : ${report.localProcessingPatches}`);
  if (report.remoteProcessingMessages !== null) {
    console.log(`  Remote processing messages     : ${report.remoteProcessingMessages}`);
  }
  if (report.remoteProcessingPatches !== null) {
    console.log(`  Remote processing patches      : ${report.remoteProcessingPatches}`);
  }
}

function printSummary(stats: TableSyncStats[], dryRun: boolean): void {
  const tableW = Math.max(24, ...stats.map((s) => s.table.length));
  const c1H = "Candidates";
  const c2H = dryRun ? "WouldPush" : "Upserted";
  const c3H = "Skipped";
  const c1W = Math.max(c1H.length, ...stats.map((s) => String(s.candidates).length));
  const c2W = Math.max(c2H.length, ...stats.map((s) => String(s.upserted).length));
  const c3W = Math.max(c3H.length, ...stats.map((s) => String(s.skipped).length));
  const sep = `${"-".repeat(tableW)}  ${"-".repeat(c1W)}  ${"-".repeat(c2W)}  ${"-".repeat(c3W)}`;

  console.log("");
  console.log(
    `${"Table".padEnd(tableW)}  ${c1H.padStart(c1W)}  ${c2H.padStart(c2W)}  ${c3H.padStart(c3W)}`,
  );
  console.log(sep);
  for (const s of stats) {
    const note = s.note ? `  (${s.note})` : "";
    console.log(
      `${s.table.padEnd(tableW)}  ${String(s.candidates).padStart(c1W)}  ${String(s.upserted).padStart(c2W)}  ${String(s.skipped).padStart(c3W)}${note}`,
    );
  }
  console.log(sep);
}

async function main(): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  if (!fs.existsSync(opts.dbPath)) {
    console.error(`Error: SQLite database does not exist at ${opts.dbPath}`);
    return 1;
  }

  const db = new Database(opts.dbPath, { readonly: true });
  try {
    if (opts.verifyFreeze) {
      const report = await inspectFreezeState(db, true);
      printFreezeReport(report);
      if (!report.freezeSubmitEnv) {
        console.warn(
          "WARN: FREEZE_SUBMIT is not set to 'true' in .env (new local submits are not frozen).",
        );
      }
      const hasActive =
        report.localProcessingMessages > 0 ||
        report.localProcessingPatches > 0 ||
        (report.remoteProcessingMessages ?? 0) > 0 ||
        (report.remoteProcessingPatches ?? 0) > 0;
      return hasActive ? 1 : 0;
    }

    if (!env.supabaseUrl || !env.supabaseSecretKey) {
      console.error(
        "Error: SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env or environment.",
      );
      return 1;
    }

    const freezeReport = await inspectFreezeState(db, false);
    if (!freezeReport.freezeSubmitEnv) {
      console.warn(
        'WARN: FREEZE_SUBMIT is not "true" in .env; recommend setting FREEZE_SUBMIT=true before rollback sync.',
      );
    }

    const totalProcessing =
      freezeReport.localProcessingMessages + freezeReport.localProcessingPatches;
    if (totalProcessing > 0) {
      const msg =
        `Active processing rows detected (relay_messages=${freezeReport.localProcessingMessages}, ` +
        `relay_patches=${freezeReport.localProcessingPatches}).`;
      if (!opts.force && !opts.dryRun) {
        console.error(`Error: ${msg} Drain in-flight work or pass --force to override.`);
        return 1;
      }
      console.warn(`WARN: ${msg} Proceeding (${opts.dryRun ? "dry-run" : "--force"}).`);
    }

    const supabaseUrl = env.supabaseUrl;
    const secretKey = env.supabaseSecretKey;
    const stats: TableSyncStats[] = [];

    console.log(
      `Syncing delta from ${opts.dbPath} -> ${supabaseUrl}` +
        `${opts.sinceIso ? ` (since ${opts.sinceIso})` : " (full diff)"}` +
        `${opts.dryRun ? " [DRY RUN]" : ""}...`,
    );

    // Helper: read all rows from local SQLite table
    const readLocal = (table: string): Record<string, unknown>[] => {
      if (!tableExists(db, table)) return [];
      return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[];
    };

    // Track remote parent IDs (updated with rows we push) so `--since` child
    // rows never fail foreign key checks if a parent was created earlier.
    const pushIfAny = async (
      table: string,
      onConflict: string,
      rows: Record<string, unknown>[],
      resolution: "merge-duplicates" | "ignore-duplicates",
    ): Promise<void> => {
      if (rows.length === 0 || opts.dryRun) return;
      await postBatchToSupabase(supabaseUrl, secretKey, table, onConflict, rows, resolution);
    };

    // 1. relay_muses (CRITICAL: never regress patch_seq or newer timestamps)
    {
      const localAll = readLocal("relay_muses");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_muses",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map<string, Record<string, unknown>>();
      const remoteByRecipient = new Map<string, Record<string, unknown>>();
      for (const r of remoteRes.rows) {
        remoteById.set(String(r.id), r);
        remoteByRecipient.set(String(r.recipient).toLowerCase(), r);
      }

      const candidates = localAll.filter((r) =>
        rowModifiedSince(
          r,
          [
            "created_at",
            "last_claim_at",
            "last_result_at",
            "token_rotated_at",
            "version_checked_at",
            "first_connected_at",
          ],
          opts.sinceMs,
        ),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const recKey = String(local.recipient).toLowerCase();
        const remote = remoteById.get(id);
        const conflictRec = remoteByRecipient.get(recKey);
        if (!remote && conflictRec && String(conflictRec.id) !== id) {
          console.warn(
            `WARN [relay_muses]: skipping local id=${id} (recipient ${recKey} exists remotely under id=${String(conflictRec.id)})`,
          );
          skipped += 1;
          continue;
        }

        const localFeatures = parseNullableJsonField(local.relay_features);
        let payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          recipient: local.recipient,
          name: local.name,
          token_hash: local.token_hash ?? null,
          dropbox_root: local.dropbox_root,
          created_at: local.created_at,
          last_claim_at: local.last_claim_at ?? null,
          setup_done: toBool(local.setup_done),
          first_connected_at: local.first_connected_at ?? null,
          last_result_at: local.last_result_at ?? null,
          token_rotated_at: local.token_rotated_at ?? null,
          email_owner: local.email_owner ?? null,
          cap_chat: toBool(local.cap_chat),
          cap_image: toBool(local.cap_image),
          cap_video: toBool(local.cap_video),
          relay_version: local.relay_version ?? null,
          patch_seq: local.patch_seq === null || local.patch_seq === undefined ? null : Number(local.patch_seq),
          relay_features: localFeatures,
          relay_code_sha256: local.relay_code_sha256 ?? null,
          version_checked_at: local.version_checked_at ?? null,
          patch_token_hash: local.patch_token_hash ?? null,
        };

        if (remote) {
          const remoteSeq =
            remote.patch_seq === null || remote.patch_seq === undefined
              ? null
              : Number(remote.patch_seq);
          const localSeq =
            payload.patch_seq === null || payload.patch_seq === undefined
              ? null
              : Number(payload.patch_seq);
          const mergedSeq = maxNullableInt(remoteSeq, localSeq);
          const remoteHasHigherSeq =
            remoteSeq !== null && (localSeq === null || remoteSeq > localSeq);
          const equalSeqRemoteNewer =
            remoteSeq === localSeq &&
            isStrictlyNewer(remote.version_checked_at, payload.version_checked_at);

          const remoteTokenNewer = isStrictlyNewer(
            remote.token_rotated_at,
            payload.token_rotated_at,
          );

          payload = {
            ...payload,
            setup_done: Boolean(remote.setup_done) || Boolean(payload.setup_done),
            first_connected_at: minIsoTimestamp(
              remote.first_connected_at,
              payload.first_connected_at,
            ),
            last_claim_at: maxIsoTimestamp(remote.last_claim_at, payload.last_claim_at),
            last_result_at: maxIsoTimestamp(remote.last_result_at, payload.last_result_at),
            token_rotated_at: maxIsoTimestamp(
              remote.token_rotated_at,
              payload.token_rotated_at,
            ),
            token_hash: remoteTokenNewer ? (remote.token_hash ?? null) : payload.token_hash,
            patch_token_hash: remoteTokenNewer
              ? (remote.patch_token_hash ?? null)
              : payload.patch_token_hash,
            patch_seq: mergedSeq,
            relay_version:
              remoteHasHigherSeq || equalSeqRemoteNewer
                ? (remote.relay_version ?? null)
                : payload.relay_version,
            relay_features:
              remoteHasHigherSeq || equalSeqRemoteNewer
                ? (remote.relay_features ?? null)
                : payload.relay_features,
            relay_code_sha256:
              remoteHasHigherSeq || equalSeqRemoteNewer
                ? (remote.relay_code_sha256 ?? null)
                : payload.relay_code_sha256,
            version_checked_at: maxIsoTimestamp(
              remote.version_checked_at,
              payload.version_checked_at,
            ),
          };

          if (
            !rowsDiffer(payload, remote, [
              "created_at",
              "last_claim_at",
              "first_connected_at",
              "last_result_at",
              "token_rotated_at",
              "version_checked_at",
            ])
          ) {
            skipped += 1;
            continue;
          }
        }

        toPush.push(payload);
      }

      await pushIfAny("relay_muses", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_muses",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 2. relay_agents_openai
    {
      const localAll = readLocal("relay_agents_openai");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_agents_openai",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          name: local.name,
          base_url: local.base_url,
          model: local.model,
          api_key: local.api_key,
          system_prompt: local.system_prompt ?? "",
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_agents_openai", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_agents_openai",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 3. relay_projects (ensure parents of candidate conversations/project_agents are present)
    const syncedProjectIds = new Set<string>();
    {
      const localAll = readLocal("relay_projects");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_projects",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      for (const id of remoteById.keys()) syncedProjectIds.add(id);

      const neededProjIds = new Set<string>();
      for (const pa of readLocal("relay_project_agents")) {
        if (rowModifiedSince(pa, ["created_at"], opts.sinceMs)) {
          neededProjIds.add(String(pa.project_id));
        }
      }
      for (const conv of readLocal("relay_conversations")) {
        if (rowModifiedSince(conv, ["created_at"], opts.sinceMs)) {
          neededProjIds.add(String(conv.project_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededProjIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;
      for (const local of candidates) {
        const id = String(local.id);
        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          name: local.name,
          description: local.description ?? "",
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
        syncedProjectIds.add(id);
      }

      await pushIfAny("relay_projects", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_projects",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 4. relay_project_agents
    {
      const localAll = readLocal("relay_project_agents");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_project_agents",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const remoteByTriple = new Map(
        remoteRes.rows.map((r) => [
          `${String(r.project_id)}|${String(r.agent_kind)}|${String(r.agent_ref)}`,
          String(r.id),
        ]),
      );

      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const tripleKey = `${String(local.project_id)}|${String(local.agent_kind)}|${String(local.agent_ref)}`;
        const remoteIdForTriple = remoteByTriple.get(tripleKey);
        if (remoteIdForTriple && remoteIdForTriple !== id) {
          console.warn(
            `WARN [relay_project_agents]: skipping id=${id} (unique triple ${tripleKey} already owned by ${remoteIdForTriple})`,
          );
          skipped += 1;
          continue;
        }
        const payload: Record<string, unknown> = {
          id,
          project_id: local.project_id,
          owner_id: local.owner_id,
          agent_kind: local.agent_kind,
          agent_ref: local.agent_ref,
          agent_name: local.agent_name,
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_project_agents", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_project_agents",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 5. relay_groups
    {
      const localAll = readLocal("relay_groups");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_groups",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));

      const neededGroupIds = new Set<string>();
      for (const gm of readLocal("relay_group_members")) {
        if (rowModifiedSince(gm, ["joined_at", "last_seen_at"], opts.sinceMs)) {
          neededGroupIds.add(String(gm.group_id));
        }
      }
      for (const gp of readLocal("relay_group_posts")) {
        if (rowModifiedSince(gp, ["created_at"], opts.sinceMs)) {
          neededGroupIds.add(String(gp.group_id));
        }
      }
      for (const c of readLocal("relay_conversations")) {
        if (c.group_id && rowModifiedSince(c, ["created_at"], opts.sinceMs)) {
          neededGroupIds.add(String(c.group_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededGroupIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;
      for (const local of candidates) {
        const id = String(local.id);
        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          name: local.name,
          rules: local.rules ?? null,
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_groups", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_groups",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 6. relay_group_members (never regress last_seen_at)
    {
      const localAll = readLocal("relay_group_members");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_group_members",
        "*",
        "group_id.asc,muse_recipient.asc",
      );
      const remoteByKey = new Map(
        remoteRes.rows.map((r) => [
          `${String(r.group_id)}|${String(r.muse_recipient).toLowerCase()}`,
          r,
        ]),
      );

      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["joined_at", "last_seen_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const key = `${String(local.group_id)}|${String(local.muse_recipient).toLowerCase()}`;
        const remote = remoteByKey.get(key);
        const payload: Record<string, unknown> = {
          group_id: local.group_id,
          muse_recipient: local.muse_recipient,
          name: local.name,
          joined_at: local.joined_at,
          last_seen_at: remote
            ? maxIsoTimestamp(remote.last_seen_at, local.last_seen_at)
            : (local.last_seen_at ?? null),
        };
        if (remote && !rowsDiffer(payload, remote, ["joined_at", "last_seen_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny(
        "relay_group_members",
        "group_id,muse_recipient",
        toPush,
        "merge-duplicates",
      );
      stats.push({
        table: "relay_group_members",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 7. relay_conversations
    {
      const localAll = readLocal("relay_conversations");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_conversations",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));

      const neededConvIds = new Set<string>();
      for (const om of readLocal("relay_openai_messages")) {
        if (rowModifiedSince(om, ["created_at", "claimed_at"], opts.sinceMs)) {
          neededConvIds.add(String(om.conversation_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededConvIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;
      for (const local of candidates) {
        const id = String(local.id);
        if (!syncedProjectIds.has(String(local.project_id)) && !tableExists(db, "relay_projects")) {
          skipped += 1;
          continue;
        }
        const payload: Record<string, unknown> = {
          id,
          project_id: local.project_id,
          owner_id: local.owner_id,
          title: local.title,
          mode: local.mode,
          group_id: local.group_id ?? null,
          participants: parseJsonField(local.participants, []),
          system_prompt: local.system_prompt ?? null,
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_conversations", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_conversations",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 8. relay_messages (never regress terminal status)
    {
      const localAll = readLocal("relay_messages");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_messages",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const remoteByNonce = new Map(
        remoteRes.rows.map((r) => [String(r.nonce), String(r.id)]),
      );

      const neededMessageIds = new Set<string>();
      for (const resRow of readLocal("relay_results")) {
        if (rowModifiedSince(resRow, ["created_at"], opts.sinceMs)) {
          neededMessageIds.add(String(resRow.message_id));
        }
      }
      for (const gp of readLocal("relay_group_posts")) {
        if (rowModifiedSince(gp, ["created_at"], opts.sinceMs)) {
          neededMessageIds.add(String(gp.message_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at", "claimed_at", "completed_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededMessageIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;
      const isTerminal = (status: unknown): boolean =>
        status === "done" || status === "failed";

      for (const local of candidates) {
        const id = String(local.id);
        const nonceOwner = remoteByNonce.get(String(local.nonce));
        if (nonceOwner && nonceOwner !== id) {
          console.warn(
            `WARN [relay_messages]: skipping id=${id} (nonce already exists under id=${nonceOwner})`,
          );
          skipped += 1;
          continue;
        }
        const remote = remoteById.get(id);
        if (remote && isTerminal(remote.status) && !isTerminal(local.status)) {
          skipped += 1;
          continue;
        }

        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          recipient: local.recipient,
          action: local.action,
          params: parseJsonField(local.params, {}),
          status: local.status,
          nonce: local.nonce,
          expires_at: local.expires_at,
          expires_at_unix: Number(local.expires_at_unix),
          signature: local.signature,
          claim_id: local.claim_id ?? null,
          claim_expires_at: local.claim_expires_at ?? null,
          claimed_at: local.claimed_at ?? null,
          completed_at: local.completed_at ?? null,
          attempts: Number(local.attempts ?? 0),
          created_at: local.created_at,
        };

        if (
          remote &&
          !rowsDiffer(payload, remote, [
            "created_at",
            "expires_at",
            "claim_expires_at",
            "claimed_at",
            "completed_at",
          ])
        ) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_messages", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_messages",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 9. relay_results (CRITICAL: NEVER overwrite an existing relay_results row)
    {
      const localAll = readLocal("relay_results");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_results",
        "id,message_id",
        "created_at.asc,id.asc",
      );
      const remoteIds = new Set(remoteRes.rows.map((r) => String(r.id)));
      const remoteMsgIds = new Set(remoteRes.rows.map((r) => String(r.message_id)));

      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const msgId = String(local.message_id);
        if (remoteIds.has(id) || remoteMsgIds.has(msgId)) {
          skipped += 1;
          continue;
        }
        // Omit SQLite-only columns (claim_id, payload_sha256)
        toPush.push({
          id,
          message_id: msgId,
          owner_id: local.owner_id,
          status: local.status,
          output: parseJsonField(local.output, { dropbox_paths: [], notes: null }),
          error: local.error ?? null,
          created_at: local.created_at,
        });
      }

      await pushIfAny("relay_results", "id", toPush, "ignore-duplicates");
      stats.push({
        table: "relay_results",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 10. relay_group_posts (insert-only; never overwrite existing message_id)
    {
      const localAll = readLocal("relay_group_posts");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_group_posts",
        "message_id",
        "created_at.asc,message_id.asc",
      );
      const remoteMessageIds = new Set(
        remoteRes.rows.map((r) => String(r.message_id)),
      );
      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const msgId = String(local.message_id);
        if (remoteMessageIds.has(msgId)) {
          skipped += 1;
          continue;
        }
        toPush.push({
          message_id: msgId,
          group_id: local.group_id,
          owner_id: local.owner_id,
          from_kind: local.from_kind,
          from_name: local.from_name,
          turn: Number(local.turn),
          batch_id: local.batch_id,
          created_at: local.created_at,
        });
      }

      await pushIfAny("relay_group_posts", "message_id", toPush, "ignore-duplicates");
      stats.push({
        table: "relay_group_posts",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 11. relay_openai_messages
    {
      const localAll = readLocal("relay_openai_messages");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_openai_messages",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at", "claimed_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const remote = remoteById.get(id);
        if (
          remote &&
          (remote.status === "done" || remote.status === "failed") &&
          local.status === "pending"
        ) {
          skipped += 1;
          continue;
        }
        const payload: Record<string, unknown> = {
          id,
          conversation_id: local.conversation_id,
          owner_id: local.owner_id,
          role: local.role,
          agent_ref: local.agent_ref ?? null,
          agent_name: local.agent_name,
          content: local.content ?? "",
          status: local.status,
          error: local.error ?? null,
          dropbox_paths: parseJsonField(local.dropbox_paths, []),
          reply_to: parseNullableJsonField(local.reply_to),
          turn:
            local.turn === null || local.turn === undefined ? null : Number(local.turn),
          claimed_at: local.claimed_at ?? null,
          created_at: local.created_at,
        };
        if (remote && !rowsDiffer(payload, remote, ["created_at", "claimed_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_openai_messages", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_openai_messages",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 12. relay_migrations
    {
      const localAll = readLocal("relay_migrations");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_migrations",
        "*",
        "seq.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const remoteByOwnerSeq = new Map(
        remoteRes.rows.map((r) => [`${String(r.owner_id)}|${String(r.seq)}`, String(r.id)]),
      );

      const neededMigrationIds = new Set<string>();
      for (const p of readLocal("relay_patches")) {
        if (
          p.migration_id &&
          rowModifiedSince(p, ["created_at", "claimed_at", "completed_at"], opts.sinceMs)
        ) {
          neededMigrationIds.add(String(p.migration_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededMigrationIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const ownerSeqKey = `${String(local.owner_id)}|${String(local.seq)}`;
        const seqOwner = remoteByOwnerSeq.get(ownerSeqKey);
        if (seqOwner && seqOwner !== id) {
          console.warn(
            `WARN [relay_migrations]: skipping id=${id} ((owner_id, seq)=${ownerSeqKey} already owned by ${seqOwner})`,
          );
          skipped += 1;
          continue;
        }
        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          seq: Number(local.seq),
          semver: local.semver,
          direction: local.direction,
          target_migration_seq:
            local.target_migration_seq === null || local.target_migration_seq === undefined
              ? null
              : Number(local.target_migration_seq),
          target_semver: local.target_semver ?? null,
          prompt: local.prompt,
          notes: local.notes ?? null,
          created_at: local.created_at,
        };
        const remote = remoteById.get(id);
        if (remote && !rowsDiffer(payload, remote, ["created_at"])) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_migrations", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_migrations",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 13. relay_patches (never regress terminal status)
    {
      const localAll = readLocal("relay_patches");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_patches",
        "*",
        "created_at.asc,id.asc",
      );
      const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
      const remoteByNonce = new Map(
        remoteRes.rows.map((r) => [String(r.nonce), String(r.id)]),
      );
      const remoteByRecSeq = new Map(
        remoteRes.rows.map((r) => [
          `${String(r.recipient).toLowerCase()}|${String(r.version_seq)}`,
          String(r.id),
        ]),
      );

      const neededPatchIds = new Set<string>();
      for (const pr of readLocal("relay_patch_results")) {
        if (rowModifiedSince(pr, ["created_at"], opts.sinceMs)) {
          neededPatchIds.add(String(pr.patch_id));
        }
      }

      const candidates = localAll.filter(
        (r) =>
          rowModifiedSince(r, ["created_at", "claimed_at", "completed_at"], opts.sinceMs) ||
          (!remoteById.has(String(r.id)) && neededPatchIds.has(String(r.id))),
      );

      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;
      const isTerminal = (status: unknown): boolean =>
        status === "applied" || status === "failed";

      for (const local of candidates) {
        const id = String(local.id);
        const nonceOwner = remoteByNonce.get(String(local.nonce));
        if (nonceOwner && nonceOwner !== id) {
          console.warn(
            `WARN [relay_patches]: skipping id=${id} (nonce already exists under id=${nonceOwner})`,
          );
          skipped += 1;
          continue;
        }
        const recSeqKey = `${String(local.recipient).toLowerCase()}|${String(local.version_seq)}`;
        const recSeqOwner = remoteByRecSeq.get(recSeqKey);
        if (recSeqOwner && recSeqOwner !== id) {
          console.warn(
            `WARN [relay_patches]: skipping id=${id} ((recipient, version_seq)=${recSeqKey} already owned by ${recSeqOwner})`,
          );
          skipped += 1;
          continue;
        }

        const remote = remoteById.get(id);
        if (remote && isTerminal(remote.status) && !isTerminal(local.status)) {
          skipped += 1;
          continue;
        }

        const payload: Record<string, unknown> = {
          id,
          owner_id: local.owner_id,
          recipient: local.recipient,
          version_seq: Number(local.version_seq),
          semver: local.semver,
          direction: local.direction,
          target_patch_seq:
            local.target_patch_seq === null || local.target_patch_seq === undefined
              ? null
              : Number(local.target_patch_seq),
          target_semver: local.target_semver ?? null,
          manifest: parseJsonField(local.manifest, {}),
          signature: local.signature,
          artifact_path: local.artifact_path ?? null,
          artifact_sha256: local.artifact_sha256 ?? null,
          status: local.status,
          nonce: local.nonce,
          expires_at: local.expires_at,
          claim_id: local.claim_id ?? null,
          claim_expires_at: local.claim_expires_at ?? null,
          claimed_at: local.claimed_at ?? null,
          completed_at: local.completed_at ?? null,
          attempts: Number(local.attempts ?? 0),
          created_at: local.created_at,
          migration_id: local.migration_id ?? null,
          migration_seq:
            local.migration_seq === null || local.migration_seq === undefined
              ? null
              : Number(local.migration_seq),
        };

        if (
          remote &&
          !rowsDiffer(payload, remote, [
            "created_at",
            "expires_at",
            "claim_expires_at",
            "claimed_at",
            "completed_at",
          ])
        ) {
          skipped += 1;
          continue;
        }
        toPush.push(payload);
      }

      await pushIfAny("relay_patches", "id", toPush, "merge-duplicates");
      stats.push({
        table: "relay_patches",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 14. relay_patch_results (CRITICAL: NEVER overwrite an existing relay_patch_results row)
    {
      const localAll = readLocal("relay_patch_results");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_patch_results",
        "id,patch_id",
        "created_at.asc,id.asc",
      );
      const remoteIds = new Set(remoteRes.rows.map((r) => String(r.id)));
      const remotePatchIds = new Set(remoteRes.rows.map((r) => String(r.patch_id)));

      const candidates = localAll.filter((r) =>
        rowModifiedSince(r, ["created_at"], opts.sinceMs),
      );
      const toPush: Record<string, unknown>[] = [];
      let skipped = 0;

      for (const local of candidates) {
        const id = String(local.id);
        const patchId = String(local.patch_id);
        if (remoteIds.has(id) || remotePatchIds.has(patchId)) {
          skipped += 1;
          continue;
        }
        // Omit SQLite-only columns (claim_id, payload_sha256)
        toPush.push({
          id,
          patch_id: patchId,
          owner_id: local.owner_id,
          status: local.status,
          result: parseJsonField(local.result, {}),
          error: local.error ?? null,
          created_at: local.created_at,
        });
      }

      await pushIfAny("relay_patch_results", "id", toPush, "ignore-duplicates");
      stats.push({
        table: "relay_patch_results",
        candidates: candidates.length,
        upserted: toPush.length,
        skipped,
      });
    }

    // 15. Optional: relay_api_keys
    {
      const localAll = readLocal("relay_api_keys");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_api_keys",
        "*",
        "created_at.asc,id.asc",
        true,
      );
      if (!remoteRes.present) {
        stats.push({
          table: "relay_api_keys",
          candidates: localAll.length,
          upserted: 0,
          skipped: localAll.length,
          note: "optional, absent on Supabase",
        });
      } else {
        const remoteById = new Map(remoteRes.rows.map((r) => [String(r.id), r]));
        const candidates = localAll.filter((r) =>
          rowModifiedSince(r, ["created_at", "last_used_at", "revoked_at"], opts.sinceMs),
        );
        const toPush: Record<string, unknown>[] = [];
        let skipped = 0;
        for (const local of candidates) {
          const id = String(local.id);
          const remote = remoteById.get(id);
          const payload: Record<string, unknown> = {
            id,
            owner_id: local.owner_id,
            name: local.name,
            prefix: local.prefix,
            key_hash: local.key_hash,
            key_secret: local.key_secret ?? null,
            created_at: local.created_at,
            last_used_at: remote
              ? maxIsoTimestamp(remote.last_used_at, local.last_used_at)
              : (local.last_used_at ?? null),
            revoked_at: local.revoked_at ?? null,
            expires_at: local.expires_at ?? null,
          };
          if (
            remote &&
            !rowsDiffer(payload, remote, [
              "created_at",
              "last_used_at",
              "revoked_at",
              "expires_at",
            ])
          ) {
            skipped += 1;
            continue;
          }
          toPush.push(payload);
        }
        await pushIfAny("relay_api_keys", "id", toPush, "merge-duplicates");
        stats.push({
          table: "relay_api_keys",
          candidates: candidates.length,
          upserted: toPush.length,
          skipped,
        });
      }
    }

    // 16. Optional: relay_api_usage (immutable rows)
    {
      const localAll = readLocal("relay_api_usage");
      const remoteRes = await fetchRemoteRows(
        supabaseUrl,
        secretKey,
        "relay_api_usage",
        "id",
        "created_at.asc,id.asc",
        true,
      );
      if (!remoteRes.present) {
        stats.push({
          table: "relay_api_usage",
          candidates: localAll.length,
          upserted: 0,
          skipped: localAll.length,
          note: "optional, absent on Supabase",
        });
      } else {
        const remoteIds = new Set(remoteRes.rows.map((r) => String(r.id)));
        const candidates = localAll.filter((r) =>
          rowModifiedSince(r, ["created_at"], opts.sinceMs),
        );
        const toPush: Record<string, unknown>[] = [];
        let skipped = 0;
        for (const local of candidates) {
          const id = String(local.id);
          if (remoteIds.has(id)) {
            skipped += 1;
            continue;
          }
          toPush.push({
            id,
            owner_id: local.owner_id,
            key_id: local.key_id ?? null,
            endpoint: local.endpoint,
            model: local.model ?? null,
            status: Number(local.status),
            latency_ms: Number(local.latency_ms ?? 0),
            prompt_tokens:
              local.prompt_tokens === null || local.prompt_tokens === undefined
                ? null
                : Number(local.prompt_tokens),
            completion_tokens:
              local.completion_tokens === null || local.completion_tokens === undefined
                ? null
                : Number(local.completion_tokens),
            error: local.error ?? null,
            created_at: local.created_at,
          });
        }
        await pushIfAny("relay_api_usage", "id", toPush, "ignore-duplicates");
        stats.push({
          table: "relay_api_usage",
          candidates: candidates.length,
          upserted: toPush.length,
          skipped,
        });
      }
    }

    printSummary(stats, opts.dryRun);
    return 0;
  } finally {
    db.close();
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error("Sync failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
