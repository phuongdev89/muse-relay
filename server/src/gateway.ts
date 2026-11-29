// Idempotency note: POST /v1/chat/completions (muse path),
// /v1/images/generations, /v1/images/edits and /v1/videos/generations enqueue
// a NEW relay job on
// every call — a client retry therefore runs the generation again instead of
// resuming the first job. This intentionally matches OpenAI behavior, where
// retrying a generation endpoint is a fresh billable operation; /v1 does not
// offer an idempotency-key mechanism yet.
//
// The gateway is MUSE-ONLY: every model id is one configured muse (name slug,
// legacy `muse/<recipient>` still accepted as an alias). OpenAI-agent
// passthrough was removed — calling the upstream directly is faster than
// relaying it through here. The router is mounted at /v1 and at the /api/v1
// alias (owner habit from the old serve.py); both share one rate-limit bucket
// per key and one usage-label space.
//
// Every response on /v1 carries per-key rate-limit headers for authenticated
// callers (a 401 has no key to attribute, so it carries none). Requests are
// metered into relay_api_usage fire-and-forget via the service role; a metering
// failure is logged but never affects the client response.

import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
  type Router,
} from "express";
import multer from "multer";
import { createHmac, randomUUID } from "node:crypto";
import {
  buildOpenAIError,
  requireApiKey,
  serviceRest,
  type ApiKeyContext,
} from "./apikeys.js";
import {
  downloadDropboxBuffer,
  fetchDropboxTempLink,
  isDropboxConfigured,
  uploadDropboxBuffer,
  validateDropboxPath,
} from "./dropbox.js";
import { env } from "./env.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// /api/v1 is a full alias of /v1 (see mountGateway) — same router instance.
const GATEWAY_MOUNT_PATHS = ["/v1", "/api/v1"] as const;
const RATE_LIMIT_PER_MINUTE = 120;
// Sync-hold ceilings for muse-backed chat/images. Sizing rationale: the muse
// daemon claims pending jobs at a ~10-30s cadence and the LLM/image generation
// itself runs 30-180s, so 300s (5 min) covers claim wait + generation with
// headroom on both phases; relay_messages rows expire after 30 minutes, which
// makes 300s a safe ceiling that never waits on a job whose row is already
// gone. Past the ceiling the request returns 504 result_timeout and the
// still-pending job row is cleaned up (the muse may still finish it; the
// result is simply not delivered to this caller). Video stays async (202 +
// status polling) because renders take minutes — far beyond any sane HTTP
// sync hold.
const MUSE_CHAT_TIMEOUT_MS = 300_000;
const MUSE_IMAGE_TIMEOUT_MS = 300_000;
const POLL_INTERVAL_MS = 1_000;
const PROMPT_MAX_CHARS = 4000;
const IMAGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
// Budget for a source image uploaded to /v1/images/edits (matches the 10 MB
// per-file limit the endpoint documents; generation's IMAGE_MAX_FILE_BYTES
// above is the separate download budget for b64_json delivery).
const IMAGE_EDIT_MAX_FILE_BYTES = 10 * 1024 * 1024;
// /v1/images/edits stores the caller's source image inside the muse's own
// Dropbox under this folder — the muse's working material, never deleted.
const MUSE_API_INPUTS_DIR = "api-inputs";
const IMAGE_EDIT_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp"]);
/** Canonical upload extension per accepted image type (jpeg → jpg). */
const IMAGE_EDIT_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const IMAGE_SIZES = new Set(["1024x1024", "1024x1792", "1792x1024", "1024x1536"]);
const VIDEO_SIZES = new Set(["720x1280", "1280x720"]);
// One size map serves both endpoints; each endpoint validates its own subset.
const SIZE_TO_ASPECT_RATIO: Record<string, string> = {
  "1024x1024": "1:1",
  "1024x1792": "9:16",
  "1792x1024": "16:9",
  "1024x1536": "3:4",
  "720x1280": "9:16",
  "1280x720": "16:9",
};

interface MuseRow {
  id: string;
  recipient: string;
  name: string;
  cap_chat: boolean | null;
  cap_image: boolean | null;
  cap_video: boolean | null;
  /** Muse's own Dropbox root — image edits upload caller inputs here. */
  dropbox_root: string;
  created_at: string;
}

interface RelayResultRow {
  status: string;
  output: Record<string, unknown> | null;
  error: string | null;
}

interface RelayMessageRow {
  status: string;
  created_at: string;
  expires_at_unix: number | string;
}

// ---- OpenAI-shaped error sender ---------------------------------------------

interface UsageEntry {
  model: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
}

type OpenAIErrorType = "invalid_request_error" | "api_error" | "rate_limit_error";

function sendOpenAIError(
  res: Response,
  entry: UsageEntry,
  status: number,
  code: string,
  message: string,
  type: OpenAIErrorType = "invalid_request_error",
): void {
  entry.error = code;
  res.status(status).json(buildOpenAIError(message, type, code));
}

// ---- usage metering (fire-and-forget) ---------------------------------------

function logUsageRow(
  key: ApiKeyContext,
  endpoint: string,
  status: number,
  latencyMs: number,
  entry: UsageEntry,
): void {
  const row = {
    owner_id: key.owner_id,
    key_id: key.id,
    endpoint,
    model: entry.model,
    status,
    latency_ms: Math.max(0, Math.round(latencyMs)),
    prompt_tokens: entry.prompt_tokens,
    completion_tokens: entry.completion_tokens,
    error: status >= 400 ? entry.error : null,
  };
  void serviceRest("POST", "relay_api_usage", row, "return=minimal").then(
    (result) => {
      if (!result.ok) {
        console.error(
          "relay_api_usage insert failed:",
          result.error ?? result.status,
        );
      }
    },
  );
}

function attachUsageLogger(
  res: Response,
  key: ApiKeyContext,
  endpoint: string,
): UsageEntry {
  const startedMs = performance.now();
  const entry: UsageEntry = {
    model: null,
    prompt_tokens: null,
    completion_tokens: null,
    error: null,
  };
  res.on("finish", () => {
    logUsageRow(key, endpoint, res.statusCode, performance.now() - startedMs, entry);
  });
  return entry;
}

// ---- rate limiting (in-memory token bucket, per key) ------------------------

interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetEpochSec: number;
  retryAfterSec: number;
}

const buckets = new Map<string, { tokens: number; lastMs: number }>();
const REFILL_PER_MS = RATE_LIMIT_PER_MINUTE / 60_000;

function pruneIdleBuckets(nowMs: number): void {
  if (buckets.size < 1000) return;
  const idleCutoff = nowMs - 10 * 60_000;
  for (const [keyId, bucket] of buckets) {
    if (bucket.lastMs < idleCutoff) buckets.delete(keyId);
  }
}

function consumeRateToken(keyId: string): RateLimitResult {
  const nowMs = Date.now();
  pruneIdleBuckets(nowMs);
  let bucket = buckets.get(keyId);
  if (!bucket) {
    bucket = { tokens: RATE_LIMIT_PER_MINUTE, lastMs: nowMs };
    buckets.set(keyId, bucket);
  }
  const elapsedMs = Math.max(0, nowMs - bucket.lastMs);
  bucket.tokens = Math.min(
    RATE_LIMIT_PER_MINUTE,
    bucket.tokens + elapsedMs * REFILL_PER_MS,
  );
  bucket.lastMs = nowMs;

  const allowed = bucket.tokens >= 1;
  if (allowed) bucket.tokens -= 1;
  const remaining = Math.max(0, Math.floor(bucket.tokens));
  // Reset = unix epoch when the bucket is fully refilled; on a 429 the client
  // additionally gets Retry-After (earliest moment a request can succeed).
  const fullInSec = Math.ceil(
    (RATE_LIMIT_PER_MINUTE - bucket.tokens) / REFILL_PER_MS / 1000,
  );
  const resetEpochSec = Math.floor(nowMs / 1000) + Math.max(0, fullInSec);
  const retryAfterSec = allowed
    ? 0
    : Math.max(1, Math.ceil((1 - bucket.tokens) / REFILL_PER_MS / 1000));
  return { allowed, remaining, resetEpochSec, retryAfterSec };
}

