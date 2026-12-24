// Legacy helper mode: POST /v1/chat/completions,
// /v1/images/generations, /v1/images/edits, /v1/videos/generations,
// /v1/videos/edits and /v1/conversations/{id}/messages enqueue a NEW relay
// job on every call — a client retry therefore runs the generation again
// instead of resuming the first job. This intentionally matches OpenAI behavior, where
// retrying a generation endpoint is a fresh billable operation; /v1 does not
// offer an idempotency-key mechanism for helper jobs. Muse4AI chat accepts
// Idempotency-Key, scoped to the calling Relay key before forwarding upstream.
//
// In Muse4AI mode model IDs are account IDs. The rollback helper mode exposes
// name slugs (or `muse/<recipient>` aliases). OpenAI-agent
// passthrough was removed — calling the upstream directly is faster than
// relaying it through here. The router is mounted at /v1 and at the /api/v1
// alias (owner habit from the old serve.py); both share one rate-limit bucket
// per key and one usage-label space.
//
// Every response on /v1 carries per-key rate-limit headers for authenticated
// callers (a 401 has no key to attribute, so it carries none). Requests are
// metered into the local SQLite relay_api_usage (lô 1 DB local); a metering
// failure is logged but never affects the client response.

import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
  type Router,
} from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import {
  buildOpenAIError,
  requireApiKey,
  type ApiKeyContext,
} from "./apikeys.js";
import { db, insertUsageRow } from "./db.js";
import {
  downloadResourceBuffer,
  fetchResourceTempLink,
  validateResourcePath,
} from "./resources.js";
import { env, isSubmitFrozen, legacyHelperEnabled } from "./env.js";
import { getMuse4aiConnection } from "./muse4ai/settingsStore.js";
import {
  completeMuse4aiGatewayChat,
  listMuse4aiGatewayModels,
  MUSE4AI_OPENAPI_DOCUMENT,
  toMuse4aiGatewayError,
} from "./muse4ai/openaiCompat.js";
import {
  createMuse4aiOpenAIVideo,
  fetchOpenAiAssetContent,
  fetchOpenAiVideoContent,
  generateMuse4aiOpenAIImages,
  getMuse4aiOpenAIVideo,
  verifyOpenAiAssetSignature,
} from "./muse4ai/openaiMedia.js";
import { relayEvents } from "./events.js";
import {
  linkGatewayFilesToConversation,
  resolveConversationIdByThread,
  saveGatewayFile,
} from "./files.js";
import {
  deleteConversationAndGc,
  deleteRelayProjectAndGc,
} from "./fileGc.js";
import {
  buildGroupRules,
  fanoutGroupMessage,
  parseMentionTargets,
  signMessage,
  truncateUtterance,
} from "./relay/index.js";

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
const RESULT_WAIT_FALLBACK_MS = 5_000;
const PROMPT_MAX_CHARS = 6000;
const IMAGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
// Budget for a source image uploaded to /v1/images/edits (matches the 10 MB
// per-file limit the endpoint documents; generation's IMAGE_MAX_FILE_BYTES
// above is the separate download budget for b64_json delivery).
const IMAGE_EDIT_MAX_FILE_BYTES = 10 * 1024 * 1024;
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

export interface MuseRow {
  id: string;
  recipient: string;
  name: string;
  cap_chat: boolean | null;
  cap_image: boolean | null;
  cap_video: boolean | null;
  created_at: string;
  setup_done?: boolean | null;
  last_claim_at?: string | null;
  token_rotated_at?: string | null;
  email_owner?: string | null;
  last_qa_score?: number | null;
}

const MUSE_LIVE_WINDOW_MS = 3 * 60_000;

/**
 * Returns true when a Muse has a fresh poll heartbeat within 3 minutes and is
 * not awaiting reconnection after a token rotation (matches dashboard `live` state).
 */
export function isMuseLive(
  muse: Pick<MuseRow, "setup_done" | "last_claim_at" | "token_rotated_at">,
  nowMs = Date.now(),
): boolean {
  if (!muse.setup_done && !muse.last_claim_at) return false;
  const rotatedMs = muse.token_rotated_at ? Date.parse(muse.token_rotated_at) : NaN;
  const claimMs = muse.last_claim_at ? Date.parse(muse.last_claim_at) : NaN;
  if (
    muse.token_rotated_at &&
    Number.isFinite(rotatedMs) &&
    (!muse.last_claim_at || !Number.isFinite(claimMs) || rotatedMs > claimMs)
  ) {
    return false;
  }
  if (!Number.isFinite(claimMs)) return false;
  return Math.max(0, nowMs - claimMs) <= MUSE_LIVE_WINDOW_MS;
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
  try {
    insertUsageRow({
      ownerId: key.owner_id,
      keyId: key.id,
      endpoint,
      model: entry.model,
      status,
      latencyMs: Math.max(0, Math.round(latencyMs)),
      promptTokens: entry.prompt_tokens,
      completionTokens: entry.completion_tokens,
      error: status >= 400 ? entry.error : null,
    });
  } catch (err) {
    console.error("relay_api_usage insert failed:", err);
  }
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

// ---- muse relay signing & SQLite queue helpers ------------------------------

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

function parseJsonArraySafe(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function relayConfigured(): boolean {
  return Boolean(
    process.env.RELAY_SIGNING_SECRET?.trim() || env.relaySigningSecret,
  );
}

function ensureRelayAcceptingSubmissions(
  res: Response,
  entry: UsageEntry,
): boolean {
  if (!relayConfigured()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "relay_not_configured",
      "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET).",
      "api_error",
    );
    return false;
  }
  if (isSubmitFrozen()) {
    sendOpenAIError(
      res,
      entry,
      503,
      "submit_frozen",
      "Message submissions are temporarily frozen.",
      "api_error",
    );
    return false;
  }
  return true;
}

const insertMuseJobStmt = db.prepare(`
  INSERT INTO relay_messages
    (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature, created_at)
  VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)
`);

/**
 * Inserts a signed pending row into SQLite `relay_messages`.
 * Returns the row id plus `created_at`, or null when unconfigured/frozen/failed.
 */
export async function insertMuseJob(opts: {
  ownerId: string;
  recipient: string;
  action: "chat" | "image" | "video";
  params: Record<string, unknown>;
}): Promise<{ id: string; created_at: string } | null> {
  return insertMuseJobSync(opts);
}

export function insertMuseJobSync(opts: {
  ownerId: string;
  recipient: string;
  action: "chat" | "image" | "video" | "command";
  params: Record<string, unknown>;
  notify?: boolean;
}): { id: string; created_at: string } | null {
  if (!relayConfigured() || isSubmitFrozen()) return null;
  const id = randomUUID();
  const nonce = randomUUID();
  const nowMs = Date.now();
  const nowUnix = Math.floor(nowMs / 1000);
  const createdAt = new Date(nowMs).toISOString();
  const expiresAtUnix = nowUnix + 30 * 60;
  const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
  const recipient = opts.recipient.toLowerCase();
  const cleanParams = JSON.parse(JSON.stringify(opts.params ?? {})) as Record<string, unknown>;
  const signature = signMessage({
    id,
    owner_id: opts.ownerId,
    recipient,
    action: opts.action,
    params: cleanParams,
    nonce,
    expires_at_unix: expiresAtUnix,
  });
  try {
    insertMuseJobStmt.run(
      id,
      opts.ownerId,
      recipient,
      opts.action,
      JSON.stringify(cleanParams),
      nonce,
      expiresAt,
      expiresAtUnix,
      signature,
      createdAt,
    );
    try {
      const threadId =
        typeof opts.params?.thread_id === "string"
          ? opts.params.thread_id
          : null;
      const convId = resolveConversationIdByThread(opts.ownerId, threadId);
      if (convId) {
        linkGatewayFilesToConversation(opts.ownerId, convId, opts.params);
      }
    } catch {
      // best-effort conversation file linking
    }
    if (opts.notify !== false) relayEvents.emitMessageQueued(recipient, id);
    return { id, created_at: createdAt };
  } catch (err) {
    console.error("relay_messages insert failed:", err);
    return null;
  }
}

export type PollOutcome =
  | { kind: "done"; output: Record<string, unknown> }
  | { kind: "failed"; error: string }
  | { kind: "timeout" };

const selectResultForMessageStmt = db.prepare(
  "SELECT status, output, error FROM relay_results WHERE message_id = ? LIMIT 1",
);

/**
 * Waits for a `relay_results` row for `messageId` via the in-memory event bus
 * (with a 5s safety fallback re-check until `timeoutMs` or `signal` abort).
 */
export async function pollMuseResult(
  messageId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PollOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (signal?.aborted) {
      return { kind: "failed", error: "client_disconnected" };
    }
    const row = selectResultForMessageStmt.get(messageId) as
      | { status: string; output: string; error: string | null }
      | undefined;
    if (row) {
      if (row.status === "done") {
        return { kind: "done", output: parseJsonObjectSafe(row.output) };
      }
      return {
        kind: "failed",
        error:
          typeof row.error === "string" && row.error
            ? row.error
            : "muse_job_failed",
      };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return { kind: "timeout" };
    }
    await relayEvents.waitForMessageResult(
      messageId,
      Math.min(RESULT_WAIT_FALLBACK_MS, remainingMs),
      signal,
    );
  }
}

