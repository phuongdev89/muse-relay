import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { getOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { env } from "./env.js";
import {
  MAX_GATEWAY_FILE_BYTES,
  buildGatewayApiProxyUrl,
  getGatewayFileById,
  getGatewayFileForOwner,
  isGatewayFilePath,
  linkGatewayFilesToConversation,
  parseGatewayFilePath,
  readGatewayFileBuffer,
  resolveConversationIdByThread,
  saveGatewayFile,
  streamGatewayFileToResponse,
} from "./files.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RAW_TOKEN_LEEWAY_SEC = 30;

/** Validates a Gateway-native `gw://<file_id>/<filename>` path. */
export function validateResourcePath(raw: unknown): string | null {
  if (isGatewayFilePath(raw)) {
    return raw.trim();
  }
  return null;
}

function readSingleHeader(req: Request, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

export interface ResourceTempLinkResult {
  link: string;
  name: string;
  size: number | null;
  path: string;
}

export class ResourceApiError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(code);
  }
}

export interface FetchResourceTempLinkOptions {
  baseUrl?: string;
  ownerId?: string;
}

/**
 * Reads a Gateway-stored (`gw://...`) file into memory up to `maxBytes`.
 * Rejects non-Gateway paths with `400 invalid_path`.
 */
export async function downloadResourceBuffer(
  resourcePath: string,
  maxBytes = MAX_GATEWAY_FILE_BYTES,
  ownerId?: string,
): Promise<{ buffer: Buffer; name: string; size: number }> {
  if (!isGatewayFilePath(resourcePath)) {
    throw new ResourceApiError(400, "invalid_path");
  }
  const cleanPath = resourcePath.trim();
  if (ownerId && !getGatewayFileForOwner(cleanPath, ownerId)) {
    throw new ResourceApiError(404, "file_not_found");
  }
  try {
    const { buffer, name, size } = readGatewayFileBuffer(cleanPath, maxBytes);
    return { buffer, name, size };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "gateway_file_read_failed";
    const status = msg.startsWith("gateway_file_too_large")
      ? 413
      : msg === "invalid_gateway_file_path"
        ? 400
        : 404;
    throw new ResourceApiError(status, msg);
  }
}

/**
 * Resolves a `gw://...` path to a signed `/api/files/:id` URL.
 * Rejects non-Gateway paths with `400 invalid_path`.
 */
export async function fetchResourceTempLink(
  resourcePath: string,
  baseUrlOrOpts?: string | FetchResourceTempLinkOptions,
): Promise<ResourceTempLinkResult> {
  const opts: FetchResourceTempLinkOptions =
    typeof baseUrlOrOpts === "string"
      ? { baseUrl: baseUrlOrOpts }
      : (baseUrlOrOpts ?? {});

  const cleanPath = validateResourcePath(resourcePath);
  const parsed = cleanPath ? parseGatewayFilePath(cleanPath) : null;
  if (!cleanPath || !parsed) {
    throw new ResourceApiError(400, "invalid_path");
  }

  const record = opts.ownerId
    ? getGatewayFileForOwner(cleanPath, opts.ownerId)
    : getGatewayFileById(parsed.fileId);
  if (!record) {
    throw new ResourceApiError(404, "file_not_found");
  }
  const rel = buildGatewayApiProxyUrl(record.id);
  if (!rel) {
    throw new ResourceApiError(503, "file_signing_unavailable");
  }
  const cleanBase = opts.baseUrl?.trim().replace(/\/+$/, "");
  return {
    link: cleanBase ? `${cleanBase}${rel}` : rel,
    name: record.filename,
    size: record.size_bytes,
    path: `gw://${record.id}/${record.filename}`,
  };
}

function rawSigningKey(): string {
  return (
    process.env.RELAY_SIGNING_SECRET?.trim() ||
    env.relaySigningSecret ||
    ""
  );
}

function signRawPath(pathValue: string, expUnix: number): string {
  return createHmac("sha256", rawSigningKey())
    .update(`resource-raw-v1|${pathValue}|${expUnix}`)
    .digest("hex");
}

/**
 * `GET /api/resources/raw?path&exp&sig`
 * Streams a Gateway-stored (`gw://`) file using an HMAC query token.
 */
