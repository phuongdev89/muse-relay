import http from "node:http";
import https from "node:https";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { getOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { validateResourcePath } from "./resources.js";
import { env } from "./env.js";
import { appendProductionVerbose, linkProductionExchange } from "./productionVerbose.js";
import {
  buildGatewayApiProxyUrl,
  getGatewayFileForOwner,
  isGatewayFilePath,
  readGatewayFileBuffer,
  readGatewayImageAsDataUrl,
} from "./files.js";
import {
  analyzeAndMergeOwnerMessageToRules,
  buildStudioLlmPrefix,
  findCinemaProjectByConversation,
} from "./studioWorkspace.js";
import {
  CINEMAFLOW_BAN_RE,
  loadGroupRoster,
  validateStructuredGroupPayload,
} from "./relay/groups.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_ROLES = new Set(["system", "user", "assistant"]);

const MAX_ATTACHMENTS = 4;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_TEXT_CHARS_PER_FILE = 24_000;
const MAX_TEXT_CHARS_TOTAL = 60_000;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const TEXT_EXTS = new Set([
  ".txt",
  ".md",
  ".csv",
  ".json",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".ts",
  ".tsx",
  ".js",
  ".py",
  ".sql",
  ".log",
]);

export type OpenAIWireApi = "chat_completions" | "responses" | "anthropic";

export const ALLOWED_WIRE_APIS = new Set<OpenAIWireApi>([
  "chat_completions",
  "responses",
  "anthropic",
]);

export function normalizeOpenAIWireApi(raw: unknown): OpenAIWireApi {
  if (raw === "responses" || raw === "anthropic" || raw === "chat_completions") {
    return raw;
  }
  return "chat_completions";
}

export interface OpenAIAgentRow {
  name?: unknown;
  base_url?: unknown;
  model?: unknown;
  api_key?: unknown;
  wire_api?: unknown;
  system_prompt?: unknown;
}

interface ConversationRow {
  id?: unknown;
  title?: unknown;
  mode?: unknown;
  group_id?: unknown;
  participants?: unknown;
  system_prompt?: unknown;
}

interface GroupRow {
  name?: unknown;
  rules?: unknown;
}

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { file_id: string } };

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

export interface OpenAIProviderUploadConfig {
  baseUrl: string;
  apiKey: string;
  wireApi: OpenAIWireApi;
  uploadFn?: (opts: {
    url: string;
    headers: Record<string, string>;
    form: FormData;
  }) => Promise<{ fileId: string }>;
}

function validateHttpUrl(target: string): string | null {
  try {
    const parsed = new URL(target);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function normalizeOpenAITargetUrl(
  baseUrl: string,
  wireApi: OpenAIWireApi = "chat_completions",
): string | null {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return null;
  const lower = clean.toLowerCase();

  if (wireApi === "responses") {
    const target = lower.endsWith("/responses") ? clean : `${clean}/responses`;
    return validateHttpUrl(target);
  }

  if (wireApi === "anthropic") {
    if (lower.endsWith("/messages")) {
      return validateHttpUrl(clean);
    }
    const target = lower.endsWith("/v1")
      ? `${clean}/messages`
      : `${clean}/v1/messages`;
    return validateHttpUrl(target);
  }

  const target = lower.endsWith("/chat/completions")
    ? clean
    : `${clean}/chat/completions`;
  return validateHttpUrl(target);
}

export function normalizeChatCompletionsUrl(
  baseUrl: string,
  wireApi: OpenAIWireApi = "chat_completions",
): string | null {
  return normalizeOpenAITargetUrl(baseUrl, wireApi);
}

/** Derives the upstream provider's `/files` multipart upload URL from `baseUrl` and `wireApi`. */
export function normalizeOpenAIFilesUrl(
  baseUrl: string,
  wireApi: OpenAIWireApi = "chat_completions",
): string | null {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return null;
  const apiBase = clean.replace(/\/(?:chat\/completions|responses|messages)$/i, "");
  const lower = apiBase.toLowerCase();
  if (wireApi === "anthropic") {
    const target = lower.endsWith("/files")
      ? apiBase
      : lower.endsWith("/v1")
        ? `${apiBase}/files`
        : `${apiBase}/v1/files`;
    return validateHttpUrl(target);
  }
  const target = lower.endsWith("/files") ? apiBase : `${apiBase}/files`;
  return validateHttpUrl(target);
}

function flattenChatContentText(content: string | ChatContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p): p is { type: "text"; text: string } => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function parseDataUrlParts(rawUrl: string): { mediaType: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.+)$/is.exec(rawUrl.trim());
  if (!m) return null;
  return { mediaType: m[1]!.trim().toLowerCase(), data: m[2]!.trim() };
}

function buildResponsesPayload(opts: {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  responseFormatJson?: boolean;
}): Record<string, unknown> {
  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of opts.messages) {
    if (msg.role === "system") {
      const txt = flattenChatContentText(msg.content).trim();
      if (txt) systemParts.push(txt);
      continue;
    }
    const role = msg.role === "assistant" ? "assistant" : "user";
    if (typeof msg.content === "string") {
      input.push({
        role,
        content: [
          {
            type: role === "assistant" ? "output_text" : "input_text",
            text: msg.content,
          },
        ],
      });
      continue;
    }
    const contentItems: Array<Record<string, unknown>> = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        contentItems.push({
          type: role === "assistant" ? "output_text" : "input_text",
          text: part.text,
        });
      } else if (part.type === "image_url" && role === "user") {
        contentItems.push({
          type: "input_image",
          image_url: part.image_url.url,
        });
      } else if (part.type === "file" && role === "user") {
        contentItems.push({
          type: "input_file",
          file_id: part.file.file_id,
        });
      }
    }
    if (contentItems.length > 0) {
      input.push({ role, content: contentItems });
    }
  }

  if (input.length === 0) {
    input.push({
      role: "user",
      content: [{ type: "input_text", text: "" }],
    });
  }

  const body: Record<string, unknown> = {
    model: opts.model,
    input,
    stream: opts.stream,
  };
  if (systemParts.length > 0) {
    body.instructions = systemParts.join("\n\n");
  }
  if (opts.maxTokens !== undefined) {
    body.max_output_tokens = opts.maxTokens;
  }
  if (opts.temperature !== undefined) {
    body.temperature = opts.temperature;
  }
  if (opts.responseFormatJson) {
    body.text = { format: { type: "json_object" } };
  }
  return body;
}

function buildAnthropicPayload(opts: {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
}): Record<string, unknown> {
  const systemParts: string[] = [];
  const outMessages: Array<{
    role: "user" | "assistant";
    content: Array<Record<string, unknown>>;
  }> = [];

  for (const msg of opts.messages) {
    if (msg.role === "system") {
      const txt = flattenChatContentText(msg.content).trim();
      if (txt) systemParts.push(txt);
      continue;
    }
    const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
    const blocks: Array<Record<string, unknown>> = [];
    if (typeof msg.content === "string") {
      if (msg.content.length > 0) {
        blocks.push({ type: "text", text: msg.content });
      }
    } else {
      for (const part of msg.content) {
        if (part.type === "text") {
          if (part.text.length > 0) {
            blocks.push({ type: "text", text: part.text });
          }
        } else if (part.type === "image_url") {
          const parsedData = parseDataUrlParts(part.image_url.url);
          if (parsedData) {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: parsedData.mediaType,
                data: parsedData.data,
              },
            });
          } else {
            blocks.push({
              type: "image",
              source: {
                type: "url",
                url: part.image_url.url,
              },
            });
          }
        } else if (part.type === "file") {
          blocks.push({
            type: "document",
            source: {
              type: "file",
              file_id: part.file.file_id,
            },
          });
        }
      }
    }
    if (blocks.length === 0) {
      blocks.push({ type: "text", text: " " });
    }
    const prev = outMessages[outMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      outMessages.push({ role, content: blocks });
    }
  }

  if (outMessages.length === 0) {
    outMessages.push({ role: "user", content: [{ type: "text", text: "Hello" }] });
  } else if (outMessages[0]!.role !== "user") {
    outMessages.unshift({
      role: "user",
      content: [{ type: "text", text: "Continue." }],
    });
  }

  const body: Record<string, unknown> = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 16_384,
    messages: outMessages,
    stream: opts.stream,
  };
  if (systemParts.length > 0) {
    body.system = systemParts.join("\n\n");
  }
  if (opts.temperature !== undefined) {
    body.temperature = opts.temperature;
  }
  return body;
}

