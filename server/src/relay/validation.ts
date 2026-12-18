import { isGatewayFilePath } from "../files.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOOSE_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_REL_PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SAFE_IDENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const MAX_RESULT_META_LENGTH = 256;
const PROGRESS_COMMAND_RE =
  /^\/progress\s+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export type NotifyKind = "notify" | "error_report" | "question";
export const NOTIFY_KINDS: readonly NotifyKind[] = [
  "notify",
  "error_report",
  "question",
];

/**
 * Parses and validates optional `X-Muse-Id` metadata.
 * Missing or blank values normalize to `null` for backwards compatibility;
 * non-empty invalid UUID strings fail closed with `"invalid_muse_id"`.
 */
export function parseMuseIdHeader(
  raw: unknown,
): { ok: true; museId: string | null } | { ok: false; error: "invalid_muse_id" } {
  if (raw === undefined || raw === null) {
    return { ok: true, museId: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid_muse_id" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, museId: null };
  }
  if (!LOOSE_UUID_RE.test(trimmed)) {
    return { ok: false, error: "invalid_muse_id" };
  }
  return { ok: true, museId: trimmed.toLowerCase() };
}

/**
 * Best-effort normalizer for optional result metadata (`X-Worker-Chat-Id`,
 * `X-Runner-Id`). Strips ASCII control characters, trims whitespace, caps
 * length at 256 chars, and returns `null` for non-strings or empty values.
 */
export function normalizeResultMetaValue(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned) return null;
  const capped = cleaned.slice(0, MAX_RESULT_META_LENGTH).trim();
  return capped.length > 0 ? capped : null;
}

export type PatchDirection = "upgrade" | "downgrade" | "rollback";

export interface PatchManifest {
  patch_id: string;
  recipient_id: string;
  version_seq: number;
  semver: string;
  direction: PatchDirection;
  target_patch_seq?: number | null;
  target_semver?: string | null;
  issued_at: string;
  expires_at: string;
  nonce: string;
  operations: Record<string, unknown>[];
  artifact_sha256?: string | null;
}

export interface ReplyToMeta {
  message_id?: string;
  sender: string;
  excerpt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label = "param",
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`Unknown ${label}: ${key}`);
    }
  }
}

export function isValidFilePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value === value.trim() && isGatewayFilePath(value);
}

function readPrompt(params: Record<string, unknown>): string {
  const prompt = params["prompt"];
  if (typeof prompt !== "string") throw new Error("prompt must be a string");
  const trimmed = prompt.trim();
  if (trimmed.length < 1 || trimmed.length > 4000) {
    throw new Error("prompt must be 1-4000 characters");
  }
  return trimmed;
}

function readAspectRatio(
  params: Record<string, unknown>,
  allowed: string[],
  fallback: string,
): string {
  const value = params["aspect_ratio"] ?? fallback;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`aspect_ratio must be one of: ${allowed.join(", ")}`);
  }
  return value;
}

function readIntInRange(
  params: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = params[key] ?? fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(`${key} must be an integer ${min}-${max}`);
  }
  return value;
}

function readMediaType(params: Record<string, unknown>): string {
  const value = params["media_type"] ?? "auto";
  if (
    typeof value !== "string" ||
    !["auto", "none", "image", "video"].includes(value)
  ) {
    throw new Error("media_type must be one of: auto, none, image, video");
  }
  return value;
}

function readResourceType(params: Record<string, unknown>): string {
  const value = params["resource_type"] ?? readMediaType(params);
  if (
    typeof value !== "string" ||
    !["auto", "none", "image", "video", "document", "archive"].includes(value)
  ) {
    throw new Error(
      "resource_type must be one of: auto, none, image, video, document, archive",
    );
  }
  return value;
}

function readOutputFormat(params: Record<string, unknown>): string {
  const value = params["output_format"] ?? "auto";
  if (
    typeof value !== "string" ||
    !["auto", "md", "txt", "csv", "docx", "xlsx", "zip"].includes(value)
  ) {
    throw new Error(
      "output_format must be one of: auto, md, txt, csv, docx, xlsx, zip",
    );
  }
  return value;
}

function readThreadId(params: Record<string, unknown>): string | null {
  const value = params["thread_id"] ?? null;
  if (value === null) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new Error(
      "thread_id must be 1-64 letters, digits, hyphens or underscores",
    );
  }
  return value;
}

