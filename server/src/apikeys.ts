import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { env } from "./env.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_NAME_MAX = 64;
const KEY_SECRET_LENGTH = 40;
const KEY_PREFIX_LENGTH = 12;
const USAGE_DAYS = new Set([7, 14, 30]);
const DEFAULT_USAGE_DAYS = 14;
const PAGE_SIZE = 1000;
// Hard stop for pagination — 50k rows is far beyond owner-private volume.
const PAGE_LIMIT = 50;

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

// ---- service-role PostgREST helpers ----------------------------------------
// The gateway and key management run outside a browser session, so they use
// SUPABASE_SECRET_KEY (service role, bypasses RLS) and scope every query by
// owner_id explicitly. No table names are interpolated from user input.

export interface ServiceRestResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

export async function serviceRest<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  pathWithQuery: string,
  body?: unknown,
  prefer?: string,
): Promise<ServiceRestResult<T>> {
  if (!env.supabaseSecretKey) {
    return { ok: false, status: 503, data: null, error: "service_role_missing" };
  }
  const headers: Record<string, string> = {
    apikey: env.supabaseSecretKey,
    Authorization: `Bearer ${env.supabaseSecretKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (prefer) headers.Prefer = prefer;
  try {
    const res = await fetch(`${env.supabaseUrl}/rest/v1/${pathWithQuery}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: `supabase_http_${res.status}`,
      };
    }
    if (res.status === 204) return { ok: true, status: 204, data: null };
    const text = await res.text();
    if (!text) return { ok: true, status: res.status, data: null };
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) as T };
    } catch {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: "supabase_invalid_response",
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: null,
      error: err instanceof Error ? err.message : "supabase_upstream_error",
    };
  }
}

/**
 * GETs every row of a filtered query, following PostgREST offset pagination.
 * Returns null when any page fails so callers can distinguish a partial read.
 */