const CODEX_CLI_USER_AGENT =
  "codex_cli_rs/0.118.0 (Linux 6.6.0; x86_64) xterm-256color";
const CLAUDE_CODE_USER_AGENT = "claude-cli/2.1.63 (external, cli)";

export function buildWireHeaders(
  apiKey: string,
  wireApi: OpenAIWireApi,
  stream: boolean,
  opts?: { omitContentType?: boolean; enableAnthropicFilesBeta?: boolean },
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(opts?.omitContentType ? {} : { "Content-Type": "application/json" }),
    ...(stream ? { Accept: "text/event-stream" } : {}),
  };
  if (wireApi === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["Authorization"] = `Bearer ${apiKey}`;
    headers["anthropic-version"] = "2023-06-01";
    if (opts?.enableAnthropicFilesBeta) {
      headers["anthropic-beta"] = "files-api-2025-04-14";
    }
    headers["User-Agent"] = CLAUDE_CODE_USER_AGENT;
    headers["x-app"] = "cli";
    headers["X-Stainless-Lang"] = "js";
    headers["X-Stainless-Runtime"] = "node";
    headers["X-Stainless-Arch"] = "x64";
    headers["X-Stainless-OS"] = "Linux";
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
    headers["User-Agent"] = CODEX_CLI_USER_AGENT;
    headers["originator"] = "codex_cli_rs";
  }
  return headers;
}

function messagesContainUploadedFile(messages: ChatMessage[]): boolean {
  return messages.some(
    (msg) =>
      Array.isArray(msg.content) &&
      msg.content.some((part) => part.type === "file"),
  );
}

export function extractCompletionContent(
  payload: unknown,
  wireApi: OpenAIWireApi = "chat_completions",
): string {
  if (!payload || typeof payload !== "object") return "";
  const obj = payload as Record<string, unknown>;

  if (wireApi === "responses" || ("output" in obj && Array.isArray(obj.output)) || typeof obj.output_text === "string") {
    if (typeof obj.output_text === "string" && obj.output_text.length > 0) {
      return obj.output_text;
    }
    if (Array.isArray(obj.output)) {
      const texts: string[] = [];
      for (const item of obj.output) {
        if (!item || typeof item !== "object") continue;
        const it = item as Record<string, unknown>;
        if (typeof it.text === "string") texts.push(it.text);
        if (Array.isArray(it.content)) {
          for (const part of it.content) {
            if (!part || typeof part !== "object") continue;
            const p = part as Record<string, unknown>;
            if (
              (p.type === "output_text" || p.type === "text" || p.type === undefined) &&
              typeof p.text === "string"
            ) {
              texts.push(p.text);
            }
          }
        }
      }
      if (texts.length > 0) return texts.join("");
    }
    if (wireApi === "responses") return "";
  }

  if (wireApi === "anthropic" || (obj.type === "message" && Array.isArray(obj.content))) {
    if (Array.isArray(obj.content)) {
      const texts: string[] = [];
      for (const block of obj.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if ((b.type === "text" || b.type === undefined) && typeof b.text === "string") {
          texts.push(b.text);
        }
      }
      if (texts.length > 0) return texts.join("");
    }
    if (wireApi === "anthropic") return "";
  }

  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const msg = (choices[0] as { message?: { content?: unknown } } | undefined)
    ?.message;
  const content = msg?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("");
  }
  return "";
}

function hasValidWireReplyPayload(
  payload: unknown,
  wireApi: OpenAIWireApi,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  const obj = payload as Record<string, unknown>;
  if (wireApi === "responses") {
    return Array.isArray(obj.output) || typeof obj.output_text === "string";
  }
  if (wireApi === "anthropic") {
    return Array.isArray(obj.content);
  }
  const choices = obj.choices;
  return Array.isArray(choices) && choices.length > 0;
}

export function formatOpenAIHttpError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: unknown };
      message?: unknown;
    };
    const msg =
      typeof parsed?.error?.message === "string"
        ? parsed.error.message
        : typeof parsed?.message === "string"
          ? parsed.message
          : "";
    if (msg) return `HTTP ${status}: ${msg}`;
  } catch {
    // ignore non-JSON upstream error body
  }
  const snippet = bodyText.trim().slice(0, 180);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Parses a chat-completions response body tolerantly. Some OpenAI-compatible
 * backends append SSE terminators (`data: [DONE]`) or PHP notices AFTER an
 * otherwise-valid JSON object, which breaks plain JSON.parse — so fall back to
 * extracting the first balanced `{...}` object from the raw text.
 */
export function parseCompletionPayload(
  rawText: string,
): { ok: true; value: unknown } | { ok: false } {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch {
    // fall through to first-object extraction
  }
  const start = cleaned.indexOf("{");
  if (start === -1) return { ok: false };
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return { ok: true, value: JSON.parse(cleaned.slice(start, i + 1)) };
        } catch {
          return { ok: false };
        }
      }
    }
  }
  return { ok: false };
}

export async function fetchOpenAIAgentById(
  agentId: string,
  ownerId: string,
): Promise<{ row: OpenAIAgentRow | null; status: number; error?: string }> {
  return fetchOpenAIAgentByIdSync(agentId, ownerId);
}

export function fetchOpenAIAgentByIdSync(
  agentId: string,
  ownerId: string,
): { row: OpenAIAgentRow | null; status: number; error?: string } {
  const row = db
    .prepare(
      "SELECT name, base_url, model, api_key, wire_api, system_prompt FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? AND modality = 'chat' AND archived_at IS NULL LIMIT 1",
    )
    .get(agentId.toLowerCase(), ownerId) as OpenAIAgentRow | undefined;
  if (!row) {
    return { row: null, status: 404 };
  }
  return { row, status: 200 };
}

export interface OpenAIChatStreamProgress {
  chars: number;
  contentChars: number;
  reasoningChars: number;
  phase: "thinking" | "writing";
}

interface HttpStreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  res: http.IncomingMessage;
}

function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new DOMException(
    typeof reason === "string" && reason ? reason : "Request aborted",
    "AbortError",
  );
}

/**
 * Sends an HTTP/HTTPS POST JSON request using `node:http` / `node:https`
 * rather than `fetch` (undici) so built-in 300s `headersTimeout` / `bodyTimeout`
 * ceilings cannot cut off long-running reasoning or streaming responses.
 */