function readCommand(
  params: Record<string, unknown>,
  allowed: readonly string[],
): string | undefined {
  if (params["command"] === undefined) return undefined;
  const val = params["command"];
  if (typeof val !== "string" || !allowed.includes(val)) {
    throw new Error(
      `command must be ${allowed.map((c) => `'${c}'`).join(" or ")}`,
    );
  }
  return val;
}

function readUsageCommand(params: Record<string, unknown>): string | undefined {
  return readCommand(params, ["usage"]);
}

function readOptionalUuidField(params: Record<string, unknown>, fieldName: string): string | undefined {
  const raw = params[fieldName];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  const clean = raw.trim().toLowerCase();
  if (!LOOSE_UUID_RE.test(clean)) {
    throw new Error(`${fieldName} must be a valid UUID`);
  }
  return clean;
}

function readParentCorrelation(params: Record<string, unknown>): {
  parent_message_id?: string;
  parent_claim_id?: string;
} {
  const parentMessageId = readOptionalUuidField(params, "parent_message_id");
  const parentClaimId = readOptionalUuidField(params, "parent_claim_id");
  if (parentClaimId && !parentMessageId) {
    throw new Error("parent_claim_id requires parent_message_id");
  }
  return {
    ...(parentMessageId ? { parent_message_id: parentMessageId } : {}),
    ...(parentClaimId ? { parent_claim_id: parentClaimId } : {}),
  };
}

function readReferenceFilePaths(
  params: Record<string, unknown>,
  maxItems: number,
): string[] | undefined {
  if (params["reference_file_paths"] === undefined) return undefined;
  const value = params["reference_file_paths"];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(
      `reference_file_paths must be an array of at most ${maxItems} paths`,
    );
  }
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error("reference_file_paths items must be strings");
    }
    if (!isValidFilePath(item)) {
      throw new Error(
        "reference_file_paths must be valid gw:// gateway file paths",
      );
    }
    paths.push(item);
  }
  return paths.length > 0 ? paths : undefined;
}

function readReplyTo(params: Record<string, unknown>): ReplyToMeta | undefined {
  const raw = params["reply_to"];
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new Error("reply_to must be an object");
  rejectUnknownKeys(raw, ["message_id", "sender", "excerpt"]);

  const rawSender = raw["sender"];
  if (typeof rawSender !== "string") {
    throw new Error("reply_to.sender must be a string");
  }
  const sender = rawSender.replace(/\s+/g, " ").trim();
  if (sender.length < 1 || sender.length > 64) {
    throw new Error("reply_to.sender must be 1-64 characters");
  }

  const rawExcerpt = raw["excerpt"];
  if (typeof rawExcerpt !== "string") {
    throw new Error("reply_to.excerpt must be a string");
  }
  const excerpt = rawExcerpt.replace(/\s+/g, " ").trim();
  if (excerpt.length < 1 || excerpt.length > 400) {
    throw new Error("reply_to.excerpt must be 1-400 characters");
  }

  let messageId: string | undefined;
  if (raw["message_id"] !== undefined) {
    const rawId = raw["message_id"];
    if (typeof rawId !== "string") {
      throw new Error("reply_to.message_id must be a string");
    }
    const trimmedId = rawId.trim();
    if (trimmedId.length < 1 || trimmedId.length > 128) {
      throw new Error("reply_to.message_id must be 1-128 characters");
    }
    messageId = trimmedId;
  }

  return {
    ...(messageId ? { message_id: messageId } : {}),
    sender,
    excerpt,
  };
}

