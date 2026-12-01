#!/usr/bin/env -S npx --prefix server tsx
/**
 * Owner Cutover CLI — imports all relay tables from Supabase PostgREST into
 * local SQLite (`data/relay.db`) in topological parent-first order inside a
 * single BEGIN IMMEDIATE transaction, followed by cryptographic verification.
 *
 * Usage:
 *   npx --prefix server tsx scripts/import-from-supabase.ts [options]
 *
 * Options:
 *   --dry-run       Fetch from Supabase and verify signatures without writing SQLite
 *   --verify-only   Verify an existing local SQLite database (no writes)
 *   --db <path>     Path to SQLite database (default: RELAY_DB_PATH or data/relay.db)
 *   --help, -h      Show this help message
 */

import {
  createHash,
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { initSchema } from "../server/src/db/schema.js";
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
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

interface CliOptions {
  dryRun: boolean;
  verifyOnly: boolean;
  help: boolean;
  dbPath: string;
}

interface TableSpec {
  name: string;
  order: string;
  optional?: boolean;
}

const TABLES: readonly TableSpec[] = [
  { name: "relay_muses", order: "created_at.asc,id.asc" },
  { name: "relay_agents_openai", order: "created_at.asc,id.asc" },
  { name: "relay_projects", order: "created_at.asc,id.asc" },
  { name: "relay_project_agents", order: "created_at.asc,id.asc" },
  { name: "relay_groups", order: "created_at.asc,id.asc" },
  { name: "relay_group_members", order: "group_id.asc,muse_recipient.asc" },
  { name: "relay_conversations", order: "created_at.asc,id.asc" },
  { name: "relay_messages", order: "created_at.asc,id.asc" },
  { name: "relay_results", order: "created_at.asc,id.asc" },
  { name: "relay_group_posts", order: "created_at.asc,message_id.asc" },
  { name: "relay_openai_messages", order: "created_at.asc,id.asc" },
  { name: "relay_migrations", order: "seq.asc,id.asc" },
  { name: "relay_patches", order: "created_at.asc,id.asc" },
  { name: "relay_patch_results", order: "created_at.asc,id.asc" },
  { name: "relay_api_keys", order: "created_at.asc,id.asc", optional: true },
  { name: "relay_api_usage", order: "created_at.asc,id.asc", optional: true },
];

function defaultDbPath(): string {
  const override = process.env.RELAY_DB_PATH?.trim();
  if (override) return path.resolve(override);
  return path.resolve(import.meta.dirname, "../data/relay.db");
}

function printHelp(): void {
  console.log(`Usage: npx --prefix server tsx scripts/import-from-supabase.ts [options]

Import all Muse Relay tables from Supabase PostgREST into local SQLite.

Options:
  --dry-run       Fetch all rows from Supabase and run crypto verification
                  without opening or modifying the local SQLite database
  --verify-only   Verify an existing local SQLite database (foreign keys,
                  HMAC-SHA256 message signatures, Ed25519 patch signatures,
                  and remote row-count comparison if Supabase env is configured)
  --db <path>     Target SQLite database file (default: RELAY_DB_PATH or data/relay.db)
  --help, -h      Show this help message and exit

Environment variables (loaded from .env):
  SUPABASE_URL          Required (except --verify-only local check)
  SUPABASE_SECRET_KEY   Required service-role key (except --verify-only local check)
  RELAY_SIGNING_SECRET  Optional; enables HMAC-SHA256 verification on pending/processing messages
  PATCH_PUBLIC_KEY      Optional; enables Ed25519 verification on pending/processing patches`);
}

function parseArgs(argv: string[]): CliOptions {
  let dryRun = false;
  let verifyOnly = false;
  let help = false;
  let dbPath = defaultDbPath();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--verify-only") {
      verifyOnly = true;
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

  return { dryRun, verifyOnly, help, dbPath };
}

/**
 * Canonical JSON serialization matching `supabase/functions/_shared/relay.ts`
 * and `supabase/functions/_shared/patch.ts` byte-for-byte.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const aHash = createHash("sha256").update(a, "utf8").digest();
  const bHash = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(aHash, bHash);
}

function verifyMessageHmac(
  row: {
    id: string;
    owner_id: string;
    recipient: string;
    action: string;
    params: unknown;
    nonce: string;
    expires_at_unix: number | string;
    signature: string;
  },
  secret: string,
): { ok: boolean; reason?: string } {
  let parsedParams: unknown = row.params;
  if (typeof row.params === "string") {
    try {
      parsedParams = JSON.parse(row.params);
    } catch {
      return { ok: false, reason: "invalid_params_json" };
    }
  }
  if (!parsedParams || typeof parsedParams !== "object" || Array.isArray(parsedParams)) {
    return { ok: false, reason: "params_not_object" };
  }
  const expiresAtUnix = Number(row.expires_at_unix);
  if (!Number.isFinite(expiresAtUnix)) {
    return { ok: false, reason: "invalid_expires_at_unix" };
  }

  const canonical = stableStringify({
    action: row.action,
    expires_at_unix: expiresAtUnix,
    id: row.id,
    nonce: row.nonce,
    owner_id: row.owner_id,
    params: parsedParams,
    recipient: row.recipient,
  });
  const expected = createHmac("sha256", secret).update(canonical, "utf8").digest("hex");
  const valid = timingSafeHexEqual(expected, String(row.signature ?? ""));
  return valid ? { ok: true } : { ok: false, reason: "hmac_mismatch" };
}

function parseEd25519PublicKey(raw: string): KeyObject {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("PATCH_PUBLIC_KEY is empty");
  }
  if (trimmed.includes("BEGIN ")) {
    const pem = trimmed.replace(/\\n/g, "\n");
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("PATCH_PUBLIC_KEY PEM is not an Ed25519 public key");
    }
    return key;
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const rawBytes = Buffer.from(trimmed, "hex");
    return createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawBytes]),
      format: "der",
      type: "spki",
    });
  }
  const b64Bytes = Buffer.from(trimmed, "base64");
  if (b64Bytes.length !== 32) {
    throw new Error(
      `PATCH_PUBLIC_KEY must decode to 32 raw bytes (got ${b64Bytes.length})`,
    );
  }
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, b64Bytes]),
    format: "der",
    type: "spki",
  });
}

function verifyPatchEd25519(
  row: { manifest: unknown; signature: string },
  publicKey: KeyObject,
): { ok: boolean; reason?: string } {
  let parsedManifest: unknown = row.manifest;
  if (typeof row.manifest === "string") {
    try {
      parsedManifest = JSON.parse(row.manifest);
    } catch {
      return { ok: false, reason: "invalid_manifest_json" };
    }
  }
  if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
    return { ok: false, reason: "manifest_not_object" };
  }
  const sigBytes = Buffer.from(String(row.signature ?? "").trim(), "base64");
  if (sigBytes.length !== 64) {
    return { ok: false, reason: "invalid_signature_length" };
  }
  const canonical = stableStringify(parsedManifest);
  const ok = cryptoVerify(null, Buffer.from(canonical, "utf8"), publicKey, sigBytes);
  return ok ? { ok: true } : { ok: false, reason: "ed25519_mismatch" };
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

async function fetchAllTableRows(
  supabaseUrl: string,
  secretKey: string,
  spec: TableSpec,
): Promise<{ present: boolean; rows: Record<string, unknown>[] }> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const url = `${supabaseUrl}/rest/v1/${spec.name}?select=*&order=${encodeURIComponent(spec.order)}&limit=${PAGE_SIZE}&offset=${offset}`;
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
      if (spec.optional && page === 0 && isMissingTableResponse(res.status, text)) {
        return { present: false, rows: [] };
      }
      throw new Error(
        `Supabase fetch failed for ${spec.name} (HTTP ${res.status}): ${text.slice(0, 300)}`,
      );
    }

    const batch = (await res.json()) as unknown;
    if (!Array.isArray(batch)) {
      throw new Error(`Unexpected non-array response from Supabase for ${spec.name}`);
    }
    rows.push(...(batch as Record<string, unknown>[]));
    if (batch.length < PAGE_SIZE) {
      return { present: true, rows };
    }
  }
  throw new Error(`Pagination limit exceeded for ${spec.name} (>${MAX_PAGES * PAGE_SIZE} rows)`);
}

async function fetchRemoteTableCount(
  supabaseUrl: string,
  secretKey: string,
  spec: TableSpec,
): Promise<{ present: boolean; count: number }> {
  const url = `${supabaseUrl}/rest/v1/${spec.name}?select=*&limit=1`;
  const res = await fetch(url, {
    method: "HEAD",
    headers: {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      Prefer: "count=exact",
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    if (spec.optional && res.status === 404) {
      return { present: false, count: 0 };
    }
    // Fallback to GET if HEAD is unsupported or returns 400/405
    const rowsRes = await fetchAllTableRows(supabaseUrl, secretKey, spec);
    return { present: rowsRes.present, count: rowsRes.rows.length };
  }
  const contentRange = res.headers.get("content-range");
  const totalPart = contentRange?.split("/")[1];
  const parsed = totalPart ? Number(totalPart) : NaN;
  if (Number.isInteger(parsed) && parsed >= 0) {
    return { present: true, count: parsed };
  }
  const rowsRes = await fetchAllTableRows(supabaseUrl, secretKey, spec);
  return { present: rowsRes.present, count: rowsRes.rows.length };
}

function strOrNull(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return String(val);
}

function reqStr(val: unknown, label: string): string {
  if (typeof val !== "string" && typeof val !== "number") {
    throw new Error(`Missing required string field: ${label}`);
  }
  return String(val);
}

function toSqliteBool(val: unknown, fallback: 0 | 1): 0 | 1 {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") return val ? 1 : 0;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    return norm === "true" || norm === "1" ? 1 : 0;
  }
  return fallback;
}

function toNullableInt(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n);
}

function toInt(val: unknown, fallback: number): number {
  if (val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toJsonText(val: unknown, fallback: string): string {
  if (val === null || val === undefined) return fallback;
  return JSON.stringify(val);
}

function toNullableJsonText(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return JSON.stringify(val);
}

interface TableSummary {
  table: string;
  fetched: number;
  written: number;
  optionalSkipped?: boolean;
}

interface VerifySummary {
  hmacConfigured: boolean;
  hmacChecked: number;
  hmacVerified: number;
  hmacFailed: Array<{ id: string; reason: string }>;
  ed25519Configured: boolean;
  ed25519Checked: number;
  ed25519Verified: number;
  ed25519Failed: Array<{ id: string; reason: string }>;
  fkViolations: number;
}

function importIntoSqlite(
  db: SqliteDatabase,
  fetchedByTable: Map<string, { present: boolean; rows: Record<string, unknown>[] }>,
): TableSummary[] {
  const summaries: TableSummary[] = [];

  const stmtMuses = db.prepare(`
    INSERT INTO relay_muses (
      id, owner_id, recipient, name, token_hash, dropbox_root, created_at,
      last_claim_at, setup_done, first_connected_at, last_result_at,
      token_rotated_at, email_owner, cap_chat, cap_image, cap_video,
      relay_version, patch_seq, relay_features, relay_code_sha256,
      version_checked_at, patch_token_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      recipient = excluded.recipient,
      name = excluded.name,
      token_hash = excluded.token_hash,
      dropbox_root = excluded.dropbox_root,
      created_at = excluded.created_at,
      last_claim_at = excluded.last_claim_at,
      setup_done = excluded.setup_done,
      first_connected_at = excluded.first_connected_at,
      last_result_at = excluded.last_result_at,
      token_rotated_at = excluded.token_rotated_at,
      email_owner = excluded.email_owner,
      cap_chat = excluded.cap_chat,
      cap_image = excluded.cap_image,
      cap_video = excluded.cap_video,
      relay_version = excluded.relay_version,
      patch_seq = excluded.patch_seq,
      relay_features = excluded.relay_features,
      relay_code_sha256 = excluded.relay_code_sha256,
      version_checked_at = excluded.version_checked_at,
      patch_token_hash = excluded.patch_token_hash
  `);

  const stmtAgentsOpenai = db.prepare(`
    INSERT INTO relay_agents_openai (
      id, owner_id, name, base_url, model, api_key, system_prompt, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      name = excluded.name,
      base_url = excluded.base_url,
      model = excluded.model,
      api_key = excluded.api_key,
      system_prompt = excluded.system_prompt,
      created_at = excluded.created_at
  `);

  const stmtProjects = db.prepare(`
    INSERT INTO relay_projects (id, owner_id, name, description, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      name = excluded.name,
      description = excluded.description,
      created_at = excluded.created_at
  `);

  const stmtProjectAgents = db.prepare(`
    INSERT INTO relay_project_agents (
      id, project_id, owner_id, agent_kind, agent_ref, agent_name, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      owner_id = excluded.owner_id,
      agent_kind = excluded.agent_kind,
      agent_ref = excluded.agent_ref,
      agent_name = excluded.agent_name,
      created_at = excluded.created_at
  `);

  const stmtGroups = db.prepare(`
    INSERT INTO relay_groups (id, owner_id, name, rules, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      name = excluded.name,
      rules = excluded.rules,
      created_at = excluded.created_at
  `);

  const stmtGroupMembers = db.prepare(`
    INSERT INTO relay_group_members (
      group_id, muse_recipient, name, joined_at, last_seen_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(group_id, muse_recipient) DO UPDATE SET
      name = excluded.name,
      joined_at = excluded.joined_at,
      last_seen_at = excluded.last_seen_at
  `);

  const stmtConversations = db.prepare(`
    INSERT INTO relay_conversations (
      id, project_id, owner_id, title, mode, group_id, participants,
      system_prompt, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      project_id = excluded.project_id,
      owner_id = excluded.owner_id,
      title = excluded.title,
      mode = excluded.mode,
      group_id = excluded.group_id,
      participants = excluded.participants,
      system_prompt = excluded.system_prompt,
      created_at = excluded.created_at
  `);

  const stmtMessages = db.prepare(`
    INSERT INTO relay_messages (
      id, owner_id, recipient, action, params, status, nonce, expires_at,
      expires_at_unix, signature, claim_id, claim_expires_at, claimed_at,
      completed_at, attempts, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      recipient = excluded.recipient,
      action = excluded.action,
      params = excluded.params,
      status = excluded.status,
      nonce = excluded.nonce,
      expires_at = excluded.expires_at,
      expires_at_unix = excluded.expires_at_unix,
      signature = excluded.signature,
      claim_id = excluded.claim_id,
      claim_expires_at = excluded.claim_expires_at,
      claimed_at = excluded.claimed_at,
      completed_at = excluded.completed_at,
      attempts = excluded.attempts,
      created_at = excluded.created_at
  `);

  const stmtResults = db.prepare(`
    INSERT INTO relay_results (
      id, message_id, owner_id, status, output, error, claim_id,
      payload_sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      message_id = excluded.message_id,
      owner_id = excluded.owner_id,
      status = excluded.status,
      output = excluded.output,
      error = excluded.error,
      claim_id = COALESCE(relay_results.claim_id, excluded.claim_id),
      payload_sha256 = COALESCE(relay_results.payload_sha256, excluded.payload_sha256),
      created_at = excluded.created_at
  `);

  const stmtGroupPosts = db.prepare(`
    INSERT INTO relay_group_posts (
      message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET
      group_id = excluded.group_id,
      owner_id = excluded.owner_id,
      from_kind = excluded.from_kind,
      from_name = excluded.from_name,
      turn = excluded.turn,
      batch_id = excluded.batch_id,
      created_at = excluded.created_at
  `);

  const stmtOpenaiMessages = db.prepare(`
    INSERT INTO relay_openai_messages (
      id, conversation_id, owner_id, role, agent_ref, agent_name, content,
      status, error, dropbox_paths, reply_to, turn, claimed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      conversation_id = excluded.conversation_id,
      owner_id = excluded.owner_id,
      role = excluded.role,
      agent_ref = excluded.agent_ref,
      agent_name = excluded.agent_name,
      content = excluded.content,
      status = excluded.status,
      error = excluded.error,
      dropbox_paths = excluded.dropbox_paths,
      reply_to = excluded.reply_to,
      turn = excluded.turn,
      claimed_at = excluded.claimed_at,
      created_at = excluded.created_at
  `);

  const stmtMigrations = db.prepare(`
    INSERT INTO relay_migrations (
      id, owner_id, seq, semver, direction, target_migration_seq,
      target_semver, prompt, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      seq = excluded.seq,
      semver = excluded.semver,
      direction = excluded.direction,
      target_migration_seq = excluded.target_migration_seq,
      target_semver = excluded.target_semver,
      prompt = excluded.prompt,
      notes = excluded.notes,
      created_at = excluded.created_at
  `);

  const stmtPatches = db.prepare(`
    INSERT INTO relay_patches (
      id, owner_id, recipient, version_seq, semver, direction, target_patch_seq,
      target_semver, manifest, signature, artifact_path, artifact_sha256,
      status, nonce, expires_at, claim_id, claim_expires_at, claimed_at,
      completed_at, attempts, created_at, migration_id, migration_seq
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      recipient = excluded.recipient,
      version_seq = excluded.version_seq,
      semver = excluded.semver,
      direction = excluded.direction,
      target_patch_seq = excluded.target_patch_seq,
      target_semver = excluded.target_semver,
      manifest = excluded.manifest,
      signature = excluded.signature,
      artifact_path = excluded.artifact_path,
      artifact_sha256 = excluded.artifact_sha256,
      status = excluded.status,
      nonce = excluded.nonce,
      expires_at = excluded.expires_at,
      claim_id = excluded.claim_id,
      claim_expires_at = excluded.claim_expires_at,
      claimed_at = excluded.claimed_at,
      completed_at = excluded.completed_at,
      attempts = excluded.attempts,
      created_at = excluded.created_at,
      migration_id = excluded.migration_id,
      migration_seq = excluded.migration_seq
  `);

  const stmtPatchResults = db.prepare(`
    INSERT INTO relay_patch_results (
      id, patch_id, owner_id, status, result, error, claim_id,
      payload_sha256, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      patch_id = excluded.patch_id,
      owner_id = excluded.owner_id,
      status = excluded.status,
      result = excluded.result,
      error = excluded.error,
      claim_id = COALESCE(relay_patch_results.claim_id, excluded.claim_id),
      payload_sha256 = COALESCE(relay_patch_results.payload_sha256, excluded.payload_sha256),
      created_at = excluded.created_at
  `);

  const stmtApiKeys = db.prepare(`
    INSERT INTO relay_api_keys (
      id, owner_id, name, prefix, key_hash, key_secret, created_at,
      last_used_at, revoked_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      owner_id = excluded.owner_id,
      name = excluded.name,
      prefix = excluded.prefix,
      key_hash = excluded.key_hash,
      key_secret = excluded.key_secret,
      created_at = excluded.created_at,
      last_used_at = COALESCE(relay_api_keys.last_used_at, excluded.last_used_at),
      revoked_at = excluded.revoked_at,
      expires_at = excluded.expires_at
  `);

  const stmtApiUsage = db.prepare(`
    INSERT OR IGNORE INTO relay_api_usage (
      id, owner_id, key_id, endpoint, model, status, latency_ms,
      prompt_tokens, completion_tokens, error, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const runTx = db.transaction(() => {
    for (const spec of TABLES) {
      const data = fetchedByTable.get(spec.name);
      if (!data || !data.present) {
        summaries.push({
          table: spec.name,
          fetched: 0,
          written: 0,
          optionalSkipped: spec.optional,
        });
        continue;
      }

      let written = 0;
      for (const r of data.rows) {
        switch (spec.name) {
          case "relay_muses": {
            written += Number(
              stmtMuses.run(
                reqStr(r.id, "relay_muses.id"),
                reqStr(r.owner_id, "relay_muses.owner_id"),
                reqStr(r.recipient, "relay_muses.recipient"),
                reqStr(r.name, "relay_muses.name"),
                strOrNull(r.token_hash),
                reqStr(r.dropbox_root, "relay_muses.dropbox_root"),
                reqStr(r.created_at, "relay_muses.created_at"),
                strOrNull(r.last_claim_at),
                toSqliteBool(r.setup_done, 0),
                strOrNull(r.first_connected_at),
                strOrNull(r.last_result_at),
                strOrNull(r.token_rotated_at),
                strOrNull(r.email_owner),
                toSqliteBool(r.cap_chat, 1),
                toSqliteBool(r.cap_image, 1),
                toSqliteBool(r.cap_video, 1),
                strOrNull(r.relay_version),
                toNullableInt(r.patch_seq),
                toNullableJsonText(r.relay_features),
                strOrNull(r.relay_code_sha256),
                strOrNull(r.version_checked_at),
                strOrNull(r.patch_token_hash),
              ).changes,
            );
            break;
          }
          case "relay_agents_openai": {
            written += Number(
              stmtAgentsOpenai.run(
                reqStr(r.id, "relay_agents_openai.id"),
                reqStr(r.owner_id, "relay_agents_openai.owner_id"),
                reqStr(r.name, "relay_agents_openai.name"),
                reqStr(r.base_url, "relay_agents_openai.base_url"),
                reqStr(r.model, "relay_agents_openai.model"),
                reqStr(r.api_key, "relay_agents_openai.api_key"),
                String(r.system_prompt ?? ""),
                reqStr(r.created_at, "relay_agents_openai.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_projects": {
            written += Number(
              stmtProjects.run(
                reqStr(r.id, "relay_projects.id"),
                reqStr(r.owner_id, "relay_projects.owner_id"),
                reqStr(r.name, "relay_projects.name"),
                String(r.description ?? ""),
                reqStr(r.created_at, "relay_projects.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_project_agents": {
            written += Number(
              stmtProjectAgents.run(
                reqStr(r.id, "relay_project_agents.id"),
                reqStr(r.project_id, "relay_project_agents.project_id"),
                reqStr(r.owner_id, "relay_project_agents.owner_id"),
                reqStr(r.agent_kind, "relay_project_agents.agent_kind"),
                reqStr(r.agent_ref, "relay_project_agents.agent_ref"),
                reqStr(r.agent_name, "relay_project_agents.agent_name"),
                reqStr(r.created_at, "relay_project_agents.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_groups": {
            written += Number(
              stmtGroups.run(
                reqStr(r.id, "relay_groups.id"),
                reqStr(r.owner_id, "relay_groups.owner_id"),
                reqStr(r.name, "relay_groups.name"),
                strOrNull(r.rules),
                reqStr(r.created_at, "relay_groups.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_group_members": {
            written += Number(
              stmtGroupMembers.run(
                reqStr(r.group_id, "relay_group_members.group_id"),
                reqStr(r.muse_recipient, "relay_group_members.muse_recipient"),
                reqStr(r.name, "relay_group_members.name"),
                reqStr(r.joined_at, "relay_group_members.joined_at"),
                strOrNull(r.last_seen_at),
              ).changes,
            );
            break;
          }
          case "relay_conversations": {
            written += Number(
              stmtConversations.run(
                reqStr(r.id, "relay_conversations.id"),
                reqStr(r.project_id, "relay_conversations.project_id"),
                reqStr(r.owner_id, "relay_conversations.owner_id"),
                reqStr(r.title, "relay_conversations.title"),
                reqStr(r.mode, "relay_conversations.mode"),
                strOrNull(r.group_id),
                toJsonText(r.participants, "[]"),
                strOrNull(r.system_prompt),
                reqStr(r.created_at, "relay_conversations.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_messages": {
            written += Number(
              stmtMessages.run(
                reqStr(r.id, "relay_messages.id"),
                reqStr(r.owner_id, "relay_messages.owner_id"),
                reqStr(r.recipient, "relay_messages.recipient"),
                reqStr(r.action, "relay_messages.action"),
                toJsonText(r.params, "{}"),
                reqStr(r.status, "relay_messages.status"),
                reqStr(r.nonce, "relay_messages.nonce"),
                reqStr(r.expires_at, "relay_messages.expires_at"),
                toInt(r.expires_at_unix, 0),
                reqStr(r.signature, "relay_messages.signature"),
                strOrNull(r.claim_id),
                strOrNull(r.claim_expires_at),
                strOrNull(r.claimed_at),
                strOrNull(r.completed_at),
                toInt(r.attempts, 0),
                reqStr(r.created_at, "relay_messages.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_results": {
            written += Number(
              stmtResults.run(
                reqStr(r.id, "relay_results.id"),
                reqStr(r.message_id, "relay_results.message_id"),
                reqStr(r.owner_id, "relay_results.owner_id"),
                reqStr(r.status, "relay_results.status"),
                toJsonText(r.output, '{"dropbox_paths":[],"notes":null}'),
                strOrNull(r.error),
                strOrNull(r.claim_id),
                strOrNull(r.payload_sha256),
                reqStr(r.created_at, "relay_results.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_group_posts": {
            written += Number(
              stmtGroupPosts.run(
                reqStr(r.message_id, "relay_group_posts.message_id"),
                reqStr(r.group_id, "relay_group_posts.group_id"),
                reqStr(r.owner_id, "relay_group_posts.owner_id"),
                reqStr(r.from_kind, "relay_group_posts.from_kind"),
                reqStr(r.from_name, "relay_group_posts.from_name"),
                toInt(r.turn, 1),
                reqStr(r.batch_id, "relay_group_posts.batch_id"),
                reqStr(r.created_at, "relay_group_posts.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_openai_messages": {
            written += Number(
              stmtOpenaiMessages.run(
                reqStr(r.id, "relay_openai_messages.id"),
                reqStr(r.conversation_id, "relay_openai_messages.conversation_id"),
                reqStr(r.owner_id, "relay_openai_messages.owner_id"),
                reqStr(r.role, "relay_openai_messages.role"),
                strOrNull(r.agent_ref),
                reqStr(r.agent_name, "relay_openai_messages.agent_name"),
                String(r.content ?? ""),
                reqStr(r.status, "relay_openai_messages.status"),
                strOrNull(r.error),
                toJsonText(r.dropbox_paths, "[]"),
                toNullableJsonText(r.reply_to),
                toNullableInt(r.turn),
                strOrNull(r.claimed_at),
                reqStr(r.created_at, "relay_openai_messages.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_migrations": {
            written += Number(
              stmtMigrations.run(
                reqStr(r.id, "relay_migrations.id"),
                reqStr(r.owner_id, "relay_migrations.owner_id"),
                toInt(r.seq, 1),
                reqStr(r.semver, "relay_migrations.semver"),
                reqStr(r.direction, "relay_migrations.direction"),
                toNullableInt(r.target_migration_seq),
                strOrNull(r.target_semver),
                reqStr(r.prompt, "relay_migrations.prompt"),
                strOrNull(r.notes),
                reqStr(r.created_at, "relay_migrations.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_patches": {
            written += Number(
              stmtPatches.run(
                reqStr(r.id, "relay_patches.id"),
                reqStr(r.owner_id, "relay_patches.owner_id"),
                reqStr(r.recipient, "relay_patches.recipient"),
                toInt(r.version_seq, 1),
                reqStr(r.semver, "relay_patches.semver"),
                reqStr(r.direction, "relay_patches.direction"),
                toNullableInt(r.target_patch_seq),
                strOrNull(r.target_semver),
                toJsonText(r.manifest, "{}"),
                reqStr(r.signature, "relay_patches.signature"),
                strOrNull(r.artifact_path),
                strOrNull(r.artifact_sha256),
                reqStr(r.status, "relay_patches.status"),
                reqStr(r.nonce, "relay_patches.nonce"),
                reqStr(r.expires_at, "relay_patches.expires_at"),
                strOrNull(r.claim_id),
                strOrNull(r.claim_expires_at),
                strOrNull(r.claimed_at),
                strOrNull(r.completed_at),
                toInt(r.attempts, 0),
                reqStr(r.created_at, "relay_patches.created_at"),
                strOrNull(r.migration_id),
                toNullableInt(r.migration_seq),
              ).changes,
            );
            break;
          }
          case "relay_patch_results": {
            written += Number(
              stmtPatchResults.run(
                reqStr(r.id, "relay_patch_results.id"),
                reqStr(r.patch_id, "relay_patch_results.patch_id"),
                reqStr(r.owner_id, "relay_patch_results.owner_id"),
                reqStr(r.status, "relay_patch_results.status"),
                toJsonText(r.result, "{}"),
                strOrNull(r.error),
                strOrNull(r.claim_id),
                strOrNull(r.payload_sha256),
                reqStr(r.created_at, "relay_patch_results.created_at"),
              ).changes,
            );
            break;
          }
          case "relay_api_keys": {
            written += Number(
              stmtApiKeys.run(
                reqStr(r.id, "relay_api_keys.id"),
                reqStr(r.owner_id, "relay_api_keys.owner_id"),
                reqStr(r.name, "relay_api_keys.name"),
                reqStr(r.prefix, "relay_api_keys.prefix"),
                reqStr(r.key_hash, "relay_api_keys.key_hash"),
                strOrNull(r.key_secret),
                reqStr(r.created_at, "relay_api_keys.created_at"),
                strOrNull(r.last_used_at),
                strOrNull(r.revoked_at),
                strOrNull(r.expires_at),
              ).changes,
            );
            break;
          }
          case "relay_api_usage": {
            written += Number(
              stmtApiUsage.run(
                reqStr(r.id, "relay_api_usage.id"),
                reqStr(r.owner_id, "relay_api_usage.owner_id"),
                strOrNull(r.key_id),
                reqStr(r.endpoint, "relay_api_usage.endpoint"),
                strOrNull(r.model),
                toInt(r.status, 0),
                toInt(r.latency_ms, 0),
                toNullableInt(r.prompt_tokens),
                toNullableInt(r.completion_tokens),
                strOrNull(r.error),
                reqStr(r.created_at, "relay_api_usage.created_at"),
              ).changes,
            );
            break;
          }
        }
      }

      summaries.push({
        table: spec.name,
        fetched: data.rows.length,
        written,
      });
    }
  });

  runTx.immediate();
  return summaries;
}

function verifyRowsCryptographically(
  messages: Array<{
    id: string;
    owner_id: string;
    recipient: string;
    action: string;
    params: unknown;
    nonce: string;
    expires_at_unix: number | string;
    signature: string;
    status: string;
  }>,
  patches: Array<{
    id: string;
    manifest: unknown;
    signature: string;
    status: string;
  }>,
  fkViolations: number,
): VerifySummary {
  const hmacSecret = env.relaySigningSecret;
  const patchPubRaw = env.patchPublicKey;
  const patchPubKey = patchPubRaw ? parseEd25519PublicKey(patchPubRaw) : null;

  const activeMessages = messages.filter(
    (m) => m.status === "pending" || m.status === "processing",
  );
  const activePatches = patches.filter(
    (p) => p.status === "pending" || p.status === "processing",
  );

  let hmacVerified = 0;
  const hmacFailed: Array<{ id: string; reason: string }> = [];
  if (hmacSecret) {
    for (const msg of activeMessages) {
      const res = verifyMessageHmac(msg, hmacSecret);
      if (res.ok) {
        hmacVerified += 1;
      } else {
        hmacFailed.push({ id: msg.id, reason: res.reason ?? "failed" });
      }
    }
  }

  let ed25519Verified = 0;
  const ed25519Failed: Array<{ id: string; reason: string }> = [];
  if (patchPubKey) {
    for (const patch of activePatches) {
      const res = verifyPatchEd25519(patch, patchPubKey);
      if (res.ok) {
        ed25519Verified += 1;
      } else {
        ed25519Failed.push({ id: patch.id, reason: res.reason ?? "failed" });
      }
    }
  }

  return {
    hmacConfigured: Boolean(hmacSecret),
    hmacChecked: hmacSecret ? activeMessages.length : 0,
    hmacVerified,
    hmacFailed,
    ed25519Configured: Boolean(patchPubKey),
    ed25519Checked: patchPubKey ? activePatches.length : 0,
    ed25519Verified,
    ed25519Failed,
    fkViolations,
  };
}

function printSummaryTable(
  rows: Array<{ table: string; col1: string; col2: string; note?: string }>,
  header1: string,
  header2: string,
): void {
  const tableWidth = Math.max(24, ...rows.map((r) => r.table.length));
  const c1Width = Math.max(header1.length, ...rows.map((r) => r.col1.length));
  const c2Width = Math.max(header2.length, ...rows.map((r) => r.col2.length));
  const sep = `${"-".repeat(tableWidth)}  ${"-".repeat(c1Width)}  ${"-".repeat(c2Width)}`;

  console.log("");
  console.log(
    `${"Table".padEnd(tableWidth)}  ${header1.padStart(c1Width)}  ${header2.padStart(c2Width)}`,
  );
  console.log(sep);
  for (const r of rows) {
    const suffix = r.note ? `  (${r.note})` : "";
    console.log(
      `${r.table.padEnd(tableWidth)}  ${r.col1.padStart(c1Width)}  ${r.col2.padStart(c2Width)}${suffix}`,
    );
  }
  console.log(sep);
}

function printVerificationReport(v: VerifySummary): void {
  console.log("");
  console.log("Cryptographic & integrity verification:");
  console.log(`  Foreign key check violations : ${v.fkViolations}`);

  if (v.hmacConfigured) {
    console.log(
      `  HMAC-SHA256 (relay_messages) : ${v.hmacVerified}/${v.hmacChecked} verified (${v.hmacFailed.length} failed)`,
    );
    for (const f of v.hmacFailed.slice(0, 10)) {
      console.error(`    FAIL message ${f.id}: ${f.reason}`);
    }
  } else {
    console.log(
      "  HMAC-SHA256 (relay_messages) : skipped (RELAY_SIGNING_SECRET not set)",
    );
  }

  if (v.ed25519Configured) {
    console.log(
      `  Ed25519 (relay_patches)      : ${v.ed25519Verified}/${v.ed25519Checked} verified (${v.ed25519Failed.length} failed)`,
    );
    for (const f of v.ed25519Failed.slice(0, 10)) {
      console.error(`    FAIL patch ${f.id}: ${f.reason}`);
    }
  } else {
    console.log(
      "  Ed25519 (relay_patches)      : skipped (PATCH_PUBLIC_KEY not set)",
    );
  }
}

async function runVerifyOnly(opts: CliOptions): Promise<number> {
  if (!fs.existsSync(opts.dbPath)) {
    console.error(`Error: SQLite database does not exist at ${opts.dbPath}`);
    return 1;
  }

  const db = new Database(opts.dbPath, { readonly: true });
  try {
    db.pragma("foreign_keys = ON");
    const fkRows = db.pragma("foreign_key_check") as unknown[];

    const localCounts = new Map<string, number>();
    for (const spec of TABLES) {
      const existsRow = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(spec.name);
      if (!existsRow) {
        localCounts.set(spec.name, -1);
        continue;
      }
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${spec.name}`)
        .get() as { cnt: number };
      localCounts.set(spec.name, Number(row.cnt));
    }

    const activeMessages = db
      .prepare(
        `SELECT id, owner_id, recipient, action, params, nonce, expires_at_unix, signature, status
         FROM relay_messages WHERE status IN ('pending', 'processing')`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      recipient: string;
      action: string;
      params: string;
      nonce: string;
      expires_at_unix: number;
      signature: string;
      status: string;
    }>;

    const activePatches = db
      .prepare(
        `SELECT id, manifest, signature, status
         FROM relay_patches WHERE status IN ('pending', 'processing')`,
      )
      .all() as Array<{
      id: string;
      manifest: string;
      signature: string;
      status: string;
    }>;

    let countMismatch = false;
    const summaryRows: Array<{ table: string; col1: string; col2: string; note?: string }> = [];

    if (env.supabaseUrl && env.supabaseSecretKey) {
      for (const spec of TABLES) {
        const localCnt = localCounts.get(spec.name) ?? -1;
        const remote = await fetchRemoteTableCount(
          env.supabaseUrl,
          env.supabaseSecretKey,
          spec,
        );
        if (!remote.present && spec.optional) {
          summaryRows.push({
            table: spec.name,
            col1: String(Math.max(0, localCnt)),
            col2: "0",
            note: "optional, absent on Supabase",
          });
          continue;
        }
        const match = localCnt === remote.count;
        if (!match && !spec.optional) countMismatch = true;
        summaryRows.push({
          table: spec.name,
          col1: localCnt < 0 ? "MISSING" : String(localCnt),
          col2: String(remote.count),
          note: match ? "ok" : "MISMATCH",
        });
      }
      printSummaryTable(summaryRows, "SQLite", "Supabase");
    } else {
      console.warn(
        "[verify-only] SUPABASE_URL / SUPABASE_SECRET_KEY not set; skipping remote count comparison.",
      );
      for (const spec of TABLES) {
        const localCnt = localCounts.get(spec.name) ?? -1;
        summaryRows.push({
          table: spec.name,
          col1: localCnt < 0 ? "MISSING" : String(localCnt),
          col2: "-",
        });
      }
      printSummaryTable(summaryRows, "SQLite", "Supabase");
    }

    const v = verifyRowsCryptographically(
      activeMessages,
      activePatches,
      fkRows.length,
    );
    printVerificationReport(v);

    const hasErrors =
      fkRows.length > 0 ||
      v.hmacFailed.length > 0 ||
      v.ed25519Failed.length > 0 ||
      countMismatch;
    return hasErrors ? 1 : 0;
  } finally {
    db.close();
  }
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

  if (opts.verifyOnly) {
    return runVerifyOnly(opts);
  }

  if (!env.supabaseUrl || !env.supabaseSecretKey) {
    console.error(
      "Error: SUPABASE_URL and SUPABASE_SECRET_KEY must be set in .env or environment.",
    );
    return 1;
  }

  console.log(
    `Fetching ${TABLES.length} tables from ${env.supabaseUrl}${opts.dryRun ? " (DRY RUN)" : ""}...`,
  );

  const fetchedByTable = new Map<string, { present: boolean; rows: Record<string, unknown>[] }>();
  for (const spec of TABLES) {
    const res = await fetchAllTableRows(env.supabaseUrl, env.supabaseSecretKey, spec);
    fetchedByTable.set(spec.name, res);
  }

  if (opts.dryRun) {
    const summaryRows = TABLES.map((spec) => {
      const data = fetchedByTable.get(spec.name)!;
      return {
        table: spec.name,
        col1: String(data.rows.length),
        col2: "0",
        note: !data.present && spec.optional ? "optional, absent on Supabase" : "dry-run",
      };
    });
    printSummaryTable(summaryRows, "Fetched", "Written");

    const rawMessages = (fetchedByTable.get("relay_messages")?.rows ?? []) as Array<{
      id: string;
      owner_id: string;
      recipient: string;
      action: string;
      params: unknown;
      nonce: string;
      expires_at_unix: number | string;
      signature: string;
      status: string;
    }>;
    const rawPatches = (fetchedByTable.get("relay_patches")?.rows ?? []) as Array<{
      id: string;
      manifest: unknown;
      signature: string;
      status: string;
    }>;
    const v = verifyRowsCryptographically(rawMessages, rawPatches, 0);
    printVerificationReport(v);

    return v.hmacFailed.length > 0 || v.ed25519Failed.length > 0 ? 1 : 0;
  }

  fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true });
  const db = new Database(opts.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("busy_timeout = 5000");
    db.pragma("synchronous = NORMAL");
    db.pragma("foreign_keys = ON");
    initSchema(db);

    const importSummaries = importIntoSqlite(db, fetchedByTable);
    const fkRows = db.pragma("foreign_key_check") as unknown[];

    const activeMessages = db
      .prepare(
        `SELECT id, owner_id, recipient, action, params, nonce, expires_at_unix, signature, status
         FROM relay_messages WHERE status IN ('pending', 'processing')`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      recipient: string;
      action: string;
      params: string;
      nonce: string;
      expires_at_unix: number;
      signature: string;
      status: string;
    }>;

    const activePatches = db
      .prepare(
        `SELECT id, manifest, signature, status
         FROM relay_patches WHERE status IN ('pending', 'processing')`,
      )
      .all() as Array<{
      id: string;
      manifest: string;
      signature: string;
      status: string;
    }>;

    console.log(`Target SQLite DB: ${opts.dbPath}`);
    printSummaryTable(
      importSummaries.map((s) => ({
        table: s.table,
        col1: String(s.fetched),
        col2: String(s.written),
        note: s.optionalSkipped ? "optional, absent on Supabase" : undefined,
      })),
      "Fetched",
      "Upserted",
    );

    const v = verifyRowsCryptographically(
      activeMessages,
      activePatches,
      fkRows.length,
    );
    printVerificationReport(v);

    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // best-effort checkpoint
    }

    const hasErrors =
      fkRows.length > 0 || v.hmacFailed.length > 0 || v.ed25519Failed.length > 0;
    return hasErrors ? 1 : 0;
  } finally {
    db.close();
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    console.error("Import failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
