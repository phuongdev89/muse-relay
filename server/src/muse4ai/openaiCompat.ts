import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "../db.js";
import {
  createMuse4aiChat,
  getMuse4aiJob,
  listMuse4aiAccounts,
  Muse4aiApiError,
  muse4aiJobMatchesAccount,
} from "./client.js";
import type { getMuse4aiConnection } from "./settingsStore.js";

type Connection = NonNullable<ReturnType<typeof getMuse4aiConnection>>;
type GatewayErrorType = "invalid_request_error" | "api_error" | "rate_limit_error";
const POLL_INTERVAL_MS = 2_000;
const RESULT_TIMEOUT_MS = 300_000;

export class Muse4aiGatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly type: GatewayErrorType = "invalid_request_error",
  ) {
    super(message);
  }
}

export function toMuse4aiGatewayError(error: unknown): Muse4aiGatewayError {
  if (error instanceof Muse4aiGatewayError) return error;
  if (error instanceof Muse4aiApiError) {
    if (error.status === 429) {
      return new Muse4aiGatewayError(429, "upstream_rate_limit", "Muse4AI is busy. Try again in 60 seconds.", "rate_limit_error");
    }
    if (error.code === "idempotency_conflict") {
      return new Muse4aiGatewayError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different request.");
    }
    if (error.code === "conversation_busy") {
      return new Muse4aiGatewayError(409, "conversation_busy", "This conversation already has an active turn in progress.");
    }
    if (error.code === "capability_unavailable") {
      return new Muse4aiGatewayError(422, "capability_unavailable", "This capability is currently unavailable on Muse4AI.");
    }
    if (error.code === "no_m4a_production_slot") {
      if (error.busyOnly) {
        return new Muse4aiGatewayError(429, "no_production_slot", "All eligible Muse4AI accounts are currently busy. Try again shortly.", "rate_limit_error");
      }
      return new Muse4aiGatewayError(503, "no_production_slot", "No eligible Muse4AI account with available quota is ready.", "api_error");
    }
    if (error.code === "muse4ai_unconfigured") {
      return new Muse4aiGatewayError(503, "m4a_not_configured", "Connect Muse4AI in Relay settings.", "api_error");
    }
    if (error.code === "muse4ai_connection_changed") {
      return new Muse4aiGatewayError(409, "m4a_connection_changed", "Muse4AI connection changed during the request.", "api_error");
    }
  }
  return new Muse4aiGatewayError(502, "upstream_error", "The Muse4AI request failed.", "api_error");
}

export async function listMuse4aiGatewayModels(connection: Connection) {
  const accounts = await listMuse4aiAccounts(connection);
  return accounts.map((account) => ({
    id: account.id,
    object: "model",
    created: 0,
    owned_by: "muse4ai",
    display_name: account.alias,
  }));
}

const ROLES = new Set(["system", "developer", "user", "assistant"]);
function parseGatewayMessageLines(messages: unknown[]): Array<{ role: string; content: string }> {
  const lines = messages.map((message) => {
    if (!message || typeof message !== "object") return null;
    const { role, content } = message as Record<string, unknown>;
    if (typeof role !== "string" || !ROLES.has(role)) return null;
    let text: string;
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content) && content.every((part) =>
      part && typeof part === "object" && part.type === "text" && typeof part.text === "string"
    )) {
      text = content.map((part: { text: string }) => part.text).join("\n");
    } else {
      return null;
    }
    return { role, content: text };
  });
  const last = lines.at(-1);
  if (lines.includes(null) || last?.role !== "user" || !last.content.trim()) {
    throw new Muse4aiGatewayError(
      400, "invalid_messages", "Send text-only system, developer, user, or assistant messages ending with a nonempty user message.",
    );
  }
  return lines as Array<{ role: string; content: string }>;
}

export function muse4aiGatewayPrompt(messages: unknown[]): string {
  const lines = parseGatewayMessageLines(messages);
  const last = lines.at(-1)!;
  const prompt = lines.length === 1 ? last.content : lines.map((line) => JSON.stringify(line)).join("\n");
  if (prompt.length > 32_000) {
    throw new Muse4aiGatewayError(400, "prompt_too_long", "The combined chat prompt must be at most 32,000 characters.");
  }
  return prompt;
}

export function muse4aiGatewayLastUserTurn(messages: unknown[]): string {
  const lines = parseGatewayMessageLines(messages);
  const last = lines.at(-1)!;
  if (last.content.length > 32_000) {
    throw new Muse4aiGatewayError(400, "prompt_too_long", "The chat turn prompt must be at most 32,000 characters.");
  }
  return last.content;
}