/**
 * Best-effort removal of an expired still-pending job so the queue does not
 * keep a job no client is waiting for; claimed/processing rows stay with the
 * muse lease untouched.
 */
async function deletePendingMuseJob(messageId: string): Promise<void> {
  try {
    db.prepare(
      "DELETE FROM relay_messages WHERE id = ? AND status = 'pending'",
    ).run(messageId);
  } catch (err) {
    console.error("pending muse job cleanup failed:", err);
  }
}

// ---- shared parsing helpers --------------------------------------------------

function estimateTokens(text: string): number {
  return Math.round(text.length / 4);
}

function readOptionalUuidField(
  req: Request,
  bodyKey: string,
  headerName: string,
): { ok: true; value?: string } | { ok: false } {
  const rawBody =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)[bodyKey]
      : undefined;
  const rawHeader = req.headers[headerName];
  const raw =
    rawBody !== undefined && rawBody !== null
      ? rawBody
      : typeof rawHeader === "string"
        ? rawHeader
        : undefined;
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "string") return { ok: false };
  const clean = raw.trim().toLowerCase();
  if (!clean) return { ok: true };
  if (!UUID_RE.test(clean)) return { ok: false };
  return { ok: true, value: clean };
}

function readOptionalParentCorrelation(
  req: Request,
): { ok: true; params: Record<string, string> } | { ok: false; code: string; message: string } {
  const msg = readOptionalUuidField(req, "parent_message_id", "x-parent-message-id");
  if (!msg.ok) {
    return { ok: false, code: "invalid_parent_message_id", message: "'parent_message_id' must be a valid UUID." };
  }
  const claim = readOptionalUuidField(req, "parent_claim_id", "x-parent-claim-id");
  if (!claim.ok) {
    return { ok: false, code: "invalid_parent_claim_id", message: "'parent_claim_id' must be a valid UUID." };
  }
  if (claim.value && !msg.value) {
    return { ok: false, code: "invalid_parent_claim_id", message: "'parent_claim_id' requires 'parent_message_id'." };
  }
  const params: Record<string, string> = {};
  if (msg.value) params.parent_message_id = msg.value;
  if (claim.value) params.parent_claim_id = claim.value;
  return { ok: true, params };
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

export function readResultOutput(raw: Record<string, unknown>): {
  text: string;
  paths: string[];
  notes: string | null;
} {
  const text = typeof raw.text === "string" ? raw.text : "";
  const paths = Array.isArray(raw.file_paths)
    ? raw.file_paths.filter((p): p is string => typeof p === "string")
    : [];
  const notes =
    typeof raw.notes === "string" && raw.notes ? raw.notes : null;
  return { text, paths, notes };
}

function filesNoteFromPaths(paths: string[]): string {
  return `[generated ${paths.length} file(s): ${paths.join(", ")}]`;
}

function resourceFailureMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "resource_request_failed";
}