/** Validates action and params for a relay message submission. */
export function validateParams(
  action: unknown,
  params: unknown,
): {
  action: "chat" | "image" | "video" | "command";
  params: Record<string, unknown>;
} {
  if (!isRecord(params)) throw new Error("params must be an object");

  if (action === "command") {
    rejectUnknownKeys(params, ["command", "prompt", "thread_id"]);
    const command = readCommand(params, [
      "usage",
      "version",
      "stop",
      "new",
      "watcher",
      "progress",
    ]);
    if (!command) {
      throw new Error(
        "command must be 'usage', 'version', 'stop', 'new', 'watcher', or 'progress'",
      );
    }
    let prompt: string;
    if (command === "progress") {
      if (params["prompt"] === undefined) {
        throw new Error("prompt must be '/progress <uuid>'");
      }
      const rawPrompt = readPrompt(params);
      const match = PROGRESS_COMMAND_RE.exec(rawPrompt);
      if (!match || !match[1]) {
        throw new Error("prompt must be '/progress <uuid>'");
      }
      prompt = `/progress ${match[1].toLowerCase()}`;
    } else {
      const expectedPrompt = `/${command}`;
      prompt =
        params["prompt"] === undefined ? expectedPrompt : readPrompt(params);
      if (prompt !== expectedPrompt) {
        throw new Error(`prompt must be '${expectedPrompt}'`);
      }
    }
    return {
      action,
      params: {
        command,
        prompt,
        thread_id: readThreadId(params),
      },
    };
  }

  if (action === "chat") {
    rejectUnknownKeys(params, [
      "prompt",
      "thread_id",
      "media_type",
      "resource_type",
      "output_format",
      "aspect_ratio",
      "count",
      "duration_seconds",
      "reference_file_paths",
      "command",
      "reply_to",
      "parent_message_id",
      "parent_claim_id",
    ]);
    const resourceType = readResourceType(params);
    const filePaths = readReferenceFilePaths(params, 4);
    const command = readUsageCommand(params);
    const replyTo = readReplyTo(params);
    const parentCorrelation = readParentCorrelation(params);
    return {
      action,
      params: {
        prompt: readPrompt(params),
        thread_id: readThreadId(params),
        media_type: ["auto", "none", "image", "video"].includes(resourceType)
          ? resourceType
          : "auto",
        resource_type: resourceType,
        output_format: readOutputFormat(params),
        aspect_ratio: readAspectRatio(
          params,
          ["9:16", "16:9", "1:1", "4:5", "3:4"],
          "9:16",
        ),
        count: readIntInRange(params, "count", 1, 1, 4),
        duration_seconds: readIntInRange(params, "duration_seconds", 8, 4, 10),
        ...(filePaths ? { reference_file_paths: filePaths } : {}),
        ...(command ? { command } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...parentCorrelation,
      },
    };
  }

  if (action === "image") {
    rejectUnknownKeys(params, [
      "prompt",
      "aspect_ratio",
      "count",
      "reference_file_paths",
      "thread_id",
      "reply_to",
      "parent_message_id",
      "parent_claim_id",
    ]);
    const filePaths = readReferenceFilePaths(params, 4);
    const replyTo = readReplyTo(params);
    const parentCorrelation = readParentCorrelation(params);
    return {
      action,
      params: {
        prompt: readPrompt(params),
        thread_id: readThreadId(params),
        aspect_ratio: readAspectRatio(
          params,
          ["9:16", "16:9", "1:1", "4:5", "3:4"],
          "9:16",
        ),
        count: readIntInRange(params, "count", 1, 1, 4),
        ...(filePaths ? { reference_file_paths: filePaths } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...parentCorrelation,
      },
    };
  }

  if (action === "video") {
    rejectUnknownKeys(params, [
      "prompt",
      "aspect_ratio",
      "duration_seconds",
      "video_mode",
      "reference_file_paths",
      "thread_id",
      "reply_to",
      "parent_message_id",
      "parent_claim_id",
    ]);
    const rawVideoMode = params.video_mode;
    if (
      rawVideoMode !== undefined &&
      rawVideoMode !== "frames" &&
      rawVideoMode !== "ingredients"
    ) {
      throw new Error("video_mode must be 'frames' or 'ingredients'");
    }
    const videoMode = rawVideoMode ?? "ingredients";
    const filePaths = readReferenceFilePaths(params, videoMode === "frames" ? 2 : 5);
    const replyTo = readReplyTo(params);
    const parentCorrelation = readParentCorrelation(params);
    return {
      action,
      params: {
        prompt: readPrompt(params),
        thread_id: readThreadId(params),
        aspect_ratio: readAspectRatio(params, ["9:16", "16:9"], "9:16"),
        duration_seconds: readIntInRange(params, "duration_seconds", 8, 4, 10),
        ...(rawVideoMode !== undefined ? { video_mode: rawVideoMode } : {}),
        ...(filePaths ? { reference_file_paths: filePaths } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...parentCorrelation,
      },
    };
  }

  throw new Error("action must be 'chat', 'image', 'video' or 'command'");
}

/** Validates per-recipient `reference_file_paths_by_recipient` map. */
export function parseReferenceFilePathsByRecipient(
  raw: unknown,
): Record<string, string[]> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    throw new Error("reference_file_paths_by_recipient must be an object");
  }
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!LOOSE_UUID_RE.test(key)) {
      throw new Error(
        "reference_file_paths_by_recipient keys must be UUIDs",
      );
    }
    if (!Array.isArray(value) || value.length > 4) {
      throw new Error(
        "reference_file_paths_by_recipient values must be arrays of at most 4 paths",
      );
    }
    const paths: string[] = [];
    for (const item of value) {
      if (!isValidFilePath(item)) {
        throw new Error(
          "reference_file_paths_by_recipient items must be valid gw:// gateway file paths",
        );
      }
      paths.push(item);
    }
    out[key.toLowerCase()] = paths;
  }
  return out;
}