function postJsonStream(opts: {
  url: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}): Promise<HttpStreamResponse> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(toAbortError(opts.signal.reason));
      return;
    }

    const parsed = new URL(opts.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      reject(new Error(`Unsupported protocol: ${parsed.protocol}`));
      return;
    }

    const transport = parsed.protocol === "https:" ? https : http;
    const payload = Buffer.from(opts.body, "utf8");
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;

    const cleanupAbort = () => {
      opts.signal.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };

    const req = transport.request(
      parsed,
      {
        method: "POST",
        headers: {
          ...opts.headers,
          "Content-Length": String(payload.byteLength),
        },
      },
      (res) => {
        activeRes = res;
        // Guard against unhandled 'error' events when destroying early on [DONE] or abort.
        res.on("error", () => {});
        res.once("close", cleanupAbort);
        if (!settled) {
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            res,
          });
        }
      },
    );

    const onAbort = () => {
      const reason = toAbortError(opts.signal.reason);
      req.destroy(reason);
      activeRes?.destroy(reason);
      fail(reason);
    };

    opts.signal.addEventListener("abort", onAbort, { once: true });
    req.setTimeout(0);
    req.on("socket", (socket) => {
      socket.setTimeout(0);
    });
    req.on("error", (err) => {
      fail(err);
    });
    req.end(payload);
  });
}

async function readHttpBodyText(
  stream: http.IncomingMessage,
  onChunk?: () => void,
): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    onChunk?.();
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function buildWireRequestBody(opts: {
  wireApi: OpenAIWireApi;
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  maxTokens?: number;
  temperature?: number;
  responseFormatJson?: boolean;
}): Record<string, unknown> {
  if (opts.wireApi === "responses") {
    return buildResponsesPayload(opts);
  }
  if (opts.wireApi === "anthropic") {
    return buildAnthropicPayload(opts);
  }
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: opts.stream,
  };
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens;
  if (opts.temperature !== undefined) body.temperature = opts.temperature;
  if (opts.responseFormatJson) body.response_format = { type: "json_object" };
  return body;
}

/**
 * Calls an upstream LLM endpoint (`chat_completions`, `responses`, or `anthropic`)
 * with `stream: true`, safely buffering UTF-8 chunks and SSE lines so partial JSON
 * frames or multi-byte characters never break, and resetting the idle timeout on
 * each received chunk. Falls back to non-streaming JSON parsing if the upstream
 * responds with `application/json` instead of `text/event-stream`.
 */
export async function fetchOpenAIChatStreamed(opts: {
  targetUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  wireApi?: OpenAIWireApi;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  responseFormatJson?: boolean;
  requireStreamCompletion?: boolean;
  onProgress?: (info: OpenAIChatStreamProgress) => void;
  onTextDelta?: (text: string) => void;
}): Promise<
  | { ok: true; content: string }
  | { ok: false; error: string; message: string; isTimeout?: boolean }
> {
  const wireApi = normalizeOpenAIWireApi(opts.wireApi);
  const externalSignal = opts.signal;
  if (externalSignal?.aborted) {
    return {
      ok: false,
      isTimeout: false,
      error: "aborted",
      message: "Request aborted",
    };
  }

  const idleTimeoutMs = opts.idleTimeoutMs ?? 180_000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeStream: http.IncomingMessage | null = null;

  const resetTimer = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new DOMException("Stream idle timeout", "TimeoutError"));
    }, idleTimeoutMs);
  };

  const onExternalAbort = () => {
    controller.abort(
      externalSignal?.reason ?? new DOMException("Request aborted", "AbortError"),
    );
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  resetTimer();
  try {
    const upstream = await postJsonStream({
      url: opts.targetUrl,
      headers: buildWireHeaders(opts.apiKey, wireApi, true, {
        enableAnthropicFilesBeta:
          wireApi === "anthropic" && messagesContainUploadedFile(opts.messages),
      }),
      body: JSON.stringify(
        buildWireRequestBody({
          wireApi,
          model: opts.model,
          messages: opts.messages,
          stream: true,
          responseFormatJson: opts.responseFormatJson,
        }),
      ),
      signal: controller.signal,
    });
    activeStream = upstream.res;
    resetTimer();

    if (upstream.status < 200 || upstream.status >= 300) {
      const rawText = await readHttpBodyText(upstream.res, resetTimer);
      return {
        ok: false,
        error: "openai_upstream_failed",
        message: formatOpenAIHttpError(upstream.status, rawText),
      };
    }

    const rawContentType = upstream.headers["content-type"];
    const contentType = (
      Array.isArray(rawContentType)
        ? rawContentType.join(",")
        : (rawContentType ?? "")
    ).toLowerCase();

    if (!contentType.includes("text/event-stream")) {
      const rawText = await readHttpBodyText(upstream.res, resetTimer);
      const parsedResult = parseCompletionPayload(rawText);
      if (!parsedResult.ok) {
        const snippet = rawText.trim().slice(0, 160);
        return {
          ok: false,
          error: "invalid_openai_response",
          message: snippet
            ? `invalid_json_response: ${snippet}`
            : "invalid_json_response",
        };
      }
      const content = extractCompletionContent(parsedResult.value, wireApi);
      if (!content.trim()) {
        return {
          ok: false,
          error: "empty_openai_reply",
          message: "OpenAI agent returned an empty reply",
        };
      }
      opts.onProgress?.({
        chars: content.length,
        contentChars: content.length,
        reasoningChars: 0,
        phase: "writing",
      });
      return { ok: true, content };
    }

    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    const parts: string[] = [];
    let fallbackCompletedText = "";
    let contentChars = 0;
    let reasoningChars = 0;
    let currentSseEvent = "";
    let completionReceived = false;

    let emittedParts = 0;
    const emitProgress = () => {
      while (emittedParts < parts.length) {
        const delta = parts[emittedParts++];
        if (delta) opts.onTextDelta?.(delta);
      }
      opts.onProgress?.({
        chars: contentChars + reasoningChars,
        contentChars,
        reasoningChars,
        phase: contentChars > 0 ? "writing" : "thinking",
      });
    };

    const processLine = (line: string): { done: boolean; err?: string } => {
      const trimmed = line.trim();
      if (!trimmed) {
        currentSseEvent = "";
        return { done: false };
      }
      if (trimmed.startsWith(":")) return { done: false };
      if (trimmed.startsWith("event:")) {
        currentSseEvent = trimmed.slice(6).trim();
        return { done: false };
      }
      if (!trimmed.startsWith("data:")) return { done: false };
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr) return { done: false };
      if (dataStr === "[DONE]") return { done: true };

      let parsed: unknown;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return { done: false };
      }

      if (!parsed || typeof parsed !== "object") return { done: false };
      const obj = parsed as Record<string, unknown>;
      const eventType = typeof obj.type === "string" ? obj.type : currentSseEvent;

      if (obj.error) {
        const errMsg =
          typeof obj.error === "string"
            ? obj.error
            : typeof (obj.error as Record<string, unknown>).message === "string"
              ? String((obj.error as Record<string, unknown>).message)
              : JSON.stringify(obj.error);
        return { done: true, err: errMsg };
      }

      if (wireApi === "responses") {
        if (eventType === "response.failed" || eventType === "error") {
          const respObj = obj.response as Record<string, unknown> | undefined;
          const respErr = respObj?.error as Record<string, unknown> | undefined;
          const errMsg =
            typeof respErr?.message === "string"
              ? respErr.message
              : typeof obj.message === "string"
                ? obj.message
                : "responses_upstream_failed";
          return { done: true, err: errMsg };
        }
        if (eventType === "response.output_text.delta" && typeof obj.delta === "string") {
          if (obj.delta.length > 0) {
            parts.push(obj.delta);
            contentChars += obj.delta.length;
            emitProgress();
          }
          return { done: false };
        }
        if (
          (eventType === "response.reasoning_summary_text.delta" ||
            eventType === "response.reasoning_text.delta" ||
            eventType === "response.reasoning.delta") &&
          typeof obj.delta === "string"
        ) {
          if (obj.delta.length > 0) {
            reasoningChars += obj.delta.length;
            emitProgress();
          }
          return { done: false };
        }
        if (eventType === "response.output_text.done" && typeof obj.text === "string" && parts.length === 0) {
          fallbackCompletedText = obj.text;
        }
        if (eventType === "response.completed") {
          if (parts.length === 0 && obj.response && typeof obj.response === "object") {
            const extracted = extractCompletionContent(obj.response, "responses");
            if (extracted) fallbackCompletedText = extracted;
          }
          return { done: true };
        }
        return { done: false };
      }

      if (wireApi === "anthropic") {
        if (eventType === "error") {
          const errObj = obj.error as Record<string, unknown> | undefined;
          const errMsg =
            typeof errObj?.message === "string"
              ? errObj.message
              : typeof obj.message === "string"
                ? obj.message
                : "anthropic_upstream_failed";
          return { done: true, err: errMsg };
        }
        if (eventType === "content_block_start") {
          const block = obj.content_block as Record<string, unknown> | undefined;
          if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
            parts.push(block.text);
            contentChars += block.text.length;
            emitProgress();
          }
          return { done: false };
        }
        if (eventType === "content_block_delta") {
          const delta = obj.delta as Record<string, unknown> | undefined;
          if (delta?.type === "text_delta" && typeof delta.text === "string") {
            if (delta.text.length > 0) {
              parts.push(delta.text);
              contentChars += delta.text.length;
              emitProgress();
            }
          } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
            if (delta.thinking.length > 0) {
              reasoningChars += delta.thinking.length;
              emitProgress();
            }
          }
          return { done: false };
        }
        if (eventType === "message_stop") {
          return { done: true };
        }
        return { done: false };
      }

      const choices = Array.isArray(obj.choices) ? obj.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      if (first) {
        completionReceived ||= typeof first.finish_reason === "string";
        const delta = first.delta as Record<string, unknown> | undefined;
        const msg = first.message as Record<string, unknown> | undefined;
        let progressed = false;

        const deltaContent = delta?.content;
        if (typeof deltaContent === "string") {
          parts.push(deltaContent);
          if (deltaContent.length > 0) {
            contentChars += deltaContent.length;
            progressed = true;
          }
        } else if (typeof msg?.content === "string") {
          parts.push(msg.content);
          if (msg.content.length > 0) {
            contentChars += msg.content.length;
            progressed = true;
          }
        }

        const deltaReasoning =
          typeof delta?.reasoning_content === "string"
            ? delta.reasoning_content
            : typeof delta?.reasoning === "string"
              ? delta.reasoning
              : undefined;
        if (deltaReasoning && deltaReasoning.length > 0) {
          reasoningChars += deltaReasoning.length;
          progressed = true;
        }

        if (progressed) {
          emitProgress();
        }
      }
      return { done: false };
    };

    let streamDone = false;
    for await (const chunk of upstream.res) {
      resetTimer();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffer += decoder.decode(buf, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const resLine = processLine(line);
        if (resLine.err) {
          upstream.res.destroy();
          return {
            ok: false,
            error: "openai_upstream_failed",
            message: resLine.err,
          };
        }
        if (resLine.done) {
          streamDone = true;
          buffer = "";
          upstream.res.destroy();
          break;
        }
      }
      if (streamDone) break;
    }

    if (!streamDone) {
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          const resLine = processLine(line);
          if (resLine.err) {
            return {
              ok: false,
              error: "openai_upstream_failed",
              message: resLine.err,
            };
          }
          if (resLine.done) {
            streamDone = true;
            break;
          }
        }
      }
    }

    if ((opts.onTextDelta || opts.requireStreamCompletion) && !streamDone && !completionReceived) {
      return { ok: false, error: "openai_upstream_failed", message: "OpenAI stream ended before completion" };
    }

    const content = parts.length > 0 ? parts.join("") : fallbackCompletedText;
    if (!content.trim()) {
      return {
        ok: false,
        error: "empty_openai_reply",
        message: "OpenAI agent returned an empty reply",
      };
    }
    return { ok: true, content };
  } catch (err) {
    if (externalSignal?.aborted) {
      return {
        ok: false,
        isTimeout: false,
        error: "aborted",
        message: "Request aborted",
      };
    }
    const isTimeout =
      controller.signal.aborted ||
      (err instanceof Error &&
        (err.name === "TimeoutError" || err.name === "AbortError"));
    if (isTimeout) {
      const timeoutSec = Math.round(idleTimeoutMs / 1000);
      return {
        ok: false,
        isTimeout: true,
        error: `timeout_${timeoutSec}s`,
        message: `OpenAI request timed out after ${timeoutSec}s of inactivity`,
      };
    }
    return {
      ok: false,
      isTimeout: false,
      error: "upstream_request_failed",
      message: err instanceof Error ? err.message : "upstream_request_failed",
    };
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (activeStream && !activeStream.destroyed) {
      activeStream.destroy();
    }
  }
}

