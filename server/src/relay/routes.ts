import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { IncomingHttpHeaders } from "node:http";
import multer from "multer";
import { db } from "../db.js";
import { env } from "../env.js";
import { relayEvents } from "../events.js";
import {
  MAX_GATEWAY_FILE_BYTES,
  getGatewayFileById,
  linkGatewayFilesToConversation,
  resolveConversationIdByThread,
  saveGatewayFile,
  streamGatewayFileToResponse,
  verifyGatewayFileQuery,
} from "../files.js";
import { claimPatch, resolvePatchMuse, submitPatchResult } from "./patches.js";
import {
  claimMessage,
  recordMuseClientId,
  resolveMuse,
  submitResult,
  verifyActiveMessageClaim,
  type ResolvedMuse,
  type SubmitResultMeta,
} from "./queue.js";
import { normalizeResultMetaValue, parseMuseIdHeader } from "./validation.js";
import { recordReportedStatus, reportProgress } from "./progress.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const RELAY_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-relay-token, x-patch-token, x-relay-version, x-patch-seq, x-file-name, x-thread-id, x-mime-type, x-message-id, x-claim-id, x-content-sha256, x-worker-chat-id, x-runner-id, x-muse-id, range",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const AUTH_FLOOD_WINDOW_MS = 60_000;
const AUTH_FLOOD_MAX_FAILURES = 30;
const MAX_LONG_POLL_SECONDS = 25;
const failedAuthByIp = new Map<string, number[]>();

let shuttingDown = false;

/** Returns true once graceful relay shutdown has begun. */
export function isRelayShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Transitions the relay HTTP & WebSocket endpoints into graceful shutdown mode:
 * `claim_message` and `claim_patch` immediately reject with 503
 * `{ error: "server_shutting_down" }`, wakes any active long-poll waiters,
 * while `submit_result` and `submit_patch_result` keep accepting in-flight
 * completions during the grace window.
 */
export function beginRelayShutdown(): void {
  shuttingDown = true;
  relayEvents.emitRelayShutdown();
}

function setCorsHeaders(res: Response): void {
  for (const [k, v] of Object.entries(RELAY_CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

function sendJson(res: Response, status: number, body: unknown): void {
  if (res.writableEnded) return;
  setCorsHeaders(res);
  res.status(status).json(body);
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Records an unauthorized attempt from `ip` and returns true when the per-IP
 * flood limit (>30 failures per 60s) is exceeded.
 */
export function recordAuthFailureAndCheckLimit(ip: string): boolean {
  const nowMs = Date.now();
  const cutoff = nowMs - AUTH_FLOOD_WINDOW_MS;

  if (failedAuthByIp.size > 1024) {
    for (const [key, stamps] of failedAuthByIp) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        failedAuthByIp.delete(key);
      } else {
        failedAuthByIp.set(key, fresh);
      }
    }
  }

  const existing = failedAuthByIp.get(ip) ?? [];
  const recent = existing.filter((t) => t > cutoff);
  recent.push(nowMs);
  failedAuthByIp.set(ip, recent);

  return recent.length > AUTH_FLOOD_MAX_FAILURES;
}

export function readSingleHeader(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

export function parseClaimHeaders(headers: IncomingHttpHeaders): {
  relayVersion: string | null;
  patchSeq: number | null;
} {
  const rawVerHeader = (readSingleHeader(headers, "x-relay-version") ?? "").trim();
  const relayVersion = /^[0-9A-Za-z._+-]{1,64}$/.test(rawVerHeader)
    ? rawVerHeader
    : null;

  const rawSeqHeader = (readSingleHeader(headers, "x-patch-seq") ?? "").trim();
  const parsedSeq = /^\d{1,7}$/.test(rawSeqHeader) ? Number(rawSeqHeader) : NaN;
  const patchSeq =
    Number.isInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : null;

  return { relayVersion, patchSeq };
}

/**
 * Extracts and normalizes optional `X-Worker-Chat-Id` and `X-Runner-Id`
 * headers without ever failing a request on malformed optional metadata.
 */
export function parseResultMetaHeaders(headers: IncomingHttpHeaders): {
  workerChatId: string | null;
  runnerId: string | null;
} {
  return {
    workerChatId: normalizeResultMetaValue(
      readSingleHeader(headers, "x-worker-chat-id"),
    ),
    runnerId: normalizeResultMetaValue(
      readSingleHeader(headers, "x-runner-id"),
    ),
  };
}

export function parseMuseIdFromHeaders(
  headers: IncomingHttpHeaders,
): { ok: true; museId: string | null } | { ok: false; error: "invalid_muse_id" } {
  return parseMuseIdHeader(readSingleHeader(headers, "x-muse-id"));
}

/**
 * Emits a structured JSON relay log without ever touching credential headers
 * (`X-Relay-Token`, `X-Patch-Token`, `Authorization`).
 */
export function logRelayEvent(
  event: string,
  fields: Record<string, unknown>,
): void {
  const safeFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const lk = k.toLowerCase();
    if (
      lk.includes("token") ||
      lk === "authorization" ||
      lk === "apikey" ||
      v === undefined
    ) {
      continue;
    }
    safeFields[k] = v;
  }
  console.info(
    JSON.stringify({
      ts: new Date().toISOString(),
      component: "relay",
      event,
      ...safeFields,
    }),
  );
}

function parseJsonBody(
  req: Request,
): { ok: true; value: unknown } | { ok: false } {
  if (typeof req.body === "string") {
    const trimmed = req.body.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false };
    }
  }
  if (req.body !== undefined) {
    return { ok: true, value: req.body };
  }
  return { ok: false };
}