export async function serviceRestAllRows<T>(
  pathWithQuery: string,
): Promise<T[] | null> {
  const rows: T[] = [];
  for (let page = 0; page < PAGE_LIMIT; page++) {
    const sep = pathWithQuery.includes("?") ? "&" : "?";
    const result = await serviceRest<T[]>(
      "GET",
      `${pathWithQuery}${sep}limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
    );
    if (!result.ok || !Array.isArray(result.data)) return null;
    rows.push(...result.data);
    if (result.data.length < PAGE_SIZE) return rows;
  }
  return rows;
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
 * sk-relay-...`). Looks the presented secret up by SHA-256 via the service
 * role, stamps last_used_at fire-and-forget, and attaches `req.apiKey`.
 */
export async function requireApiKey(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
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

  const lookup = await serviceRest<ApiKeyLookupRow[]>(
    "GET",
    `relay_api_keys?select=id,owner_id,expires_at&key_hash=eq.${sha256Hex(presented)}&revoked_at=is.null&limit=1`,
  );
  if (lookup.error === "service_role_missing") {
    res
      .status(503)
      .json(
        buildOpenAIError(
          "API key authentication is unavailable: the server is missing its Supabase service role key.",
          "api_error",
          "auth_not_configured",
        ),
      );
    return;
  }
  const row =
    lookup.ok && Array.isArray(lookup.data) ? lookup.data[0] : undefined;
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

  // Fire-and-forget last_used_at stamp — never blocks or fails the request.
  void serviceRest("PATCH", `relay_api_keys?id=eq.${row.id}`, {
    last_used_at: new Date().toISOString(),
  });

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

async function keyExists(ownerId: string, keyId: string): Promise<boolean> {
  const existing = await serviceRest<{ id: string }[]>(
    "GET",
    `relay_api_keys?select=id&id=eq.${keyId}&owner_id=eq.${ownerId}&limit=1`,
  );
  return Boolean(
    existing.ok && Array.isArray(existing.data) && existing.data.length > 0,
  );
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
  const inserted = await serviceRest<ApiKeyFullRow[]>(
    "POST",
    "relay_api_keys?select=id,name,prefix,created_at,expires_at",
    { owner_id: auth.userId, name, prefix, key_hash: keyHash, key_secret: key, expires_at: expiresAt },
    "return=representation",
  );
  const row =
    inserted.ok && Array.isArray(inserted.data) ? inserted.data[0] : undefined;
  if (!row) {
    console.error("api key insert failed:", inserted.error ?? inserted.status);
    res
      .status(inserted.error === "service_role_missing" ? 503 : 502)
      .json({ error: "key_create_failed" });
    return;
  }
  // `key` is the full secret — persisted in `key_secret` too, so the owner can
  // re-display it later (owner call 29/11: nothing here is secret from them).
  res.status(201).json({
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    key,
    created_at: row.created_at,
    expires_at: row.expires_at,
  });
}

async function handleListKeys(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const rows = await serviceRestAllRows<ApiKeyFullRow>(
    `relay_api_keys?select=id,name,prefix,key_secret,created_at,last_used_at,revoked_at,expires_at&owner_id=eq.${auth.userId}&order=created_at.desc`,
  );
  if (!rows) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }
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
  const updated = await serviceRest<{ id: string }[]>(
    "PATCH",
    `relay_api_keys?id=eq.${id}&owner_id=eq.${auth.userId}&revoked_at=is.null&select=id`,
    { revoked_at: new Date().toISOString() },
    "return=representation",
  );
  const rows =
    updated.ok && Array.isArray(updated.data) ? updated.data.length : 0;
  if (rows > 0) {
    res.json({ ok: true });
    return;
  }
  // Nothing updated: already revoked (idempotent OK) or not owned/missing.
  if (await keyExists(auth.userId, id)) {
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
  const deleted = await serviceRest<{ id: string }[]>(
    "DELETE",
    `relay_api_keys?id=eq.${id}&owner_id=eq.${auth.userId}&select=id`,
    undefined,
    "return=representation",
  );
  const rows =
    deleted.ok && Array.isArray(deleted.data) ? deleted.data.length : 0;
  if (rows > 0) {
    // Usage rows survive via the FK's on delete set null.
    res.json({ ok: true });
    return;
  }
  if (await keyExists(auth.userId, id)) {
    // Deleted concurrently between our two calls — the goal state is reached.
    res.json({ ok: true });
    return;
  }
  res.status(404).json({ error: "key_not_found" });
}

// ---- /api/usage summaries ---------------------------------------------------
// PostgREST cannot do free-form GROUP BY from the server side and this data is
// owner-private at small volume, so the window's rows are fetched via the
// service role and aggregated in Node instead of adding an RPC.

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
  const rows = await serviceRestAllRows<UsageRow>(
    `relay_api_usage?select=key_id,model,status,latency_ms,created_at&owner_id=eq.${auth.userId}&created_at=gte.${encodeURIComponent(sinceIso)}&order=created_at.asc`,
  );
  if (!rows) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }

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
  const keyRows = await serviceRestAllRows<{ id: string; name: string }>(
    `relay_api_keys?select=id,name&owner_id=eq.${auth.userId}`,
  );
  if (keyRows) {
    for (const row of keyRows) keyNames.set(row.id, row.name);
  }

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
  const rows = await serviceRestAllRows<RelayMessageLite>(
    `relay_messages?select=action,status,created_at&owner_id=eq.${auth.userId}&created_at=gte.${encodeURIComponent(sinceIso)}&order=created_at.asc`,
  );
  if (!rows) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }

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
// Same volume rationale as handleUsageSummary: usage data is owner-private and
// small, so the filtered window is fetched whole via the service role and
// page-sliced in Node. That also makes `total` exact regardless of limit /
// offset without a second count query (PostgREST's count=exact would need the
// Content-Range response header, which serviceRest does not surface).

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

async function handleUsageLogs(req: Request, res: Response): Promise<void> {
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
  let path =
    `relay_api_usage?select=id,created_at,endpoint,model,status,latency_ms,prompt_tokens,completion_tokens,error,key_id` +
    `&owner_id=eq.${auth.userId}&created_at=gte.${encodeURIComponent(sinceIso)}` +
    `&order=created_at.desc`;
  if (keyId) path += `&key_id=eq.${keyId}`;
  if (outcome === "error") path += `&status=gte.400`;
  else if (outcome === "ok") path += `&status=lt.400`;

  const rows = await serviceRestAllRows<UsageLogRow>(path);
  if (!rows) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }

  // Resolve key display names: usage rows only carry key_id and PostgREST
  // cannot join tables from here. Owner key volume is tiny, so all keys are
  // fetched once and mapped in Node; a deleted key misses the map → key_name
  // null. A keys fetch failure degrades names to null (same tolerance as
  // handleUsageSummary) instead of failing the whole history request.
  const keyNames = new Map<string, string>();
  const keyRows = await serviceRestAllRows<{ id: string; name: string }>(
    `relay_api_keys?select=id,name&owner_id=eq.${auth.userId}`,
  );
  if (keyRows) {
    for (const row of keyRows) keyNames.set(row.id, row.name);
  }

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
  app.post("/api/keys", requireOwnerAuth, jsonParser, handleCreateKey);
  app.get("/api/keys", requireOwnerAuth, handleListKeys);
  app.post("/api/keys/:id/revoke", requireOwnerAuth, handleRevokeKey);
  app.delete("/api/keys/:id", requireOwnerAuth, handleDeleteKey);
  app.get("/api/usage/summary", requireOwnerAuth, handleUsageSummary);
  app.get("/api/usage/relay-summary", requireOwnerAuth, handleRelayUsageSummary);
  app.get("/api/usage/logs", requireOwnerAuth, handleUsageLogs);
}