/**
 * `POST /api/openai/test`
 * Tests connectivity to a configured LLM endpoint (`chat_completions`,
 * `responses`, or `anthropic`) from the backend server.
 */
export async function handleOpenAITest(
  req: Request,
  res: Response,
): Promise<void> {
  const body = (req.body ?? {}) as {
    agent_id?: unknown;
    base_url?: unknown;
    model?: unknown;
    api_key?: unknown;
    wire_api?: unknown;
  };

  const agentId = nonEmptyString(body.agent_id);
  let baseUrl = nonEmptyString(body.base_url);
  let model = nonEmptyString(body.model);
  let apiKey = nonEmptyString(body.api_key);
  let wireApiRaw = nonEmptyString(body.wire_api);

  if (wireApiRaw !== undefined && !ALLOWED_WIRE_APIS.has(wireApiRaw as OpenAIWireApi)) {
    res.status(400).json({ ok: false, latencyMs: 0, error: "invalid_wire_api" });
    return;
  }

  if (agentId && (!baseUrl || !apiKey || !model || !wireApiRaw)) {
    if (!UUID_RE.test(agentId)) {
      res.status(400).json({ ok: false, latencyMs: 0, error: "invalid_agent_id" });
      return;
    }
    const auth = getOwnerAuth(req);
    const lookup = await fetchOpenAIAgentById(agentId, auth.userId);
    if (lookup.error) {
      res
        .status(502)
        .json({ ok: false, latencyMs: 0, error: "db_lookup_failed" });
      return;
    }
    if (!lookup.row) {
      res.status(404).json({ ok: false, latencyMs: 0, error: "agent_not_found" });
      return;
    }
    baseUrl ??= nonEmptyString(lookup.row.base_url);
    model ??= nonEmptyString(lookup.row.model);
    apiKey ??= nonEmptyString(lookup.row.api_key);
    wireApiRaw ??= nonEmptyString(lookup.row.wire_api);
  }

  if (!baseUrl || !model || !apiKey) {
    res
      .status(400)
      .json({ ok: false, latencyMs: 0, error: "missing_agent_config" });
    return;
  }

  const wireApi = normalizeOpenAIWireApi(wireApiRaw);
  const targetUrl = normalizeOpenAITargetUrl(baseUrl, wireApi);
  if (!targetUrl) {
    res.status(400).json({ ok: false, latencyMs: 0, error: "invalid_base_url" });
    return;
  }

  const started = performance.now();
  try {
    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: buildWireHeaders(apiKey, wireApi, false),
      body: JSON.stringify(
        buildWireRequestBody({
          wireApi,
          model,
          messages: [{ role: "user", content: "Reply with OK." }],
          stream: false,
          maxTokens: 32,
          temperature: 0,
        }),
      ),
      signal: AbortSignal.timeout(45_000),
    });

    const latencyMs = Math.round(performance.now() - started);
    const rawText = await upstream.text();
    if (!upstream.ok) {
      res.json({
        ok: false,
        latencyMs,
        error: formatOpenAIHttpError(upstream.status, rawText),
      });
      return;
    }

    const parsedResult = parseCompletionPayload(rawText);
    if (!parsedResult.ok) {
      // Some gateways always stream SSE even when stream:false; fall back to streaming helper.
      if (rawText.includes("data:")) {
        const fallbackStream = await fetchOpenAIChatStreamed({
          targetUrl,
          apiKey,
          model,
          wireApi,
          messages: [{ role: "user", content: "Reply with OK." }],
          idleTimeoutMs: 45_000,
        });
        const totalLatency = Math.round(performance.now() - started);
        if (fallbackStream.ok) {
          res.json({
            ok: true,
            latencyMs: totalLatency,
            reply: fallbackStream.content.trim() || "OK",
            error: null,
          });
          return;
        }
      }
      const snippet = rawText.trim().slice(0, 120);
      res.json({
        ok: false,
        latencyMs,
        error: snippet
          ? `invalid_json_response: ${snippet}`
          : "invalid_json_response",
      });
      return;
    }
    const parsed = parsedResult.value;

    if (!hasValidWireReplyPayload(parsed, wireApi)) {
      res.json({ ok: false, latencyMs, error: "empty_choices" });
      return;
    }

    const reply = extractCompletionContent(parsed, wireApi).trim() || "OK";
    res.json({ ok: true, latencyMs, reply, error: null });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      console.error(
        `openai test timeout after 45s: host=${new URL(targetUrl).host} model=${model}`,
      );
    }
    res.json({
      ok: false,
      latencyMs,
      error: isTimeout
        ? "timeout_45s"
        : err instanceof Error
          ? err.message
          : "upstream_request_failed",
    });
  }
}

function parseChatMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if (typeof role !== "string" || !ALLOWED_ROLES.has(role)) return null;
    if (typeof content !== "string") return null;
    out.push({
      role: role as ChatMessage["role"],
      content,
    });
  }
  return out;
}

function parseAttachmentFilePaths(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) return null;
  const out: string[] = [];
  for (const item of raw) {
    const valid = validateResourcePath(item);
    if (!valid) return null;
    out.push(valid);
  }
  return out;
}

function getLowerExtension(filePath: string): string {
  const base = filePath.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function decodeUtf8TextIfNonBinary(buffer: Buffer): string | null {
  if (buffer.includes(0)) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return decoder.decode(buffer);
  } catch {
    return null;
  }
}

function formatTempLinkNote(
  resourcePath: string,
  fallbackName: string,
  ownerId?: string,
): string {
  if (isGatewayFilePath(resourcePath)) {
    const record = ownerId
      ? getGatewayFileForOwner(resourcePath, ownerId)
      : null;
    if (record) {
      const rel = buildGatewayApiProxyUrl(record.id);
      if (rel) {
        const base = env.publicBaseUrl?.trim().replace(/\/+$/, "");
        const link = base ? `${base}${rel}` : rel;
        return `[Attachment: ${record.filename} (${record.size_bytes} bytes) — download link: ${link}]`;
      }
    }
  }
  return `[Attachment: ${fallbackName} (Gateway path: ${resourcePath}; temporary link unavailable)]`;
}

/** Extracts valid `gw://<uuid>/<filename>` paths embedded directly inside text. */
export function extractGatewayPathsFromText(text: string): string[] {
  if (!text || !text.includes("gw://")) return [];
  const matches = text.match(/gw:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^\s<>"')\]}]+/gi) ?? [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, "");
    const valid = validateResourcePath(cleaned);
    if (!valid || !isGatewayFilePath(valid) || seen.has(valid)) continue;
    seen.add(valid);
    out.push(valid);
    if (out.length >= MAX_ATTACHMENTS) break;
  }
  return out;
}

/**
 * Validates ownership & disk readability of a `gw://` file, reads its bytes,
 * and uploads it via `multipart/form-data` to the upstream provider's `/files` API.
 */
export async function uploadGatewayFileToProvider(
  gwPath: string,
  ownerId: string,
  provider: OpenAIProviderUploadConfig,
): Promise<{ fileId: string; name: string; size: number; mimeType: string }> {
  const record = getGatewayFileForOwner(gwPath, ownerId);
  if (!record) {
    throw new Error("gateway_file_not_found");
  }
  const filesUrl = normalizeOpenAIFilesUrl(provider.baseUrl, provider.wireApi);
  if (!filesUrl) {
    throw new Error("invalid_files_url");
  }

  const fileData = readGatewayFileBuffer(gwPath);
  const mimeType =
    fileData.mimeType?.split(";")[0]?.trim() || "application/octet-stream";

  const form = new FormData();
  if (provider.wireApi !== "anthropic") {
    form.append("purpose", "user_data");
  }
  form.append(
    "file",
    new Blob([new Uint8Array(fileData.buffer)], { type: mimeType }),
    fileData.name,
  );

  const headers = buildWireHeaders(provider.apiKey, provider.wireApi, false, {
    omitContentType: true,
    enableAnthropicFilesBeta: provider.wireApi === "anthropic",
  });

  if (provider.uploadFn) {
    const uploaded = await provider.uploadFn({ url: filesUrl, headers, form });
    const fileId = nonEmptyString(uploaded?.fileId);
    if (!fileId) {
      throw new Error("provider_upload_missing_file_id");
    }
    return { fileId, name: fileData.name, size: fileData.size, mimeType };
  }

  const res = await fetch(filesUrl, {
    method: "POST",
    headers,
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  const rawText = await res.text();
  if (!res.ok) {
    throw new Error(formatOpenAIHttpError(res.status, rawText));
  }
  const parsedResult = parseCompletionPayload(rawText);
  if (!parsedResult.ok || !parsedResult.value || typeof parsedResult.value !== "object") {
    throw new Error("provider_upload_invalid_json");
  }
  const fileId = nonEmptyString((parsedResult.value as { id?: unknown }).id);
  if (!fileId) {
    throw new Error("provider_upload_missing_file_id");
  }
  return { fileId, name: fileData.name, size: fileData.size, mimeType };
}

export async function hydrateAttachmentsIntoLastUserMessage(
  messages: ChatMessage[],
  attachmentPaths: string[],
  ownerId: string,
  provider?: OpenAIProviderUploadConfig,
): Promise<ChatMessage[]> {
  if (attachmentPaths.length === 0) {
    return messages;
  }

  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx === -1) return messages;

  const textNotes: string[] = [];
  const imageParts: ChatContentPart[] = [];
  const fileParts: ChatContentPart[] = [];
  let remainingTextBudget = MAX_TEXT_CHARS_TOTAL;

  const tryMultipartUpload = async (filePath: string, fallbackName: string): Promise<boolean> => {
    if (!provider) return false;
    try {
      const uploaded = await uploadGatewayFileToProvider(filePath, ownerId, provider);
      fileParts.push({ type: "file", file: { file_id: uploaded.fileId } });
      textNotes.push(
        `[Attached file uploaded to provider: ${uploaded.name} (${uploaded.size} bytes, ${uploaded.mimeType}, file_id: ${uploaded.fileId})]`,
      );
      return true;
    } catch (err) {
      console.warn(
        `[openai] multipart file upload failed for ${fallbackName}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };

  for (const filePath of attachmentPaths) {
    if (!isGatewayFilePath(filePath)) {
      continue;
    }

    const ext = getLowerExtension(filePath);
    const fallbackName = filePath.split("/").pop() ?? filePath;
    if (!getGatewayFileForOwner(filePath, ownerId)) {
      textNotes.push(formatTempLinkNote(filePath, fallbackName, ownerId));
      continue;
    }

    const imageMime = IMAGE_MIME_BY_EXT[ext];

    if (imageMime) {
      let handledImage = false;
      try {
        const dl = await readGatewayImageAsDataUrl(filePath, {
          fallbackMimeType: imageMime,
        });
        imageParts.push({ type: "image_url", image_url: { url: dl.dataUrl } });
        handledImage = true;
      } catch {
        handledImage = await tryMultipartUpload(filePath, fallbackName);
      }
      if (!handledImage) {
        textNotes.push(formatTempLinkNote(filePath, fallbackName, ownerId));
      }
      continue;
    }

    if (TEXT_EXTS.has(ext)) {
      let handledAsText = false;
      try {
        const dl = readGatewayFileBuffer(filePath, MAX_TEXT_BYTES);
        const decoded = decodeUtf8TextIfNonBinary(dl.buffer);
        if (decoded !== null && remainingTextBudget > 0) {
          const maxForFile = Math.min(MAX_TEXT_CHARS_PER_FILE, remainingTextBudget);
          const snippet =
            decoded.length > maxForFile
              ? `${decoded.slice(0, maxForFile)}\n... [truncated, ${decoded.length} total chars]`
              : decoded;
          remainingTextBudget -= Math.min(decoded.length, maxForFile);
          textNotes.push(
            `[File: ${dl.name} (${dl.size} bytes)]\n\`\`\`\n${snippet}\n\`\`\``,
          );
          handledAsText = true;
        }
      } catch {
        // Fall through to multipart upload when oversized or decode fails.
      }
      if (!handledAsText) {
        const uploaded = await tryMultipartUpload(filePath, fallbackName);
        if (!uploaded) {
          textNotes.push(formatTempLinkNote(filePath, fallbackName, ownerId));
        }
      }
      continue;
    }

    const uploaded = await tryMultipartUpload(filePath, fallbackName);
    if (!uploaded) {
      textNotes.push(formatTempLinkNote(filePath, fallbackName, ownerId));
    }
  }

  if (textNotes.length === 0 && imageParts.length === 0 && fileParts.length === 0) {
    return messages;
  }

  const nextMessages = [...messages];
  const target = nextMessages[lastUserIdx];
  if (!target) return messages;
  const origText = typeof target.content === "string" ? target.content : "";
  const combinedText =
    textNotes.length > 0
      ? origText
        ? `${origText}\n\n${textNotes.join("\n\n")}`
        : textNotes.join("\n\n")
      : origText;

  nextMessages[lastUserIdx] =
    imageParts.length > 0 || fileParts.length > 0
      ? {
          role: "user",
          content: [
            { type: "text", text: combinedText || "See attached file(s)." },
            ...imageParts,
            ...fileParts,
          ],
        }
      : { role: "user", content: combinedText };

  return nextMessages;
}