function parseWaitSeconds(bodyValue: unknown): number {
  if (!bodyValue || typeof bodyValue !== "object" || Array.isArray(bodyValue)) {
    return 0;
  }
  const obj = bodyValue as Record<string, unknown>;
  const raw = obj.wait_seconds ?? obj.wait;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(MAX_LONG_POLL_SECONDS, Math.floor(raw));
}

function rejectNonPost(req: Request, res: Response): boolean {
  if (req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.status(204).end();
    return true;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }
  return false;
}

function sendUnauthorized(req: Request, res: Response): void {
  const limited = recordAuthFailureAndCheckLimit(getClientIp(req));
  if (limited) {
    sendJson(res, 429, { error: "too_many_requests" });
    return;
  }
  sendJson(res, 401, { error: "unauthorized" });
}

function inferRequestBaseUrl(req: Request): string | undefined {
  if (env.publicBaseUrl) return env.publicBaseUrl;
  const host = req.get("host")?.trim();
  if (!host) return undefined;
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string" && protoHeader.trim()
      ? protoHeader.split(",")[0]!.trim()
      : req.protocol;
  return `${proto}://${host}`;
}

function decodeHeaderFileName(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return decoded || null;
  } catch {
    return trimmed;
  }
}

function pickOptionalText(
  ...candidates: unknown[]
): { present: boolean; value: string | null; invalidType: boolean } {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== "string") {
      return { present: true, value: null, invalidType: true };
    }
    const trimmed = candidate.trim();
    if (trimmed) {
      return { present: true, value: trimmed, invalidType: false };
    }
  }
  return { present: false, value: null, invalidType: false };
}

const uploadMulter = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_GATEWAY_FILE_BYTES,
    files: 1,
    fields: 10,
    parts: 12,
  },
});
const uploadRawParser = express.raw({
  type: "*/*",
  limit: MAX_GATEWAY_FILE_BYTES,
});
const uploadJsonParser = express.json({
  limit: "150mb",
});

function parseUploadBody(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (req.is("multipart/form-data")) {
    uploadMulter.any()(req, res, next);
    return;
  }
  if (req.is("application/json")) {
    uploadJsonParser(req, res, next);
    return;
  }
  uploadRawParser(req, res, next);
}

interface RelayAuthedRequest extends Request {
  relayMuse?: ResolvedMuse;
  relayMuseId?: string | null;
}

/**
 * Shared long-poll loop for `claim_message` and `claim_patch`: tries an
 * immediate claim, and when `waitSeconds > 0` holds the response until an
 * event fires on `waitForEvent` or the deadline elapses.
 */
