import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getOwnerAuth, requireAdminAuth, requireOwnerAuth } from "./auth.js";
import { db, touchKeyLastUsed } from "./db.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_NAME_MAX = 64;
const KEY_SECRET_LENGTH = 40;
const KEY_PREFIX_LENGTH = 12;
const USAGE_DAYS = new Set([7, 14, 30]);
const DEFAULT_USAGE_DAYS = 14;

const BASE62_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export interface ApiKeyContext {
  id: string;
  owner_id: string;
}

declare global {
  namespace Express {
    interface Request {
      apiKey?: ApiKeyContext;
    }
  }
}

// ---- OpenAI error shape (single builder, shared with gateway.ts) -----------

export function buildOpenAIError(
  message: string,
  type: string,
  code: string,
): { error: { message: string; type: string; code: string } } {
  return { error: { message, type, code } };
}

// ---- API key secret generation ---------------------------------------------

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function randomBase62(length: number): string {
  const out: string[] = [];
  while (out.length < length) {
    // Rejection sampling above 248 keeps byte % 62 unbiased (248 % 62 == 0).
    for (const byte of randomBytes(64)) {
      if (byte >= 248) continue;
      out.push(BASE62_ALPHABET.charAt(byte % 62));
      if (out.length === length) break;
    }
  }
  return out.join("");
}

/** `sk-relay-` + 40 base62 chars. The SHA-256 hash drives auth lookups; the
 * plaintext is also persisted in `key_secret` (owner-visible by design — see
 * migration 20261129001600) so the dashboard can re-display it any time. */
export function generateApiKeySecret(): {
  key: string;
  prefix: string;
  keyHash: string;
} {
  const key = `sk-relay-${randomBase62(KEY_SECRET_LENGTH)}`;
  return {
    key,
    prefix: key.slice(0, KEY_PREFIX_LENGTH),
    keyHash: sha256Hex(key),
  };
}

export { sha256Hex };

// ---- requireApiKey middleware ----------------------------------------------

interface ApiKeyLookupRow {
  id: string;
  owner_id: string;
  expires_at: string | null;
}

/**
 * Authenticates the `/v1` surface with a relay API key (`Authorization: Bearer
 * sk-relay-...`). Looks the presented secret up by SHA-256 in the local SQLite
 * store, stamps last_used_at locally (throttled to one write per key per
 * minute), and attaches `req.apiKey`.
 */
export function requireApiKey(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization ?? "").trim());
  const presented = match?.[1]?.trim();
  if (!presented) {
    res
      .status(401)
      .json(
        buildOpenAIError(
          "Missing API key. Send it via the Authorization header: `Authorization: Bearer sk-relay-...`.",
          "invalid_request_error",
          "invalid_api_key",
        ),
      );
    return;
  }

  const row = db
    .prepare(
      "SELECT id, owner_id, expires_at FROM relay_api_keys WHERE key_hash = ? AND revoked_at IS NULL LIMIT 1",
    )
    .get(sha256Hex(presented)) as ApiKeyLookupRow | undefined;
  if (!row) {
    res
      .status(401)
      .json(
        buildOpenAIError(
          "Incorrect API key provided.",
          "invalid_request_error",
          "invalid_api_key",
        ),
      );
    return;
  }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    res
      .status(401)
      .json(
        buildOpenAIError(
          "This API key has expired.",
          "invalid_request_error",
          "invalid_api_key",
        ),
      );
    return;
  }

  req.apiKey = { id: row.id, owner_id: row.owner_id };

  // Local last_used_at stamp (throttled in db.ts) — never fails the request.
  touchKeyLastUsed(row.id);

  next();
}

// ---- /api/keys CRUD (owner JWT, dashboard contract) -------------------------

interface ApiKeyFullRow {
  id: string;
  name: string;
  prefix: string;
  key_secret?: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
}

/** Express 5 route params may be string | string[] — take the first string. */
function paramToString(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : "";
}

function keyExists(ownerId: string, keyId: string): boolean {
  const row = db
    .prepare(
      "SELECT id FROM relay_api_keys WHERE id = ? AND owner_id = ? LIMIT 1",
    )
    .get(keyId, ownerId);
  return row !== undefined;
}

