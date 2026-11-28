// Idempotency note: POST /v1/chat/completions (muse path),
// /v1/images/generations and /v1/videos/generations enqueue a NEW relay job on
// every call — a client retry therefore runs the generation again instead of
// resuming the first job. This intentionally matches OpenAI behavior, where
// retrying a generation endpoint is a fresh billable operation; /v1 does not
// offer an idempotency-key mechanism yet.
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
} from "express";
import { createHmac, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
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
} from "./dropbox.js";
import { env } from "./env.js";
import { normalizeChatCompletionsUrl } from "./openai.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RATE_LIMIT_PER_MINUTE = 120;
const UPSTREAM_TIMEOUT_MS = 180_000;
const MUSE_CHAT_TIMEOUT_MS = 110_000;
const MUSE_IMAGE_TIMEOUT_MS = 240_000;
const POLL_INTERVAL_MS = 1_000;
const PROMPT_MAX_CHARS = 4000;
const IMAGE_MAX_FILE_BYTES = 20 * 1024 * 1024;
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

interface AgentRow {
  id: string;
  name: string;
  base_url: string;
  model: string;
  api_key: string;
  created_at: string;
}

interface MuseRow {
  id: string;
  recipient: string;
  name: string;
  cap_chat: boolean | null;
  cap_image: boolean | null;
  cap_video: boolean | null;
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

/** Collapses uuid path segments to ":id" so usage rows group by route shape. */
function endpointLabel(baseUrl: string, path: string): string {
  const segments = path.split("/").map((seg) => (UUID_RE.test(seg) ? ":id" : seg));
  return `${baseUrl}${segments.join("/")}`;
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

function parseUsageFromPayload(rawText: string): {
  prompt_tokens: number | null;
  completion_tokens: number | null;
} {
  try {
    const parsed = JSON.parse(rawText) as {
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    return {
      prompt_tokens:
        typeof parsed?.usage?.prompt_tokens === "number"
          ? parsed.usage.prompt_tokens
          : null,
      completion_tokens:
        typeof parsed?.usage?.completion_tokens === "number"
          ? parsed.usage.completion_tokens
          : null,
    };
  } catch {
    return { prompt_tokens: null, completion_tokens: null };
  }
}

function describeUpstreamFailure(err: unknown): string {
  if (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  ) {
    return `Upstream timed out after ${UPSTREAM_TIMEOUT_MS / 1000}s.`;
  }
  return err instanceof Error
    ? `Upstream request failed: ${err.message}`
    : "Upstream request failed.";
}

// ---- model resolution --------------------------------------------------------

/** OpenAI agent model id = slug of the agent name (non-alnum → "-", trimmed). */
function slugifyAgentName(name: string, agentId: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || `agent-${agentId.slice(0, 8)}`;
}

/**
 * Model-id map for a set of agents: name slug → agent, with collision
 * suffixing. Two agents sharing a name would otherwise resolve to the same
 * model id (both in /v1/models and in chat routing) — later agents (by
 * created_at order) get a short id suffix so every id stays unique and
 * deterministic on both sides of the surface.
 */
function agentSlugMap<T extends { id: string; name: string }>(
  rows: T[],
): Map<string, T> {
  const map = new Map<string, T>();
  for (const row of rows) {
    let slug = slugifyAgentName(row.name, row.id);
    if (map.has(slug)) {
      slug = `${slug}-${row.id.slice(0, 4)}`;
    }
    map.set(slug, row);
  }
  return map;
}

async function listOwnerAgents(ownerId: string): Promise<AgentRow[] | null> {
  const result = await serviceRest<AgentRow[]>(
    "GET",
    `relay_agents_openai?select=id,name,base_url,model,api_key,created_at&owner_id=eq.${ownerId}&order=created_at.asc`,
  );
  return result.ok && Array.isArray(result.data) ? result.data : null;
}

/** /v1/models listing only — no upstream credentials in the SELECT (the
 * endpoint never needs base_url/model/api_key; data minimization). */
async function listOwnerAgentSummaries(
  ownerId: string,
): Promise<{ id: string; name: string; created_at: string }[] | null> {
  const result = await serviceRest<
    { id: string; name: string; created_at: string }[]
  >(
    "GET",
    `relay_agents_openai?select=id,name,created_at&owner_id=eq.${ownerId}&order=created_at.asc`,
  );
  return result.ok && Array.isArray(result.data) ? result.data : null;
}

async function listOwnerMuses(ownerId: string): Promise<MuseRow[] | null> {
  const result = await serviceRest<MuseRow[]>(
    "GET",
    `relay_muses?select=id,recipient,name,cap_chat,cap_image,cap_video,created_at&owner_id=eq.${ownerId}&order=created_at.asc`,
  );
  return result.ok && Array.isArray(result.data) ? result.data : null;
}

async function resolveMuseModel(
  ownerId: string,
  recipient: string,
): Promise<MuseRow | null> {
  const result = await serviceRest<MuseRow[]>(
    "GET",
    `relay_muses?select=id,recipient,name,cap_chat,cap_image,cap_video,created_at&owner_id=eq.${ownerId}&recipient=eq.${encodeURIComponent(recipient.toLowerCase())}&limit=1`,
  );
  const row =
    result.ok && Array.isArray(result.data) ? result.data[0] : undefined;
  return row ?? null;
}

function modelCreatedUnix(createdAt: string): number {
  const parsed = Math.floor(Date.parse(createdAt) / 1000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// ---- GET /v1/models -----------------------------------------------------------

async function handleModels(req: Request, res: Response): Promise<void> {
  const key = req.apiKey as ApiKeyContext;
  const entry = attachUsageLogger(res, key, "/v1/models");
  const [agents, muses] = await Promise.all([
    listOwnerAgentSummaries(key.owner_id),
    listOwnerMuses(key.owner_id),
  ]);
  if (!agents || !muses) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Failed to list models.", "api_error");
    return;
  }
  res.json({
    object: "list",
    data: [
      ...agents.map((agent) => ({
        id: slugifyAgentName(agent.name, agent.id),
        object: "model",
        created: modelCreatedUnix(agent.created_at),
        owned_by: "openai",
      })),
      ...muses.map((muse) => ({
        id: `muse/${muse.recipient}`,
        object: "model",
        created: modelCreatedUnix(muse.created_at),
        owned_by: "muse",
      })),
    ],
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
  const muse = await resolveMuseModel(
    key.owner_id,
    modelName.slice("muse/".length),
  );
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

  if (modelName.startsWith("muse/")) {
    await handleMuseChat(res, key, entry, modelName, body.messages, stream);
    return;
  }

  // OpenAI-compatible agent: raw passthrough — the client body (minus the
  // resolved upstream model name) is forwarded untouched and no system prompt
  // is prepended. Same collision-suffixed slug map as /v1/models, so ids
  // listed there resolve identically here.
  const agents = await listOwnerAgents(key.owner_id);
  const agent = agents ? agentSlugMap(agents).get(modelName) : undefined;
  if (!agent) {
    sendOpenAIError(res, entry, 404, "model_not_found", `The model '${modelName}' does not exist.`);
    return;
  }
  const targetUrl = normalizeChatCompletionsUrl(agent.base_url);
  if (!targetUrl) {
    sendOpenAIError(res, entry, 502, "upstream_error", "Agent has an invalid base_url.", "api_error");
    return;
  }

  const payload = { ...(body as Record<string, unknown>), model: agent.model };
  let upstream: globalThis.Response;
  try {
    upstream = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${agent.api_key}`,
      },
      body: JSON.stringify(payload),
      // Covers connect + response; for SSE it also caps total stream time.
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    sendOpenAIError(res, entry, 502, "upstream_error", describeUpstreamFailure(err), "api_error");
    return;
  }

  if (stream) {
    if (!upstream.ok || !upstream.body) {
      const snippet = (await upstream.text().catch(() => "")).trim().slice(0, 180);
      sendOpenAIError(
        res,
        entry,
        502,
        "upstream_error",
        `HTTP ${upstream.status}: ${snippet}`.trim(),
        "api_error",
      );
      return;
    }
    // SSE passthrough: relay upstream chunks verbatim (including the final
    // `data: [DONE]`) without parsing or rewriting them. A client disconnect
    // cancels the upstream body so generation stops for a dead reader
    // instead of streaming into the void until the timeout ceiling.
    res.status(upstream.status);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    req.on("close", () => {
      void upstream.body?.cancel().catch(() => {});
    });
    Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream<Uint8Array>)
      .on("error", () => res.end())
      .pipe(res);
    return;
  }

  const rawText = await upstream.text();
  if (!upstream.ok) {
    sendOpenAIError(
      res,
      entry,
      502,
      "upstream_error",
      `HTTP ${upstream.status}: ${rawText.trim().slice(0, 180)}`.trim(),
      "api_error",
    );
    return;
  }
  // Usage is extracted best-effort for metering; the client gets the upstream
  // body untouched.
  const usage = parseUsageFromPayload(rawText);
  entry.prompt_tokens = usage.prompt_tokens;
  entry.completion_tokens = usage.completion_tokens;
  res.status(upstream.status).type("application/json").send(rawText);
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
  if (!modelName.startsWith("muse/")) {
    sendOpenAIError(
      res,
      entry,
      404,
      "model_not_found",
      `The model '${modelName}' does not support image generation.`,
    );
    return;
  }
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
  const muse = await resolveMuseModel(
    key.owner_id,
    modelName.slice("muse/".length),
  );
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
  const data: Array<{ url?: string; b64_json?: string }> = [];

  for (const path of output.paths) {
    try {
      if (responseFormat === "url") {
        const link = await fetchDropboxTempLink(path);
        data.push({ url: link.link });
      } else {
        const downloaded = await downloadDropboxBuffer(path, IMAGE_MAX_FILE_BYTES);
        data.push({ b64_json: downloaded.buffer.toString("base64") });
      }
    } catch (err) {
      // One unreadable file is dropped with a note instead of failing the rest.
      notes.push(`${path}: ${dropboxFailureMessage(err)}`);
    }
  }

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
  if (!modelName.startsWith("muse/")) {
    sendOpenAIError(
      res,
      entry,
      404,
      "model_not_found",
      `The model '${modelName}' does not support video generation.`,
    );
    return;
  }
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
  const muse = await resolveMuseModel(
    key.owner_id,
    modelName.slice("muse/".length),
  );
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

/** Mounts the OpenAI-compatible /v1 gateway (API key auth + rate limits). */
export function mountGateway(app: Express): void {
  const v1 = express.Router();
  v1.use(requireApiKey);
  v1.use(rateLimitByKey);

  const jsonParser = express.json({ limit: "2mb" });
  v1.get("/models", handleModels);
  v1.post("/chat/completions", jsonParser, handleChatCompletions);
  v1.post("/images/generations", jsonParser, handleImagesGenerations);
  v1.post("/videos/generations", jsonParser, handleVideosGenerations);
  v1.get("/videos/generations/:id", handleVideoStatus);

  v1.use(handleV1NotFound);
  // Router-scoped error handler: JSON parse failures and oversized payloads get
  // the same OpenAI error shape as every other /v1 response.
  v1.use(handleV1Error);
  app.use("/v1", v1);
}