async function handleLongPollClaim(
  res: Response,
  waitSeconds: number,
  tryClaim: () => { hit: boolean; status: number; body: Record<string, unknown> },
  waitForEvent: (timeoutMs: number, signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
  const first = tryClaim();
  if (first.hit || waitSeconds <= 0 || shuttingDown) {
    sendJson(res, first.status, first.body);
    return;
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  res.on("close", onClose);

  try {
    const deadlineMs = Date.now() + waitSeconds * 1000;
    while (!ac.signal.aborted && !res.writableEnded) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        sendJson(res, first.status, first.body);
        return;
      }

      const woken = await waitForEvent(remainingMs, ac.signal);
      if (ac.signal.aborted || res.writableEnded) {
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, { error: "server_shutting_down" });
        return;
      }

      const next = tryClaim();
      if (next.hit || !woken) {
        sendJson(res, next.status, next.body);
        return;
      }
    }
  } finally {
    res.removeListener("close", onClose);
  }
}

/**
 * Mounts the Muse black-box HTTP endpoints under `/functions/v1`:
 * - `POST /functions/v1/upload` (octet-stream, multipart/form-data, or JSON base64)
 * - `GET  /functions/v1/files/:id` (HMAC `?exp=&sig=` OR `x-relay-token`)
 * - `POST /functions/v1/claim_message` (supports optional `wait_seconds: 0..25`)
 * - `POST /functions/v1/submit_result`
 * - `POST /functions/v1/claim_patch` (supports optional `wait_seconds: 0..25`)
 * - `POST /functions/v1/submit_patch_result`
 */
