import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "../db.js";
import { env } from "../env.js";
import {
  createMuse4aiJob,
  downloadMuse4aiAsset,
  getMuse4aiJob,
  listMuse4aiAccounts,
  Muse4aiApiError,
  muse4aiJobMatchesAccount,
  type Muse4aiAccount,
  type Muse4aiJob,
  type Muse4aiOutput,
} from "./client.js";
import {
  checkOpenAiIdempotency,
  Muse4aiGatewayError,
  saveOpenAiIdempotency,
} from "./openaiCompat.js";
import { reserveM4aProduction } from "./production.js";
import { getMuse4aiConnection, type Muse4aiConnection } from "./settingsStore.js";

const IMAGE_POLL_INTERVAL_MS = 2_000;
const IMAGE_RESULT_TIMEOUT_MS = 300_000;
const ASSET_URL_TTL_SECONDS = 3_600;
const MAX_MEDIA_RETRIES = 2;
const PROMPT_MAX_CHARS = 4_000;

const IMAGE_SIZES: Record<string, string> = {
  "1024x1024": "1:1",
  "1024x1792": "9:16",
  "1792x1024": "16:9",
  "1024x1536": "2:3",
};

const VIDEO_SIZES: Record<string, string> = {
  "720x1280": "9:16",
  "1280x720": "16:9",
  "1024x1792": "9:16",
  "1792x1024": "16:9",
};

const IMAGE_ALLOWED_FIELDS = new Set(["prompt", "model", "n", "size", "response_format"]);
const VIDEO_ALLOWED_FIELDS = new Set(["prompt", "model", "seconds", "size"]);

function getSigningSecret(): string {
  const secret = process.env.RELAY_SIGNING_SECRET?.trim() || env.relaySigningSecret;
  if (!secret) {
    throw new Muse4aiGatewayError(503, "relay_not_configured", "Muse relay is not configured on this server (missing RELAY_SIGNING_SECRET).", "api_error");
  }
  return secret;
}

export function signOpenAiAssetUrl(assetId: string, baseUrl: string, ttlSeconds = ASSET_URL_TTL_SECONDS): string {
  const secret = getSigningSecret();
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = createHmac("sha256", secret).update(`oai-asset:${assetId}:${exp}`).digest("hex");
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return `${cleanBase}/v1/assets/${encodeURIComponent(assetId)}/content?exp=${exp}&sig=${sig}`;
}