export async function handleResourceRaw(
  req: Request,
  res: Response,
): Promise<void> {
  const pathValue = validateResourcePath(req.query.path);
  const parsed = pathValue ? parseGatewayFilePath(pathValue) : null;
  const expUnix = Number(req.query.exp);
  const sig = typeof req.query.sig === "string" ? req.query.sig : "";
  if (!pathValue || !parsed || !Number.isInteger(expUnix) || !sig) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  if (!rawSigningKey()) {
    res.status(503).json({ error: "raw_proxy_unavailable" });
    return;
  }
  if (expUnix + RAW_TOKEN_LEEWAY_SEC < Math.floor(Date.now() / 1000)) {
    res.status(403).json({ error: "expired_token" });
    return;
  }
  const expected = Buffer.from(signRawPath(pathValue, expUnix), "hex");
  const presented = Buffer.from(sig, "hex");
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
    res.status(403).json({ error: "bad_signature" });
    return;
  }

  const record = getGatewayFileById(parsed.fileId);
  if (!record) {
    res.status(404).json({ error: "file_not_found" });
    return;
  }

  streamGatewayFileToResponse(req, res, record);
}

/**
 * `POST /api/resources/temp-link`
 * Resolves a validated `gw://` path to a signed `/api/files/:id` URL.
 */
export async function handleResourceTempLink(
  req: Request,
  res: Response,
): Promise<void> {
  const rawPath = (req.body as { path?: unknown } | undefined)?.path;
  const cleanPath = validateResourcePath(rawPath);
  if (!cleanPath) {
    res.status(400).json({ error: "invalid_path" });
    return;
  }

  const auth = getOwnerAuth(req);
  const record = getGatewayFileForOwner(cleanPath, auth.userId);
  if (!record) {
    res.status(404).json({ error: "file_not_found" });
    return;
  }
  const link = buildGatewayApiProxyUrl(record.id);
  if (!link) {
    res.status(503).json({ error: "file_signing_unavailable" });
    return;
  }
  res.json({
    link,
    name: record.filename,
    size: record.size_bytes,
    path: `gw://${record.id}/${record.filename}`,
  });
}

/**
 * `POST /api/resources/thumb`
 * Serves an image preview directly from local Gateway storage (`gw://`).
 */
export async function handleResourceThumb(
  req: Request,
  res: Response,
): Promise<void> {
  const rawPath = (req.body as { path?: unknown } | undefined)?.path;
  const cleanPath = validateResourcePath(rawPath);
  if (!cleanPath) {
    res.status(400).json({ error: "invalid_path" });
    return;
  }

  const auth = getOwnerAuth(req);
  const record = getGatewayFileForOwner(cleanPath, auth.userId);
  if (!record) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const mime = (record.mime_type || "").toLowerCase();
  if (!mime.startsWith("image/")) {
    res.status(404).json({ error: "unsupported_thumbnail_type" });
    return;
  }
  try {
    const { buffer } = readGatewayFileBuffer(cleanPath);
    res
      .set("Content-Type", record.mime_type)
      .set("Cache-Control", "private, max-age=604800, immutable")
      .send(buffer);
  } catch {
    res.status(404).json({ error: "not_found" });
  }
}

/**
 * `POST /api/resources/upload`
 * Persists a raw `application/octet-stream` body into local Gateway storage
 * (`data/files/`) and returns `{ file_path: "gw://...", path: "gw://...", name, size, mime_type }`.
 */