export function mountRelayRoutes(app: Express): void {
  const router = express.Router();

  // Mount file upload & download before `express.text({ type: "*/*" })` so
  // binary octet-stream and multipart streams are not consumed as text.
  router.all(
    "/upload",
    (req: Request, res: Response, next: NextFunction) => {
      if (rejectNonPost(req, res)) return;
      const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
      if (!muse) {
        sendUnauthorized(req, res);
        return;
      }
      const parsedMuseId = parseMuseIdFromHeaders(req.headers);
      if (!parsedMuseId.ok) {
        sendJson(res, 400, { error: parsedMuseId.error });
        return;
      }
      (req as RelayAuthedRequest).relayMuse = muse;
      (req as RelayAuthedRequest).relayMuseId = parsedMuseId.museId;
      next();
    },
    parseUploadBody,
    (req: Request, res: Response) => {
      const muse = (req as RelayAuthedRequest).relayMuse;
      const museId = (req as RelayAuthedRequest).relayMuseId ?? null;
      if (!muse) {
        sendUnauthorized(req, res);
        return;
      }

      const headerFilename = decodeHeaderFileName(
        readSingleHeader(req.headers, "x-file-name"),
      );
      const queryFilename =
        typeof req.query.filename === "string" && req.query.filename.trim()
          ? req.query.filename.trim()
          : null;
      const headerThreadId = readSingleHeader(req.headers, "x-thread-id")?.trim();
      const headerMimeType = readSingleHeader(req.headers, "x-mime-type")?.trim();
      const headerMessageId = readSingleHeader(req.headers, "x-message-id");
      const headerClaimId = readSingleHeader(req.headers, "x-claim-id");
      const headerSha256 = readSingleHeader(req.headers, "x-content-sha256");

      let buffer: Buffer | null = null;
      let filename: string | null = null;
      let mimeType: string | undefined;
      let threadId: string | undefined;
      let msgField: ReturnType<typeof pickOptionalText>;
      let claimField: ReturnType<typeof pickOptionalText>;
      let shaField: ReturnType<typeof pickOptionalText>;

      if (req.is("multipart/form-data")) {
        const fields = (
          req.body && typeof req.body === "object" && !Array.isArray(req.body)
            ? req.body
            : {}
        ) as Record<string, unknown>;
        msgField = pickOptionalText(
          fields.message_id,
          headerMessageId,
          req.query.message_id,
        );
        claimField = pickOptionalText(
          fields.claim_id,
          headerClaimId,
          req.query.claim_id,
        );
        shaField = pickOptionalText(
          fields.sha256,
          headerSha256,
          req.query.sha256,
        );

        const files = Array.isArray(req.files)
          ? req.files
          : req.file
            ? [req.file]
            : [];
        const picked = files.find((f) => f.fieldname === "file") ?? files[0];
        if (!picked) {
          if (!msgField.present || !claimField.present) {
            sendJson(res, 400, { error: "missing_claim_binding" });
            return;
          }
          sendJson(res, 400, { error: "missing_file" });
          return;
        }
        buffer = picked.buffer;
        filename =
          (typeof fields.filename === "string" && fields.filename.trim()
            ? fields.filename.trim()
            : null) ??
          headerFilename ??
          queryFilename ??
          (picked.originalname?.trim() || null);
        mimeType =
          (typeof fields.mime_type === "string" && fields.mime_type.trim()
            ? fields.mime_type.trim()
            : undefined) ??
          headerMimeType ??
          (picked.mimetype?.trim() || undefined);
        threadId =
          (typeof fields.thread_id === "string" && fields.thread_id.trim()
            ? fields.thread_id.trim()
            : undefined) ?? headerThreadId;
      } else if (req.is("application/json")) {
        if (
          !req.body ||
          typeof req.body !== "object" ||
          Array.isArray(req.body)
        ) {
          sendJson(res, 400, { error: "invalid_json" });
          return;
        }
        const jsonBody = req.body as Record<string, unknown>;
        msgField = pickOptionalText(
          jsonBody.message_id,
          headerMessageId,
          req.query.message_id,
        );
        claimField = pickOptionalText(
          jsonBody.claim_id,
          headerClaimId,
          req.query.claim_id,
        );
        shaField = pickOptionalText(
          jsonBody.sha256,
          headerSha256,
          req.query.sha256,
        );

        const rawB64 = jsonBody.content_base64;
        if (typeof rawB64 !== "string" || !rawB64.trim()) {
          if (!msgField.present || !claimField.present) {
            sendJson(res, 400, { error: "missing_claim_binding" });
            return;
          }
          sendJson(res, 400, { error: "missing_content_base64" });
          return;
        }
        let b64 = rawB64.trim();
        let dataUriMime: string | undefined;
        const dataUriMatch = /^data:([^;,\s]+);base64,(.+)$/is.exec(b64);
        if (dataUriMatch) {
          dataUriMime = dataUriMatch[1];
          b64 = dataUriMatch[2]!;
        }
        const compactB64 = b64.replace(/\s+/g, "");
        if (
          !compactB64 ||
          compactB64.length % 4 === 1 ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(compactB64)
        ) {
          sendJson(res, 400, { error: "invalid_base64" });
          return;
        }
        buffer = Buffer.from(compactB64, "base64");
        filename =
          (typeof jsonBody.filename === "string" && jsonBody.filename.trim()
            ? jsonBody.filename.trim()
            : null) ??
          headerFilename ??
          queryFilename;
        mimeType =
          (typeof jsonBody.mime_type === "string" && jsonBody.mime_type.trim()
            ? jsonBody.mime_type.trim()
            : undefined) ??
          headerMimeType ??
          dataUriMime;
        threadId =
          (typeof jsonBody.thread_id === "string" && jsonBody.thread_id.trim()
            ? jsonBody.thread_id.trim()
            : undefined) ?? headerThreadId;
      } else {
        msgField = pickOptionalText(headerMessageId, req.query.message_id);
        claimField = pickOptionalText(headerClaimId, req.query.claim_id);
        shaField = pickOptionalText(headerSha256, req.query.sha256);

        buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        filename = headerFilename ?? queryFilename;
        mimeType =
          headerMimeType ??
          (req.get("content-type")?.split(";")[0]?.trim() || undefined);
        threadId = headerThreadId;
      }

      if (!msgField.present || !claimField.present) {
        sendJson(res, 400, { error: "missing_claim_binding" });
        return;
      }
      if (
        msgField.invalidType ||
        claimField.invalidType ||
        !msgField.value ||
        !claimField.value ||
        !UUID_RE.test(msgField.value) ||
        !UUID_RE.test(claimField.value)
      ) {
        sendJson(res, 400, { error: "invalid_claim_binding" });
        return;
      }
      if (
        shaField.present &&
        (shaField.invalidType || !shaField.value || !SHA256_RE.test(shaField.value))
      ) {
        sendJson(res, 400, { error: "invalid_sha256" });
        return;
      }

      const messageId = msgField.value.toLowerCase();
      const claimId = claimField.value.toLowerCase();
      const expectedSha256 = shaField.value ? shaField.value.toLowerCase() : null;

      const claimCheck = verifyActiveMessageClaim(muse, messageId, claimId);
      if (!claimCheck.ok) {
        sendJson(res, claimCheck.status, { error: claimCheck.error });
        return;
      }

      if (!filename) {
        sendJson(res, 400, { error: "missing_file_name" });
        return;
      }
      if (!buffer || buffer.length === 0) {
        sendJson(res, 400, { error: "empty_file" });
        return;
      }
      if (buffer.length > MAX_GATEWAY_FILE_BYTES) {
        sendJson(res, 413, { error: "payload_too_large" });
        return;
      }

      let effectiveThreadId = threadId ?? null;
      if (!effectiveThreadId) {
        try {
          const msgRow = db
            .prepare(
              "SELECT params FROM relay_messages WHERE id = ? AND owner_id = ? LIMIT 1",
            )
            .get(messageId, muse.ownerId) as { params: string } | undefined;
          if (msgRow) {
            const parsedParams = JSON.parse(msgRow.params) as Record<
              string,
              unknown
            >;
            if (
              parsedParams &&
              typeof parsedParams.thread_id === "string" &&
              parsedParams.thread_id.trim()
            ) {
              effectiveThreadId = parsedParams.thread_id.trim();
            }
          }
          if (!effectiveThreadId) {
            const gpRow = db
              .prepare(
                "SELECT group_id FROM relay_group_posts WHERE message_id = ? AND owner_id = ? LIMIT 1",
              )
              .get(messageId, muse.ownerId) as { group_id: string } | undefined;
            if (gpRow?.group_id) effectiveThreadId = gpRow.group_id;
          }
        } catch {
          // best-effort thread lookup
        }
      }

      try {
        const saved = saveGatewayFile({
          ownerId: muse.ownerId,
          uploaderKind: "muse",
          recipient: muse.recipient,
          threadId: effectiveThreadId,
          messageId,
          claimId,
          museId,
          expectedSha256,
          filename,
          mimeType,
          buffer,
        });
        recordMuseClientId(muse.id, museId);
        if (museId) {
          logRelayEvent("upload", {
            recipient: muse.recipient,
            muse_id: museId,
            message_id: messageId,
            claim_id: claimId,
            file_id: saved.id,
          });
        }
        if (effectiveThreadId) {
          try {
            const convId = resolveConversationIdByThread(
              muse.ownerId,
              effectiveThreadId,
            );
            if (convId) {
              linkGatewayFilesToConversation(muse.ownerId, convId, saved.id);
            }
          } catch {
            // best-effort conversation linking
          }
        }
        sendJson(res, saved.deduplicated ? 200 : 201, {
          ok: true,
          id: saved.id,
          path: saved.gwPath,
          gw_path: saved.gwPath,
          name: saved.filename,
          size: saved.size,
          mime_type: saved.mimeType,
          sha256: saved.sha256,
          message_id: saved.messageId ?? messageId,
          claim_id: saved.claimId ?? claimId,
          deduplicated: Boolean(saved.deduplicated),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "internal_error";
        if (message === "sha256_mismatch") {
          sendJson(res, 400, { error: "sha256_mismatch" });
          return;
        }
        if (message === "empty_file") {
          sendJson(res, 400, { error: "empty_file" });
          return;
        }
        if (message === "file_too_large") {
          sendJson(res, 413, { error: "payload_too_large" });
          return;
        }
        sendJson(res, 500, { error: message });
      }
    },
  );

  router.all("/files/:id", (req: Request, res: Response) => {
    if (req.method === "OPTIONS") {
      setCorsHeaders(res);
      res.status(204).end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }

    const rawId = typeof req.params.id === "string" ? req.params.id : "";
    const fileId = rawId.trim().toLowerCase();
    if (!UUID_RE.test(fileId)) {
      sendJson(res, 400, { error: "invalid_file_id" });
      return;
    }

    const expRaw = req.query.exp;
    const sigRaw = req.query.sig;
    if (expRaw !== undefined || sigRaw !== undefined) {
      const expUnix = typeof expRaw === "string" ? Number(expRaw) : NaN;
      if (
        typeof expRaw !== "string" ||
        typeof sigRaw !== "string" ||
        !verifyGatewayFileQuery(fileId, expUnix, sigRaw)
      ) {
        sendJson(res, 403, { error: "invalid_or_expired_signature" });
        return;
      }

      const parsedMuseId = parseMuseIdFromHeaders(req.headers);
      if (!parsedMuseId.ok) {
        sendJson(res, 400, { error: parsedMuseId.error });
        return;
      }

      const record = getGatewayFileById(fileId);
      if (!record) {
        sendJson(res, 404, { error: "file_not_found" });
        return;
      }

      if (parsedMuseId.museId) {
        logRelayEvent("file_download", {
          file_id: fileId,
          muse_id: parsedMuseId.museId,
          auth: "signed_url",
        });
      }
      setCorsHeaders(res);
      streamGatewayFileToResponse(req, res, record);
      return;
    }

    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }

    const record = getGatewayFileById(fileId);
    if (!record) {
      sendJson(res, 404, { error: "file_not_found" });
      return;
    }
    if (record.owner_id.toLowerCase() !== muse.ownerId.toLowerCase()) {
      sendJson(res, 403, { error: "forbidden" });
      return;
    }

    recordMuseClientId(muse.id, parsedMuseId.museId);
    if (parsedMuseId.museId) {
      logRelayEvent("file_download", {
        recipient: muse.recipient,
        file_id: fileId,
        muse_id: parsedMuseId.museId,
        auth: "relay_token",
      });
    }
    setCorsHeaders(res);
    streamGatewayFileToResponse(req, res, record);
  });

  router.use(express.text({ type: "*/*", limit: "2mb" }));

  router.all("/report_progress", (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;
    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }
    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }
    const parsed = parseJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }
    try {
      const result = reportProgress(muse, parsed.value, {
        ...parseClaimHeaders(req.headers),
        museId: parsedMuseId.museId,
      });
      if (parsedMuseId.museId) {
        logRelayEvent("report_progress", {
          recipient: muse.recipient,
          muse_id: parsedMuseId.museId,
          status: result.status,
        });
      }
      sendJson(res, result.status, result.body);
    } catch {
      sendJson(res, 500, { error: "internal_error" });
    }
  });

  router.all("/claim_message", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;
    if (shuttingDown) {
      sendJson(res, 503, { error: "server_shutting_down" });
      return;
    }

    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }

    try {
      const headers = {
        ...parseClaimHeaders(req.headers),
        museId: parsedMuseId.museId,
      };
      const baseUrl = inferRequestBaseUrl(req);
      const parsedBody = parseJsonBody(req);
      const waitSeconds = parsedBody.ok ? parseWaitSeconds(parsedBody.value) : 0;
      if (parsedBody.ok) {
        try { recordReportedStatus(muse.id, parsedBody.value); }
        catch { /* Optional telemetry must not interrupt a claim. */ }
      }

      await handleLongPollClaim(
        res,
        waitSeconds,
        () => {
          const payload = claimMessage(muse, headers, baseUrl);
          const hit =
            payload["message"] !== null && payload["message"] !== undefined;
          if (hit || parsedMuseId.museId) {
            const msg = payload["message"] as
              | { id?: string; claim_id?: string }
              | null
              | undefined;
            logRelayEvent("claim_message", {
              recipient: muse.recipient,
              muse_id: parsedMuseId.museId,
              hit,
              message_id: msg?.id ?? null,
              claim_id: msg?.claim_id ?? null,
            });
          }
          return {
            hit,
            status: 200,
            body: payload,
          };
        },
        (timeoutMs, signal) =>
          relayEvents.waitForRecipientMessage(muse.recipient, timeoutMs, signal),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "internal_error";
      sendJson(res, 500, { error: message });
    }
  });

  router.all("/submit_result", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;

    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }

    try {
      const meta: SubmitResultMeta = {
        ...parseResultMetaHeaders(req.headers),
        museId: parsedMuseId.museId,
      };
      const parsedBody = parseJsonBody(req);
      const bodyValue = parsedBody.ok ? parsedBody.value : null;
      const result = await submitResult(muse, bodyValue, meta);
      if (parsedMuseId.museId || result.body?.status === "progress" || result.body?.status === "notify") {
        logRelayEvent("submit_result", {
          recipient: muse.recipient,
          muse_id: parsedMuseId.museId,
          http_status: result.status,
          result_status: result.body?.status ?? null,
          message_id: result.body?.message_id ?? null,
        });
      }
      sendJson(res, result.status, result.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "internal_error";
      const status =
        message.includes("must be") ||
        message.includes("must stay") ||
        message.includes("is required") ||
        message.startsWith("Unknown ")
          ? 400
          : 500;
      sendJson(res, status, { error: message });
    }
  });

  router.all("/claim_patch", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;
    if (shuttingDown) {
      sendJson(res, 503, { error: "server_shutting_down" });
      return;
    }

    const muse = resolvePatchMuse({
      patchToken: readSingleHeader(req.headers, "x-patch-token"),
      relayToken: readSingleHeader(req.headers, "x-relay-token"),
    });
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }

    try {
      const claimHeaders = parseClaimHeaders(req.headers);
      const parsedBody = parseJsonBody(req);
      const waitSeconds = parsedBody.ok ? parseWaitSeconds(parsedBody.value) : 0;
      recordMuseClientId(muse.id, parsedMuseId.museId);

      await handleLongPollClaim(
        res,
        waitSeconds,
        () => {
          const result = claimPatch(muse, claimHeaders);
          const hit =
            result.body["patch"] !== null &&
            result.body["patch"] !== undefined;
          if (parsedMuseId.museId) {
            logRelayEvent("claim_patch", {
              recipient: muse.recipient,
              muse_id: parsedMuseId.museId,
              hit,
            });
          }
          return {
            hit,
            status: result.status,
            body: result.body,
          };
        },
        (timeoutMs, signal) =>
          relayEvents.waitForRecipientPatch(muse.recipient, timeoutMs, signal),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      sendJson(res, 500, { error: message });
    }
  });

  router.all("/submit_patch_result", (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;

    const muse = resolvePatchMuse({
      patchToken: readSingleHeader(req.headers, "x-patch-token"),
      relayToken: readSingleHeader(req.headers, "x-relay-token"),
    });
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      sendJson(res, 400, { error: parsedMuseId.error });
      return;
    }

    const parsedBody = parseJsonBody(req);
    if (!parsedBody.ok) {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    try {
      recordMuseClientId(muse.id, parsedMuseId.museId);
      const result = submitPatchResult(muse, parsedBody.value);
      if (parsedMuseId.museId) {
        logRelayEvent("submit_patch_result", {
          recipient: muse.recipient,
          muse_id: parsedMuseId.museId,
          http_status: result.status,
        });
      }
      sendJson(res, result.status, result.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      const status =
        message.includes("must be") ||
        message.includes("is required") ||
        message.includes("Unknown ")
          ? 400
          : 500;
      sendJson(res, status, { error: message });
    }
  });

  router.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          sendJson(res, 413, { error: "payload_too_large" });
          return;
        }
        sendJson(res, 400, { error: "invalid_multipart", message: err.message });
        return;
      }
      const errObj = err as { type?: unknown; status?: unknown } | null;
      if (errObj?.type === "entity.too.large" || errObj?.status === 413) {
        sendJson(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof SyntaxError && errObj?.status === 400) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    },
  );

  app.use("/functions/v1", router);
}