interface StoredConversationRow {
  id: string;
  owner_id: string;
  key_id: string;
  connection_id: string;
  account_id: string;
  account_alias: string;
  m4a_conversation_id: string;
  active_job_id: string | null;
}

interface IdempotencyRow {
  request_hash: string;
  status: number;
  response_json: string;
}

export function checkOpenAiIdempotency(
  keyId: string,
  endpoint: string,
  idempotencyKey: string,
  requestHash: string,
): { hit: true; status: number; body: unknown } | { hit: false } {
  const existing = db
    .prepare(
      "SELECT request_hash, status, response_json FROM relay_openai_idempotency WHERE key_id = ? AND endpoint = ? AND idempotency_key = ? LIMIT 1",
    )
    .get(keyId, endpoint, idempotencyKey) as IdempotencyRow | undefined;
  if (!existing) return { hit: false };
  if (existing.request_hash !== requestHash) {
    throw new Muse4aiGatewayError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different request.");
  }
  return { hit: true, status: existing.status, body: JSON.parse(existing.response_json) };
}

export function saveOpenAiIdempotency(
  keyId: string,
  endpoint: string,
  idempotencyKey: string,
  requestHash: string,
  status: number,
  body: unknown,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO relay_openai_idempotency
       (key_id, endpoint, idempotency_key, request_hash, status, response_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(keyId, endpoint, idempotencyKey, requestHash, status, JSON.stringify(body), Math.floor(Date.now() / 1000));
}

export async function completeMuse4aiGatewayChat(input: {
  connection: Connection;
  ownerId: string;
  keyId: string;
  requestKey?: string;
  model: string;
  messages: unknown[];
  conversationId?: string;
  stream?: boolean;
  signal: AbortSignal;
}): Promise<{ id: string; text: string; prompt: string; conversation_id: string | null }> {
  const { connection, ownerId, keyId, requestKey, model, messages, conversationId, stream, signal } = input;
  if (requestKey !== undefined && !/^[!-~]{1,100}$/.test(requestKey)) {
    throw new Muse4aiGatewayError(400, "invalid_idempotency_key", "Idempotency-Key must contain 1–100 visible ASCII characters.");
  }
  const normalizedConvId = conversationId !== undefined ? conversationId.trim() : undefined;
  if (conversationId !== undefined && !normalizedConvId) {
    throw new Muse4aiGatewayError(400, "invalid_conversation_id", "'conversation_id' must be a non-empty string.");
  }

  const prompt = normalizedConvId ? muse4aiGatewayLastUserTurn(messages) : muse4aiGatewayPrompt(messages);
  const requestFingerprint = createHash("sha256")
    .update(JSON.stringify({ model, messages, stream: Boolean(stream), conversation_id: normalizedConvId ?? null }))
    .digest("hex");

  if (requestKey !== undefined) {
    const cached = checkOpenAiIdempotency(keyId, "/v1/chat/completions", requestKey, requestFingerprint);
    if (cached.hit) {
      return cached.body as { id: string; text: string; prompt: string; conversation_id: string | null };
    }
  }

  let convRow: StoredConversationRow | undefined;
  let lockToken: string | null = null;
  if (normalizedConvId) {
    convRow = db
      .prepare(
        `SELECT id, owner_id, key_id, connection_id, account_id, account_alias, m4a_conversation_id, active_job_id
         FROM relay_openai_conversations
         WHERE id = ? AND owner_id = ? AND key_id = ? AND connection_id = ?
         LIMIT 1`,
      )
      .get(normalizedConvId, ownerId, keyId, connection.id) as StoredConversationRow | undefined;
    if (!convRow) {
      throw new Muse4aiGatewayError(404, "conversation_not_found", "Conversation not found.");
    }
    if (convRow.account_id !== model) {
      throw new Muse4aiGatewayError(400, "conversation_model_mismatch", "The requested model does not match this conversation.");
    }
    lockToken = randomUUID();
    const lockRes = db
      .prepare(
        "UPDATE relay_openai_conversations SET active_job_id = ?, updated_at = ? WHERE id = ? AND active_job_id IS NULL",
      )
      .run(lockToken, new Date().toISOString(), convRow.id);
    if (Number(lockRes.changes) === 0) {
      throw new Muse4aiGatewayError(409, "conversation_busy", "This conversation already has an active turn in progress.");
    }
  }

  try {
    const accounts = await listMuse4aiAccounts(connection);
    const account = accounts.find((item) => item.id === (convRow ? convRow.account_id : model));
    if (!account) {
      if (convRow) {
        throw new Muse4aiGatewayError(409, "account_unavailable", "The account for this conversation is no longer available.");
      }
      throw new Muse4aiGatewayError(404, "model_not_found", "Select a model returned by GET /v1/models.");
    }

    // Upstream replay records share the M4A credential. Scope caller keys to
    // the Relay credential and conversation so separate clients/conversations cannot collide.
    const upstreamHash = createHash("sha256")
      .update(JSON.stringify([keyId, requestKey ?? randomUUID(), normalizedConvId ?? null]))
      .digest("hex");
    signal.throwIfAborted();
    const started = Date.now();
    let job = await createMuse4aiChat(
      {
        prompt,
        account: account.alias,
        conversationId: convRow?.m4a_conversation_id,
        idempotencyKey: `relay-oai-${upstreamHash}`,
      },
      connection,
    );
    for (;;) {
      if (!muse4aiJobMatchesAccount(job, account.alias)) {
        throw new Muse4aiGatewayError(502, "m4a_account_mismatch", "Muse4AI did not keep the selected account.", "api_error");
      }
      if (job.status === "succeeded") {
        if (typeof job.result?.text !== "string" || !job.result.text.trim()) {
          throw new Muse4aiGatewayError(502, "m4a_no_text_result", "Muse4AI did not return a text response.", "api_error");
        }
        let handleId: string | null = convRow?.id ?? null;
        if (!handleId && typeof job.conversation_id === "string" && job.conversation_id.trim()) {
          handleId = `conv_${randomUUID().replace(/-/g, "")}`;
          const nowIso = new Date().toISOString();
          db.prepare(
            `INSERT INTO relay_openai_conversations
               (id, owner_id, key_id, connection_id, account_id, account_alias, m4a_conversation_id, active_job_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          ).run(handleId, ownerId, keyId, connection.id, account.id, account.alias, job.conversation_id.trim(), nowIso, nowIso);
        }
        const out = { id: `chatcmpl-${job.id}`, text: job.result.text, prompt, conversation_id: handleId };
        if (requestKey !== undefined) {
          saveOpenAiIdempotency(keyId, "/v1/chat/completions", requestKey, requestFingerprint, 200, out);
        }
        return out;
      }
      if (job.status === "needs_review") {
        throw new Muse4aiGatewayError(409, "m4a_review_required", "This job requires review in Muse4AI.");
      }
      if (job.status === "failed" || job.status === "cancelled") {
        throw new Muse4aiGatewayError(502, "m4a_job_failed", "The Muse4AI job did not complete.", "api_error");
      }
      const remaining = RESULT_TIMEOUT_MS - (Date.now() - started);
      if (remaining <= 0) {
        throw new Muse4aiGatewayError(504, "result_timeout", "Muse4AI has not finished. Retry using the same Idempotency-Key.", "api_error");
      }
      await delay(Math.min(remaining, POLL_INTERVAL_MS), undefined, { signal });
      job = await getMuse4aiJob(job.id, connection);
    }
  } finally {
    if (convRow && lockToken) {
      db.prepare(
        "UPDATE relay_openai_conversations SET active_job_id = NULL, updated_at = ? WHERE id = ? AND active_job_id = ?",
      ).run(new Date().toISOString(), convRow.id, lockToken);
    }
  }
}

const errorResponse = {
  description: "OpenAI-compatible error",
  content: {
    "application/json": {
      schema: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["message", "type", "code"],
            properties: {
              message: { type: "string" },
              type: { type: "string" },
              code: { type: "string" },
            },
          },
        },
      },
    },
  },
};

export const MUSE4AI_OPENAPI_DOCUMENT = {
  openapi: "3.1.0",
  info: {
    title: "Relay Muse4AI OpenAI-compatible API",
    version: "1.1.0",
    description:
      "Requires a connected Muse4AI workspace and a Relay API key. Supports multi-turn text chat (`conversation_id`), image generation (`POST /images/generations`), and asynchronous video generation (`POST /videos`, `GET /videos/{id}`, `GET /videos/{id}/content`).",
  },
  servers: [{ url: "/v1" }, { url: "/api/v1" }],
  security: [{ relayKey: [] }],
  components: { securitySchemes: { relayKey: { type: "http", scheme: "bearer" } } },
  paths: {
    "/models": {
      get: {
        operationId: "listModels",
        responses: { 200: { description: "OpenAI model list derived from available Muse4AI accounts" }, default: errorResponse },
      },
    },
    "/chat/completions": {
      post: {
        operationId: "createChatCompletion",
        parameters: [{
          name: "Idempotency-Key", in: "header", schema: { type: "string", minLength: 1, maxLength: 100 },
          description: "Reuse on retry with the same Relay API key and identical request (including conversation_id).",
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "messages"],
                properties: {
                  model: { type: "string", description: "Use an id from GET /models. Must match the original model when continuing conversation_id." },
                  conversation_id: {
                    type: "string",
                    description: "Optional opaque Relay conversation handle returned by a prior chat completion (JSON top-level or SSE chunk `conversation_id`). When provided, sends only the latest user message to the same Muse4AI conversation and account.",
                  },
                  messages: {
                    type: "array",
                    minItems: 1,
                    items: {
                      type: "object",
                      required: ["role", "content"],
                      properties: {
                        role: { type: "string", enum: ["system", "developer", "user", "assistant"] },
                        content: {
                          oneOf: [
                            { type: "string" },
                            { type: "array", items: {
                              type: "object",
                              required: ["type", "text"],
                              properties: { type: { const: "text" }, text: { type: "string" } },
                            } },
                          ],
                        },
                      },
                    },
                  },
                  stream: { type: "boolean", default: false },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Chat completion (includes `conversation_id` when available), or SSE chunks carrying `conversation_id` and completed text when stream is true" },
          default: errorResponse,
        },
      },
    },
    "/images/generations": {
      post: {
        operationId: "createImageGeneration",
        description: "Generates 1–4 images from prompt using Muse4AI production dispatch policy (quota > non-gmail > preferred). Unsupported OpenAI fields (e.g., quality, style, user, background) are rejected with 400 unsupported_parameter.",
        parameters: [{
          name: "Idempotency-Key", in: "header", schema: { type: "string", minLength: 1, maxLength: 100 },
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["prompt"],
                additionalProperties: false,
                properties: {
                  prompt: { type: "string", minLength: 1, maxLength: 4000 },
                  model: { type: "string", default: "auto", description: "'auto' or a model id from GET /models (used as preferred hint; subject to production dispatch policy)" },
                  n: { type: "integer", minimum: 1, maximum: 4, default: 1 },
                  size: { type: "string", enum: ["1024x1024", "1024x1792", "1792x1024", "1024x1536"], default: "1024x1024" },
                  response_format: { type: "string", enum: ["url", "b64_json"], default: "url", description: "'url' returns an HMAC-signed Relay download URL valid for 60 minutes." },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Generated image list `{ created, data: [{ url } | { b64_json }] }`" },
          default: errorResponse,
        },
      },
    },
    "/videos": {
      post: {
        operationId: "createVideo",
        description: "Queues an asynchronous prompt-to-video generation via Muse4AI production dispatch policy. Duration and aspect ratio are passed as prompt instructions.",
        parameters: [{
          name: "Idempotency-Key", in: "header", schema: { type: "string", minLength: 1, maxLength: 100 },
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["prompt"],
                additionalProperties: false,
                properties: {
                  prompt: { type: "string", minLength: 1, maxLength: 4000 },
                  model: { type: "string", default: "auto" },
                  seconds: { oneOf: [{ type: "integer", minimum: 5, maximum: 30 }, { type: "string", pattern: "^[0-9]+$" }], default: 8 },
                  size: { type: "string", enum: ["720x1280", "1280x720", "1024x1792", "1792x1024"], default: "720x1280" },
                },
              },
            },
          },
        },
        responses: {
          202: { description: "Queued video job `{ id, object: 'video', status: 'queued', ... }`" },
          default: errorResponse,
        },
      },
    },
    "/videos/{id}": {
      get: {
        operationId: "getVideo",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "Video job status (`queued`, `in_progress`, `completed`, `failed`)" },
          default: errorResponse,
        },
      },
    },
    "/videos/{id}/content": {
      get: {
        operationId: "getVideoContent",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: {
          200: { description: "MP4 video bytes (supports Range requests → 206)" },
          409: { description: "Video not ready yet (`video_not_ready`)" },
          default: errorResponse,
        },
      },
    },
    "/assets/{id}/content": {
      get: {
        operationId: "getAssetContent",
        security: [{ relayKey: [] }, {}],
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "exp", in: "query", schema: { type: "integer" } },
          { name: "sig", in: "query", schema: { type: "string" } },
        ],
        responses: {
          200: { description: "Generated asset bytes (authorized via signed URL `exp`/`sig` or owner Bearer key)" },
          default: errorResponse,
        },
      },
    },
  },
};