/** Prepends a single-line quote header when `reply_to` metadata is present. */
export function prependReplyQuote(
  prompt: string,
  replyTo: ReplyToMeta | undefined,
): string {
  if (!replyTo) return prompt;
  return `[Replying to ${replyTo.sender}: "${replyTo.excerpt}"]\n${prompt}`;
}

export type ValidatedResultBody =
  | {
      message_id: string;
      claim_id: string;
      status: "done" | "failed";
      output: Record<string, unknown>;
      error: string | null;
    }
  | {
      message_id: string;
      claim_id: string;
      status: "progress";
      seq: number;
      need_extend_lease: boolean;
      output: Record<string, unknown>;
    }
  | {
      message_id: string;
      claim_id: null;
      status: "notify";
      recipient: string;
      thread_id: string | null;
      kind: NotifyKind;
      text: string;
      dedup_key: string;
    };

function parseResultOutput(rawOutputInput: unknown): {
  file_paths: string[];
  notes: string | null;
  text: string | null;
} {
  const rawOutput = rawOutputInput ?? {};
  if (!isRecord(rawOutput)) throw new Error("output must be an object");
  rejectUnknownKeys(rawOutput, ["file_paths", "notes", "text"]);
  const rawPaths = rawOutput["file_paths"] ?? [];
  if (!Array.isArray(rawPaths) || rawPaths.length > 8) {
    throw new Error("output.file_paths must be an array of at most 8 paths");
  }
  const filePaths: string[] = [];
  for (const item of rawPaths) {
    if (!isValidFilePath(item)) {
      throw new Error(
        "output.file_paths must be valid gw:// gateway file paths",
      );
    }
    filePaths.push(item);
  }
  const notes = rawOutput["notes"] ?? null;
  if (notes !== null && (typeof notes !== "string" || notes.length > 2000)) {
    throw new Error("output.notes must be a string of at most 2000 characters");
  }
  const text = rawOutput["text"] ?? null;
  if (text !== null && (typeof text !== "string" || text.length > 8000)) {
    throw new Error("output.text must be a string of at most 8000 characters");
  }
  return { file_paths: filePaths, notes, text };
}

/**
 * Validates a `submit_result` request body for final (`done`/`failed`),
 * multi-submit (`progress`), or proactive (`notify`) deliveries.
 * Ownership and claim binding are checked atomically inside `submitResult`.
 */