export function verifyOpenAiAssetSignature(assetId: string, expRaw: string, sigRaw: string): boolean {
  if (!/^\d+$/.test(expRaw) || !/^[0-9a-f]{64}$/i.test(sigRaw)) return false;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const secret = process.env.RELAY_SIGNING_SECRET?.trim() || env.relaySigningSecret;
  if (!secret) return false;
  const expected = createHmac("sha256", secret).update(`oai-asset:${assetId}:${exp}`).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sigRaw, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function rejectUnsupportedFields(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  const unsupported = Object.keys(body).filter((k) => !allowed.has(k));
  if (unsupported.length > 0) {
    throw new Muse4aiGatewayError(
      400,
      "unsupported_parameter",
      `Unsupported parameter(s): ${unsupported.join(", ")}.`,
    );
  }
}

function validateIdempotencyKey(requestKey?: string): void {
  if (requestKey !== undefined && !/^[!-~]{1,100}$/.test(requestKey)) {
    throw new Muse4aiGatewayError(400, "invalid_idempotency_key", "Idempotency-Key must contain 1–100 visible ASCII characters.");
  }
}

async function resolvePreferredModel(
  connection: Muse4aiConnection,
  rawModel: unknown,
): Promise<{ requestedModel: string; preferredAccountId?: string }> {
  if (rawModel === undefined || rawModel === null) {
    return { requestedModel: "auto" };
  }
  if (typeof rawModel !== "string" || !rawModel.trim()) {
    throw new Muse4aiGatewayError(400, "invalid_model", "'model' must be a non-empty string.");
  }
  const model = rawModel.trim();
  if (model.toLowerCase() === "auto") {
    return { requestedModel: "auto" };
  }
  const accounts = await listMuse4aiAccounts(connection);
  const found = accounts.find((a) => a.id === model);
  if (!found) {
    throw new Muse4aiGatewayError(404, "model_not_found", "Select a model returned by GET /v1/models or 'auto'.");
  }
  return { requestedModel: model, preferredAccountId: found.id };
}

function buildMediaPrompt(prompt: string, aspectRatio: string, seconds?: number): string {
  const parts = [prompt];
  if (aspectRatio !== "1:1") {
    parts.push(`Aspect ratio: ${aspectRatio}`);
  }
  if (seconds !== undefined) {
    parts.push(`Duration: ${seconds} seconds`);
  }
  const combined = parts.join("\n");
  return combined.length > PROMPT_MAX_CHARS ? combined.slice(0, PROMPT_MAX_CHARS) : combined;
}

function isRetryableM4aError(error: unknown): boolean {
  if (error instanceof Muse4aiGatewayError) {
    if (error.code === "m4a_invalid_output_mime" || error.code === "m4a_job_mismatch") return false;
    return error.status === 429 || error.status >= 500 || error.code === "m4a_job_failed" || error.code === "m4a_account_mismatch";
  }
  if (error instanceof Muse4aiApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return false;
}

function insertOpenAiAsset(input: {
  ownerId: string;
  keyId: string;
  connectionId: string;
  mediaJobId?: string;
  output: Muse4aiOutput;
  kind: "image" | "video";
}): string {
  const id = `asset_${randomUUID().replace(/-/g, "")}`;
  db.prepare(
    `INSERT INTO relay_openai_assets
       (id, owner_id, key_id, connection_id, media_job_id, m4a_asset_id, kind, mime, filename, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.ownerId,
    input.keyId,
    input.connectionId,
    input.mediaJobId ?? null,
    input.output.asset_id,
    input.kind,
    input.output.mime,
    input.output.filename,
    input.output.bytes,
    new Date().toISOString(),
  );
  return id;
}

async function pollM4aMediaJob(
  jobId: string,
  expectedKind: "image" | "video",
  accountAlias: string,
  connection: Muse4aiConnection,
  signal: AbortSignal,
): Promise<Muse4aiJob> {
  const started = Date.now();
  let job = await getMuse4aiJob(jobId, connection);
  for (;;) {
    signal.throwIfAborted();
    if (job.kind !== expectedKind) {
      throw new Muse4aiGatewayError(502, "m4a_job_mismatch", "Muse4AI returned an unexpected job kind.", "api_error");
    }
    if (!muse4aiJobMatchesAccount(job, accountAlias)) {
      throw new Muse4aiGatewayError(502, "m4a_account_mismatch", "Muse4AI did not keep the selected account.", "api_error");
    }
    if (job.status === "succeeded") return job;
    if (job.status === "needs_review") {
      throw new Muse4aiGatewayError(409, "m4a_review_required", "This job requires review in Muse4AI.");
    }
    if (job.status === "failed" || job.status === "cancelled") {
      throw new Muse4aiGatewayError(502, "m4a_job_failed", job.error?.message || "The Muse4AI job did not complete.", "api_error");
    }
    const remaining = IMAGE_RESULT_TIMEOUT_MS - (Date.now() - started);
    if (remaining <= 0) {
      throw new Muse4aiGatewayError(504, "result_timeout", "Muse4AI has not finished. Retry using the same Idempotency-Key.", "api_error");
    }
    await delay(Math.min(remaining, IMAGE_POLL_INTERVAL_MS), undefined, { signal });
    job = await getMuse4aiJob(jobId, connection);
  }
}

export async function generateMuse4aiOpenAIImages(input: {
  connection: Muse4aiConnection;
  ownerId: string;
  keyId: string;
  requestKey?: string;
  body: Record<string, unknown>;
  baseUrl?: string;
  signal: AbortSignal;
}): Promise<{ created: number; data: Array<{ url?: string; b64_json?: string }>; promptTokens: number }> {
  const { connection, ownerId, keyId, requestKey, body, baseUrl, signal } = input;
  validateIdempotencyKey(requestKey);
  rejectUnsupportedFields(body, IMAGE_ALLOWED_FIELDS);

  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    throw new Muse4aiGatewayError(400, "invalid_prompt", "Missing required parameter: 'prompt'.");
  }
  if (rawPrompt.length > PROMPT_MAX_CHARS) {
    throw new Muse4aiGatewayError(400, "prompt_too_long", `'prompt' must be at most ${PROMPT_MAX_CHARS} characters.`);
  }

  let count = 1;
  if (body.n !== undefined && body.n !== null) {
    if (typeof body.n !== "number" || !Number.isInteger(body.n) || body.n < 1 || body.n > 4) {
      throw new Muse4aiGatewayError(400, "invalid_n", "'n' must be an integer between 1 and 4.");
    }
    count = body.n;
  }

  const size = body.size === undefined || body.size === null ? "1024x1024" : body.size;
  if (typeof size !== "string" || !(size in IMAGE_SIZES)) {
    throw new Muse4aiGatewayError(
      400,
      "invalid_size",
      `'size' must be one of: ${Object.keys(IMAGE_SIZES).join(", ")}.`,
    );
  }

  const responseFormat = body.response_format === undefined || body.response_format === null ? "url" : body.response_format;
  if (responseFormat !== "url" && responseFormat !== "b64_json") {
    throw new Muse4aiGatewayError(400, "invalid_response_format", "'response_format' must be 'url' or 'b64_json'.");
  }
  if (responseFormat === "url" && !baseUrl) {
    throw new Muse4aiGatewayError(500, "missing_base_url", "Cannot build signed asset URLs without a request host or PUBLIC_BASE_URL.", "api_error");
  }

  const { requestedModel, preferredAccountId } = await resolvePreferredModel(connection, body.model);
  const requestFingerprint = createHash("sha256")
    .update(JSON.stringify({ prompt: rawPrompt, model: requestedModel, n: count, size, response_format: responseFormat }))
    .digest("hex");

  if (requestKey !== undefined) {
    const cached = checkOpenAiIdempotency(keyId, "/v1/images/generations", requestKey, requestFingerprint);
    if (cached.hit) {
      const stored = cached.body as { created: number; assetIds?: string[]; b64s?: string[] };
      if (responseFormat === "url" && Array.isArray(stored.assetIds)) {
        return {
          created: stored.created,
          data: stored.assetIds.map((id) => ({ url: signOpenAiAssetUrl(id, baseUrl!) })),
          promptTokens: Math.ceil(rawPrompt.length / 4),
        };
      }
      if (responseFormat === "b64_json" && Array.isArray(stored.b64s)) {
        return {
          created: stored.created,
          data: stored.b64s.map((b64_json) => ({ b64_json })),
          promptTokens: Math.ceil(rawPrompt.length / 4),
        };
      }
    }
  }

  const m4aPrompt = buildMediaPrompt(rawPrompt, IMAGE_SIZES[size]!);
  const initialReservation = await reserveM4aProduction(
    ownerId,
    null,
    "image",
    count,
    false,
    undefined,
    undefined,
    preferredAccountId ? { preferred: preferredAccountId } : undefined,
  );

  const usedInJob = new Set(initialReservation.selected.map((a) => a.id.toLowerCase()));
  const runCandidate = async (initialAccount: Muse4aiAccount, index: number): Promise<Muse4aiOutput> => {
    let currentAccount = initialAccount;
    let releaseCurrent = () => initialReservation.inFlight.releaseRecipient(initialAccount.id);
    const excluded = new Set<string>();
    let lastError: unknown;

    try {
      for (let attempt = 0; attempt <= MAX_MEDIA_RETRIES; attempt++) {
        try {
          signal.throwIfAborted();
          const idem = createHash("sha256")
            .update(JSON.stringify([keyId, requestKey ?? randomUUID(), index, attempt]))
            .digest("hex");
          const createdJob = await createMuse4aiJob(
            {
              kind: "image",
              prompt: m4aPrompt,
              account: currentAccount.alias,
              idempotencyKey: `relay-oai-img-${idem}`,
            },
            connection,
          );
          const done = await pollM4aMediaJob(createdJob.id, "image", currentAccount.alias, connection, signal);
          const output = done.outputs.find(
            (o) => o.available && typeof o.mime === "string" && o.mime.toLowerCase().startsWith("image/"),
          );
          if (!output) {
            throw new Muse4aiGatewayError(502, "m4a_invalid_output_mime", "Muse4AI did not return a valid image output.", "api_error");
          }
          return output;
        } catch (err) {
          lastError = err;
          releaseCurrent();
          releaseCurrent = () => {};
          if (attempt >= MAX_MEDIA_RETRIES || !isRetryableM4aError(err)) {
            throw err;
          }
          excluded.add(currentAccount.id.toLowerCase());
          const retryRes = await reserveM4aProduction(
            ownerId,
            null,
            "image",
            1,
            false,
            undefined,
            undefined,
            {
              excluded,
              preferred: preferredAccountId,
              usedInJob,
            },
          );
          currentAccount = retryRes.selected[0]!;
          usedInJob.add(currentAccount.id.toLowerCase());
          releaseCurrent = () => retryRes.inFlight.releaseAll();
        }
      }
      throw lastError;
    } finally {
      releaseCurrent();
      releaseCurrent = () => {};
    }
  };

  let outputs: Muse4aiOutput[];
  try {
    outputs = await Promise.all(initialReservation.selected.map((acc, idx) => runCandidate(acc, idx)));
  } finally {
    initialReservation.inFlight.releaseAll();
  }

  const created = Math.floor(Date.now() / 1000);
  const assetIds: string[] = [];
  const b64s: string[] = [];
  const data: Array<{ url?: string; b64_json?: string }> = [];

  for (const output of outputs) {
    const assetId = insertOpenAiAsset({
      ownerId,
      keyId,
      connectionId: connection.id,
      output,
      kind: "image",
    });
    assetIds.push(assetId);
    if (responseFormat === "url") {
      data.push({ url: signOpenAiAssetUrl(assetId, baseUrl!) });
    } else {
      const resp = await downloadMuse4aiAsset(output.asset_id, connection);
      const buf = Buffer.from(await resp.arrayBuffer());
      const b64 = buf.toString("base64");
      b64s.push(b64);
      data.push({ b64_json: b64 });
    }
  }

  if (requestKey !== undefined) {
    saveOpenAiIdempotency(
      keyId,
      "/v1/images/generations",
      requestKey,
      requestFingerprint,
      200,
      responseFormat === "url" ? { created, assetIds } : { created, b64s },
    );
  }

  return { created, data, promptTokens: Math.ceil(rawPrompt.length / 4) };
}

interface StoredMediaJobRow {
  id: string;
  owner_id: string;
  key_id: string;
  connection_id: string;
  kind: "video";
  status: "queued" | "in_progress" | "completed" | "failed";
  model: string | null;
  prompt: string;
  seconds: number;
  size: string;
  account_id: string | null;
  account_alias: string | null;
  m4a_job_id: string | null;
  excluded_accounts_json: string;
  attempt: number;
  error_code: string | null;
  error_message: string | null;
  created_at: number;
  completed_at: number | null;
  updated_at: string;
}

function formatOpenAiVideo(row: StoredMediaJobRow) {
  return {
    id: row.id,
    object: "video" as const,
    created_at: row.created_at,
    completed_at: row.completed_at,
    status: row.status,
    model: row.model ?? "auto",
    seconds: String(row.seconds),
    size: row.size,
    progress: row.status === "completed" ? 100 : row.status === "in_progress" ? 50 : 0,
    error: row.status === "failed"
      ? { code: row.error_code ?? "video_generation_failed", message: row.error_message ?? "Video generation failed." }
      : null,
  };
}

export async function createMuse4aiOpenAIVideo(input: {
  connection: Muse4aiConnection;
  ownerId: string;
  keyId: string;
  requestKey?: string;
  body: Record<string, unknown>;
}) {
  const { connection, ownerId, keyId, requestKey, body } = input;
  validateIdempotencyKey(requestKey);
  rejectUnsupportedFields(body, VIDEO_ALLOWED_FIELDS);

  const rawPrompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!rawPrompt) {
    throw new Muse4aiGatewayError(400, "invalid_prompt", "Missing required parameter: 'prompt'.");
  }
  if (rawPrompt.length > PROMPT_MAX_CHARS) {
    throw new Muse4aiGatewayError(400, "prompt_too_long", `'prompt' must be at most ${PROMPT_MAX_CHARS} characters.`);
  }

  let seconds = 8;
  if (body.seconds !== undefined && body.seconds !== null) {
    const parsed = typeof body.seconds === "number"
      ? body.seconds
      : typeof body.seconds === "string" && /^\d+$/.test(body.seconds.trim())
        ? Number(body.seconds.trim())
        : NaN;
    if (!Number.isInteger(parsed) || parsed < 5 || parsed > 30) {
      throw new Muse4aiGatewayError(400, "invalid_seconds", "'seconds' must be an integer (or numeric string) between 5 and 30.");
    }
    seconds = parsed;
  }

  const size = body.size === undefined || body.size === null ? "720x1280" : body.size;
  if (typeof size !== "string" || !(size in VIDEO_SIZES)) {
    throw new Muse4aiGatewayError(
      400,
      "invalid_size",
      `'size' must be one of: ${Object.keys(VIDEO_SIZES).join(", ")}.`,
    );
  }

  const { requestedModel, preferredAccountId } = await resolvePreferredModel(connection, body.model);
  const requestFingerprint = createHash("sha256")
    .update(JSON.stringify({ prompt: rawPrompt, model: requestedModel, seconds, size }))
    .digest("hex");

  if (requestKey !== undefined) {
    const cached = checkOpenAiIdempotency(keyId, "/v1/videos", requestKey, requestFingerprint);
    if (cached.hit) {
      return { video: cached.body, promptTokens: Math.ceil(rawPrompt.length / 4) };
    }
  }

  const reservation = await reserveM4aProduction(
    ownerId,
    null,
    "video",
    1,
    false,
    undefined,
    undefined,
    preferredAccountId ? { preferred: preferredAccountId } : undefined,
  );
  const account = reservation.selected[0]!;
  const videoId = `vid_${randomUUID().replace(/-/g, "")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();
  const m4aPrompt = buildMediaPrompt(rawPrompt, VIDEO_SIZES[size]!, seconds);

  try {
    const idem = createHash("sha256")
      .update(JSON.stringify([keyId, requestKey ?? videoId, 0]))
      .digest("hex");
    const m4aJob = await createMuse4aiJob(
      {
        kind: "video",
        prompt: m4aPrompt,
        account: account.alias,
        idempotencyKey: `relay-oai-vid-${idem}`,
      },
      connection,
    );
    if (m4aJob.kind !== "video" || !muse4aiJobMatchesAccount(m4aJob, account.alias)) {
      throw new Muse4aiGatewayError(502, "m4a_account_mismatch", "Muse4AI did not keep the selected account.", "api_error");
    }
    const status = m4aJob.status === "running" ? "in_progress" : "queued";
    db.prepare(
      `INSERT INTO relay_openai_media_jobs
         (id, owner_id, key_id, connection_id, kind, status, model, prompt, seconds, size, account_id, account_alias, m4a_job_id, excluded_accounts_json, attempt, error_code, error_message, created_at, completed_at, updated_at)
       VALUES (?, ?, ?, ?, 'video', ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, NULL, NULL, ?, NULL, ?)`,
    ).run(
      videoId,
      ownerId,
      keyId,
      connection.id,
      status,
      requestedModel,
      rawPrompt,
      seconds,
      size,
      account.id,
      account.alias,
      m4aJob.id,
      createdAt,
      nowIso,
    );
    const row = db.prepare("SELECT * FROM relay_openai_media_jobs WHERE id = ?").get(videoId) as StoredMediaJobRow;
    const video = formatOpenAiVideo(row);
    if (requestKey !== undefined) {
      saveOpenAiIdempotency(keyId, "/v1/videos", requestKey, requestFingerprint, 202, video);
    }
    return { video, promptTokens: Math.ceil(rawPrompt.length / 4) };
  } finally {
    reservation.inFlight.releaseAll();
  }
}

const inFlightVideoPolls = new Map<string, Promise<ReturnType<typeof formatOpenAiVideo>>>();

function readVideoRow(videoId: string, ownerId: string, keyId: string, connectionId: string): StoredMediaJobRow | undefined {
  return db
    .prepare(
      "SELECT * FROM relay_openai_media_jobs WHERE id = ? AND owner_id = ? AND key_id = ? AND connection_id = ? LIMIT 1",
    )
    .get(videoId, ownerId, keyId, connectionId) as StoredMediaJobRow | undefined;
}

export async function getMuse4aiOpenAIVideo(input: {
  connection: Muse4aiConnection;
  ownerId: string;
  keyId: string;
  videoId: string;
}) {
  const { connection, ownerId, keyId, videoId } = input;
  const row = readVideoRow(videoId, ownerId, keyId, connection.id);
  if (!row) {
    throw new Muse4aiGatewayError(404, "video_not_found", "Unknown video job id.");
  }

  if (row.status === "completed" || row.status === "failed" || !row.m4a_job_id) {
    return formatOpenAiVideo(row);
  }

  const existingPoll = inFlightVideoPolls.get(row.id);
  if (existingPoll) {
    return existingPoll;
  }

  const pollPromise = pollVideoOnce({ connection, ownerId, keyId, videoId });
  inFlightVideoPolls.set(row.id, pollPromise);
  try {
    return await pollPromise;
  } finally {
    inFlightVideoPolls.delete(row.id);
  }
}

async function pollVideoOnce(input: {
  connection: Muse4aiConnection;
  ownerId: string;
  keyId: string;
  videoId: string;
}) {
  const { connection, ownerId, keyId, videoId } = input;
  const row = readVideoRow(videoId, ownerId, keyId, connection.id);
  if (!row) {
    throw new Muse4aiGatewayError(404, "video_not_found", "Unknown video job id.");
  }
  if (row.status === "completed" || row.status === "failed" || !row.m4a_job_id) {
    return formatOpenAiVideo(row);
  }

  // Transient upstream errors (network/5xx/429) must NOT trigger a replacement job;
  // let the caller retry polling the original job.
  const m4aJob = await getMuse4aiJob(row.m4a_job_id, connection);
  const nowIso = new Date().toISOString();

  if (m4aJob.kind !== "video" || (row.account_alias && !muse4aiJobMatchesAccount(m4aJob, row.account_alias))) {
    db.prepare(
      `UPDATE relay_openai_media_jobs
       SET status = 'failed', error_code = 'm4a_job_mismatch', error_message = 'Muse4AI returned a mismatched job.', updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(nowIso, row.id, row.m4a_job_id, row.attempt);
    return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
  }

  if (m4aJob.status === "queued") {
    db.prepare(
      `UPDATE relay_openai_media_jobs SET status = 'queued', updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(nowIso, row.id, row.m4a_job_id, row.attempt);
    return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
  }

  if (m4aJob.status === "running") {
    db.prepare(
      `UPDATE relay_openai_media_jobs SET status = 'in_progress', updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(nowIso, row.id, row.m4a_job_id, row.attempt);
    return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
  }

  if (m4aJob.status === "succeeded") {
    const output = m4aJob.outputs.find(
      (o) => o.available && typeof o.mime === "string" && o.mime.toLowerCase().startsWith("video/"),
    );
    if (!output) {
      db.prepare(
        `UPDATE relay_openai_media_jobs
         SET status = 'failed', error_code = 'm4a_invalid_output_mime', error_message = 'Muse4AI did not return a valid video output.', updated_at = ?
         WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
      ).run(nowIso, row.id, row.m4a_job_id, row.attempt);
      return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
    }
    const completedAt = Math.floor(Date.now() / 1000);
    db.transaction(() => {
      const upd = db.prepare(
        `UPDATE relay_openai_media_jobs
         SET status = 'completed', completed_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
      ).run(completedAt, nowIso, row.id, row.m4a_job_id, row.attempt);
      if (Number(upd.changes) !== 1) return;
      const existingAsset = db
        .prepare("SELECT id FROM relay_openai_assets WHERE media_job_id = ? LIMIT 1")
        .get(row.id) as { id: string } | undefined;
      if (!existingAsset) {
        insertOpenAiAsset({
          ownerId,
          keyId,
          connectionId: connection.id,
          mediaJobId: row.id,
          output,
          kind: "video",
        });
      }
    })();
    return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
  }

  if (m4aJob.status === "needs_review") {
    db.prepare(
      `UPDATE relay_openai_media_jobs
       SET status = 'failed', error_code = 'm4a_review_required', error_message = 'This job requires review in Muse4AI.', updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(nowIso, row.id, row.m4a_job_id, row.attempt);
    return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
  }

  // failed or cancelled: attempt failover to another eligible account per dispatch policy
  if (row.attempt < MAX_MEDIA_RETRIES) {
    return await retryVideoOnAnotherAccount(
      row,
      connection,
      m4aJob.error?.code ?? "m4a_job_failed",
      m4aJob.error?.message ?? "The Muse4AI video job failed.",
    );
  }

  const errCode = m4aJob.error?.code ?? "m4a_job_failed";
  const errMsg = m4aJob.error?.message ?? "The Muse4AI video job failed.";
  db.prepare(
    `UPDATE relay_openai_media_jobs
     SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
     WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
  ).run(errCode, errMsg, nowIso, row.id, row.m4a_job_id, row.attempt);
  return formatOpenAiVideo(readVideoRow(videoId, ownerId, keyId, connection.id) ?? row);
}

async function retryVideoOnAnotherAccount(
  row: StoredMediaJobRow,
  connection: Muse4aiConnection,
  errCode: string,
  errMsg: string,
) {
  const excludedArr = JSON.parse(row.excluded_accounts_json) as string[];
  if (row.account_id && !excludedArr.includes(row.account_id.toLowerCase())) {
    excludedArr.push(row.account_id.toLowerCase());
  }
  const excluded = new Set(excludedArr);
  const preferredAccountId = row.model && row.model !== "auto" ? row.model : undefined;
  let reservation;
  try {
    reservation = await reserveM4aProduction(
      row.owner_id,
      null,
      "video",
      1,
      false,
      undefined,
      undefined,
      { excluded, preferred: preferredAccountId },
    );
  } catch {
    const nowIso = new Date().toISOString();
    db.prepare(
      `UPDATE relay_openai_media_jobs
       SET status = 'failed', error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(errCode, errMsg, nowIso, row.id, row.m4a_job_id, row.attempt);
    return formatOpenAiVideo(readVideoRow(row.id, row.owner_id, row.key_id, connection.id) ?? row);
  }

  const nextAccount = reservation.selected[0]!;
  const nextAttempt = row.attempt + 1;
  const m4aPrompt = buildMediaPrompt(row.prompt, VIDEO_SIZES[row.size] ?? "9:16", row.seconds);
  try {
    const idem = createHash("sha256")
      .update(JSON.stringify([row.key_id, row.id, nextAttempt]))
      .digest("hex");
    const m4aJob = await createMuse4aiJob(
      {
        kind: "video",
        prompt: m4aPrompt,
        account: nextAccount.alias,
        idempotencyKey: `relay-oai-vid-${idem}`,
      },
      connection,
    );
    if (m4aJob.kind !== "video" || !muse4aiJobMatchesAccount(m4aJob, nextAccount.alias)) {
      throw new Muse4aiGatewayError(502, "m4a_account_mismatch", "Muse4AI did not keep the selected account.", "api_error");
    }
    const nextStatus = m4aJob.status === "running" ? "in_progress" : "queued";
    const nowIso = new Date().toISOString();
    db.prepare(
      `UPDATE relay_openai_media_jobs
       SET status = ?, account_id = ?, account_alias = ?, m4a_job_id = ?, excluded_accounts_json = ?, attempt = ?, updated_at = ?
       WHERE id = ? AND status IN ('queued', 'in_progress') AND m4a_job_id = ? AND attempt = ?`,
    ).run(
      nextStatus,
      nextAccount.id,
      nextAccount.alias,
      m4aJob.id,
      JSON.stringify(excludedArr),
      nextAttempt,
      nowIso,
      row.id,
      row.m4a_job_id,
      row.attempt,
    );
    return formatOpenAiVideo(readVideoRow(row.id, row.owner_id, row.key_id, connection.id) ?? row);
  } finally {
    reservation.inFlight.releaseAll();
  }
}

export interface StoredOpenAiAssetRow {
  id: string;
  owner_id: string;
  key_id: string;
  connection_id: string;
  media_job_id: string | null;
  m4a_asset_id: string;
  kind: "image" | "video";
  mime: string;
  filename: string | null;
  bytes: number | null;
}

export async function fetchOpenAiVideoContent(input: {
  connection: Muse4aiConnection;
  ownerId: string;
  keyId: string;
  videoId: string;
  range?: string;
}): Promise<{ asset: StoredOpenAiAssetRow; upstream: globalThis.Response }> {
  const { connection, ownerId, keyId, videoId, range } = input;
  const row = db
    .prepare(
      "SELECT * FROM relay_openai_media_jobs WHERE id = ? AND owner_id = ? AND key_id = ? AND connection_id = ? LIMIT 1",
    )
    .get(videoId, ownerId, keyId, connection.id) as StoredMediaJobRow | undefined;
  if (!row) {
    throw new Muse4aiGatewayError(404, "video_not_found", "Unknown video job id.");
  }
  if (row.status !== "completed") {
    throw new Muse4aiGatewayError(409, "video_not_ready", "Video content is not ready until status is 'completed'.");
  }
  const asset = db
    .prepare(
      "SELECT * FROM relay_openai_assets WHERE media_job_id = ? AND owner_id = ? AND key_id = ? AND connection_id = ? LIMIT 1",
    )
    .get(row.id, ownerId, keyId, connection.id) as StoredOpenAiAssetRow | undefined;
  if (!asset) {
    throw new Muse4aiGatewayError(404, "asset_not_found", "Video asset is no longer available.");
  }
  const upstream = await downloadMuse4aiAsset(asset.m4a_asset_id, connection, range);
  return { asset, upstream };
}

export async function fetchOpenAiAssetContent(input: {
  assetId: string;
  ownerId?: string;
  keyId?: string;
  range?: string;
}): Promise<{ asset: StoredOpenAiAssetRow; upstream: globalThis.Response }> {
  const { assetId, ownerId, keyId, range } = input;
  const asset = ownerId && keyId
    ? (db
        .prepare("SELECT * FROM relay_openai_assets WHERE id = ? AND owner_id = ? AND key_id = ? LIMIT 1")
        .get(assetId, ownerId, keyId) as StoredOpenAiAssetRow | undefined)
    : (db
        .prepare("SELECT * FROM relay_openai_assets WHERE id = ? LIMIT 1")
        .get(assetId) as StoredOpenAiAssetRow | undefined);
  if (!asset) {
    throw new Muse4aiGatewayError(404, "asset_not_found", "Asset not found.");
  }
  const connection = getMuse4aiConnection(asset.owner_id);
  if (!connection || connection.id !== asset.connection_id) {
    throw new Muse4aiGatewayError(404, "asset_not_found", "Asset is no longer available on the current connection.");
  }
  const upstream = await downloadMuse4aiAsset(asset.m4a_asset_id, connection, range);
  return { asset, upstream };
}