export function buildRosterNote(
  conv: ConversationRow,
  group: GroupRow | null,
  selfAgent?: { id?: string; name?: string },
  opts?: { structuredGroupJson?: boolean },
): string | undefined {
  const parts: string[] = [];
  const label = nonEmptyString(group?.name) ?? nonEmptyString(conv.title);
  const mode = nonEmptyString(conv.mode);
  if (label) {
    parts.push(`Conversation "${label}"${mode ? ` (mode: ${mode})` : ""}.`);
  }

  const rawParticipants = Array.isArray(conv.participants)
    ? conv.participants
    : [];
  const selfId = nonEmptyString(selfAgent?.id)?.toLowerCase();
  const selfName = nonEmptyString(selfAgent?.name);

  const exactHandles: string[] = [];
  const exactOtherNames: string[] = [];
  const participantLabels = rawParticipants
    .map((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const p = entry as { kind?: unknown; ref?: unknown; name?: unknown };
      const name = nonEmptyString(p.name);
      if (!name) return null;
      exactHandles.push(`@${name}`);
      const refLower = nonEmptyString(p.ref)?.toLowerCase();
      const isSelf =
        p.kind === "openai" &&
        ((selfId && refLower === selfId) ||
          (selfName && name.toLowerCase() === selfName.toLowerCase()));
      if (!isSelf) {
        exactOtherNames.push(name);
      }
      const kind = isSelf
        ? "Direct API, you — never tag yourself"
        : p.kind === "openai"
          ? "Direct API"
          : "Agent";
      return `@${name} (${kind})`;
    })
    .filter((item): item is string => item !== null);

  if (participantLabels.length > 0) {
    parts.push(
      `Participants alongside ${env.ownerDisplayName}: ${participantLabels.join(", ")}.`,
    );
  }

  const tagDiscipline = opts?.structuredGroupJson
    ? [
        exactHandles.length > 0
          ? `MANDATORY TAG FORMAT: Exact roster handles are ${exactHandles.join(", ")}.`
          : null,
        `ABBREVIATION RULE: Even if ${env.ownerDisplayName} or prior context refers to a member by an abbreviated or short name, infer the full roster name ONLY when that abbreviation uniquely matches a single member in the roster; if it matches multiple members or none (ambiguous), do NOT guess—set "recipient": null and ask ${env.ownerDisplayName} for clarification.`,
        `STRICT JSON OUTPUT ONLY: You MUST respond with strictly valid JSON only (no markdown code fences, no extra prose outside JSON) matching this exact schema: {"chat_type":"single"|"multiple","messages":[{"recipient":"<exact roster member name or null for Owner-only>","content":"<non-empty message text>"}]}.`,
        `RULES: Use "chat_type": "single" with exactly 1 item in "messages" for a single reply, or "chat_type": "multiple" when sending separate messages to multiple roster members. Each "recipient" must be either null (Owner-only reply) or an exact roster member name from [${exactOtherNames.join(", ")}] (never yourself, never ${env.ownerDisplayName}, never "Owner", never "all" or "@all"). Do NOT prepend "[YourName]:". Never mention "CinemaFlow" in group chat.`,
      ]
        .filter(Boolean)
        .join(" ")
    : [
        exactHandles.length > 0
          ? `MANDATORY TAG FORMAT: Exact roster handles are ${exactHandles.join(", ")}.`
          : null,
        `To hand off work or trigger another agent in this conversation, you MUST output their exact full @Name verbatim from the roster above (live routing triggers ONLY from exact roster tags). Never invent or output shortened @aliases.`,
        `ABBREVIATION RULE: Even if ${env.ownerDisplayName} or prior context refers to a member by an abbreviated or short name, infer the full roster name ONLY when that abbreviation uniquely matches a single member in the roster, and output that member's exact full @Name; if it matches multiple members or none (ambiguous), do NOT guess—ask ${env.ownerDisplayName} for clarification without tagging.`,
        `TURN DISCIPLINE: Do NOT prepend "[YourName]:". Tag AT MOST ONE member per reply when passing the baton; never use @all (Owner-only), never tag ${env.ownerDisplayName}, and never tag yourself. Omit @Name when concluding directly to ${env.ownerDisplayName}. Never mention "CinemaFlow" in group chat.`,
      ]
        .filter(Boolean)
        .join(" ");

  const groupRules = nonEmptyString(group?.rules);
  if (groupRules) {
    parts.push(`Group system prompt:\n${groupRules}\n\n${tagDiscipline}`);
  } else if (participantLabels.length > 0) {
    parts.push(tagDiscipline);
  }

  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function extractLastUserMessageText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    if (typeof msg.content === "string") {
      return msg.content.trim();
    }
    if (Array.isArray(msg.content)) {
      return msg.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("\n")
        .trim();
    }
  }
  return "";
}