export function validateResultBody(body: unknown): ValidatedResultBody {
  if (!isRecord(body)) throw new Error("body must be an object");

  const status = body["status"];
  if (
    status !== "done" &&
    status !== "failed" &&
    status !== "progress" &&
    status !== "notify"
  ) {
    throw new Error(
      "status must be 'done', 'failed', 'progress', or 'notify'",
    );
  }

  const rawMessageId = body["message_id"];
  if (typeof rawMessageId !== "string" || rawMessageId.trim().length < 1) {
    throw new Error("message_id is required");
  }
  const messageId = rawMessageId.trim().toLowerCase();

  if (status === "notify") {
    rejectUnknownKeys(body, [
      "message_id",
      "claim_id",
      "status",
      "recipient",
      "thread_id",
      "kind",
      "text",
      "dedup_key",
    ]);
    if (!LOOSE_UUID_RE.test(messageId)) {
      throw new Error("message_id must be a valid UUID");
    }
    const rawClaimId = body["claim_id"];
    if (rawClaimId !== undefined && rawClaimId !== null) {
      throw new Error("claim_id must be null when status is 'notify'");
    }
    const rawRecipient = body["recipient"];
    if (
      typeof rawRecipient !== "string" ||
      rawRecipient.trim().length < 1 ||
      rawRecipient.trim().length > 128
    ) {
      throw new Error("recipient is required");
    }
    const rawKind = body["kind"];
    if (
      typeof rawKind !== "string" ||
      !NOTIFY_KINDS.includes(rawKind as NotifyKind)
    ) {
      throw new Error("kind must be 'notify', 'error_report', or 'question'");
    }
    const rawText = body["text"];
    if (
      typeof rawText !== "string" ||
      rawText.trim().length < 1 ||
      rawText.length > 8000
    ) {
      throw new Error(
        "text must be a non-empty string of at most 8000 characters",
      );
    }
    const rawDedupKey = body["dedup_key"];
    if (
      typeof rawDedupKey !== "string" ||
      /[\u0000-\u001f\u007f]/.test(rawDedupKey) ||
      rawDedupKey.trim().length < 1 ||
      rawDedupKey.trim().length > 256
    ) {
      throw new Error(
        "dedup_key must be a non-empty string of at most 256 characters without control characters",
      );
    }
    return {
      message_id: messageId,
      claim_id: null,
      status: "notify",
      recipient: rawRecipient.trim().toLowerCase(),
      thread_id: readThreadId(body),
      kind: rawKind as NotifyKind,
      text: rawText.trim(),
      dedup_key: rawDedupKey.trim(),
    };
  }

  const rawClaimId = body["claim_id"];
  if (typeof rawClaimId !== "string" || rawClaimId.trim().length < 1) {
    throw new Error("claim_id is required");
  }
  const claimId = rawClaimId.trim().toLowerCase();

  if (status === "progress") {
    rejectUnknownKeys(body, [
      "message_id",
      "claim_id",
      "status",
      "seq",
      "need_extend_lease",
      "output",
    ]);
    if (!LOOSE_UUID_RE.test(messageId)) {
      throw new Error("message_id must be a valid UUID");
    }
    if (!LOOSE_UUID_RE.test(claimId)) {
      throw new Error("claim_id must be a valid UUID");
    }
    const rawSeq = body["seq"];
    if (
      typeof rawSeq !== "number" ||
      !Number.isInteger(rawSeq) ||
      rawSeq < 1
    ) {
      throw new Error("seq must be an integer >= 1");
    }
    const rawExtend = body["need_extend_lease"];
    if (rawExtend !== undefined && typeof rawExtend !== "boolean") {
      throw new Error("need_extend_lease must be a boolean");
    }
    return {
      message_id: messageId,
      claim_id: claimId,
      status: "progress",
      seq: rawSeq,
      need_extend_lease: rawExtend ?? false,
      output: parseResultOutput(body["output"]),
    };
  }

  rejectUnknownKeys(body, [
    "message_id",
    "claim_id",
    "status",
    "output",
    "error",
    "error_code",
  ]);
  const output = parseResultOutput(body["output"]);

  const rawError = body["error"];
  if (
    rawError !== undefined &&
    rawError !== null &&
    (typeof rawError !== "string" || rawError.length > 2000)
  ) {
    throw new Error("error must be a string of at most 2000 characters");
  }
  const rawErrorCode = body["error_code"];
  if (
    rawErrorCode !== undefined &&
    rawErrorCode !== null &&
    (typeof rawErrorCode !== "string" || rawErrorCode.length > 2000)
  ) {
    throw new Error("error_code must be a string of at most 2000 characters");
  }
  const error =
    typeof rawError === "string" && rawError.length > 0
      ? rawError
      : typeof rawErrorCode === "string" && rawErrorCode.length > 0
        ? rawErrorCode
        : null;
  if (status === "failed" && !error) {
    throw new Error("error is required when status is 'failed'");
  }

  return {
    message_id: messageId,
    claim_id: claimId,
    status,
    output,
    error,
  };
}

function assertIntegersOnly(value: unknown, path = "manifest"): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(
        `${path} must use integer numbers only (floats are not allowed)`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertIntegersOnly(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      assertIntegersOnly(v, `${path}.${k}`);
    }
  }
}

function isSafeRelativePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (!SAFE_REL_PATH_RE.test(raw)) return false;
  if (
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.includes("..") ||
    raw.includes("\\")
  ) {
    return false;
  }
  return true;
}