function applyRateLimitHeaders(res: Response, result: RateLimitResult): void {
  res.setHeader("X-RateLimit-Limit", String(RATE_LIMIT_PER_MINUTE));
  res.setHeader("X-RateLimit-Remaining", String(result.remaining));
  res.setHeader("X-RateLimit-Reset", String(result.resetEpochSec));
}

/**
 * Collapses uuid path segments to ":id" so usage rows group by route shape.
 * Both mount points (/v1 and the /api/v1 alias) are normalized to /v1 so usage
 * rows aggregate per surface, never per alias.
 */
function endpointLabel(baseUrl: string, path: string): string {
  const base = baseUrl === "/api/v1" ? "/v1" : baseUrl;
  const segments = path.split("/").map((seg) => (UUID_RE.test(seg) ? ":id" : seg));
  return `${base}${segments.join("/")}`;
}

function rateLimitByKey(req: Request, res: Response, next: NextFunction): void {
  const key = req.apiKey;
  if (!key) {
    next();
    return;
  }
  const startedMs = performance.now();
  const result = consumeRateToken(key.id);
  applyRateLimitHeaders(res, result);
  if (!result.allowed) {
    logUsageRow(key, endpointLabel(req.baseUrl, req.path), 429, performance.now() - startedMs, {
      model: null,
      prompt_tokens: null,
      completion_tokens: null,
      error: "rate_limit_exceeded",
    });
    res.setHeader("Retry-After", String(result.retryAfterSec));
    res
      .status(429)
      .json(
        buildOpenAIError(
          `Rate limit exceeded; retry after ${result.retryAfterSec}s`,
          "rate_limit_error",
          "rate_limit_exceeded",
        ),
      );
    return;
  }
  next();
}

// ---- muse relay signing (port of supabase/functions/_shared/relay.ts) -------
// Deno Web Crypto → node:crypto, byte-for-byte compatible with claim_message's
// verifyMessageSignature: stableStringify of the canonical field set, then
// HMAC-SHA256 over the payload with RELAY_SIGNING_SECRET, hex-encoded.

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

function signRelayMessage(fields: {
  id: string;
  owner_id: string;
  recipient: string;
  action: string;
  params: Record<string, unknown>;
  nonce: string;
  expires_at_unix: number;
}): string {
  const payload = stableStringify({
    action: fields.action,
    expires_at_unix: fields.expires_at_unix,
    id: fields.id,
    nonce: fields.nonce,
    owner_id: fields.owner_id,
    params: fields.params,
    recipient: fields.recipient,
  });
  return createHmac("sha256", env.relaySigningSecret ?? "")
    .update(payload, "utf8")
    .digest("hex");
}

function relayConfigured(): boolean {
  return Boolean(env.relaySigningSecret && env.relayOwnerId);
}

/**
 * Inserts a signed pending row into relay_messages via the service role.
 * Returns the row id plus the DB created_at, or null when unconfigured/failed.
 */
async function insertMuseJob(opts: {
  ownerId: string;
  recipient: string;
  action: "chat" | "image" | "video";
  params: Record<string, unknown>;
}): Promise<{ id: string; created_at: string } | null> {
  if (!relayConfigured()) return null;
  const id = randomUUID();
  const nonce = randomUUID();
  const nowUnix = Math.floor(Date.now() / 1000);
  const expiresAtUnix = nowUnix + 30 * 60;
  const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
  const signature = signRelayMessage({
    id,
    owner_id: opts.ownerId,
    recipient: opts.recipient,
    action: opts.action,
    params: opts.params,
    nonce,
    expires_at_unix: expiresAtUnix,
  });
  const inserted = await serviceRest<{ id: string; created_at: string }[]>(
    "POST",
    "relay_messages",
    {
      id,
      owner_id: opts.ownerId,
      recipient: opts.recipient,
      action: opts.action,
      params: opts.params,
      status: "pending",
      nonce,
      expires_at: expiresAt,
      expires_at_unix: expiresAtUnix,
      signature,
    },
    "return=representation",
  );
  const row =
    inserted.ok && Array.isArray(inserted.data) ? inserted.data[0] : undefined;
  return row ? { id: row.id, created_at: row.created_at } : null;
}

type PollOutcome =
  | { kind: "done"; output: Record<string, unknown> }
  | { kind: "failed"; error: string }
  | { kind: "timeout" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls relay_results for the job's terminal state once per second. */
async function pollMuseResult(
  messageId: string,
  timeoutMs: number,
): Promise<PollOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
    const found = await serviceRest<RelayResultRow[]>(
      "GET",
      `relay_results?select=status,output,error&message_id=eq.${messageId}&limit=1`,
    );
    const row =
      found.ok && Array.isArray(found.data) ? found.data[0] : undefined;
    if (!row) continue;
    if (row.status === "done") {
      return { kind: "done", output: row.output ?? {} };
    }
    return {
      kind: "failed",
      error:
        typeof row.error === "string" && row.error
          ? row.error
          : "muse_job_failed",
    };
  }
  return { kind: "timeout" };
}

/**
 * Best-effort removal of an expired still-pending job so the queue does not
 * keep a job no client is waiting for; claimed/processing rows stay with the
 * muse lease untouched.
 */
async function deletePendingMuseJob(messageId: string): Promise<void> {
  const deleted = await serviceRest<{ id: string }[]>(
    "DELETE",
    `relay_messages?id=eq.${messageId}&status=eq.pending&select=id`,
    undefined,
    "return=representation",
  );
  if (!deleted.ok) {
    console.error(
      "pending muse job cleanup failed:",
      deleted.error ?? deleted.status,
    );
  }
}

// ---- shared parsing helpers --------------------------------------------------