async function handleCreateKey(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const body = (req.body ?? {}) as { name?: unknown; expires_at?: unknown };

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 1 || name.length > KEY_NAME_MAX) {
    res.status(400).json({ error: "invalid_name" });
    return;
  }

  let expiresAt: string | null = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (
      typeof body.expires_at !== "string" ||
      Number.isNaN(Date.parse(body.expires_at))
    ) {
      res.status(400).json({ error: "invalid_expires_at" });
      return;
    }
    expiresAt = new Date(Date.parse(body.expires_at)).toISOString();
  }

  const { key, prefix, keyHash } = generateApiKeySecret();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  try {
    db.prepare(
      "INSERT INTO relay_api_keys (id, owner_id, name, prefix, key_hash, key_secret, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, auth.userId, name, prefix, keyHash, key, createdAt, expiresAt);
  } catch (err) {
    console.error("api key insert failed:", err);
    res.status(500).json({ error: "key_create_failed" });
    return;
  }
  // `key` is the full secret — persisted in `key_secret` too, so the owner can
  // re-display it later (owner call 29/11: nothing here is secret from them).
  res.status(201).json({
    id,
    name,
    prefix,
    key,
    created_at: createdAt,
    expires_at: expiresAt,
  });
}

async function handleListKeys(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const rows = db
    .prepare(
      "SELECT id, name, prefix, key_secret, created_at, last_used_at, revoked_at, expires_at FROM relay_api_keys WHERE owner_id = ? ORDER BY created_at DESC",
    )
    .all(auth.userId) as ApiKeyFullRow[];
  // Plaintext secret rides along as `key` (owner-visible by design — see
  // migration 20261129001600); rows created before that column surface null.
  res.json({
    keys: rows.map(({ key_secret, ...row }) => ({ ...row, key: key_secret ?? null })),
  });
}

async function handleRevokeKey(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const id = paramToString(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  const updated = db
    .prepare(
      "UPDATE relay_api_keys SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL",
    )
    .run(new Date().toISOString(), id, auth.userId);
  if (Number(updated.changes) > 0) {
    res.json({ ok: true });
    return;
  }
  // Nothing updated: already revoked (idempotent OK) or not owned/missing.
  if (keyExists(auth.userId, id)) {
    res.json({ ok: true });
    return;
  }
  res.status(404).json({ error: "key_not_found" });
}

async function handleDeleteKey(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const id = paramToString(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "invalid_id" });
    return;
  }
  // Usage rows keep their history with key_id nulled so historical usage
  // summaries remain intact after a key is deleted. Single local writer, so a
  // 0-change delete simply means the key is not (or no longer) there.
  const deleted = db.transaction((keyId: string, ownerId: string) => {
    db.prepare("UPDATE relay_api_usage SET key_id = NULL WHERE key_id = ?").run(keyId);
    return db
      .prepare("DELETE FROM relay_api_keys WHERE id = ? AND owner_id = ?")
      .run(keyId, ownerId);
  })(id, auth.userId);
  if (Number(deleted.changes) > 0) {
    res.json({ ok: true });
    return;
  }
  res.status(404).json({ error: "key_not_found" });
}

// ---- /api/usage summaries ---------------------------------------------------
// relay_api_usage and relay_messages live in the local SQLite store: the
// window's rows are selected with bound params and aggregated in Node.

interface UsageRow {
  key_id: string | null;
  model: string | null;
  status: number;
  latency_ms: number;
  created_at: string;
}

interface RelayMessageLite {
  action: string;
  status: string;
  created_at: string;
}

function parseDays(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_USAGE_DAYS;
  const parsed = Number(raw);
  return USAGE_DAYS.has(parsed) ? parsed : null;
}

function buildDayList(days: number): string[] {
  const nowMs = Date.now();
  const list: string[] = [];
  for (let i = days - 1; i >= 0; i--) {
    list.push(new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10));
  }
  return list;
}

