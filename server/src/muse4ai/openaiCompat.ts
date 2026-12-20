import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
  if (error instanceof Muse4aiApiError && error.status === 429) {
    return new Muse4aiGatewayError(429, "upstream_rate_limit", "Muse4AI is busy. Try again in 60 seconds.", "rate_limit_error");
  }
  if (error instanceof Muse4aiApiError && error.code === "idempotency_conflict") {
    return new Muse4aiGatewayError(409, "idempotency_conflict", "This Idempotency-Key was already used for a different chat request.");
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
export function muse4aiGatewayPrompt(messages: unknown[]): string {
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
  const prompt = lines.length === 1 ? last.content : lines.map((line) => JSON.stringify(line)).join("\n");
  if (prompt.length > 32_000) {
    throw new Muse4aiGatewayError(400, "prompt_too_long", "The combined chat prompt must be at most 32,000 characters.");
  }
  return prompt;
}

export async function completeMuse4aiGatewayChat(input: {
  connection: Connection;
  keyId: string;
  requestKey?: string;
  model: string;
  messages: unknown[];
  signal: AbortSignal;
}): Promise<{ id: string; text: string; prompt: string }> {
  const { connection, keyId, requestKey, model, messages, signal } = input;
  const prompt = muse4aiGatewayPrompt(messages);
  if (requestKey !== undefined && !/^[!-~]{1,100}$/.test(requestKey)) {
    throw new Muse4aiGatewayError(400, "invalid_idempotency_key", "Idempotency-Key must contain 1–100 visible ASCII characters.");
  }
  const accounts = await listMuse4aiAccounts(connection);
  const account = accounts.find((item) => item.id === model);
  if (!account) throw new Muse4aiGatewayError(404, "model_not_found", "Select a model returned by GET /v1/models.");

  // Upstream replay records share the M4A credential. Scope caller keys to
  // the Relay credential so separate clients cannot replay each other's jobs.
  const requestHash = createHash("sha256").update(JSON.stringify([keyId, requestKey ?? randomUUID()])).digest("hex");
  signal.throwIfAborted();
  const started = Date.now();
  let job = await createMuse4aiChat({ prompt, account: account.alias, idempotencyKey: `relay-oai-${requestHash}` }, connection);
  for (;;) {
    if (!muse4aiJobMatchesAccount(job, account.alias)) {
      throw new Muse4aiGatewayError(502, "m4a_account_mismatch", "Muse4AI did not keep the selected account.", "api_error");
    }
    if (job.status === "succeeded") {
      if (typeof job.result?.text !== "string" || !job.result.text.trim()) {
        throw new Muse4aiGatewayError(502, "m4a_no_text_result", "Muse4AI did not return a text response.", "api_error");
      }
      return { id: `chatcmpl-${job.id}`, text: job.result.text, prompt };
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
    version: "1.0.0",
    description: "Requires a connected Muse4AI workspace and a Relay API key. Supports text chat and account discovery.",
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
          description: "Reuse on retry with the same Relay API key and identical request.",
        }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["model", "messages"],
                properties: {
                  model: { type: "string", description: "Use an id from GET /models." },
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
          200: { description: "Chat completion, or SSE carrying the completed text when stream is true" },
          default: errorResponse,
        },
      },
    },
  },
};