function estimateTokens(text: string): number {
  return Math.round(text.length / 4);
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (
          part &&
          typeof part === "object" &&
          "text" in part &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

/** Last user message's text — null when there is none (400 invalid_messages). */
function extractLastUserPrompt(messages: unknown[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (!item || typeof item !== "object") continue;
    if ((item as { role?: unknown }).role !== "user") continue;
    const text = extractContentText((item as { content?: unknown }).content).trim();
    if (text) return text;
  }
  return null;
}

function buildMusePrompt(messages: unknown[]): string | null {
  const prompt = extractLastUserPrompt(messages);
  if (prompt === null) return null;
  return prompt.length > PROMPT_MAX_CHARS
    ? prompt.slice(0, PROMPT_MAX_CHARS)
    : prompt;
}

function readResultOutput(raw: Record<string, unknown>): {
  text: string;
  paths: string[];
  notes: string | null;
} {
  const text = typeof raw.text === "string" ? raw.text : "";
  const paths = Array.isArray(raw.dropbox_paths)
    ? raw.dropbox_paths.filter((p): p is string => typeof p === "string")
    : [];
  const notes =
    typeof raw.notes === "string" && raw.notes ? raw.notes : null;
  return { text, paths, notes };
}

function filesNoteFromPaths(paths: string[]): string {
  return `[generated ${paths.length} file(s): ${paths.join(", ")}]`;
}

function dropboxFailureMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "dropbox_request_failed";
}

// ---- model resolution --------------------------------------------------------
// The /v1 surface is MUSE-ONLY: every model id is one configured muse. The
// primary id form is the slug of the muse name (gateway-standard ids like
// `gpt-6.1-sol`); the legacy `muse/<recipient>` form from the first rollout
// stays accepted as a compatibility alias on every generation endpoint, so
// clients written against the pre-slug surface keep working.

/** Muse model id = slug of the muse name (lowercase, non-alnum → "-", trimmed).
 * A name with no alnum characters falls back to `muse-<first 8 id chars>`. */
function slugifyMuseName(name: string, museId: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `muse-${museId.slice(0, 8)}`;
}

/**
 * Model-id map for a set of muses: name slug → muse, with collision suffixing.
 * Two muses sharing a name would otherwise resolve to the same model id (both
 * in /v1/models and in generation routing) — later muses (rows must be ordered
 * by created_at asc, which listOwnerMuses guarantees) get a short id suffix so
 * every id stays unique and deterministic on both sides of the surface. The
 * theoretically possible double collision (a suffixed slug taken by another
 * muse's name) extends the id prefix instead of overwriting, so no muse is
 * ever hidden from the listing.
 */
function museSlugMap(rows: MuseRow[]): Map<string, MuseRow> {
  const map = new Map<string, MuseRow>();
  for (const row of rows) {
    const base = slugifyMuseName(row.name, row.id);
    let slug = base;
    if (map.has(slug)) slug = `${base}-${row.id.slice(0, 4)}`;
    let cut = 4;
    while (map.has(slug) && cut < row.id.length) {
      cut = Math.min(cut + 4, row.id.length);
      slug = `${base}-${row.id.slice(0, cut)}`;
    }
    map.set(slug, row);
  }
  return map;
}

async function listOwnerMuses(ownerId: string): Promise<MuseRow[] | null> {
  const result = await serviceRest<MuseRow[]>(
    "GET",
    // id.asc tiebreaker: two muses inserted in one transaction share the same
    // now() — without it the slug collision suffix could order differently
    // between /v1/models listing and model resolution.
    `relay_muses?select=id,recipient,name,cap_chat,cap_image,cap_video,dropbox_root,created_at&owner_id=eq.${ownerId}&order=created_at.asc,id.asc`,
  );
  return result.ok && Array.isArray(result.data) ? result.data : null;
}

async function resolveMuseModel(
  ownerId: string,
  recipient: string,
): Promise<MuseRow | null> {
  const result = await serviceRest<MuseRow[]>(
    "GET",
    `relay_muses?select=id,recipient,name,cap_chat,cap_image,cap_video,dropbox_root,created_at&owner_id=eq.${ownerId}&recipient=eq.${encodeURIComponent(recipient.toLowerCase())}&limit=1`,
  );
  const row =
    result.ok && Array.isArray(result.data) ? result.data[0] : undefined;
  return row ?? null;
}

/**
 * Resolves a client-supplied model name to a muse. Primary form: name slug as
 * listed by GET /v1/models (same museSlugMap collision algorithm, so listed
 * ids resolve identically). Compatibility alias: `muse/<recipient>` from the
 * pre-slug rollout — kept working for existing clients, not listed anymore.
 * Returns null when the model is unknown (or the muse lookup failed, which
 * callers surface as 404 model_not_found, matching the previous behavior).
 */
async function resolveMuseByModel(
  ownerId: string,
  modelName: string,
): Promise<MuseRow | null> {
  if (modelName.startsWith("muse/")) {
    return resolveMuseModel(ownerId, modelName.slice("muse/".length));
  }
  const muses = await listOwnerMuses(ownerId);
  if (!muses) return null;
  return museSlugMap(muses).get(modelName) ?? null;
}

function modelCreatedUnix(createdAt: string): number {
  const parsed = Math.floor(Date.parse(createdAt) / 1000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// ---- GET /v1/models -----------------------------------------------------------

async function handleModels(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/models");
  const muses = await listOwnerMuses(key.owner_id);
  if (!muses) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to list models.", "api_error");
    return;
  }
  // Listing derives from museSlugMap keys, so the ids shown here are exactly
  // the ids the generation endpoints resolve (collision suffixes included).
  // Map iteration order is insertion order — created_at asc, deterministic.
  res.json({
    object: "list",
    data: [...museSlugMap(muses).entries()].map(([slug, muse]) => ({
      id: slug,
      object: "model",
      created: modelCreatedUnix(muse.created_at),
      owned_by: "muse",
    })),
  });
}

// ---- POST /v1/chat/completions -------------------------------------------------

function sendSseHeaders(res: Response): void {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
}

async function handleMuseChat(
  res: Response,
  key: ApiKeyContext,
  entry: UsageEntry,
  modelName: string,
  messages: unknown[],
  stream: boolean,
): Promise<void> {
  if (!relayConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "relay_not_configured",
      "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET / RELAY_OWNER_ID).",
      "api_error",
    );
    return;
  }
  const muse = await resolveMuseByModel(key.owner_id, modelName);
  if (!muse) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  if (muse.cap_chat !== true) {
    sendOpenAIError(
      res,
      entry,
      400,
      "model_not_capable",
      `The muse behind '${modelName}' does not accept chat jobs.`,
    );
    return;
  }
  const prompt = buildMusePrompt(messages);
  if (prompt === null) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_messages",
      "messages must end with a user message containing text content.",
    );
    return;
  }
  // Matches validateParams("chat", ...) in supabase/functions/_shared/relay.ts
  // field-for-field — the payload is HMAC-signed, so extras cannot be patched
  // in afterwards.
  const params = {
    prompt,
    thread_id: null,
    media_type: "auto",
    resource_type: "auto",
    output_format: "auto",
    aspect_ratio: "9:16",
    count: 1,
    duration_seconds: 8,
    reference_storage_paths: [],
  };
  const job = await insertMuseJob({
    ownerId: key.owner_id,
    recipient: muse.recipient,
    action: "chat",
    params,
  });
  if (!job) {
    sendOpenAIError(res, entry, 502, "relay_error", "Failed to enqueue the muse job.", "api_error");
    return;
  }
  entry.prompt_tokens = estimateTokens(prompt);

  const outcome = await pollMuseResult(job.id, MUSE_CHAT_TIMEOUT_MS);
  if (outcome.kind === "timeout") {
    await deletePendingMuseJob(job.id);
    sendOpenAIError(
      res,
      entry,
      504,
      "result_timeout",
      `Muse did not return a result within ${MUSE_CHAT_TIMEOUT_MS / 1000}s.`,
      "api_error",
    );
    return;
  }
  if (outcome.kind === "failed") {
    sendOpenAIError(res, entry, 502, "upstream_error", outcome.error, "api_error");
    return;
  }

  const output = readResultOutput(outcome.output);
  const content = output.text || (output.paths.length > 0 ? filesNoteFromPaths(output.paths) : "");
  entry.completion_tokens = estimateTokens(content);
  const createdUnix = Math.floor(Date.now() / 1000);
  const completionId = `chatcmpl-${randomUUID()}`;

  if (stream) {
    // Muse results arrive as one finished payload, so there is nothing to
    // stream incrementally: emit a single chat.completion.chunk with the full
    // content followed by `data: [DONE]` so OpenAI SDK clients still work.
    sendSseHeaders(res);
    const chunk = {
      id: completionId,
      object: "chat.completion.chunk",
      created: createdUnix,
      model: modelName,
      choices: [
        { index: 0, delta: { role: "assistant", content }, finish_reason: null },
      ],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  res.json({
    id: completionId,
    object: "chat.completion",
    created: createdUnix,
    model: modelName,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: entry.prompt_tokens,
      completion_tokens: entry.completion_tokens,
      total_tokens: (entry.prompt_tokens ?? 0) + (entry.completion_tokens ?? 0),
    },
  });
}