function validateOperation(op: unknown, index: number): void {
  if (!isRecord(op)) {
    throw new Error(`operations[${index}] must be an object`);
  }
  const type = op["type"];
  if (typeof type !== "string") {
    throw new Error(`operations[${index}].type must be a string`);
  }

  if (type === "replace_text") {
    rejectUnknownKeys(
      op,
      ["type", "path", "old_text", "new_text", "expected_count"],
      "manifest field",
    );
    if (!isSafeRelativePath(op["path"])) {
      throw new Error(
        `operations[${index}].path must be a safe relative path`,
      );
    }
    const oldText = op["old_text"];
    const newText = op["new_text"];
    if (
      typeof oldText !== "string" ||
      oldText.length < 1 ||
      oldText.length > 8000
    ) {
      throw new Error(`operations[${index}].old_text must be 1-8000 characters`);
    }
    if (typeof newText !== "string" || newText.length > 8000) {
      throw new Error(
        `operations[${index}].new_text must be a string of at most 8000 characters`,
      );
    }
    if (op["expected_count"] !== undefined) {
      const cnt = op["expected_count"];
      if (
        typeof cnt !== "number" ||
        !Number.isInteger(cnt) ||
        cnt < 1 ||
        cnt > 100
      ) {
        throw new Error(
          `operations[${index}].expected_count must be an integer 1-100`,
        );
      }
    }
    return;
  }

  if (type === "update_package_file") {
    rejectUnknownKeys(
      op,
      ["type", "path", "content", "artifact_member", "sha256"],
      "manifest field",
    );
    if (!isSafeRelativePath(op["path"])) {
      throw new Error(
        `operations[${index}].path must be a safe relative path`,
      );
    }
    const hasContent = op["content"] !== undefined;
    const hasMember = op["artifact_member"] !== undefined;
    if (!hasContent && !hasMember) {
      throw new Error(
        `operations[${index}] must specify content or artifact_member`,
      );
    }
    if (
      hasContent &&
      (typeof op["content"] !== "string" || op["content"].length > 100_000)
    ) {
      throw new Error(
        `operations[${index}].content must be a string of at most 100000 characters`,
      );
    }
    if (hasMember && !isSafeRelativePath(op["artifact_member"])) {
      throw new Error(
        `operations[${index}].artifact_member must be a safe relative path`,
      );
    }
    if (
      op["sha256"] !== undefined &&
      (typeof op["sha256"] !== "string" || !SHA256_RE.test(op["sha256"]))
    ) {
      throw new Error(
        `operations[${index}].sha256 must be a 64-hex SHA-256 digest`,
      );
    }
    return;
  }

  if (type === "set_cron_interval") {
    rejectUnknownKeys(
      op,
      ["type", "target", "interval_seconds"],
      "manifest field",
    );
    if (typeof op["target"] !== "string" || !SAFE_IDENT_RE.test(op["target"])) {
      throw new Error(
        `operations[${index}].target must be 1-64 safe characters`,
      );
    }
    const interval = op["interval_seconds"];
    if (
      typeof interval !== "number" ||
      !Number.isInteger(interval) ||
      interval < 60 ||
      interval > 86_400
    ) {
      throw new Error(
        `operations[${index}].interval_seconds must be an integer 60-86400`,
      );
    }
    return;
  }

  if (type === "run_test") {
    rejectUnknownKeys(op, ["type", "suite"], "manifest field");
    if (typeof op["suite"] !== "string" || !SAFE_IDENT_RE.test(op["suite"])) {
      throw new Error(
        `operations[${index}].suite must be 1-64 safe characters`,
      );
    }
    return;
  }

  if (type === "apply_prompt") {
    rejectUnknownKeys(op, ["type", "prompt"], "manifest field");
    const prompt = op["prompt"];
    if (
      typeof prompt !== "string" ||
      prompt.trim().length < 1 ||
      prompt.length > 20_000
    ) {
      throw new Error(`operations[${index}].prompt must be 1-20000 characters`);
    }
    return;
  }

  if (type === "rollback") {
    rejectUnknownKeys(
      op,
      ["type", "target_patch_seq", "target_semver"],
      "manifest field",
    );
    const hasSeq =
      op["target_patch_seq"] !== undefined && op["target_patch_seq"] !== null;
    const hasVer =
      op["target_semver"] !== undefined && op["target_semver"] !== null;
    if (!hasSeq && !hasVer) {
      throw new Error(
        `operations[${index}] rollback must specify target_patch_seq or target_semver`,
      );
    }
    if (hasSeq) {
      const seq = op["target_patch_seq"];
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
        throw new Error(
          `operations[${index}].target_patch_seq must be an integer >= 0`,
        );
      }
    }
    if (
      hasVer &&
      (typeof op["target_semver"] !== "string" ||
        !SEMVER_RE.test(op["target_semver"]))
    ) {
      throw new Error(
        `operations[${index}].target_semver must be a valid semantic version`,
      );
    }
    return;
  }

  throw new Error(`operations[${index}].type is not allowlisted`);
}