async function handleUsageSummary(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const days = parseDays(req.query.days);
  if (days === null) {
    res.status(400).json({ error: "invalid_days" });
    return;
  }

  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      "SELECT key_id, model, status, latency_ms, created_at FROM relay_api_usage WHERE owner_id = ? AND created_at >= ? ORDER BY created_at ASC",
    )
    .all(auth.userId, sinceIso) as UsageRow[];

  const dayList = buildDayList(days);
  interface DayAgg {
    requests: number;
    errors: number;
    latency: number;
  }
  const byDay = new Map<string, DayAgg>();
  for (const date of dayList) byDay.set(date, { requests: 0, errors: 0, latency: 0 });
  const byModel = new Map<string, { requests: number; errors: number }>();
  const byKey = new Map<string, { requests: number }>();
  let totalRequests = 0;
  let totalErrors = 0;

  for (const row of rows) {
    // created_at is a UTC ISO string — the date prefix groups by UTC day.
    const date = row.created_at.slice(0, 10);
    const isError = row.status >= 400;
    totalRequests += 1;
    if (isError) totalErrors += 1;
    const day = byDay.get(date);
    if (day) {
      day.requests += 1;
      if (isError) day.errors += 1;
      day.latency += row.latency_ms;
    }
    if (row.model !== null && row.model !== "") {
      const model = byModel.get(row.model) ?? { requests: 0, errors: 0 };
      model.requests += 1;
      if (isError) model.errors += 1;
      byModel.set(row.model, model);
    }
    const keyId = row.key_id ?? "";
    const keyEntry = byKey.get(keyId) ?? { requests: 0 };
    keyEntry.requests += 1;
    byKey.set(keyId, keyEntry);
  }

  // Resolve key display names (usage rows only carry key_id).
  const keyNames = new Map<string, string>();
  const keyRows = db
    .prepare("SELECT id, name FROM relay_api_keys WHERE owner_id = ?")
    .all(auth.userId) as { id: string; name: string }[];
  for (const row of keyRows) keyNames.set(row.id, row.name);
  const deskRows = db
    .prepare("SELECT id, name FROM relay_desk_credentials WHERE owner_id = ?")
    .all(auth.userId) as { id: string; name: string }[];
  for (const row of deskRows) keyNames.set(row.id, row.name);

  res.json({
    days: dayList.map((date) => {
      const day = byDay.get(date) ?? { requests: 0, errors: 0, latency: 0 };
      return {
        date,
        requests: day.requests,
        errors: day.errors,
        avg_latency_ms:
          day.requests > 0 ? Math.round(day.latency / day.requests) : 0,
      };
    }),
    by_model: [...byModel.entries()]
      .map(([model, agg]) => ({ model, requests: agg.requests, errors: agg.errors }))
      .sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model)),
    by_key: [...byKey.entries()]
      .map(([keyId, agg]) => ({
        key_id: keyId === "" ? null : keyId,
        key_name: keyId === "" ? null : keyNames.get(keyId) ?? null,
        requests: agg.requests,
      }))
      .sort((a, b) => b.requests - a.requests),
    totals: {
      requests: totalRequests,
      errors: totalErrors,
      success_rate:
        totalRequests > 0
          ? Math.round(((totalRequests - totalErrors) / totalRequests) * 10_000) /
            10_000
          : 0,
    },
  });
}

async function handleRelayUsageSummary(
  req: Request,
  res: Response,
): Promise<void> {
  const auth = getOwnerAuth(req);
  const days = parseDays(req.query.days);
  if (days === null) {
    res.status(400).json({ error: "invalid_days" });
    return;
  }

  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const rows = db
    .prepare(
      "SELECT action, status, created_at FROM relay_messages WHERE owner_id = ? AND created_at >= ? ORDER BY created_at ASC",
    )
    .all(auth.userId, sinceIso) as RelayMessageLite[];

  interface RelayDayAgg {
    chat: number;
    image: number;
    video: number;
    done: number;
    failed: number;
  }
  const dayList = buildDayList(days);
  const byDay = new Map<string, RelayDayAgg>();
  for (const date of dayList) {
    byDay.set(date, { chat: 0, image: 0, video: 0, done: 0, failed: 0 });
  }
  for (const row of rows) {
    const day = byDay.get(row.created_at.slice(0, 10));
    if (!day) continue;
    if (row.action === "chat") day.chat += 1;
    else if (row.action === "image") day.image += 1;
    else if (row.action === "video") day.video += 1;
    if (row.status === "done") day.done += 1;
    else if (row.status === "failed") day.failed += 1;
  }

  res.json({
    days: dayList.map((date) => {
      const day = byDay.get(date) ?? {
        chat: 0,
        image: 0,
        video: 0,
        done: 0,
        failed: 0,
      };
      return {
        date,
        chat: day.chat,
        image: day.image,
        video: day.video,
        done: day.done,
        failed: day.failed,
      };
    }),
  });
}