async function handleChatCompletions(
  req: Request,
  res: Response,
): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/chat/completions");
  const body = (req.body ?? {}) as {
    model?: unknown;
    messages?: unknown;
    stream?: unknown;
  };

  const modelName = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelName) {
    sendOpenAIError(res, entry, 400, "invalid_model", "Missing required parameter: 'model'.");
    return;
  }
  entry.model = modelName;
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    sendOpenAIError(res, entry, 400, "invalid_messages", "Missing required parameter: 'messages'.");
    return;
  }
  const stream = body.stream === true;

  // Muse-only chat: every model resolves to a configured muse and runs as a
  // signed relay job (submit + poll). The former OpenAI-agent passthrough was
  // removed — direct upstream calls are faster than relaying them here.
  await handleMuseChat(res, key, entry, modelName, body.messages, stream);
}

/**
 * Turns the muse job's Dropbox output paths into the OpenAI image `data`
 * array — shared by /v1/images/generations and /v1/images/edits so both
 * endpoints deliver byte-identical shapes. Unreadable files become `notes`
 * entries instead of failing the remaining files.
 */
async function deliverImageOutputFiles(
  paths: string[],
  responseFormat: "url" | "b64_json",
  notes: string[],
): Promise<Array<{ url?: string; b64_json?: string }>> {
  const data: Array<{ url?: string; b64_json?: string }> = [];
  for (const path of paths) {
    try {
      if (responseFormat === "url") {
        const link = await fetchDropboxTempLink(path);
        data.push({ url: link.link });
      } else {
        const downloaded = await downloadDropboxBuffer(path, IMAGE_MAX_FILE_BYTES);
        data.push({ b64_json: downloaded.buffer.toString("base64") });
      }
    } catch (err) {
      notes.push(`${path}: ${dropboxFailureMessage(err)}`);
    }
  }
  return data;
}

// ---- POST /v1/images/generations ----------------------------------------------

async function handleImagesGenerations(
  req: Request,
  res: Response,
): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/images/generations");
  const body = (req.body ?? {}) as {
    model?: unknown;
    prompt?: unknown;
    n?: unknown;
    size?: unknown;
    response_format?: unknown;
  };

  const modelName = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelName) {
    sendOpenAIError(res, entry, 400, "invalid_model", "Missing required parameter: 'model'.");
    return;
  }
  entry.model = modelName;
  if (!relayConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "relay_not_configured",
      "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET / RELAY_OWNER_ID).",
      "api_error",
    );
    return;
  }
  const muse = await resolveMuseByModel(key.owner_id, modelName);
  if (!muse) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  if (muse.cap_image !== true) {
    sendOpenAIError(
      res,
      entry,
      400,
      "model_not_capable",
      `The muse behind '${modelName}' does not accept image jobs.`,
    );
    return;
  }
  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    sendOpenAIError(res, entry, 400, "invalid_prompt", "Missing required parameter: 'prompt'.");
    return;
  }
  const prompt =
    rawPrompt.length > PROMPT_MAX_CHARS
      ? rawPrompt.slice(0, PROMPT_MAX_CHARS)
      : rawPrompt;

  let count = 1;
  if (body.n !== undefined && body.n !== null) {
    if (
      typeof body.n !== "number" ||
      !Number.isInteger(body.n) ||
      body.n < 1 ||
      body.n > 4
    ) {
      sendOpenAIError(res, entry, 400, "invalid_n", "'n' must be an integer between 1 and 4.");
      return;
    }
    count = body.n;
  }

  // OpenAI's default image size (1024x1024) when omitted.
  const size =
    body.size === undefined || body.size === null ? "1024x1024" : body.size;
  if (typeof size !== "string" || !IMAGE_SIZES.has(size)) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_size",
      "'size' must be one of: 1024x1024, 1024x1792, 1792x1024, 1024x1536.",
    );
    return;
  }

  const responseFormat =
    body.response_format === undefined || body.response_format === null
      ? "url"
      : body.response_format;
  if (responseFormat !== "url" && responseFormat !== "b64_json") {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_response_format",
      "'response_format' must be 'url' or 'b64_json'.",
    );
    return;
  }

  // Both response formats are delivered from the muse's Dropbox files — fail
  // fast before enqueueing a job whose result could never be returned.
  if (!isDropboxConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "dropbox_not_configured",
      "Dropbox is not configured on this server; image results cannot be delivered.",
      "api_error",
    );
    return;
  }

  // Matches validateParams("image", ...) in supabase/functions/_shared/relay.ts.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "1:1",
    count,
    reference_storage_paths: [],
  };
  const job = await insertMuseJob({
    ownerId: key.owner_id,
    recipient: muse.recipient,
    action: "image",
    params,
  });
  if (!job) {
    sendOpenAIError(res, entry, 502, "relay_error", "Failed to enqueue the muse job.", "api_error");
    return;
  }
  entry.prompt_tokens = estimateTokens(prompt);

  const outcome = await pollMuseResult(job.id, MUSE_IMAGE_TIMEOUT_MS);
  if (outcome.kind === "timeout") {
    await deletePendingMuseJob(job.id);
    sendOpenAIError(
      res,
      entry,
      504,
      "result_timeout",
      `Muse did not return a result within ${MUSE_IMAGE_TIMEOUT_MS / 1000}s.`,
      "api_error",
    );
    return;
  }
  if (outcome.kind === "failed") {
    sendOpenAIError(res, entry, 502, "upstream_error", outcome.error, "api_error");
    return;
  }

  const output = readResultOutput(outcome.output);
  entry.completion_tokens = estimateTokens(output.paths.join(", "));
  const notes: string[] = [];
  if (output.notes) notes.push(output.notes);
  const data = await deliverImageOutputFiles(output.paths, responseFormat, notes);

  if (data.length === 0 && output.paths.length > 0) {
    sendOpenAIError(
      res,
      entry,
      502,
      "upstream_error",
      notes.join("; ") || "No generated files could be delivered.",
      "api_error",
    );
    return;
  }

  res.json({
    created: Math.floor(Date.now() / 1000),
    data,
    ...(notes.length > 0 ? { notes: notes.join("; ") } : {}),
  });
}

// ---- POST /v1/images/edits ------------------------------------------------------
// Multipart is the only way a client sends an image + fields in one request
// (OpenAI-compatible images/edits shape), and Express 5 ships no multipart
// parser. Hand-rolling a multipart reader is riskier than the standard
// dependency, so multer is the single new server dependency: memory storage,
// at most the `image` + optional `mask` fields, each capped at the 10 MB
// per-file budget. Multipart failures surface through the router error
// handler below as normal OpenAI-shaped errors.

const imageEditUpload = multer({
  storage: multer.memoryStorage(),
  // fields/parts caps: busboy defaults are Infinity — without them a valid
  // key could stream unlimited 1MB text fields into memory on this route.
  limits: { fileSize: IMAGE_EDIT_MAX_FILE_BYTES, files: 2, fields: 10, parts: 12 },
});

/** First file of a .fields() multipart field (Express 5 / multer object form). */
function imageEditFile(
  files: Request["files"],
  name: string,
): Express.Multer.File | null {
  if (!files || Array.isArray(files)) return null;
  const list = files[name];
  return list && list.length > 0 ? list[0] ?? null : null;
}

/**
 * Canonical upload extension for an accepted image (png/jpg/jpeg/webp).
 * The declared mimetype wins; the original file name is the fallback so
 * clients that send a generic mimetype still work. jpeg normalizes to jpg.
 */
function imageEditUploadExtension(file: Express.Multer.File): string | null {
  const mimeExt = IMAGE_EDIT_EXT_BY_MIME[file.mimetype?.toLowerCase() ?? ""] ?? null;
  if (mimeExt) return mimeExt;
  const nameExt = (file.originalname ?? "").split(".").pop()?.toLowerCase() ?? "";
  if (!IMAGE_EDIT_EXTENSIONS.has(nameExt)) return null;
  return nameExt === "jpeg" ? "jpg" : nameExt;
}