/** Compares two semantic version core tuples (`major.minor.patch`). */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const core = (v.split("-")[0] ?? "").split("+")[0] ?? "";
    return core.split(".").map((n) => Number(n));
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

/**
 * Returns true when an agent's reported `relay_version` already satisfies
 * the patch target (e.g. already at 1.1.1 for an upgrade to 1.1.1).
 */
export function isVersionAlreadySatisfied(
  direction: PatchDirection,
  semver: string,
  targetSemver: string | null | undefined,
  currentRelayVersion: string | null | undefined,
): boolean {
  const rawVer =
    typeof currentRelayVersion === "string"
      ? currentRelayVersion.trim().replace(/^v(?=\d)/i, "")
      : "";
  if (!rawVer || !SEMVER_RE.test(rawVer)) return false;

  if (direction === "upgrade") {
    return compareSemver(semver, rawVer) <= 0;
  }
  if (direction === "downgrade") {
    return compareSemver(semver, rawVer) >= 0;
  }
  if (direction === "rollback") {
    const target =
      typeof targetSemver === "string" && SEMVER_RE.test(targetSemver.trim())
        ? targetSemver.trim()
        : semver;
    return compareSemver(target, rawVer) === 0;
  }
  return false;
}

/** Validates a patch manifest object against the strict Edge Function schema. */
export function validatePatchManifest(value: unknown): {
  manifest: PatchManifest;
  rawManifest: Record<string, unknown>;
} {
  if (!isRecord(value)) throw new Error("manifest must be an object");
  assertIntegersOnly(value);

  const manifestKeys = [
    "patch_id",
    "recipient_id",
    "version_seq",
    "semver",
    "direction",
    "target_patch_seq",
    "target_semver",
    "issued_at",
    "expires_at",
    "nonce",
    "operations",
    "artifact_sha256",
  ] as const;
  rejectUnknownKeys(value, manifestKeys, "manifest field");
  for (const requiredKey of manifestKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, requiredKey)) {
      throw new Error(`manifest is missing required field: ${requiredKey}`);
    }
  }

  const patchId = value["patch_id"];
  if (typeof patchId !== "string" || !UUID_RE.test(patchId)) {
    throw new Error("patch_id must be a UUID");
  }
  const recipient = value["recipient_id"];
  if (typeof recipient !== "string" || !UUID_RE.test(recipient)) {
    throw new Error("recipient_id must be a UUID");
  }
  const versionSeq = value["version_seq"];
  if (
    typeof versionSeq !== "number" ||
    !Number.isInteger(versionSeq) ||
    versionSeq < 1
  ) {
    throw new Error("version_seq must be an integer >= 1");
  }
  const semver = value["semver"];
  if (typeof semver !== "string" || !SEMVER_RE.test(semver)) {
    throw new Error("semver must be a valid semantic version");
  }
  const direction = value["direction"];
  if (
    direction !== "upgrade" &&
    direction !== "downgrade" &&
    direction !== "rollback"
  ) {
    throw new Error("direction must be 'upgrade', 'downgrade' or 'rollback'");
  }

  let targetPatchSeq: number | null = null;
  if (
    value["target_patch_seq"] !== undefined &&
    value["target_patch_seq"] !== null
  ) {
    const rawTargetSeq = value["target_patch_seq"];
    if (
      typeof rawTargetSeq !== "number" ||
      !Number.isInteger(rawTargetSeq) ||
      rawTargetSeq < 0
    ) {
      throw new Error("target_patch_seq must be an integer >= 0");
    }
    targetPatchSeq = rawTargetSeq;
  }

  let targetSemver: string | null = null;
  if (value["target_semver"] !== undefined && value["target_semver"] !== null) {
    const rawTargetSemver = value["target_semver"];
    if (
      typeof rawTargetSemver !== "string" ||
      !SEMVER_RE.test(rawTargetSemver)
    ) {
      throw new Error("target_semver must be a valid semantic version");
    }
    targetSemver = rawTargetSemver;
  }

  const issuedAt = value["issued_at"];
  const expiresAt = value["expires_at"];
  if (typeof issuedAt !== "string" || Number.isNaN(Date.parse(issuedAt))) {
    throw new Error("issued_at must be an ISO 8601 timestamp");
  }
  if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
    throw new Error("expires_at must be an ISO 8601 timestamp");
  }
  const now = Date.now();
  const expiresMs = Date.parse(expiresAt);
  if (expiresMs <= now) throw new Error("expires_at must be in the future");
  if (expiresMs - now > 7 * 24 * 60 * 60 * 1000) {
    throw new Error("expires_at must be within 7 days");
  }

  const nonce = value["nonce"];
  if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128) {
    throw new Error("nonce must be 8-128 characters");
  }

  const operations = value["operations"];
  if (
    !Array.isArray(operations) ||
    operations.length < 1 ||
    operations.length > 20
  ) {
    throw new Error("operations must be an array of 1-20 items");
  }
  for (let i = 0; i < operations.length; i++) {
    validateOperation(operations[i], i);
  }

  if (direction === "rollback") {
    const hasRollbackOp = operations.some(
      (op) => isRecord(op) && op["type"] === "rollback",
    );
    if (targetPatchSeq === null && targetSemver === null && !hasRollbackOp) {
      throw new Error(
        "rollback manifest must specify target_patch_seq, target_semver, or a rollback operation",
      );
    }
    if (targetSemver !== null && targetSemver !== semver) {
      throw new Error(
        "semver must match target_semver when direction is 'rollback'",
      );
    }
  }

  const artifactSha256 = value["artifact_sha256"] ?? null;
  if (
    artifactSha256 !== null &&
    (typeof artifactSha256 !== "string" || !SHA256_RE.test(artifactSha256))
  ) {
    throw new Error("artifact_sha256 must be null or a SHA-256 hex digest");
  }

  return {
    manifest: {
      patch_id: patchId.toLowerCase(),
      recipient_id: recipient.toLowerCase(),
      version_seq: versionSeq,
      semver,
      direction,
      target_patch_seq: targetPatchSeq,
      target_semver: targetSemver,
      issued_at: issuedAt,
      expires_at: expiresAt,
      nonce,
      operations: operations as Record<string, unknown>[],
      artifact_sha256:
        artifactSha256 === null ? null : artifactSha256.toLowerCase(),
    },
    rawManifest: value,
  };
}