// ---- /api/usage/logs (owner JWT — request history for the dashboard) ---------
// The filtered window is selected whole from local SQLite and page-sliced in
// Node — `total` stays exact without a second count query.

interface UsageLogRow {
  id: string;
  created_at: string;
  endpoint: string;
  model: string | null;
  status: number;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
  key_id: string | null;
}

/** First string of an Express 5 query value (string | string[] | ParsedQs). */
function queryParamString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

/**
 * Parses an integer query param with inclusive bounds; missing/"" returns the
 * default. Returns null when the value is not an integer within bounds.
 */
function parseIntBounded(
  raw: unknown,
  min: number,
  max: number | null,
  fallback: number,
): number | null {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min) return null;
  if (max !== null && parsed > max) return null;
  return parsed;
}

export async function handleUsageLogs(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);

  const days = parseDays(req.query.days);
  if (days === null) {
    res.status(400).json({ error: "invalid_days" });
    return;
  }
  const limit = parseIntBounded(req.query.limit, 1, 200, 50);
  if (limit === null) {
    res.status(400).json({ error: "invalid_limit" });
    return;
  }
  const offset = parseIntBounded(req.query.offset, 0, null, 0);
  if (offset === null) {
    res.status(400).json({ error: "invalid_offset" });
    return;
  }
  const keyId = queryParamString(req.query.key_id)?.trim() ?? "";
  if (keyId && !UUID_RE.test(keyId)) {
    res.status(400).json({ error: "invalid_key_id" });
    return;
  }
  const outcome = queryParamString(req.query.outcome)?.trim() ?? "";
  if (outcome && outcome !== "ok" && outcome !== "error") {
    res.status(400).json({ error: "invalid_outcome" });
    return;
  }

  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const conditions = ["owner_id = ?", "created_at >= ?"];
  const params: (string | number)[] = [auth.userId, sinceIso];
  if (keyId) {
    conditions.push("key_id = ?");
    params.push(keyId);
  }
  if (outcome === "error") conditions.push("status >= 400");
  else if (outcome === "ok") conditions.push("status < 400");

  const rows = db
    .prepare(
      `SELECT id, created_at, endpoint, model, status, latency_ms, prompt_tokens, completion_tokens, error, key_id
       FROM relay_api_usage WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
    )
    .all(...params) as UsageLogRow[];

  // Resolve key display names: usage rows only carry key_id. Owner key volume
  // is tiny, so all keys are fetched once and mapped in Node; a deleted key
  // misses the map → key_name null (same tolerance as handleUsageSummary).
  const keyNames = new Map<string, string>();
  const keyRows = db
    .prepare("SELECT id, name FROM relay_api_keys WHERE owner_id = ?")
    .all(auth.userId) as { id: string; name: string }[];
  for (const row of keyRows) keyNames.set(row.id, row.name);
  const deskRows = db
    .prepare("SELECT id, name FROM relay_desk_credentials WHERE owner_id = ?")
    .all(auth.userId) as { id: string; name: string }[];
  for (const row of deskRows) keyNames.set(row.id, row.name);

  res.json({
    logs: rows.slice(offset, offset + limit).map((row) => ({
      ...row,
      key_name: row.key_id ? (keyNames.get(row.key_id) ?? null) : null,
    })),
    total: rows.length,
  });
}

/** Mounts the API-key management + usage endpoints (owner JWT auth). */
export function mountApiKeys(app: Express): void {
  const jsonParser = express.json({ limit: "2mb" });
  app.post("/api/keys", requireAdminAuth, jsonParser, handleCreateKey);
  app.get("/api/keys", requireAdminAuth, handleListKeys);
  app.post("/api/keys/:id/revoke", requireAdminAuth, handleRevokeKey);
  app.delete("/api/keys/:id", requireAdminAuth, handleDeleteKey);
  app.get("/api/usage/summary", requireOwnerAuth, handleUsageSummary);
  app.get("/api/usage/relay-summary", requireOwnerAuth, handleRelayUsageSummary);
  app.get("/api/usage/logs", requireAdminAuth, handleUsageLogs);
}