async function handleImagesEdits(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/images/edits");

  // `mask` is rejected LOUDLY before anything else: Muse image jobs have no
  // mask concept, and silently ignoring it (as some OpenAI SDK defaults would
  // like) would turn a caller's deliberate edit into a plain generation.
  if (imageEditFile(req.files, "mask")) {
    sendOpenAIError(
      res,
      entry,
      400,
      "mask_not_supported",
      "'mask' is not supported on /v1/images/edits: muse image jobs have no mask concept. Resend without the mask field.",
    );
    return;
  }
  const image = imageEditFile(req.files, "image");
  if (!image || image.size === 0) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_image",
      "Missing required file parameter: 'image' (multipart/form-data).",
    );
    return;
  }
  const imageExt = imageEditUploadExtension(image);
  if (!imageExt) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_image",
      "'image' must be a png, jpg, jpeg or webp file (max 10 MB).",
    );
    return;
  }

  const body = (req.body ?? {}) as {
    model?: unknown;
    prompt?: unknown;
    n?: unknown;
    size?: unknown;
    response_format?: unknown;
  };

  const modelName = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelName) {
    sendOpenAIError(res, entry, 400, "invalid_model", "Missing required parameter: 'model'.");
    return;
  }
  entry.model = modelName;
  if (!relayConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "relay_not_configured",
      "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET / RELAY_OWNER_ID).",
      "api_error",
    );
    return;
  }
  const muse = await resolveMuseByModel(key.owner_id, modelName);
  if (!muse) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  if (muse.cap_image !== true) {
    sendOpenAIError(
      res,
      entry,
      400,
      "model_not_capable",
      `The muse behind '${modelName}' does not accept image jobs.`,
    );
    return;
  }
  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    sendOpenAIError(res, entry, 400, "invalid_prompt", "Missing required parameter: 'prompt'.");
    return;
  }
  const prompt =
    rawPrompt.length > PROMPT_MAX_CHARS ? rawPrompt.slice(0, PROMPT_MAX_CHARS) : rawPrompt;

  // Multipart fields arrive as strings — parse `n` leniently, validate hard.
  let count = 1;
  if (body.n !== undefined && body.n !== null && body.n !== "") {
    const parsedN = typeof body.n === "number" ? body.n : Number(String(body.n).trim());
    if (!Number.isInteger(parsedN) || parsedN < 1 || parsedN > 4) {
      sendOpenAIError(res, entry, 400, "invalid_n", "'n' must be an integer between 1 and 4.");
      return;
    }
    count = parsedN;
  }

  // OpenAI's default image size (1024x1024) when omitted — same enum as
  // generations, same aspect_ratio mapping.
  const size =
    body.size === undefined || body.size === null || body.size === ""
      ? "1024x1024"
      : body.size;
  if (typeof size !== "string" || !IMAGE_SIZES.has(size)) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_size",
      "'size' must be one of: 1024x1024, 1024x1792, 1792x1024, 1024x1536.",
    );
    return;
  }

  const responseFormat =
    body.response_format === undefined || body.response_format === null || body.response_format === ""
      ? "url"
      : body.response_format;
  if (responseFormat !== "url" && responseFormat !== "b64_json") {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_response_format",
      "'response_format' must be 'url' or 'b64_json'.",
    );
    return;
  }

  // Same fail-fast ordering as generations: without Dropbox neither the input
  // upload nor the result delivery can work, so never enqueue the job.
  if (!isDropboxConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "dropbox_not_configured",
      "Dropbox is not configured on this server; image results cannot be delivered.",
      "api_error",
    );
    return;
  }

  // The source image goes into the MUSE's own Dropbox (dropbox_root from the
  // relay_muses row, service-role lookup) under api-inputs/. The file is kept
  // forever — it is the muse's working material, not a temp file to clean up.
  const rawRoot = (muse.dropbox_root ?? "").trim();
  if (!rawRoot.startsWith("/") || rawRoot.includes("..")) {
    sendOpenAIError(
      res,
      entry,
      502,
      "upstream_error",
      `The muse behind '${modelName}' has an invalid Dropbox root configured.`,
      "api_error",
    );
    return;
  }
  const destinationPath = `${rawRoot.replace(/\/+$/, "")}/${MUSE_API_INPUTS_DIR}/${randomUUID()}.${imageExt}`;
  if (!validateDropboxPath(destinationPath)) {
    sendOpenAIError(
      res,
      entry,
      502,
      "upstream_error",
      `The muse behind '${modelName}' has a Dropbox root that makes input paths unaddressable.`,
      "api_error",
    );
    return;
  }

  let uploaded: { path: string };
  try {
    uploaded = await uploadDropboxBuffer(destinationPath, image.buffer);
    // The 10MB body is dead weight for the rest of the ≤300s poll — drop it.
    image.buffer = Buffer.alloc(0);
  } catch (err) {
    sendOpenAIError(
      res,
      entry,
      502,
      "image_upload_failed",
      `Uploading the source image to the muse's Dropbox failed: ${dropboxFailureMessage(err)}`,
      "api_error",
    );
    return;
  }
  // Prefer Dropbox's canonical path (autorename could adjust the name); fall
  // back to the destination we asked for when the response shape surprises us.
  const referencePath = validateDropboxPath(uploaded.path) ? uploaded.path : destinationPath;

  // Matches validateParams("image", ...) in supabase/functions/_shared/relay.ts
  // field-for-field (the payload is HMAC-signed, extras cannot be patched in
  // afterwards) — the uploaded source image rides in as reference_dropbox_paths.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "1:1",
    count,
    reference_storage_paths: [],
    reference_dropbox_paths: [referencePath],
  };
  const job = await insertMuseJob({
    ownerId: key.owner_id,
    recipient: muse.recipient,
    action: "image",
    params,
  });
  if (!job) {
    sendOpenAIError(res, entry, 502, "relay_error", "Failed to enqueue the muse job.", "api_error");
    return;
  }
  entry.prompt_tokens = estimateTokens(prompt);

  const outcome = await pollMuseResult(job.id, MUSE_IMAGE_TIMEOUT_MS);
  if (outcome.kind === "timeout") {
    await deletePendingMuseJob(job.id);
    sendOpenAIError(
      res,
      entry,
      504,
      "result_timeout",
      `Muse did not return a result within ${MUSE_IMAGE_TIMEOUT_MS / 1000}s.`,
      "api_error",
    );
    return;
  }
  if (outcome.kind === "failed") {
    sendOpenAIError(res, entry, 502, "upstream_error", outcome.error, "api_error");
    return;
  }

  // Response shape is byte-identical to /v1/images/generations (no `model`
  // field there either) — one shape per resource across the surface.
  const output = readResultOutput(outcome.output);
  entry.completion_tokens = estimateTokens(output.paths.join(", "));
  const notes: string[] = [];
  if (output.notes) notes.push(output.notes);
  const data = await deliverImageOutputFiles(output.paths, responseFormat, notes);

  if (data.length === 0 && output.paths.length > 0) {
    sendOpenAIError(
      res,
      entry,
      502,
      "upstream_error",
      notes.join("; ") || "No generated files could be delivered.",
      "api_error",
    );
    return;
  }

  res.json({
    created: Math.floor(Date.now() / 1000),
    data,
    ...(notes.length > 0 ? { notes: notes.join("; ") } : {}),
  });
}

// ---- POST/GET /v1/videos/generations -------------------------------------------