function resolveRequestBaseUrl(req: Request): string | undefined {
  if (env.publicBaseUrl) return env.publicBaseUrl;
  const host = req.get("host");
  if (!host) return undefined;
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string" && protoHeader.trim()
      ? protoHeader.split(",")[0]!.trim()
      : req.protocol;
  return `${proto}://${host}`;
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

interface MuseSqliteRow {
  id: string;
  recipient: string;
  name: string;
  cap_chat: number;
  cap_image: number;
  cap_video: number;
  created_at: string;
  setup_done: number | null;
  last_claim_at: string | null;
  token_rotated_at: string | null;
  email_owner: string | null;
  last_qa_score: number | null;
}

function mapMuseSqliteRow(row: MuseSqliteRow): MuseRow {
  return {
    id: row.id,
    recipient: row.recipient,
    name: row.name,
    cap_chat: Boolean(row.cap_chat),
    cap_image: Boolean(row.cap_image),
    cap_video: Boolean(row.cap_video),
    created_at: row.created_at,
    setup_done:
      row.setup_done === null || row.setup_done === undefined
        ? null
        : Boolean(row.setup_done),
    last_claim_at: row.last_claim_at,
    token_rotated_at: row.token_rotated_at,
    email_owner: row.email_owner ?? null,
    last_qa_score:
      typeof row.last_qa_score === "number" && Number.isFinite(row.last_qa_score)
        ? row.last_qa_score
        : null,
  };
}

async function listOwnerMuses(ownerId: string): Promise<MuseRow[] | null> {
  const rows = db
    .prepare(
      `SELECT id, recipient, name, cap_chat, cap_image, cap_video,
              created_at, setup_done, last_claim_at, token_rotated_at,
              email_owner, last_qa_score
       FROM relay_muses
       WHERE owner_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(ownerId) as MuseSqliteRow[];
  return rows.map(mapMuseSqliteRow);
}

export async function resolveMuseModel(
  ownerId: string,
  recipient: string,
): Promise<MuseRow | null> {
  return resolveMuseModelSync(ownerId, recipient);
}

export function resolveMuseModelSync(ownerId: string, recipient: string): MuseRow | null {
  const row = db
    .prepare(
      `SELECT id, recipient, name, cap_chat, cap_image, cap_video,
              created_at, setup_done, last_claim_at, token_rotated_at,
              email_owner, last_qa_score
       FROM relay_muses
       WHERE owner_id = ? AND LOWER(recipient) = ?
       LIMIT 1`,
    )
    .get(ownerId, recipient.toLowerCase()) as MuseSqliteRow | undefined;
  return row ? mapMuseSqliteRow(row) : null;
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

function sendMuse4aiNotConfigured(res: Response, entry: UsageEntry): void {
  sendOpenAIError(res, entry, 503, "m4a_not_configured", "Connect Muse4AI in Relay settings.", "api_error");
}

// ---- GET /v1/models -----------------------------------------------------------

async function handleModels(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/models");
  const m4a = getMuse4aiConnection(key.owner_id);
  if (m4a) {
    try {
      res.json({ object: "list", data: await listMuse4aiGatewayModels(m4a) });
    } catch (error) {
      sendMuse4aiGatewayError(res, entry, error);
    }
    return;
  }
  if (!legacyHelperEnabled) {
    sendMuse4aiNotConfigured(res, entry);
    return;
  }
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

function sendMuse4aiGatewayError(res: Response, entry: UsageEntry, error: unknown): void {
  const failure = toMuse4aiGatewayError(error);
  if (failure.status === 429) res.setHeader("Retry-After", "60");
  sendOpenAIError(res, entry, failure.status, failure.code, failure.message, failure.type);
}

async function handleMuseChat(
  res: Response,
  key: ApiKeyContext,
  entry: UsageEntry,
  modelName: string,
  messages: unknown[],
  stream: boolean,
): Promise<void> {
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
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
  // Matches validateParams("chat", ...) in ./relay/validation.ts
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
    conversation_id?: unknown;
    stream?: unknown;
    n?: unknown;
    tools?: unknown;
    functions?: unknown;
    response_format?: unknown;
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

  const m4a = getMuse4aiConnection(key.owner_id);
  if (m4a) {
    if (isSubmitFrozen()) {
      sendOpenAIError(res, entry, 503, "submit_frozen", "Message submissions are temporarily frozen.", "api_error");
      return;
    }
    if ((body.n !== undefined && body.n !== 1) || body.tools !== undefined ||
        body.functions !== undefined || body.response_format !== undefined) {
      sendOpenAIError(res, entry, 400, "unsupported_parameter", "Muse4AI chat supports one text response without tools or custom response formats.");
      return;
    }
    if (body.conversation_id !== undefined && typeof body.conversation_id !== "string") {
      sendOpenAIError(res, entry, 400, "invalid_conversation_id", "'conversation_id' must be a string.");
      return;
    }
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once("close", onClose);
    const requestKey = req.get("Idempotency-Key");
    try {
      const result = await completeMuse4aiGatewayChat({
        connection: m4a,
        ownerId: key.owner_id,
        keyId: key.id,
        requestKey,
        model: modelName,
        messages: body.messages,
        conversationId: body.conversation_id,
        stream,
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      const { id, text: content, prompt, conversation_id: conversationId } = result;
      const created = Math.floor(Date.now() / 1000);
      const model = modelName;
      entry.prompt_tokens = estimateTokens(prompt);
      entry.completion_tokens = estimateTokens(content);
      if (stream) {
        sendSseHeaders(res);
        const chunk = {
          id,
          object: "chat.completion.chunk",
          created,
          model,
          ...(conversationId ? { conversation_id: conversationId } : {}),
        };
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.json({
          id,
          object: "chat.completion",
          created,
          model,
          ...(conversationId ? { conversation_id: conversationId } : {}),
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: entry.prompt_tokens,
            completion_tokens: entry.completion_tokens,
            total_tokens: entry.prompt_tokens + entry.completion_tokens,
          },
        });
      }
    } catch (error) {
      if (!abort.signal.aborted) sendMuse4aiGatewayError(res, entry, error);
    } finally {
      res.off("close", onClose);
    }
    return;
  }
  if (!legacyHelperEnabled) {
    sendMuse4aiNotConfigured(res, entry);
    return;
  }

  // Muse-only chat: every model resolves to a configured muse and runs as a
  // signed relay job (submit + poll). The former OpenAI-agent passthrough was
  // removed — direct upstream calls are faster than relaying them here.
  await handleMuseChat(res, key, entry, modelName, body.messages, stream);
}

/**
 * Turns the muse job's Gateway output paths into the OpenAI image `data`
 * array — shared by /v1/images/generations and /v1/images/edits so both
 * endpoints deliver byte-identical shapes. Unreadable files become `notes`
 * entries instead of failing the remaining files.
 */
async function deliverImageOutputFiles(
  paths: string[],
  responseFormat: "url" | "b64_json",
  notes: string[],
  baseUrl?: string,
  ownerId?: string,
): Promise<Array<{ url?: string; b64_json?: string }>> {
  const data: Array<{ url?: string; b64_json?: string }> = [];
  for (const path of paths) {
    try {
      if (responseFormat === "url") {
        const link = await fetchResourceTempLink(path, { baseUrl, ownerId });
        data.push({ url: link.link });
      } else {
        const downloaded = await downloadResourceBuffer(path, IMAGE_MAX_FILE_BYTES, ownerId);
        data.push({ b64_json: downloaded.buffer.toString("base64") });
      }
    } catch (err) {
      notes.push(`${path}: ${resourceFailureMessage(err)}`);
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

  const m4a = getMuse4aiConnection(key.owner_id);
  if (m4a) {
    if (!ensureRelayAcceptingSubmissions(res, entry)) {
      return;
    }
    if (typeof body.model === "string" && body.model.trim()) {
      entry.model = body.model.trim();
    } else {
      entry.model = "auto";
    }
    const abort = new AbortController();
    const onClose = () => abort.abort();
    res.once("close", onClose);
    const requestKey = req.get("Idempotency-Key");
    try {
      const result = await generateMuse4aiOpenAIImages({
        connection: m4a,
        ownerId: key.owner_id,
        keyId: key.id,
        requestKey,
        body: (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>,
        baseUrl: resolveRequestBaseUrl(req),
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      entry.prompt_tokens = result.promptTokens;
      res.json({
        created: result.created,
        data: result.data,
      });
    } catch (error) {
      if (!abort.signal.aborted) sendMuse4aiGatewayError(res, entry, error);
    } finally {
      res.off("close", onClose);
    }
    return;
  }

  const modelName = typeof body.model === "string" ? body.model.trim() : "";
  if (!modelName) {
    sendOpenAIError(res, entry, 400, "invalid_model", "Missing required parameter: 'model'.");
    return;
  }
  entry.model = modelName;
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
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

  const parentMsg = readOptionalParentCorrelation(req);
  if (!parentMsg.ok) {
    sendOpenAIError(res, entry, 400, parentMsg.code, parentMsg.message);
    return;
  }

  // Matches validateParams("image", ...) in ./relay/validation.ts.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "1:1",
    count,
    ...parentMsg.params,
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
  const data = await deliverImageOutputFiles(
    output.paths,
    responseFormat,
    notes,
    resolveRequestBaseUrl(req),
    key.owner_id,
  );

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
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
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

  let referencePath: string;
  try {
    const saved = saveGatewayFile({
      ownerId: key.owner_id,
      uploaderKind: "api",
      recipient: muse.recipient,
      filename: image.originalname || `${randomUUID()}.${imageExt}`,
      mimeType: image.mimetype || undefined,
      buffer: image.buffer,
    });
    image.buffer = Buffer.alloc(0);
    const validated = validateResourcePath(saved.gwPath);
    if (!validated) {
      throw new Error("invalid_gateway_path");
    }
    referencePath = validated;
  } catch (err) {
    sendOpenAIError(
      res,
      entry,
      502,
      "image_upload_failed",
      `Saving the source image to gateway storage failed: ${resourceFailureMessage(err)}`,
      "api_error",
    );
    return;
  }

  const parentMsg = readOptionalParentCorrelation(req);
  if (!parentMsg.ok) {
    sendOpenAIError(res, entry, 400, parentMsg.code, parentMsg.message);
    return;
  }

  // Matches validateParams("image", ...) in ./relay/validation.ts
  // field-for-field (the payload is HMAC-signed, extras cannot be patched in
  // afterwards) — the uploaded source image rides in as reference_file_paths.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "1:1",
    count,
    reference_file_paths: [referencePath],
    ...parentMsg.params,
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
  const data = await deliverImageOutputFiles(
    output.paths,
    responseFormat,
    notes,
    resolveRequestBaseUrl(req),
    key.owner_id,
  );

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
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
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

  const parentMsg = readOptionalParentCorrelation(req);
  if (!parentMsg.ok) {
    sendOpenAIError(res, entry, 400, parentMsg.code, parentMsg.message);
    return;
  }

  // Matches validateParams("video", ...) in ./relay/validation.ts.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "9:16",
    duration_seconds: seconds,
    ...parentMsg.params,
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

  const message = db
    .prepare(
      "SELECT status, created_at, expires_at_unix FROM relay_messages WHERE id = ? AND owner_id = ? AND action = 'video' LIMIT 1",
    )
    .get(id, key.owner_id) as RelayMessageRow | undefined;
  if (!message) {
    sendOpenAIError(res, entry, 404, "job_not_found", "Unknown video generation job id.");
    return;
  }

  const rawResult = db
    .prepare(
      "SELECT status, output, error FROM relay_results WHERE message_id = ? LIMIT 1",
    )
    .get(id) as
    | { status: string; output: string; error: string | null }
    | undefined;
  const result: RelayResultRow | undefined = rawResult
    ? {
        status: rawResult.status,
        output: parseJsonObjectSafe(rawResult.output),
        error: rawResult.error,
      }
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
    // done: resolve signed Gateway links lazily on every GET — links expire, so
    // they are never cached on the job row.
    const output = readResultOutput(result.output ?? {});
    const urls: string[] = [];
    const notes: string[] = [];
    const baseUrl = resolveRequestBaseUrl(req);
    for (const path of output.paths) {
      try {
        const link = await fetchResourceTempLink(path, {
          baseUrl,
          ownerId: key.owner_id,
        });
        urls.push(link.link);
      } catch (err) {
        notes.push(`${path}: ${resourceFailureMessage(err)}`);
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
  system_prompt?: string | null;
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
  const data = db
    .prepare(
      "SELECT id, name, description, created_at FROM relay_projects WHERE owner_id = ? ORDER BY created_at ASC",
    )
    .all(key.owner_id) as ProjectRow[];
  res.json({ object: "list", data });
}

interface ConversationSqliteRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  participants: string;
  group_id: string | null;
  system_prompt: string | null;
  created_at: string;
}

function mapConversationSqliteRow(row: ConversationSqliteRow): ConversationFullRow {
  return {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    mode: row.mode,
    participants: parseJsonArraySafe(row.participants),
    group_id: row.group_id,
    system_prompt: row.system_prompt,
    created_at: row.created_at,
  };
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
  const project = db
    .prepare("SELECT id FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1")
    .get(projectId, key.owner_id) as { id: string } | undefined;
  if (!project) {
    sendOpenAIError(res, entry, 404, "project_not_found", `The project '${projectId}' does not exist.`);
    return;
  }
  const rows = db
    .prepare(
      `SELECT id, project_id, title, mode, participants, group_id, system_prompt, created_at
       FROM relay_conversations
       WHERE project_id = ? AND owner_id = ?
       ORDER BY created_at ASC`,
    )
    .all(projectId, key.owner_id) as ConversationSqliteRow[];
  res.json({ object: "list", data: rows.map(mapConversationSqliteRow) });
}

// ---- /v1/projects + /v1/conversations CRUD + conversation chat -----------------
// Round 5: owner-scoped management of projects and conversations, plus a
// chat endpoint that delivers INTO a conversation. The conversation id rides
// in the muse job's params.thread_id, so an API utterance and its reply land
// in the dashboard thread exactly like a send from the UI. Group
// conversations reuse the v6 fan-out contract: one signed pending chat row
// per addressee (prompt stamped "[<name>]: <text>", thread_id = group id) +
// a relay_group_posts timeline row — mention routing uses parseMentionTargets
// from ./relay/index.js for owner-authored utterances.

const PROJECT_NAME_MAX = 64;
const DESCRIPTION_MAX_CHARS = 2000;
const CONVERSATION_TITLE_MAX = 80;
const CONVERSATION_MODEL_MAX = 12;
const GROUP_MEMBER_NAME_MAX = 64;
const OWNER_NAME_MAX = 64;

interface ConversationFullRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  /** json array of {kind, ref, name}. */
  participants: unknown;
  group_id: string | null;
  system_prompt?: string | null;
  created_at: string;
}

interface GroupMemberRow {
  muse_recipient: string;
  name: string;
}

interface GroupPostRow {
  message_id: string;
  from_kind: string;
  from_name: string;
  turn: number;
  batch_id: string;
  created_at: string;
}

interface HistoryMessageRow {
  id: string;
  recipient: string;
  params: { prompt?: unknown } | null;
  status: string;
  created_at: string;
}

/** First string of an Express 5 route param (string | string[]). */
function routeParam(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : "";
}

async function loadConversation(
  ownerId: string,
  conversationId: string,
): Promise<ConversationFullRow | null> {
  const row = db
    .prepare(
      `SELECT id, project_id, title, mode, participants, group_id, system_prompt, created_at
       FROM relay_conversations
       WHERE id = ? AND owner_id = ?
       LIMIT 1`,
    )
    .get(conversationId, ownerId) as ConversationSqliteRow | undefined;
  return row ? mapConversationSqliteRow(row) : null;
}

async function loadGroupMembers(groupId: string): Promise<GroupMemberRow[] | null> {
  return db
    .prepare(
      `SELECT muse_recipient, name
       FROM relay_group_members
       WHERE group_id = ?
       ORDER BY joined_at ASC`,
    )
    .all(groupId) as GroupMemberRow[];
}

/**
 * Generates the group's system rules on first send (rules null/"").
 */
async function ensureGroupRules(
  groupId: string,
  groupName: string,
  members: GroupMemberRow[],
  externalAgents: { name: string }[],
): Promise<void> {
  const row = db
    .prepare("SELECT id, rules FROM relay_groups WHERE id = ? LIMIT 1")
    .get(groupId) as { id: string; rules: string | null } | undefined;
  if (!row || (typeof row.rules === "string" && row.rules.length > 0)) return;
  const rules = buildGroupRules(groupName, members, externalAgents);
  db.prepare(
    "UPDATE relay_groups SET rules = ? WHERE id = ? AND (rules IS NULL OR rules = '')",
  ).run(rules, groupId);
}

/**
 * No-valid-mention utterance: a `done` row addressed to the owner itself
 * (never claimable) plus a timeline post — the group history keeps the
 * utterance without waking any muse.
 */
function recordGroupUtteranceOnly(opts: {
  ownerId: string;
  groupId: string;
  fromName: string;
  utterance: string;
}): { messageId: string; batchId: string } | null {
  const id = randomUUID();
  const nonce = randomUUID();
  const batchId = randomUUID();
  const nowMs = Date.now();
  const nowUnix = Math.floor(nowMs / 1000);
  const nowIso = new Date(nowMs).toISOString();
  const expiresAtUnix = nowUnix + 30 * 60;
  const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
  const params = {
    prompt: `[${opts.fromName}]: ${opts.utterance}`,
    thread_id: opts.groupId,
  };
  const signature = signMessage({
    id,
    owner_id: opts.ownerId,
    recipient: opts.ownerId,
    action: "chat",
    params,
    nonce,
    expires_at_unix: expiresAtUnix,
  });
  try {
    db.transaction(() => {
      db.prepare(
        `INSERT INTO relay_messages
           (id, owner_id, recipient, action, params, status, completed_at, nonce, expires_at, expires_at_unix, signature, created_at)
         VALUES (?, ?, ?, 'chat', ?, 'done', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        opts.ownerId,
        opts.ownerId,
        JSON.stringify(params),
        nowIso,
        nonce,
        expiresAt,
        expiresAtUnix,
        signature,
        nowIso,
      );
      db.prepare(
        `INSERT INTO relay_group_posts
           (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at)
         VALUES (?, ?, ?, 'owner', ?, 1, ?, ?)`,
      ).run(
        id,
        opts.groupId,
        opts.ownerId,
        opts.fromName.slice(0, GROUP_MEMBER_NAME_MAX),
        batchId,
        nowIso,
      );
    })();
    return { messageId: id, batchId };
  } catch (err) {
    console.error("record-only utterance insert failed:", err);
    return null;
  }
}