/** Validates a `submit_patch_result` request body. */
export function validatePatchResultBody(body: unknown): {
  patch_id: string;
  claim_id: string;
  status: "applied" | "failed";
  result: Record<string, unknown>;
  error: string | null;
} {
  if (!isRecord(body)) throw new Error("body must be an object");
  const allowed = ["patch_id", "claim_id", "status", "result", "error"];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new Error(`Unknown field: ${key}`);
  }
  const patchId = body["patch_id"];
  const claimId = body["claim_id"];
  const status = body["status"];
  if (typeof patchId !== "string" || !UUID_RE.test(patchId)) {
    throw new Error("patch_id must be a UUID");
  }
  if (typeof claimId !== "string" || !UUID_RE.test(claimId)) {
    throw new Error("claim_id must be a UUID");
  }
  if (status !== "applied" && status !== "failed") {
    throw new Error("status must be 'applied' or 'failed'");
  }
  const result = body["result"] ?? {};
  if (!isRecord(result)) throw new Error("result must be an object");
  const error = body["error"] ?? null;
  if (error !== null && (typeof error !== "string" || error.length > 2000)) {
    throw new Error("error must be a string of at most 2000 characters");
  }
  if (status === "failed" && !error) {
    throw new Error("error is required when status is 'failed'");
  }
  return {
    patch_id: patchId.toLowerCase(),
    claim_id: claimId.toLowerCase(),
    status,
    result,
    error,
  };
}