async function handleVideosGenerations(
  req: Request,
  res: Response,
): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos/generations");
  const body = (req.body ?? {}) as {
    model?: unknown;
    prompt?: unknown;
    seconds?: unknown;
    size?: unknown;
  };

  const modelName = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelName) {
    sendOpenAIError(res, entry, 400, "invalid_model", "Missing required parameter: 'model'.");
    return;
  }
  entry.model = modelName;
  if (!relayConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "relay_not_configured",
      "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET / RELAY_OWNER_ID).",
      "api_error",
    );
    return;
  }
  const muse = await resolveMuseByModel(key.owner_id, modelName);
  if (!muse) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  if (muse.cap_video !== true) {
    sendOpenAIError(
      res,
      entry,
      400,
      "model_not_capable",
      `The muse behind '${modelName}' does not accept video jobs.`,
    );
    return;
  }
  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    sendOpenAIError(res, entry, 400, "invalid_prompt", "Missing required parameter: 'prompt'.");
    return;
  }
  const prompt =
    rawPrompt.length > PROMPT_MAX_CHARS
      ? rawPrompt.slice(0, PROMPT_MAX_CHARS)
      : rawPrompt;

  let seconds = 8;
  if (body.seconds !== undefined && body.seconds !== null) {
    if (
      typeof body.seconds !== "number" ||
      !Number.isInteger(body.seconds) ||
      body.seconds < 5 ||
      body.seconds > 10
    ) {
      sendOpenAIError(
        res,
        entry,
        400,
        "invalid_seconds",
        "'seconds' must be an integer between 5 and 10.",
      );
      return;
    }
    seconds = body.seconds;
  }

  const size =
    body.size === undefined || body.size === null ? "720x1280" : body.size;
  if (typeof size !== "string" || !VIDEO_SIZES.has(size)) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_size",
      "'size' must be one of: 720x1280, 1280x720.",
    );
    return;
  }

  // Matches validateParams("video", ...) in supabase/functions/_shared/relay.ts.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "9:16",
    duration_seconds: seconds,
    reference_storage_paths: [],
  };
  const job = await insertMuseJob({
    ownerId: key.owner_id,
    recipient: muse.recipient,
    action: "video",
    params,
  });
  if (!job) {
    sendOpenAIError(res, entry, 502, "relay_error", "Failed to enqueue the muse job.", "api_error");
    return;
  }
  entry.prompt_tokens = estimateTokens(prompt);

  // Fire-and-forget: video jobs take minutes, so the caller polls the status
  // endpoint (GET /v1/videos/generations/:id) instead of holding a request.
  res.status(202).json({
    id: job.id,
    object: "video.generation",
    status: "queued",
    created_at: job.created_at,
  });
}

async function handleVideoStatus(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos/generations/:id");
  const rawId = req.params.id;
  const id = Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "";
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "job_not_found", "Unknown video generation job id.");
    return;
  }

  const messageResult = await serviceRest<RelayMessageRow[]>(
    "GET",
    `relay_messages?select=status,created_at,expires_at_unix&id=eq.${id}&owner_id=eq.${key.owner_id}&action=eq.video&limit=1`,
  );
  const message =
    messageResult.ok && Array.isArray(messageResult.data)
      ? messageResult.data[0]
      : undefined;
  if (!message) {
    sendOpenAIError(res, entry, 404, "job_not_found", "Unknown video generation job id.");
    return;
  }

  const resultResult = await serviceRest<RelayResultRow[]>(
    "GET",
    `relay_results?select=status,output,error&message_id=eq.${id}&limit=1`,
  );
  const result =
    resultResult.ok && Array.isArray(resultResult.data)
      ? resultResult.data[0]
      : undefined;

  if (result && result.status === "failed") {
    res.json({
      id,
      status: "failed",
      created_at: message.created_at,
      result: null,
      error:
        typeof result.error === "string" && result.error
          ? result.error
          : "muse_job_failed",
    });
    return;
  }

  if (result) {
    // done: resolve Dropbox temp links lazily on every GET — links expire, so
    // they are never cached on the job row.
    const output = readResultOutput(result.output ?? {});
    const urls: string[] = [];
    const notes: string[] = [];
    for (const path of output.paths) {
      try {
        const link = await fetchDropboxTempLink(path);
        urls.push(link.link);
      } catch (err) {
        notes.push(`${path}: ${dropboxFailureMessage(err)}`);
      }
    }
    res.json({
      id,
      status: "done",
      created_at: message.created_at,
      result: { urls },
      error:
        output.notes ?? (notes.length > 0 ? notes.join("; ") : null),
    });
    return;
  }

  // No result yet: queued until a muse claims it, processing while leased.
  if (message.status === "processing") {
    res.json({
      id,
      status: "processing",
      created_at: message.created_at,
      result: null,
      error: null,
    });
    return;
  }
  if (message.status === "pending") {
    const expired = Number(message.expires_at_unix) * 1000 <= Date.now();
    if (!expired) {
      res.json({
        id,
        status: "queued",
        created_at: message.created_at,
        result: null,
        error: null,
      });
      return;
    }
    // A pending row past its claim window will never complete — report it as
    // failed instead of keeping the caller polling forever.
    res.json({
      id,
      status: "failed",
      created_at: message.created_at,
      result: null,
      error: "job_expired",
    });
    return;
  }
  res.json({
    id,
    status: "failed",
    created_at: message.created_at,
    result: null,
    error: "muse_job_failed",
  });
}

// ---- GET /v1/projects + GET /v1/conversations -----------------------------------
// Owner-scoped listing endpoints over the same API-key auth, rate limiter and
// usage metering as the generation surface (model/tokens stay null — nothing
// generative happens here).

interface ProjectRow {
  id: string;
  name: string;
  description: string;
  created_at: string;
}

interface ConversationRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  /** jsonb array of {kind, ref, name} — returned exactly as stored. */
  participants: unknown;
  group_id: string | null;
  created_at: string;
}

/** First string from an Express 5 query value (string | string[] | ParsedQs). */
function queryParamToString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

async function handleProjects(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/projects");
  const result = await serviceRest<ProjectRow[]>(
    "GET",
    `relay_projects?select=id,name,description,created_at&owner_id=eq.${key.owner_id}&order=created_at.asc`,
  );
  if (!result.ok || !Array.isArray(result.data)) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to list projects.", "api_error");
    return;
  }
  res.json({ object: "list", data: result.data });
}

async function handleConversations(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations");
  // project_id is REQUIRED — conversations are always listed inside one project.
  const projectId = queryParamToString(req.query.project_id)?.trim() ?? "";
  if (!UUID_RE.test(projectId)) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_project_id",
      "A valid 'project_id' query parameter (UUID) is required.",
    );
    return;
  }
  // 404 (not an empty list) when the project is missing or owned by someone
  // else — the caller passed a bad reference, not a valid empty project.
  const project = await serviceRest<{ id: string }[]>(
    "GET",
    `relay_projects?select=id&id=eq.${projectId}&owner_id=eq.${key.owner_id}&limit=1`,
  );
  if (!project.ok) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to load the project.", "api_error");
    return;
  }
  if (!Array.isArray(project.data) || project.data.length === 0) {
    sendOpenAIError(res, entry, 404, "project_not_found", `The project '${projectId}' does not exist.`);
    return;
  }
  const result = await serviceRest<ConversationRow[]>(
    "GET",
    `relay_conversations?select=id,project_id,title,mode,participants,group_id,created_at&project_id=eq.${projectId}&owner_id=eq.${key.owner_id}&order=created_at.asc`,
  );
  if (!result.ok || !Array.isArray(result.data)) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to list conversations.", "api_error");
    return;
  }
  res.json({ object: "list", data: result.data });
}

// ---- GET /v1/openapi.json (public, unauthenticated) ------------------------------
// Machine-readable source of truth for the /v1 surface — the docs page in the
// app renders from this. Public by design: it contains no secrets and no
// per-owner data, so its route sits BEFORE requireApiKey in the router. Keep
// this const in sync with the handlers above; it lives in this file so drift
// shows up in review of the same diff.