/**
 * `POST /api/openai/chat`
 * Proxies a non-streaming chat completion for a registered `relay_agents_openai`
 * agent, combining its `system_prompt` with optional conversation context and
 * hydrated Gateway attachments.
 */
const inFlightOpenAiReplies = new Map<
  string,
  Promise<{
    ok: boolean;
    status: number;
    payload: Record<string, unknown>;
  }>
>();

export async function handleOpenAIChat(
  req: Request,
  res: Response,
): Promise<void> {
  const body = (req.body ?? {}) as {
    agent_id?: unknown;
    messages?: unknown;
    conversation_id?: unknown;
    attachment_file_paths?: unknown;
    message_id?: unknown;
    reply_message_id?: unknown;
    stream?: unknown;
  };

  const agentId = nonEmptyString(body.agent_id);
  if (!agentId || !UUID_RE.test(agentId)) {
    res.status(400).json({ error: "invalid_agent_id" });
    return;
  }

  const messages = parseChatMessages(body.messages);
  if (!messages) {
    res.status(400).json({ error: "invalid_messages" });
    return;
  }

  let conversationId: string | undefined;
  if (body.conversation_id !== undefined && body.conversation_id !== null) {
    const rawConvId = nonEmptyString(body.conversation_id);
    if (!rawConvId || !UUID_RE.test(rawConvId)) {
      res.status(400).json({ error: "invalid_conversation_id" });
      return;
    }
    conversationId = rawConvId;
  }

  const attachmentPaths = parseAttachmentFilePaths(
    body.attachment_file_paths,
  );
  if (attachmentPaths === null) {
    res.status(400).json({ error: "invalid_attachment_file_paths" });
    return;
  }

  const auth = getOwnerAuth(req);
  let storedMessagePaths: string[] = [];
  if (body.message_id !== undefined) {
    const msgRow =
      typeof body.message_id === "string" && UUID_RE.test(body.message_id) && conversationId
        ? (db
            .prepare(
              "SELECT id, file_paths FROM relay_openai_messages WHERE id = ? AND conversation_id = ? AND owner_id = ? AND execution_kind = 'chat' AND image_job_id IS NULL",
            )
            .get(body.message_id, conversationId, auth.userId) as
            | { id: string; file_paths?: string | null }
            | undefined)
        : undefined;
    if (!msgRow) {
      res.status(400).json({ error: "invalid_message_id" });
      return;
    }
    if (typeof msgRow.file_paths === "string") {
      try {
        const parsedPaths = JSON.parse(msgRow.file_paths) as unknown;
        if (Array.isArray(parsedPaths)) {
          storedMessagePaths = parsedPaths
            .map((p) => validateResourcePath(p))
            .filter((p): p is string => Boolean(p));
        }
      } catch {
        // ignore malformed file_paths JSON
      }
    }
  }
  let replyMessageId: string | undefined;
  let existingReplyRow:
    | { id: string; status: string; content: string; error: string | null }
    | undefined;
  if (body.reply_message_id !== undefined && body.reply_message_id !== null) {
    const rawReplyId = nonEmptyString(body.reply_message_id);
    const replyRow =
      rawReplyId && UUID_RE.test(rawReplyId) && conversationId
        ? (db
            .prepare(
              `SELECT id, status, content, error
               FROM relay_openai_messages
               WHERE id = ? AND conversation_id = ? AND owner_id = ?
                 AND role = 'agent' AND execution_kind = 'chat'
                 AND LOWER(COALESCE(agent_ref, '')) = LOWER(?)
               LIMIT 1`,
            )
            .get(rawReplyId, conversationId, auth.userId, agentId) as
            | { id: string; status: string; content: string; error: string | null }
            | undefined)
        : undefined;
    if (!replyRow) {
      res.status(400).json({ error: "invalid_reply_message_id" });
      return;
    }
    replyMessageId = replyRow.id;
    existingReplyRow = replyRow;
  }

  const lookup = await fetchOpenAIAgentById(agentId, auth.userId);
  if (lookup.error) {
    res.status(502).json({ error: "db_lookup_failed" });
    return;
  }
  if (!lookup.row) {
    res.status(404).json({ error: "agent_not_found" });
    return;
  }

  const baseUrl = nonEmptyString(lookup.row.base_url);
  const model = nonEmptyString(lookup.row.model);
  const apiKey = nonEmptyString(lookup.row.api_key);
  const wireApi = normalizeOpenAIWireApi(lookup.row.wire_api);
  const agentSystemPrompt = nonEmptyString(lookup.row.system_prompt);

  if (!baseUrl || !model || !apiKey) {
    res.status(400).json({ error: "incomplete_agent_config" });
    return;
  }

  const targetUrl = normalizeOpenAITargetUrl(baseUrl, wireApi);
  if (!targetUrl) {
    res.status(400).json({ error: "invalid_base_url" });
    return;
  }

  let sharedConvPrompt: string | undefined;
  let rosterNote: string | undefined;
  let studioPrefix: string | undefined;
  let studioUpdateNotice: string | undefined;
  let convGroupId: string | undefined;
  let structuredGroupJson = false;
  if (conversationId) {
    const rawConv = db
      .prepare(
        "SELECT id, title, mode, group_id, participants, system_prompt FROM relay_conversations WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1",
      )
      .get(conversationId.toLowerCase(), auth.userId) as
      | {
          id: string;
          title: string;
          mode: string;
          group_id: string | null;
          participants: string;
          system_prompt: string | null;
        }
      | undefined;
    if (!rawConv) {
      res.status(404).json({ error: "conversation_not_found" });
      return;
    }
    let parsedParticipants: unknown = [];
    try {
      parsedParticipants = JSON.parse(rawConv.participants);
    } catch {
      parsedParticipants = [];
    }
    const convRow: ConversationRow = {
      id: rawConv.id,
      title: rawConv.title,
      mode: rawConv.mode,
      group_id: rawConv.group_id,
      participants: Array.isArray(parsedParticipants) ? parsedParticipants : [],
      system_prompt: rawConv.system_prompt,
    };
    sharedConvPrompt = nonEmptyString(convRow.system_prompt);

    let groupRow: GroupRow | null = null;
    const groupId = nonEmptyString(convRow.group_id);
    convGroupId = groupId;
    if (groupId && UUID_RE.test(groupId)) {
      const rawGroup = db
        .prepare(
          "SELECT name, rules FROM relay_groups WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1",
        )
        .get(groupId.toLowerCase(), auth.userId) as GroupRow | undefined;
      if (rawGroup) {
        groupRow = rawGroup;
      }
    }

    const cinemaProj = findCinemaProjectByConversation(conversationId, auth.userId);
    structuredGroupJson = Boolean(convGroupId && !cinemaProj);
    rosterNote = buildRosterNote(
      convRow,
      groupRow,
      {
        id: agentId,
        name: nonEmptyString(lookup.row.name),
      },
      { structuredGroupJson },
    );

    if (cinemaProj) {
      const ownerMessage = extractLastUserMessageText(messages);
      if (ownerMessage) {
        const analysis = await analyzeAndMergeOwnerMessageToRules({
          projectId: cinemaProj.project_id,
          ownerId: auth.userId,
          ownerMessage,
          conversationId,
          logToChat: false,
        });
        if (analysis.updated && analysis.summaryVi) {
          studioUpdateNotice = `[Note: The Owner's latest directive has been saved to the project production rules (${analysis.summaryVi}). Confirm this naturally in your reply to the Owner without referencing internal system files or agent roster topology.]`;
        }
      }
      const builtPrefix = await buildStudioLlmPrefix(
        cinemaProj.project_id,
        auth.userId,
      );
      if (builtPrefix) {
        studioPrefix = builtPrefix;
      }
    }
  }

  const combinedSystemPrompt = [
    studioPrefix,
    studioUpdateNotice,
    agentSystemPrompt,
    sharedConvPrompt,
    rosterNote,
  ]
    .filter(Boolean)
    .join("\n\n---\n\n");

  const inlineUserPaths = extractGatewayPathsFromText(
    extractLastUserMessageText(messages),
  );
  const mergedAttachmentPaths: string[] = [];
  const seenAttPaths = new Set<string>();
  for (const p of [...attachmentPaths, ...storedMessagePaths, ...inlineUserPaths]) {
    if (seenAttPaths.has(p)) continue;
    seenAttPaths.add(p);
    mergedAttachmentPaths.push(p);
    if (mergedAttachmentPaths.length >= MAX_ATTACHMENTS) break;
  }

  const hydratedMessages = await hydrateAttachmentsIntoLastUserMessage(
    messages,
    mergedAttachmentPaths,
    auth.userId,
    { baseUrl, apiKey, wireApi },
  );

  const finalMessages: ChatMessage[] = combinedSystemPrompt
    ? [{ role: "system", content: combinedSystemPrompt }, ...hydratedMessages]
    : hydratedMessages;

  const verboseProject = conversationId
    ? findCinemaProjectByConversation(conversationId, auth.userId) : null;
  const verboseExchangeId = randomUUID();
  if (conversationId && typeof body.message_id === "string") {
    linkProductionExchange(conversationId, auth.userId, body.message_id, verboseExchangeId);
  }
  if (verboseProject) {
    appendProductionVerbose(verboseProject.project_id, {
      ts: new Date().toISOString(), type: "chat_request", conversationId, exchangeId: verboseExchangeId,
      request: { targetUrl, wireApi, model, messages: finalMessages },
    });
  }
  const streaming = body.stream === true;
  const writeEvent = (event: string, data: unknown) => {
    if (!res.destroyed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const sendReplyPayload = (statusCode: number, payload: Record<string, unknown>, emitDelta?: string) => {
    if (res.destroyed) return;
    if (streaming) {
      if (emitDelta) writeEvent("delta", { text: emitDelta });
      writeEvent("done", payload);
      res.end();
    } else {
      res.status(statusCode).json(payload);
    }
  };
  if (streaming) {
    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
  }

  if (existingReplyRow?.status === "done" && existingReplyRow.content.trim()) {
    sendReplyPayload(200, { content: existingReplyRow.content, error: null, verbose_exchange_id: null });
    return;
  }
  if (replyMessageId) {
    const existingInFlight = inFlightOpenAiReplies.get(replyMessageId);
    if (existingInFlight) {
      const outcome = await existingInFlight;
      sendReplyPayload(outcome.status, outcome.payload);
      return;
    }
  }

  const disconnected = new AbortController();
  // When a persisted reply_message_id is attached, keep the upstream call running
  // even if the browser SSE connection drops so the late reply can be saved.
  const onClose = () => {
    if (!replyMessageId) disconnected.abort();
  };
  if (streaming) {
    res.on("close", onClose);
  }

  const runChat = async (): Promise<{ ok: boolean; status: number; payload: Record<string, unknown>; delta?: string }> => {
    const result = await fetchOpenAIChatStreamed({
      targetUrl,
      apiKey,
      model,
      wireApi,
      messages: finalMessages,
      idleTimeoutMs: 300_000,
      responseFormatJson: structuredGroupJson,
      requireStreamCompletion: structuredGroupJson,
      ...(streaming ? {
        signal: disconnected.signal,
        ...(structuredGroupJson ? {} : { onTextDelta: (text: string) => writeEvent("delta", { text }) }),
        onProgress: () => writeEvent("progress", {}),
      } : {}),
    }).finally(() => res.off("close", onClose));

    if (conversationId) {
      const project = findCinemaProjectByConversation(conversationId, auth.userId);
      if (project) {
        appendProductionVerbose(project.project_id, {
          ts: new Date().toISOString(), type: "chat_exchange", conversationId, exchangeId: verboseExchangeId,
          request: { targetUrl, wireApi, model, messages: finalMessages }, response: result,
        });
      }
    }

    const persistReplyOutcome = (
      status: "done" | "failed",
      content: string | null,
      errorText: string | null,
    ) => {
      if (!replyMessageId || !conversationId) return;
      if (status === "done" && content) {
        db.prepare(
          `UPDATE relay_openai_messages
           SET status = 'done', content = ?, error = NULL
           WHERE id = ? AND conversation_id = ? AND owner_id = ? AND status != 'done'`,
        ).run(content, replyMessageId, conversationId, auth.userId);
      } else {
        db.prepare(
          `UPDATE relay_openai_messages
           SET status = 'failed', error = ?
           WHERE id = ? AND conversation_id = ? AND owner_id = ? AND status != 'done'`,
        ).run(errorText ?? "upstream_error", replyMessageId, conversationId, auth.userId);
      }
    };

    if (!result.ok) {
      if (result.isTimeout) {
        console.error(
          `openai chat timeout after 300s: host=${new URL(targetUrl).host} model=${model}`,
        );
      }
      const errMsg = result.isTimeout
        ? "timeout_300s"
        : result.error === "empty_openai_reply"
          ? "empty_reply"
          : result.message;
      persistReplyOutcome("failed", null, errMsg);
      return {
        ok: false,
        status: 502,
        payload: { content: null, verbose_exchange_id: verboseExchangeId, error: errMsg },
      };
    }

    if (structuredGroupJson && convGroupId) {
      const roster = loadGroupRoster({
        groupId: convGroupId,
        ownerId: auth.userId,
        conversationId,
      });
      const validation = validateStructuredGroupPayload({
        raw: result.content,
        roster,
        selfId: agentId,
        selfName: nonEmptyString(lookup.row?.name),
        forbiddenOwnerNames: [env.ownerDisplayName],
      });
      if (!validation.ok) {
        persistReplyOutcome("failed", null, validation.error);
        return {
          ok: false,
          status: 502,
          payload: { content: null, error: validation.error, verbose_exchange_id: verboseExchangeId },
        };
      }

      persistReplyOutcome("done", validation.combinedContent, null);
      return {
        ok: true,
        status: 200,
        delta: validation.combinedContent,
        payload: {
          content: validation.combinedContent,
          chat_type: validation.chat_type,
          messages: validation.messages,
          error: null,
          verbose_exchange_id: verboseExchangeId,
        },
      };
    }

    if (convGroupId && CINEMAFLOW_BAN_RE.test(result.content)) {
      persistReplyOutcome("failed", null, "cinemaflow_forbidden_in_group");
      return {
        ok: false,
        status: 502,
        payload: {
          content: null,
          error: "cinemaflow_forbidden_in_group",
          verbose_exchange_id: verboseExchangeId,
        },
      };
    }

    persistReplyOutcome("done", result.content, null);
    return {
      ok: true,
      status: 200,
      payload: { content: result.content, error: null, verbose_exchange_id: verboseExchangeId },
    };
  };

  const promise = runChat();
  if (replyMessageId) {
    inFlightOpenAiReplies.set(replyMessageId, promise);
  }
  try {
    const outcome = await promise;
    sendReplyPayload(outcome.status, outcome.payload, outcome.delta);
  } finally {
    if (replyMessageId && inFlightOpenAiReplies.get(replyMessageId) === promise) {
      inFlightOpenAiReplies.delete(replyMessageId);
    }
  }
}