// ---- /v1/projects CRUD ---------------------------------------------------------

async function handleCreateProject(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/projects");
  const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name.length < 1 || name.length > PROJECT_NAME_MAX) {
    sendOpenAIError(res, entry, 400, "invalid_name", `'name' must be 1-${PROJECT_NAME_MAX} characters.`);
    return;
  }
  const description = typeof body.description === "string" ? body.description : "";
  if (description.length > DESCRIPTION_MAX_CHARS) {
    sendOpenAIError(res, entry, 400, "invalid_description", `'description' must be at most ${DESCRIPTION_MAX_CHARS} characters.`);
    return;
  }
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  try {
    db.prepare(
      `INSERT INTO relay_projects (id, owner_id, name, description, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(id, key.owner_id, name, description, createdAt);
  } catch (err) {
    console.error("project insert failed:", err);
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to create the project.", "api_error");
    return;
  }
  res.status(201).json({ id, name, description, created_at: createdAt });
}

async function handleUpdateProject(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/projects/:id");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "project_not_found", "The project does not exist.");
    return;
  }
  const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
  const sets: string[] = [];
  const params: unknown[] = [];
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > PROJECT_NAME_MAX) {
      sendOpenAIError(res, entry, 400, "invalid_name", `'name' must be 1-${PROJECT_NAME_MAX} characters.`);
      return;
    }
    sets.push("name = ?");
    params.push(name);
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > DESCRIPTION_MAX_CHARS) {
      sendOpenAIError(res, entry, 400, "invalid_description", `'description' must be a string of at most ${DESCRIPTION_MAX_CHARS} characters.`);
      return;
    }
    sets.push("description = ?");
    params.push(body.description);
  }
  if (sets.length === 0) {
    sendOpenAIError(res, entry, 400, "invalid_body", "Provide 'name' and/or 'description' to update.");
    return;
  }
  params.push(id, key.owner_id);
  const upd = db
    .prepare(
      `UPDATE relay_projects SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`,
    )
    .run(...params);
  if (upd.changes === 0) {
    sendOpenAIError(res, entry, 404, "project_not_found", "The project does not exist.");
    return;
  }
  const row = db
    .prepare(
      "SELECT id, name, description, created_at FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1",
    )
    .get(id, key.owner_id) as ProjectRow | undefined;
  if (!row) {
    sendOpenAIError(res, entry, 404, "project_not_found", "The project does not exist.");
    return;
  }
  res.json(row);
}

async function handleDeleteProject(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/projects/:id");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "project_not_found", "The project does not exist.");
    return;
  }
  const outcome = deleteRelayProjectAndGc(key.owner_id, id);
  if (!outcome.deleted) {
    sendOpenAIError(res, entry, 404, "project_not_found", "The project does not exist.");
    return;
  }
  res.json({ id, object: "project", deleted: true });
}

// ---- /v1/conversations CRUD ------------------------------------------------------

interface ResolvedMuseSet {
  muses: MuseRow[];
  missing: string | null;
}

/** Resolves muse model ids (slug or legacy muse/<recipient>) to muse rows. */
async function resolveMuseSetByModels(
  ownerId: string,
  models: string[],
): Promise<ResolvedMuseSet | null> {
  const muses = await listOwnerMuses(ownerId);
  if (!muses) return null;
  const map = museSlugMap(muses);
  const resolved: MuseRow[] = [];
  for (const model of models) {
    const muse =
      map.get(model) ??
      (model.startsWith("muse/")
        ? await resolveMuseModel(ownerId, model.slice("muse/".length))
        : undefined);
    if (!muse) return { muses: [], missing: model };
    resolved.push(muse);
  }
  return { muses: resolved, missing: null };
}

function conversationResponse(row: ConversationFullRow): Record<string, unknown> {
  return {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    mode: row.mode,
    participants: row.participants,
    group_id: row.group_id,
    system_prompt: row.system_prompt ?? null,
    created_at: row.created_at,
  };
}

async function handleCreateConversation(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations");
  const body = (req.body ?? {}) as {
    project_id?: unknown;
    title?: unknown;
    models?: unknown;
    system_prompt?: unknown;
  };

  const projectId = typeof body.project_id === "string" ? body.project_id.trim() : "";
  if (!UUID_RE.test(projectId)) {
    sendOpenAIError(res, entry, 400, "invalid_project_id", "'project_id' must be a UUID.");
    return;
  }
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length < 1 || title.length > CONVERSATION_TITLE_MAX) {
    sendOpenAIError(res, entry, 400, "invalid_title", `'title' must be 1-${CONVERSATION_TITLE_MAX} characters.`);
    return;
  }
  if (!Array.isArray(body.models) || body.models.length < 1 || body.models.length > CONVERSATION_MODEL_MAX) {
    sendOpenAIError(
      res,
      entry,
      400,
      "invalid_models",
      `'models' must be an array of 1-${CONVERSATION_MODEL_MAX} muse model ids from GET /v1/models.`,
    );
    return;
  }
  const models: string[] = [];
  for (const item of body.models) {
    if (typeof item !== "string" || !item.trim()) {
      sendOpenAIError(res, entry, 400, "invalid_models", "Every entry in 'models' must be a non-empty model id.");
      return;
    }
    const trimmed = item.trim();
    if (models.includes(trimmed)) {
      sendOpenAIError(res, entry, 400, "duplicate_model", `The model '${trimmed}' appears more than once.`);
      return;
    }
    models.push(trimmed);
  }
  let systemPrompt: string | null = null;
  if (body.system_prompt !== undefined && body.system_prompt !== null) {
    if (typeof body.system_prompt !== "string") {
      sendOpenAIError(res, entry, 400, "invalid_system_prompt", "'system_prompt' must be a string.");
      return;
    }
    const trimmed = body.system_prompt.trim();
    systemPrompt = trimmed.length > 0 ? trimmed : null;
  }

  const project = db
    .prepare("SELECT id FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1")
    .get(projectId, key.owner_id) as { id: string } | undefined;
  if (!project) {
    sendOpenAIError(res, entry, 404, "project_not_found", `The project '${projectId}' does not exist.`);
    return;
  }
  const resolved = await resolveMuseSetByModels(key.owner_id, models);
  if (!resolved) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to resolve the models.", "api_error");
    return;
  }
  if (resolved.missing) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${resolved.missing}' does not exist.`);
    return;
  }

  const isGroup = resolved.muses.length >= 2;
  const participants = resolved.muses.map((m) => ({
    kind: "muse" as const,
    ref: m.recipient,
    name: m.name.slice(0, GROUP_MEMBER_NAME_MAX),
  }));

  try {
    const row = db.transaction((): ConversationFullRow => {
      const nowIso = new Date().toISOString();
      let groupId: string | null = null;
      if (isGroup) {
        groupId = randomUUID();
        db.prepare(
          "INSERT INTO relay_groups (id, owner_id, name, rules, created_at) VALUES (?, ?, ?, NULL, ?)",
        ).run(groupId, key.owner_id, title.slice(0, GROUP_MEMBER_NAME_MAX), nowIso);

        const insMember = db.prepare(
          "INSERT INTO relay_group_members (group_id, muse_recipient, name, joined_at) VALUES (?, ?, ?, ?)",
        );
        for (const m of resolved.muses) {
          insMember.run(
            groupId,
            m.recipient,
            m.name.slice(0, GROUP_MEMBER_NAME_MAX),
            nowIso,
          );
        }
      }

      const convId = randomUUID();
      const mode = isGroup ? "muse_group" : "muse_single";
      db.prepare(
        `INSERT INTO relay_conversations
           (id, project_id, owner_id, title, mode, group_id, participants, system_prompt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        convId,
        projectId,
        key.owner_id,
        title,
        mode,
        groupId,
        JSON.stringify(participants),
        systemPrompt,
        nowIso,
      );

      return {
        id: convId,
        project_id: projectId,
        title,
        mode,
        participants,
        group_id: groupId,
        system_prompt: systemPrompt,
        created_at: nowIso,
      };
    })();
    res.status(201).json(conversationResponse(row));
  } catch (err) {
    console.error("conversation insert failed:", err);
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to create the conversation.", "api_error");
  }
}

async function handleUpdateConversation(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations/:id");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  const body = (req.body ?? {}) as { title?: unknown; system_prompt?: unknown };
  const sets: string[] = [];
  const params: unknown[] = [];
  if (body.title !== undefined) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (title.length < 1 || title.length > CONVERSATION_TITLE_MAX) {
      sendOpenAIError(res, entry, 400, "invalid_title", `'title' must be 1-${CONVERSATION_TITLE_MAX} characters.`);
      return;
    }
    sets.push("title = ?");
    params.push(title);
  }
  if (body.system_prompt !== undefined) {
    if (body.system_prompt !== null && typeof body.system_prompt !== "string") {
      sendOpenAIError(res, entry, 400, "invalid_system_prompt", "'system_prompt' must be a string or null.");
      return;
    }
    const trimmed = typeof body.system_prompt === "string" ? body.system_prompt.trim() : "";
    sets.push("system_prompt = ?");
    params.push(trimmed.length > 0 ? trimmed : null);
  }
  if (sets.length === 0) {
    sendOpenAIError(res, entry, 400, "invalid_body", "Provide 'title' and/or 'system_prompt' to update.");
    return;
  }
  params.push(id, key.owner_id);
  const upd = db
    .prepare(
      `UPDATE relay_conversations SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`,
    )
    .run(...params);
  if (upd.changes === 0) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  const row = await loadConversation(key.owner_id, id);
  if (!row) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  res.json(conversationResponse(row));
}

async function handleDeleteConversation(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations/:id");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  const outcome = deleteConversationAndGc(key.owner_id, id);

  if (!outcome.deleted) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  res.json({ id, object: "conversation", deleted: true });
}

// ---- POST/GET /v1/conversations/:id/messages -------------------------------------

async function handleConversationSend(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations/:id/messages");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
    return;
  }
  const conversation = await loadConversation(key.owner_id, id);
  if (!conversation) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  if (conversation.mode === "openai") {
    sendOpenAIError(
      res,
      entry,
      400,
      "conversation_not_supported",
      "OpenAI-agent conversations are not served by the muse-only /v1 gateway.",
    );
    return;
  }

  const body = (req.body ?? {}) as {
    content?: unknown;
    prompt?: unknown;
    owner_name?: unknown;
  };
  const content = (typeof body.content === "string" ? body.content : typeof body.prompt === "string" ? body.prompt : "").trim();
  if (content.length < 1 || content.length > PROMPT_MAX_CHARS) {
    sendOpenAIError(res, entry, 400, "invalid_content", `'content' must be 1-${PROMPT_MAX_CHARS} characters.`);
    return;
  }
  let ownerName = "Owner";
  if (body.owner_name !== undefined) {
    if (typeof body.owner_name !== "string" || body.owner_name.trim().length < 1 || body.owner_name.trim().length > OWNER_NAME_MAX) {
      sendOpenAIError(res, entry, 400, "invalid_owner_name", "'owner_name' must be 1-64 characters.");
      return;
    }
    ownerName = body.owner_name.trim();
  }

  const groupBranch =
    conversation.mode !== "muse_single" &&
    typeof conversation.group_id === "string" &&
    UUID_RE.test(conversation.group_id);

  if (!groupBranch) {
    // muse_single: the first muse participant is the addressee; the job is
    // threaded to the conversation so the dashboard renders the exchange.
    const participants = Array.isArray(conversation.participants)
      ? (conversation.participants as { kind?: unknown; ref?: unknown; name?: unknown }[])
      : [];
    const museRef = participants.find(
      (p) => p && typeof p === "object" && p.kind === "muse" && typeof p.ref === "string",
    )?.ref;
    if (typeof museRef !== "string" || !museRef) {
      sendOpenAIError(res, entry, 400, "conversation_not_supported", "The conversation has no muse participant.");
      return;
    }
    const muse = await resolveMuseModel(key.owner_id, museRef);
    if (!muse) {
      sendOpenAIError(res, entry, 400, "participant_muse_missing", "The conversation's muse no longer exists.");
      return;
    }
    if (muse.cap_chat !== true) {
      sendOpenAIError(res, entry, 400, "model_not_capable", "The conversation's muse does not accept chat jobs.");
      return;
    }
    const params = {
      prompt: content,
      thread_id: conversation.id,
      media_type: "auto",
      resource_type: "auto",
      output_format: "auto",
      aspect_ratio: "9:16",
      count: 1,
      duration_seconds: 8,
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
    entry.prompt_tokens = estimateTokens(content);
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
    const reply = output.text || (output.paths.length > 0 ? filesNoteFromPaths(output.paths) : "");
    entry.completion_tokens = estimateTokens(reply);
    res.json({
      id: job.id,
      object: "message",
      conversation_id: conversation.id,
      role: "assistant",
      sender: muse.name,
      content: reply,
      created_at: new Date().toISOString(),
    });
    return;
  }

  // Group branch: mention-routed fan-out over the relay_group_members roster.
  const groupId = conversation.group_id as string;
  const members = await loadGroupMembers(groupId);
  if (!members) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to load the group members.", "api_error");
    return;
  }
  if (members.length === 0) {
    sendOpenAIError(res, entry, 400, "group_has_no_members", "The conversation's group has no muse members.");
    return;
  }
  const externalAgents = (Array.isArray(conversation.participants)
    ? (conversation.participants as { kind?: unknown; name?: unknown }[])
    : []
  )
    .filter(
      (p): p is { kind: "openai"; name: string } =>
        p && typeof p === "object" && p.kind === "openai" && typeof p.name === "string" && p.name.trim().length > 0,
    )
    .map((p) => ({ name: p.name }));
  await ensureGroupRules(groupId, conversation.title, members, externalAgents);

  const memberNameByRecipient = new Map(
    members.map((m) => [m.muse_recipient.toLowerCase(), m.name]),
  );
  const targets = parseMentionTargets(content, members, null);
  if (targets.length === 0) {
    // No valid mention: the utterance is recorded in the timeline, nobody
    // wakes (same anti-loop semantics as the dashboard).
    const recorded = recordGroupUtteranceOnly({
      ownerId: key.owner_id,
      groupId,
      fromName: ownerName,
      utterance: content,
    });
    if (!recorded) {
      sendOpenAIError(res, entry, 502, "relay_error", "Failed to record the utterance.", "api_error");
      return;
    }
    entry.prompt_tokens = estimateTokens(content);
    res.status(202).json({
      id: recorded.batchId,
      object: "conversation.message_batch",
      status: "recorded",
      conversation_id: conversation.id,
      delivered_to: [],
      message_ids: [recorded.messageId],
      created_at: new Date().toISOString(),
    });
    return;
  }

  let fanout: { batchId: string; messageIds: string[]; expiresAt: string };
  try {
    fanout = fanoutGroupMessage({
      groupId,
      ownerId: key.owner_id,
      fromKind: "owner",
      fromName: ownerName,
      turn: 1,
      utterance: truncateUtterance(content),
      targets,
    });
  } catch (err) {
    console.error("group fanout failed:", err);
    sendOpenAIError(res, entry, 502, "relay_error", "Failed to fan the utterance out to the group.", "api_error");
    return;
  }
  entry.prompt_tokens = estimateTokens(content);

  if (targets.length === 1) {
    const addressee = targets[0];
    const firstMessageId = fanout.messageIds[0];
    if (!addressee || !firstMessageId) {
      sendOpenAIError(res, entry, 502, "relay_error", "Fan-out produced no message.", "api_error");
      return;
    }
    const outcome = await pollMuseResult(firstMessageId, MUSE_CHAT_TIMEOUT_MS);
    if (outcome.kind === "timeout") {
      await deletePendingMuseJob(firstMessageId);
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
    const reply = output.text || (output.paths.length > 0 ? filesNoteFromPaths(output.paths) : "");
    entry.completion_tokens = estimateTokens(reply);
    res.json({
      id: firstMessageId,
      object: "message",
      conversation_id: conversation.id,
      role: "assistant",
      sender: memberNameByRecipient.get(addressee.recipient.toLowerCase()) ?? addressee.name,
      content: reply,
      created_at: new Date().toISOString(),
    });
    return;
  }

  res.status(202).json({
    id: fanout.batchId,
    object: "conversation.message_batch",
    status: "queued",
    conversation_id: conversation.id,
    delivered_to: targets.map(
      (t) => memberNameByRecipient.get(t.recipient.toLowerCase()) ?? t.name,
    ),
    message_ids: fanout.messageIds,
    created_at: new Date().toISOString(),
  });
}

async function handleConversationHistory(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/conversations/:id/messages");
  const id = routeParam(req.params.id);
  if (!UUID_RE.test(id)) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  const conversation = await loadConversation(key.owner_id, id);
  if (!conversation) {
    sendOpenAIError(res, entry, 404, "conversation_not_found", "The conversation does not exist.");
    return;
  }
  const isGroup = conversation.mode !== "muse_single" && typeof conversation.group_id === "string";

  if (!isGroup) {
    // muse_single: every row is one owner utterance; its muse reply rides in
    // relay_results. Nested reply matches the job→result data model.
    const rawRows = db
      .prepare(
        `SELECT id, recipient, params, status, created_at
         FROM relay_messages
         WHERE owner_id = ? AND json_extract(params, '$.thread_id') = ?
         ORDER BY created_at ASC`,
      )
      .all(key.owner_id, id) as Array<{
      id: string;
      recipient: string;
      params: string;
      status: string;
      created_at: string;
    }>;
    const rows: HistoryMessageRow[] = rawRows.map((r) => ({
      id: r.id,
      recipient: r.recipient,
      params: parseJsonObjectSafe(r.params),
      status: r.status,
      created_at: r.created_at,
    }));

    const participants = Array.isArray(conversation.participants)
      ? (conversation.participants as { kind?: unknown; ref?: unknown; name?: unknown }[])
      : [];
    const museName =
      participants.find((p) => p && typeof p === "object" && p.kind === "muse" && typeof p.name === "string")
        ?.name ?? "muse";
    const ids = rows.map((r) => r.id);
    const resultMap = new Map<
      string,
      RelayResultRow & { message_id: string; created_at: string }
    >();
    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(",");
      const results = db
        .prepare(
          `SELECT message_id, status, output, error, created_at
           FROM relay_results
           WHERE message_id IN (${placeholders})`,
        )
        .all(...ids) as Array<{
        message_id: string;
        status: string;
        output: string;
        error: string | null;
        created_at: string;
      }>;
      for (const r of results) {
        resultMap.set(r.message_id, {
          message_id: r.message_id,
          status: r.status,
          output: parseJsonObjectSafe(r.output),
          error: r.error,
          created_at: r.created_at,
        });
      }
    }
    const data = rows.map((row) => {
      const prompt = row.params && typeof row.params.prompt === "string" ? row.params.prompt : "";
      const result = resultMap.get(row.id);
      let reply: Record<string, unknown> | null = null;
      if (result) {
        const output = readResultOutput(result.output ?? {});
        reply = {
          role: "assistant",
          sender: museName,
          content: result.status === "done" ? output.text || (output.paths.length > 0 ? filesNoteFromPaths(output.paths) : "") : "",
          status: result.status,
          created_at: result.created_at,
          ...(result.status === "failed" && result.error ? { error: result.error } : {}),
        };
      }
      return {
        id: row.id,
        object: "message",
        conversation_id: id,
        role: "owner",
        sender: "owner",
        content: prompt,
        status: row.status,
        created_at: row.created_at,
        reply,
      };
    });
    res.json({ object: "list", data });
    return;
  }

  // Group history: the relay_group_posts timeline enriched from relay_messages
  // (each utterance's text rides in the row's params.prompt, stamped
  // "[<from_name>]: <text>" — the prefix is stripped for the API response).
  const groupId = conversation.group_id as string;
  const rawRows = db
    .prepare(
      `SELECT id, recipient, params, status, created_at
       FROM relay_messages
       WHERE owner_id = ? AND json_extract(params, '$.thread_id') = ?
       ORDER BY created_at ASC`,
    )
    .all(key.owner_id, groupId) as Array<{
    id: string;
    recipient: string;
    params: string;
    status: string;
    created_at: string;
  }>;
  const rows: HistoryMessageRow[] = rawRows.map((r) => ({
    id: r.id,
    recipient: r.recipient,
    params: parseJsonObjectSafe(r.params),
    status: r.status,
    created_at: r.created_at,
  }));
  const posts = db
    .prepare(
      `SELECT message_id, from_kind, from_name, turn, batch_id, created_at
       FROM relay_group_posts
       WHERE group_id = ? AND owner_id = ?
       ORDER BY created_at ASC`,
    )
    .all(groupId, key.owner_id) as GroupPostRow[];

  const postMap = new Map(posts.map((p) => [p.message_id, p]));
  const data = rows
    .filter((row) => postMap.has(row.id))
    .map((row) => {
      const post = postMap.get(row.id) as GroupPostRow;
      const prompt = row.params && typeof row.params.prompt === "string" ? row.params.prompt : "";
      const prefix = `[${post.from_name}]: `;
      const content = prompt.startsWith(prefix) ? prompt.slice(prefix.length) : prompt;
      return {
        id: row.id,
        object: "message",
        conversation_id: id,
        role: post.from_kind === "owner" ? "owner" : "assistant",
        sender: post.from_name,
        content,
        status: row.status,
        batch_id: post.batch_id,
        created_at: row.created_at,
      };
    });
  res.json({ object: "list", data });
}

// ---- POST /v1/videos/edits --------------------------------------------------------
// Muse video-reference: multipart edit with up to 2 source videos (mp4/mov/
// webm/m4v, 50 MB each — the dashboard composer's per-file budget). Files are
// stored in Gateway storage and passed to the video job as
// reference_file_paths (readReferenceFilePaths(params, 2) on the claim side).
// Async like /v1/videos/generations — poll the same status endpoint; the
// status handler filters action=video, so edit jobs resolve identically.

const VIDEO_EDIT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const VIDEO_EDIT_EXTENSIONS = new Set(["mp4", "mov", "webm", "m4v"]);
/** Canonical upload extension per accepted video mimetype. */
const VIDEO_EDIT_EXT_BY_MIME: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
  "video/x-msvideo": "avi",
};

const videoEditUpload = multer({
  storage: multer.memoryStorage(),
  // Same busboy caps as images/edits: 2 video files + a handful of text
  // fields, each file at the 50 MB budget.
  limits: { fileSize: VIDEO_EDIT_MAX_FILE_BYTES, files: 2, fields: 10, parts: 12 },
});

function videoEditUploadExtension(file: Express.Multer.File): string | null {
  const mimeExt = VIDEO_EDIT_EXT_BY_MIME[file.mimetype?.toLowerCase() ?? ""] ?? null;
  if (mimeExt && VIDEO_EDIT_EXTENSIONS.has(mimeExt)) return mimeExt;
  const nameExt = (file.originalname ?? "").split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EDIT_EXTENSIONS.has(nameExt) ? nameExt : null;
}

async function handleVideosEdits(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos/edits");

  const files = !req.files || Array.isArray(req.files) ? [] : req.files.video ?? [];
  if (files.length === 0) {
    sendOpenAIError(res, entry, 400, "invalid_video", "Missing required file parameter: 'video' (multipart/form-data, up to 2 files).");
    return;
  }
  const extensions: string[] = [];
  for (const file of files) {
    const ext = videoEditUploadExtension(file);
    if (!ext) {
      sendOpenAIError(res, entry, 400, "invalid_video", "Every 'video' file must be an mp4, mov, webm or m4v file (max 50 MB).");
      return;
    }
    extensions.push(ext);
  }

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
  if (!ensureRelayAcceptingSubmissions(res, entry)) {
    return;
  }
  const muse = await resolveMuseByModel(key.owner_id, modelName);
  if (!muse) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  if (muse.cap_video !== true) {
    sendOpenAIError(res, entry, 400, "model_not_capable", `The muse behind '${modelName}' does not accept video jobs.`);
    return;
  }
  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    sendOpenAIError(res, entry, 400, "invalid_prompt", "Missing required parameter: 'prompt'.");
    return;
  }
  const prompt = rawPrompt.length > PROMPT_MAX_CHARS ? rawPrompt.slice(0, PROMPT_MAX_CHARS) : rawPrompt;

  let seconds = 8;
  if (body.seconds !== undefined && body.seconds !== null && body.seconds !== "") {
    const parsed = typeof body.seconds === "number" ? body.seconds : Number(String(body.seconds).trim());
    if (!Number.isInteger(parsed) || parsed < 5 || parsed > 10) {
      sendOpenAIError(res, entry, 400, "invalid_seconds", "'seconds' must be an integer between 5 and 10.");
      return;
    }
    seconds = parsed;
  }
  const size = body.size === undefined || body.size === null || body.size === "" ? "720x1280" : body.size;
  if (typeof size !== "string" || !VIDEO_SIZES.has(size)) {
    sendOpenAIError(res, entry, 400, "invalid_size", "'size' must be one of: 720x1280, 1280x720.");
    return;
  }
  const referencePaths: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const ext = extensions[i];
    if (!file || !ext) {
      sendOpenAIError(res, entry, 400, "invalid_video", "Every 'video' file must be an mp4, mov, webm or m4v file (max 50 MB).");
      return;
    }
    try {
      const saved = saveGatewayFile({
        ownerId: key.owner_id,
        uploaderKind: "api",
        recipient: muse.recipient,
        filename: file.originalname || `${randomUUID()}.${ext}`,
        mimeType: file.mimetype || undefined,
        buffer: file.buffer,
      });
      file.buffer = Buffer.alloc(0);
      const validated = validateResourcePath(saved.gwPath);
      if (!validated) {
        throw new Error("invalid_gateway_path");
      }
      referencePaths.push(validated);
    } catch (err) {
      sendOpenAIError(
        res,
        entry,
        502,
        "video_upload_failed",
        `Saving a reference video to gateway storage failed: ${resourceFailureMessage(err)}`,
        "api_error",
      );
      return;
    }
  }

  const parentMsg = readOptionalParentCorrelation(req);
  if (!parentMsg.ok) {
    sendOpenAIError(res, entry, 400, parentMsg.code, parentMsg.message);
    return;
  }

  // Matches validateParams("video", ...) — video reference accepts at most 2
  // paths, enforced above by multer's maxCount.
  const params = {
    prompt,
    thread_id: null,
    aspect_ratio: SIZE_TO_ASPECT_RATIO[size] ?? "9:16",
    duration_seconds: seconds,
    reference_file_paths: referencePaths,
    ...parentMsg.params,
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

  res.status(202).json({
    id: job.id,
    object: "video.generation",
    status: "queued",
    created_at: job.created_at,
  });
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
      "beyond that; video (generations AND edits) is async (202 + status polling). " +
      "Projects and conversations have full CRUD; POST /v1/conversations/{id}/messages " +
      "delivers a chat INTO a conversation (sync-hold for a single addressee, a 202 " +
      "batch for multi-muse group fan-outs; GET reads the history for polling).",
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
              "The last user message's text becomes the muse prompt (max 6000 chars).",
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
          prompt: { type: "string", maxLength: 6000 },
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
                url: { type: "string", description: "Signed Gateway file URL (url format)." },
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
              "Stored in Gateway storage and passed as a reference.",
          },
          mask: {
            type: "string",
            format: "binary",
            description:
              "NOT supported — always rejected with 400 mask_not_supported " +
              "(muse image jobs have no mask concept).",
          },
          prompt: { type: "string", maxLength: 6000 },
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
          prompt: { type: "string", maxLength: 6000 },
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
                    items: { type: "string", description: "Signed Gateway file URL." },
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
      ProjectCreateRequest: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", maxLength: 64 },
          description: { type: "string", maxLength: 2000, default: "" },
        },
      },
      ProjectUpdateRequest: {
        type: "object",
        properties: {
          name: { type: "string", maxLength: 64 },
          description: { type: "string", maxLength: 2000 },
        },
      },
      ConversationCreateRequest: {
        type: "object",
        required: ["project_id", "title", "models"],
        properties: {
          project_id: { type: "string", format: "uuid" },
          title: { type: "string", maxLength: 80 },
          models: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: { type: "string" },
            description:
              "Muse model ids from GET /v1/models. 1 model → muse_single; " +
              "2+ → muse_group (the relay group + members are created for you).",
          },
          system_prompt: { type: "string", description: "Optional shared conversation prompt." },
        },
      },
      ConversationUpdateRequest: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 80 },
          system_prompt: { type: ["string", "null"], description: "null clears the prompt." },
        },
      },
      ConversationMessageRequest: {
        type: "object",
        required: ["content"],
        properties: {
          content: { type: "string", minLength: 1, maxLength: 6000 },
          owner_name: {
            type: "string",
            maxLength: 64,
            default: "Owner",
            description: "Sender display name in group timelines.",
          },
        },
      },
      ConversationMessage: {
        type: "object",
        required: ["id", "object", "conversation_id", "role", "content"],
        properties: {
          id: { type: "string" },
          object: { type: "string", const: "message" },
          conversation_id: { type: "string", format: "uuid" },
          role: { type: "string", enum: ["owner", "assistant"] },
          sender: { type: "string" },
          content: { type: "string" },
          status: { type: "string" },
          created_at: { type: "string", format: "date-time" },
          batch_id: { type: "string", format: "uuid", description: "Group history only — one fan-out event." },
          reply: {
            type: "object",
            description: "muse_single history only — the muse's reply to this utterance.",
            properties: {
              role: { type: "string", const: "assistant" },
              sender: { type: "string" },
              content: { type: "string" },
              status: { type: "string" },
              created_at: { type: "string", format: "date-time" },
              error: { type: ["string", "null"] },
            },
          },
        },
      },
      ConversationMessageList: {
        type: "object",
        required: ["object", "data"],
        properties: {
          object: { type: "string", const: "list" },
          data: { type: "array", items: { $ref: "#/components/schemas/ConversationMessage" } },
        },
      },
      ConversationMessageBatch: {
        type: "object",
        required: ["id", "object", "status", "conversation_id", "delivered_to", "message_ids", "created_at"],
        properties: {
          id: { type: "string", format: "uuid", description: "batch_id — one fan-out event." },
          object: { type: "string", const: "conversation.message_batch" },
          status: { type: "string", enum: ["queued", "recorded"] },
          conversation_id: { type: "string", format: "uuid" },
          delivered_to: { type: "array", items: { type: "string" } },
          message_ids: { type: "array", items: { type: "string", format: "uuid" } },
          created_at: { type: "string", format: "date-time" },
        },
      },
      VideoEditRequest: {
        type: "object",
        required: ["video", "prompt", "model"],
        properties: {
          video: {
            type: "string",
            format: "binary",
            description:
              "Reference video (mp4/mov/webm/m4v, max 50 MB each). Send the field twice for " +
              "up to 2 references — muse video-reference accepts at most 2. Files are stored " +
              "in Gateway storage and passed as references.",
          },
          prompt: { type: "string", maxLength: 6000 },
          model: { type: "string", description: "Muse with cap_video." },
          seconds: { type: "integer", minimum: 5, maximum: 10, default: 8 },
          size: { type: "string", enum: ["720x1280", "1280x720"], default: "720x1280" },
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
          "files are delivered from Gateway storage.",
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
          "stored in Gateway storage and passed to the image job as a reference. A `mask` field is always rejected " +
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
    "/v1/videos/edits": {
      post: {
        operationId: "createVideoEdit",
        summary: "Start an async video edit with reference videos",
        description:
          "Muse video-reference: up to 2 source videos (mp4/mov/webm/m4v, 50 MB each) are " +
          "stored in Gateway storage and passed to the video job as " +
          "references. Requires a muse with cap_video. Returns 202 immediately; poll " +
          "GET /v1/videos/generations/{id} until done/failed (same status endpoint).",
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: { $ref: "#/components/schemas/VideoEditRequest" },
              encoding: {
                video: { contentType: "video/mp4, video/quicktime, video/webm, video/x-m4v" },
              },
            },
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
      post: {
        operationId: "createProject",
        summary: "Create a project",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ProjectCreateRequest" } },
          },
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Project" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/projects/{id}": {
      patch: {
        operationId: "updateProject",
        summary: "Update a project's name/description",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ProjectUpdateRequest" } },
          },
        },
        responses: {
          "200": {
            description: "Updated",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Project" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
      delete: {
        operationId: "deleteProject",
        summary: "Delete a project",
        description:
          "The project's conversations cascade with it; relay_groups linked by those " +
          "conversations are deleted explicitly.",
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
            description: "Deleted",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["id", "object", "deleted"],
                  properties: {
                    id: { type: "string", format: "uuid" },
                    object: { type: "string", const: "project" },
                    deleted: { type: "boolean", const: true },
                  },
                },
              },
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
      post: {
        operationId: "createConversation",
        summary: "Create a conversation inside a project",
        description:
          "Resolves the muse model ids to participants. 1 model → muse_single; " +
          "2+ → muse_group with a relay group + members created for you.",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ConversationCreateRequest" } },
          },
        },
        responses: {
          "201": {
            description: "Created",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Conversation" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/conversations/{id}": {
      patch: {
        operationId: "updateConversation",
        summary: "Update a conversation's title/system prompt",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ConversationUpdateRequest" } },
          },
        },
        responses: {
          "200": {
            description: "Updated",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/Conversation" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
      delete: {
        operationId: "deleteConversation",
        summary: "Delete a conversation",
        description:
          "Deletes the linked relay group (if any) and every relay_messages row threaded " +
          "to the conversation or its group.",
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
            description: "Deleted",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["id", "object", "deleted"],
                  properties: {
                    id: { type: "string", format: "uuid" },
                    object: { type: "string", const: "conversation" },
                    deleted: { type: "boolean", const: true },
                  },
                },
              },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
    },
    "/v1/conversations/{id}/messages": {
      post: {
        operationId: "sendConversationMessage",
        summary: "Send a chat message into a conversation",
        description:
          "The utterance is delivered like a dashboard send — the job is threaded to the " +
          "conversation, so it and the reply render in the UI. muse_single (or a group " +
          "utterance mentioning exactly one muse): sync-hold up to 300s → the muse's reply " +
          "as a message (504 result_timeout beyond). A group utterance addressing several " +
          "muses (@Name / @all): 202 queued batch — poll the GET. No valid mention: 202 " +
          "recorded (timeline only, nobody wakes).",
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string", format: "uuid" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/ConversationMessageRequest" } },
          },
        },
        responses: {
          "200": {
            description: "Reply (single addressee)",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ConversationMessage" } },
            },
          },
          "202": {
            description: "Queued fan-out or record-only utterance",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ConversationMessageBatch" } },
            },
          },
          default: ERROR_RESPONSE,
        },
      },
      get: {
        operationId: "listConversationMessages",
        summary: "Read a conversation's message history",
        description:
          "muse_single items nest the muse reply under `reply`; group items are flat " +
          "timeline posts (batch_id groups one fan-out event). Poll this after a 202 batch.",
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
            description: "OK",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/ConversationMessageList" } },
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
            "A file exceeds the per-file upload limit of this endpoint (10 MB on /v1/images/edits, 50 MB on /v1/videos/edits).",
            "invalid_request_error",
            "file_too_large",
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
async function streamUpstreamAssetResponse(
  res: Response,
  upstream: globalThis.Response,
  fallbackMime: string,
  fallbackFilename?: string | null,
): Promise<void> {
  res.status(upstream.status === 206 ? 206 : 200);
  const contentType = upstream.headers.get("content-type") || fallbackMime || "application/octet-stream";
  res.setHeader("Content-Type", contentType);
  const contentLength = upstream.headers.get("content-length");
  if (contentLength) res.setHeader("Content-Length", contentLength);
  const contentRange = upstream.headers.get("content-range");
  if (contentRange) res.setHeader("Content-Range", contentRange);
  const acceptRanges = upstream.headers.get("accept-ranges") || "bytes";
  res.setHeader("Accept-Ranges", acceptRanges);
  if (fallbackFilename) {
    const safeName = fallbackFilename.replace(/[^a-zA-Z0-9._-]/g, "_");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
  }
  const buf = Buffer.from(await upstream.arrayBuffer());
  res.end(buf);
}

async function handleM4aCreateVideo(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos");
  const m4a = getMuse4aiConnection(key.owner_id);
  if (!m4a) {
    sendMuse4aiNotConfigured(res, entry);
    return;
  }
  if (!ensureRelayAcceptingSubmissions(res, entry)) return;
  const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {}) as Record<string, unknown>;
  entry.model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : "auto";
  try {
    const result = await createMuse4aiOpenAIVideo({
      connection: m4a,
      ownerId: key.owner_id,
      keyId: key.id,
      requestKey: req.get("Idempotency-Key"),
      body,
    });
    entry.prompt_tokens = result.promptTokens;
    res.status(202).json(result.video);
  } catch (error) {
    sendMuse4aiGatewayError(res, entry, error);
  }
}

async function handleM4aGetVideo(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos/:id");
  const m4a = getMuse4aiConnection(key.owner_id);
  if (!m4a) {
    sendMuse4aiNotConfigured(res, entry);
    return;
  }
  const rawId = req.params.id;
  const videoId = Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "";
  try {
    const video = await getMuse4aiOpenAIVideo({
      connection: m4a,
      ownerId: key.owner_id,
      keyId: key.id,
      videoId,
    });
    res.json(video);
  } catch (error) {
    sendMuse4aiGatewayError(res, entry, error);
  }
}

async function handleM4aGetVideoContent(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/videos/:id/content");
  const m4a = getMuse4aiConnection(key.owner_id);
  if (!m4a) {
    sendMuse4aiNotConfigured(res, entry);
    return;
  }
  const rawId = req.params.id;
  const videoId = Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "";
  try {
    const { asset, upstream } = await fetchOpenAiVideoContent({
      connection: m4a,
      ownerId: key.owner_id,
      keyId: key.id,
      videoId,
      range: req.get("range"),
    });
    await streamUpstreamAssetResponse(res, upstream, asset.mime || "video/mp4", asset.filename ?? `${videoId}.mp4`);
  } catch (error) {
    sendMuse4aiGatewayError(res, entry, error);
  }
}

async function handleM4aGetAssetContent(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/assets/:id/content");
  const rawId = req.params.id;
  const assetId = Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "";
  try {
    const { asset, upstream } = await fetchOpenAiAssetContent({
      assetId,
      ownerId: key.owner_id,
      keyId: key.id,
      range: req.get("range"),
    });
    await streamUpstreamAssetResponse(res, upstream, asset.mime, asset.filename);
  } catch (error) {
    sendMuse4aiGatewayError(res, entry, error);
  }
}

function buildGatewayRouter(): Router {
  const v1 = express.Router();
  v1.get("/openapi.json", (req, res) => {
    const legacy = legacyHelperEnabled && req.query.transport !== "m4a";
    res.json(legacy ? OPENAPI_DOCUMENT : MUSE4AI_OPENAPI_DOCUMENT);
  });

  v1.get("/assets/:id/content", async (req, res, next) => {
    const expRaw = typeof req.query.exp === "string" ? req.query.exp : undefined;
    const sigRaw = typeof req.query.sig === "string" ? req.query.sig : undefined;
    if (expRaw === undefined && sigRaw === undefined) {
      next();
      return;
    }
    const rawId = req.params.id;
    const assetId = Array.isArray(rawId) ? rawId[0] ?? "" : rawId ?? "";
    if (!expRaw || !sigRaw || !verifyOpenAiAssetSignature(assetId, expRaw, sigRaw)) {
      res.status(403).json(buildOpenAIError("Invalid or expired asset link.", "invalid_request_error", "invalid_signature"));
      return;
    }
    try {
      const { asset, upstream } = await fetchOpenAiAssetContent({ assetId, range: req.get("range") });
      await streamUpstreamAssetResponse(res, upstream, asset.mime, asset.filename);
    } catch (error) {
      const mapped = toMuse4aiGatewayError(error);
      res.status(mapped.status).json(buildOpenAIError(mapped.message, mapped.type, mapped.code));
    }
  });

  v1.use(requireApiKey);
  v1.use(rateLimitByKey);

  const jsonParser = express.json({ limit: "2mb" });
  v1.get("/models", handleModels);
  v1.post("/chat/completions", jsonParser, handleChatCompletions);
  v1.get("/assets/:id/content", handleM4aGetAssetContent);
  v1.use((req, res, next) => {
    const feature = req.path.toLowerCase().split("/")[1] ?? "";
    if (!req.apiKey || !["images", "videos", "conversations", "projects"].includes(feature)) {
      next();
      return;
    }
    const configured = getMuse4aiConnection(req.apiKey.owner_id) !== null;
    if (configured) {
      const p = req.path.toLowerCase();
      const allowedM4a =
        (req.method === "POST" && (p === "/images/generations" || p === "/videos")) ||
        (req.method === "GET" && /^\/videos\/[^/]+(\/content)?$/.test(p));
      if (allowedM4a) {
        next();
        return;
      }
      const entry = attachUsageLogger(res, req.apiKey, `/v1/${feature}`);
      sendOpenAIError(res, entry, 501, "m4a_operation_unavailable", "This operation is unavailable through Relay's Muse4AI connection.");
      return;
    }
    if (legacyHelperEnabled) {
      next();
      return;
    }
    const entry = attachUsageLogger(res, req.apiKey, `/v1/${feature}`);
    sendMuse4aiNotConfigured(res, entry);
  });
  v1.post("/images/generations", jsonParser, handleImagesGenerations);
  v1.post("/videos", jsonParser, handleM4aCreateVideo);
  v1.get("/videos/:id", handleM4aGetVideo);
  v1.get("/videos/:id/content", handleM4aGetVideoContent);
  v1.post(
    "/images/edits",
    imageEditUpload.fields([
      { name: "image", maxCount: 1 },
      { name: "mask", maxCount: 1 },
    ]),
    handleImagesEdits,
  );
  v1.post("/videos/generations", jsonParser, handleVideosGenerations);
  v1.post(
    "/videos/edits",
    videoEditUpload.fields([{ name: "video", maxCount: 2 }]),
    handleVideosEdits,
  );
  v1.get("/videos/generations/:id", handleVideoStatus);
  v1.get("/projects", handleProjects);
  v1.post("/projects", jsonParser, handleCreateProject);
  v1.patch("/projects/:id", jsonParser, handleUpdateProject);
  v1.delete("/projects/:id", handleDeleteProject);
  v1.get("/conversations", handleConversations);
  v1.post("/conversations", jsonParser, handleCreateConversation);
  v1.patch("/conversations/:id", jsonParser, handleUpdateConversation);
  v1.delete("/conversations/:id", handleDeleteConversation);
  v1.post("/conversations/:id/messages", jsonParser, handleConversationSend);
  v1.get("/conversations/:id/messages", handleConversationHistory);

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