/** Shared error response for every /v1 operation — one shape, no exceptions.
 * 429 additionally carries Retry-After (noted per info.description). */
const ERROR_RESPONSE = {
  description: "Error — see the Error schema and info.description for codes",
  content: {
    "application/json": { schema: { $ref: "#/components/schemas/Error" } },
  },
};

const OPENAPI_DOCUMENT = {
  openapi: "3.1.0",
  info: {
    title: "Muse Relay API v1",
    version: "1.0.0",
    description:
      "OpenAI-compatible gateway over Muse Relay. Every model is one configured muse; " +
      "model ids are name slugs as listed by GET /v1/models (the legacy `muse/<recipient>` " +
      "form is still accepted as a compatibility alias on the generation endpoints). " +
      "All endpoints are also mounted under the `/api/v1` alias — same handlers and the " +
      "same per-key rate-limit bucket. " +
      "Auth: `Authorization: Bearer sk-relay-…` (Mission Control → API Keys). " +
      "Errors always use one shape: {\"error\": {\"message\", \"type\", \"code\"}}. " +
      "Rate limit: 120 req/min/key (in-memory token bucket); authenticated responses carry " +
      "X-RateLimit-Limit/Remaining/Reset, and a breach returns 429 with Retry-After. " +
      "Timeouts: chat and images hold the request up to 300s (muse claim ~10-30s + " +
      "generation 30-180s; relay_messages expire after 30 min) and return 504 result_timeout " +
      "beyond that; video generation is async (202 + status polling).",
  },
  servers: [{ url: "/" }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "Relay API key (`sk-relay-…`), created in Mission Control → API Keys.",
      },
    },
    schemas: {
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["message", "type", "code"],
            properties: {
              message: { type: "string" },
              type: {
                type: "string",
                enum: ["invalid_request_error", "api_error", "rate_limit_error"],
              },
              code: { type: "string" },
            },
          },
        },
      },
      Model: {
        type: "object",
        required: ["id", "object", "created", "owned_by"],
        properties: {
          id: { type: "string", description: "Slug of the muse name." },
          object: { type: "string", const: "model" },
          created: { type: "integer", description: "Unix epoch seconds." },
          owned_by: { type: "string", const: "muse" },
        },
      },
      ModelList: {
        type: "object",
        required: ["object", "data"],
        properties: {
          object: { type: "string", const: "list" },
          data: { type: "array", items: { $ref: "#/components/schemas/Model" } },
        },
      },
      ChatCompletionRequest: {
        type: "object",
        required: ["model", "messages"],
        properties: {
          model: {
            type: "string",
            description: "Muse model id from GET /v1/models (slug, or legacy muse/<recipient>).",
          },
          messages: {
            type: "array",
            items: {
              type: "object",
              required: ["role", "content"],
              properties: {
                role: { type: "string" },
                content: {
                  oneOf: [
                    { type: "string" },
                    {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          type: { type: "string" },
                          text: { type: "string" },
                        },
                      },
                    },
                  ],
                },
              },
            },
            description:
              "The last user message's text becomes the muse prompt (max 4000 chars).",
          },
          stream: {
            type: "boolean",
            default: false,
            description:
              "Emulated: a single SSE chunk with the full content, then `data: [DONE]`.",
          },
        },
      },
      ChatCompletionResponse: {
        type: "object",
        required: ["id", "object", "created", "model", "choices"],
        properties: {
          id: { type: "string" },
          object: { type: "string", const: "chat.completion" },
          created: { type: "integer" },
          model: { type: "string" },
          choices: {
            type: "array",
            items: {
              type: "object",
              required: ["index", "message", "finish_reason"],
              properties: {
                index: { type: "integer" },
                message: {
                  type: "object",
                  required: ["role", "content"],
                  properties: {
                    role: { type: "string", const: "assistant" },
                    content: { type: "string" },
                  },
                },
                finish_reason: { type: "string", const: "stop" },
              },
            },
          },
          usage: {
            type: "object",
            properties: {
              prompt_tokens: { type: "integer" },
              completion_tokens: { type: "integer" },
              total_tokens: { type: "integer" },
            },
          },
        },
      },
      ImageGenerationRequest: {
        type: "object",
        required: ["model", "prompt"],
        properties: {
          model: { type: "string", description: "Muse with cap_image." },
          prompt: { type: "string", maxLength: 4000 },
          n: { type: "integer", minimum: 1, maximum: 4, default: 1 },
          size: {
            type: "string",
            enum: ["1024x1024", "1024x1792", "1792x1024", "1024x1536"],
            default: "1024x1024",
            description: "Mapped to the muse job's aspect_ratio.",
          },
          response_format: {
            type: "string",
            enum: ["url", "b64_json"],
            default: "url",
          },
        },
      },
      ImageGenerationResponse: {
        type: "object",
        required: ["created", "data"],
        properties: {
          created: { type: "integer" },
          data: {
            type: "array",
            items: {
              type: "object",
              properties: {
                url: { type: "string", description: "Temp Dropbox link (url format)." },
                b64_json: { type: "string" },
              },
            },
          },
          notes: { type: "string", description: "Present when some files could not be delivered." },
        },
      },
      ImageEditRequest: {
        type: "object",
        required: ["image", "prompt", "model"],
        properties: {
          image: {
            type: "string",
            format: "binary",
            description:
              "Source image to edit: png, jpg, jpeg or webp, at most 10 MB. " +
              "Uploaded into the muse's Dropbox api-inputs/ folder and kept there.",
          },
          mask: {
            type: "string",
            format: "binary",
            description:
              "NOT supported — always rejected with 400 mask_not_supported " +
              "(muse image jobs have no mask concept).",
          },
          prompt: { type: "string", maxLength: 4000 },
          model: { type: "string", description: "Muse with cap_image." },
          n: { type: "integer", minimum: 1, maximum: 4, default: 1 },
          size: {
            type: "string",
            enum: ["1024x1024", "1024x1792", "1792x1024", "1024x1536"],
            default: "1024x1024",
            description: "Mapped to the muse job's aspect_ratio.",
          },
          response_format: {
            type: "string",
            enum: ["url", "b64_json"],
            default: "url",
          },
        },
      },
      VideoGenerationRequest: {
        type: "object",
        required: ["model", "prompt"],
        properties: {
          model: { type: "string", description: "Muse with cap_video." },
          prompt: { type: "string", maxLength: 4000 },
          seconds: { type: "integer", minimum: 5, maximum: 10, default: 8 },
          size: {
            type: "string",
            enum: ["720x1280", "1280x720"],
            default: "720x1280",
          },
        },
      },
      VideoGenerationJob: {
        type: "object",
        required: ["id", "object", "status", "created_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          object: { type: "string", const: "video.generation" },
          status: { type: "string", const: "queued" },
          created_at: { type: "string", format: "date-time" },
        },
      },
      VideoGenerationStatus: {
        type: "object",
        required: ["id", "status", "created_at", "result", "error"],
        properties: {
          id: { type: "string", format: "uuid" },
          status: {
            type: "string",
            enum: ["queued", "processing", "done", "failed"],
          },
          created_at: { type: "string", format: "date-time" },
          result: {
            oneOf: [
              {
                type: "object",
                required: ["urls"],
                properties: {
                  urls: {
                    type: "array",
                    items: { type: "string", description: "Temp Dropbox link." },
                  },
                },
              },
              { type: "null" },
            ],
          },
          error: { type: ["string", "null"] },
        },
      },
      Project: {
        type: "object",
        required: ["id", "name", "description", "created_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string" },
          description: { type: "string" },
          created_at: { type: "string", format: "date-time" },
        },
      },
      ProjectList: {
        type: "object",
        required: ["object", "data"],
        properties: {
          object: { type: "string", const: "list" },
          data: { type: "array", items: { $ref: "#/components/schemas/Project" } },
        },
      },
      ConversationParticipant: {
        type: "object",
        required: ["kind", "ref", "name"],
        properties: {
          kind: { type: "string", enum: ["muse", "openai"] },
          ref: { type: "string" },
          name: { type: "string" },
        },
      },
      Conversation: {
        type: "object",
        required: ["id", "project_id", "title", "mode", "participants", "group_id", "created_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          project_id: { type: "string", format: "uuid" },
          title: { type: "string" },
          mode: {
            type: "string",
            enum: ["muse_single", "muse_group", "openai", "mixed"],
          },
          participants: {
            type: "array",
            items: { $ref: "#/components/schemas/ConversationParticipant" },
          },
          group_id: { type: ["string", "null"], format: "uuid" },
          created_at: { type: "string", format: "date-time" },
        },
      },
      ConversationList: {
        type: "object",
        required: ["object", "data"],
        properties: {
          object: { type: "string", const: "list" },
          data: { type: "array", items: { $ref: "#/components/schemas/Conversation" } },
        },
      },
    },
  },
  paths: {
    "/v1/models": {
      get: {
        operationId: "listModels",
        summary: "List configured muses as gateway-standard models",
        description:
          "One model per muse owned by the key's owner, ordered created_at asc; id = slug of " +
          "the muse name (name collisions append `-<4 id chars>` to the later muse).",
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ModelList" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/chat/completions": {
      post: {
        operationId: "createChatCompletion",
        summary: "Chat with one muse",
        description:
          "Requires a muse with cap_chat. Submits a signed relay job and holds the request up " +
          "to 300s (504 result_timeout beyond); stream:true is emulated as one SSE chunk + [DONE].",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ChatCompletionRequest" } },
          },
        },
        responses: {
          "200": {
            description: "Chat completion",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ChatCompletionResponse" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/images/generations": {
      post: {
        operationId: "createImageGeneration",
        summary: "Generate images with one muse",
        description:
          "Requires a muse with cap_image. Sync hold up to 300s (504 result_timeout beyond); " +
          "files are delivered from the muse's Dropbox outputs.",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ImageGenerationRequest" } },
          },
        },
        responses: {
          "200": {
            description: "Image generation result",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ImageGenerationResponse" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/images/edits": {
      post: {
        operationId: "createImageEdit",
        summary: "Edit one source image with one muse",
        description:
          "OpenAI-compatible multipart edit: requires a muse with cap_image. The source image is " +
          "uploaded to the muse's Dropbox api-inputs/ folder (kept there — it is the muse's working " +
          "material) and passed to the image job as a reference. A `mask` field is always rejected " +
          "with 400 mask_not_supported. Sync hold up to 300s (504 result_timeout beyond); the " +
          "response shape is identical to /v1/images/generations.",
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: { $ref: "#/components/schemas/ImageEditRequest" },
              encoding: {
                image: { contentType: "image/png, image/jpeg, image/webp" },
                mask: { contentType: "image/png, image/jpeg, image/webp" },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Image edit result",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ImageGenerationResponse" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/videos/generations": {
      post: {
        operationId: "createVideoGeneration",
        summary: "Start an async video generation",
        description:
          "Requires a muse with cap_video. Returns 202 immediately; poll " +
          "GET /v1/videos/generations/{id} until done/failed (job expires with relay_messages, 30 min).",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/VideoGenerationRequest" } },
          },
        },
        responses: {
          "202": {
            description: "Job queued",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/VideoGenerationJob" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/videos/generations/{id}": {
      get: {
        operationId: "getVideoGeneration",
        summary: "Poll a video generation job",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "Job status",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/VideoGenerationStatus" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/projects": {
      get: {
        operationId: "listProjects",
        summary: "List the owner's projects",
        description: "Ordered created_at asc.",
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ProjectList" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/conversations": {
      get: {
        operationId: "listConversations",
        summary: "List conversations inside one project",
        description:
          "project_id is required. 400 invalid_project_id when missing/malformed; " +
          "404 project_not_found when the project does not exist or is not owned by the key's owner.",
        parameters: [
          {
            name: "project_id",
            in: "query",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ConversationList" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
  },
};

// ---- router + catch-alls --------------------------------------------------------

function handleV1NotFound(_req: Request, res: Response): void {
  res
    .status(404)
    .json(buildOpenAIError("Unknown endpoint", "invalid_request_error", "not_found"));
}

function handleV1Error(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  // Multipart failures from the images/edits multer pipeline get the same
  // OpenAI error shape as every other /v1 response: the 10 MB per-file budget
  // is a 413 like any other oversized payload, everything else a 400.
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res
        .status(413)
        .json(
          buildOpenAIError(
            "A file exceeds the 10 MB per-file limit of /v1/images/edits.",
            "invalid_request_error",
            "image_too_large",
          ),
        );
      return;
    }
    res
      .status(400)
      .json(
        buildOpenAIError(
          `Multipart request rejected: ${err.message}`,
          "invalid_request_error",
          "invalid_multipart",
        ),
      );
    return;
  }
  const errObj = err as { type?: unknown; status?: unknown } | null;
  if (errObj?.type === "entity.too.large" || errObj?.status === 413) {
    res
      .status(413)
      .json(buildOpenAIError("Request payload too large.", "invalid_request_error", "payload_too_large"));
    return;
  }
  if (errObj?.type === "entity.parse.failed") {
    res
      .status(400)
      .json(buildOpenAIError("Invalid JSON body.", "invalid_request_error", "invalid_json"));
    return;
  }
  res
    .status(500)
    .json(buildOpenAIError("Internal server error.", "api_error", "internal_error"));
}

/**
 * Builds the /v1 router. GET /openapi.json sits BEFORE auth — the spec is a
 * public, secret-free document (no usage row either: there is no key to
 * attribute the request to). Everything after requireApiKey is keyed.
 */
function buildGatewayRouter(): Router {
  const v1 = express.Router();
  v1.get("/openapi.json", (_req, res) => {
    res.json(OPENAPI_DOCUMENT);
  });

  v1.use(requireApiKey);
  v1.use(rateLimitByKey);

  const jsonParser = express.json({ limit: "2mb" });
  v1.get("/models", handleModels);
  v1.post("/chat/completions", jsonParser, handleChatCompletions);
  v1.post("/images/generations", jsonParser, handleImagesGenerations);
  v1.post(
    "/images/edits",
    imageEditUpload.fields([
      { name: "image", maxCount: 1 },
      { name: "mask", maxCount: 1 },
    ]),
    handleImagesEdits,
  );
  v1.post("/videos/generations", jsonParser, handleVideosGenerations);
  v1.get("/videos/generations/:id", handleVideoStatus);
  v1.get("/projects", handleProjects);
  v1.get("/conversations", handleConversations);

  v1.use(handleV1NotFound);
  // Router-scoped error handler: JSON parse failures and oversized payloads get
  // the same OpenAI error shape as every other /v1 response.
  v1.use(handleV1Error);
  return v1;
}

/**
 * Mounts the OpenAI-compatible muse gateway at /v1 and the /api/v1 alias
 * (owners coming from the old serve.py's /api/v1 habit). Both mounts share one
 * router instance — same handlers, and the rate-limit bucket is keyed by API
 * key id, so a key's budget is shared across the two aliases. Must be called
 * before the /api 404 catch-all in index.ts.
 */
export function mountGateway(app: Express): void {
  const v1 = buildGatewayRouter();
  for (const basePath of GATEWAY_MOUNT_PATHS) {
    app.use(basePath, v1);
  }
}