export async function handleResourceUpload(
  req: Request,
  res: Response,
): Promise<void> {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ error: "empty_or_invalid_body" });
    return;
  }

  const recipient = readSingleHeader(req, "x-recipient")?.trim() ?? "";
  const isOwnerRecipient = recipient.toLowerCase() === "owner";
  if (!isOwnerRecipient && !UUID_RE.test(recipient)) {
    res.status(400).json({ error: "invalid_recipient" });
    return;
  }

  const rawEncodedFileName = readSingleHeader(req, "x-file-name");
  if (!rawEncodedFileName) {
    res.status(400).json({ error: "missing_file_name" });
    return;
  }

  let decodedFileName: string;
  try {
    decodedFileName = decodeURIComponent(rawEncodedFileName).trim();
  } catch {
    res.status(400).json({ error: "invalid_file_name" });
    return;
  }
  if (!decodedFileName) {
    res.status(400).json({ error: "invalid_file_name" });
    return;
  }

  const rawThreadId = readSingleHeader(req, "x-thread-id")?.trim();
  if (rawThreadId && !THREAD_ID_RE.test(rawThreadId)) {
    res.status(400).json({ error: "invalid_thread_id" });
    return;
  }

  const auth = getOwnerAuth(req);
  const mimeHeader = readSingleHeader(req, "x-mime-type");
  try {
    const saved = saveGatewayFile({
      ownerId: auth.userId,
      uploaderKind: "owner",
      recipient: isOwnerRecipient ? null : recipient.toLowerCase(),
      threadId: rawThreadId || null,
      filename: decodedFileName,
      mimeType: mimeHeader,
      buffer: req.body,
    });
    if (rawThreadId) {
      try {
        const convId = resolveConversationIdByThread(auth.userId, rawThreadId);
        if (convId) {
          linkGatewayFilesToConversation(auth.userId, convId, saved.id);
        }
      } catch {
        // best-effort
      }
    }
    res.json({
      file_path: saved.gwPath,
      path: saved.gwPath,
      name: saved.filename,
      size: saved.size,
      sha256: saved.sha256,
      mime_type: saved.mimeType,
      deduplicated: Boolean(saved.deduplicated),
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : "gateway_upload_failed";
    const status = code === "file_too_large" ? 413 : 400;
    res.status(status).json({ error: code });
  }
}

/**
 * `POST /api/resources/distribute`
 * Validates 1-4 owner-owned `gw://` files and target recipients, returning
 * `paths_by_recipient`.
 */
export async function handleResourceDistribute(
  req: Request,
  res: Response,
): Promise<void> {
  const body = req.body as {
    thread_id?: unknown;
    source_paths?: unknown;
    target_recipients?: unknown;
  } | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  if (body.thread_id !== undefined && body.thread_id !== null) {
    if (typeof body.thread_id !== "string" || !THREAD_ID_RE.test(body.thread_id)) {
      res.status(400).json({ error: "invalid_thread_id" });
      return;
    }
  }

  if (
    !Array.isArray(body.source_paths) ||
    body.source_paths.length < 1 ||
    body.source_paths.length > 4
  ) {
    res.status(400).json({ error: "invalid_source_paths" });
    return;
  }
  const sourcePaths: string[] = [];
  for (const rawPath of body.source_paths) {
    const valid = validateResourcePath(rawPath);
    if (!valid) {
      res.status(400).json({ error: "invalid_source_paths" });
      return;
    }
    sourcePaths.push(valid);
  }

  if (
    !Array.isArray(body.target_recipients) ||
    body.target_recipients.length < 1 ||
    body.target_recipients.length > 16
  ) {
    res.status(400).json({ error: "invalid_target_recipients" });
    return;
  }
  const targetRecipients: string[] = [];
  const seenRecipients = new Set<string>();
  for (const rawRec of body.target_recipients) {
    if (typeof rawRec !== "string" || !UUID_RE.test(rawRec.trim())) {
      res.status(400).json({ error: "invalid_target_recipients" });
      return;
    }
    const normalized = rawRec.trim().toLowerCase();
    if (!seenRecipients.has(normalized)) {
      seenRecipients.add(normalized);
      targetRecipients.push(normalized);
    }
  }

  const auth = getOwnerAuth(req);
  for (const srcPath of sourcePaths) {
    if (!getGatewayFileForOwner(srcPath, auth.userId)) {
      res.status(404).json({ error: "file_not_found" });
      return;
    }
  }

  const selectMuseStmt = db.prepare(
    "SELECT 1 FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ? LIMIT 1",
  );
  for (const recipient of targetRecipients) {
    const museRow = selectMuseStmt.get(recipient.toLowerCase(), auth.userId);
    if (!museRow) {
      res.status(404).json({ error: "muse_not_found", recipient });
      return;
    }
  }

  const pathsByRecipient: Record<string, string[]> = {};
  for (const recipient of targetRecipients) {
    pathsByRecipient[recipient] = [...sourcePaths];
  }
  if (typeof body.thread_id === "string" && body.thread_id.trim()) {
    try {
      const convId = resolveConversationIdByThread(auth.userId, body.thread_id);
      if (convId) {
        linkGatewayFilesToConversation(auth.userId, convId, sourcePaths);
      }
    } catch {
      // best-effort
    }
  }
  res.json({ paths_by_recipient: pathsByRecipient });
}
