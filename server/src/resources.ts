import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Request, Response } from "express";
import sharp from "sharp";
import { getOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { env } from "./env.js";
import {
  MAX_GATEWAY_FILE_BYTES,
  buildGatewayApiProxyUrl,
  getGatewayFileById,
  getGatewayFileForOwner,
  getThumbCacheDir,
  isGatewayFilePath,
  linkGatewayFilesToConversation,
  parseGatewayFilePath,
  readGatewayFileBuffer,
  resolveConversationIdByThread,
  resolveSafeDiskPath,
  saveGatewayFile,
  streamGatewayFileToResponse,
  type GatewayFileRecord,
} from "./files.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RAW_TOKEN_LEEWAY_SEC = 30;
const MAX_FALLBACK_THUMB_BYTES = 5 * 1024 * 1024;

type ThumbVariant = "card" | "preview";
interface ThumbResult {
  buffer: Buffer;
  contentType: string;
  etag: string;
}

const inFlightThumbs = new Map<string, Promise<ThumbResult>>();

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
    mime_type: record.mime_type,
    path: `gw://${record.id}/${record.filename}`,
  });
}

async function generateAndCacheThumb(
  record: GatewayFileRecord,
  absPath: string,
  thumbPath: string,
  variant: ThumbVariant,
): Promise<ThumbResult> {
  const safeSha = record.sha256.toLowerCase();
  const etag = `"${safeSha}-${variant}"`;

  try {
    const cached = await readFile(thumbPath);
    if (cached.length > 0) {
      return { buffer: cached, contentType: "image/webp", etag };
    }
  } catch {
    // Cache miss; generate below.
  }

  const maxDim = variant === "preview" ? 1400 : 480;
  const quality = variant === "preview" ? 85 : 78;
  const mime = (record.mime_type || "").toLowerCase();
  const isSvg =
    mime === "image/svg+xml" || record.filename.toLowerCase().endsWith(".svg");

  try {
    const input = isSvg
      ? sharp(absPath, { density: 144, failOn: "none" })
      : sharp(absPath, { failOn: "none" });
    const webpBuf = await input
      .rotate()
      .resize({
        width: maxDim,
        height: maxDim,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality })
      .toBuffer();

    const tmpPath = `${thumbPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, webpBuf);
      await rename(tmpPath, thumbPath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
    }

    return { buffer: webpBuf, contentType: "image/webp", etag };
  } catch {
    // Safe fallback for SVG or undecodable/unsupported image formats (e.g. .ico).
    if (isSvg || record.size_bytes <= MAX_FALLBACK_THUMB_BYTES) {
      const rawBuf = await readFile(absPath);
      return {
        buffer: rawBuf,
        contentType: isSvg ? "image/svg+xml" : record.mime_type,
        etag: `"${safeSha}-raw"`,
      };
    }
    throw new ResourceApiError(422, "thumbnail_generation_failed");
  }
}

/**
 * `POST /api/resources/thumb`
 * Serves a resized WebP thumbnail (`card` or `preview`) from persistent disk
 * cache (`data/thumb-cache/`), generating on demand with `sharp`.
 */
export async function handleResourceThumb(
  req: Request,
  res: Response,
): Promise<void> {
  const body = req.body as { path?: unknown; variant?: unknown } | undefined;
  const cleanPath = validateResourcePath(body?.path);
  if (!cleanPath) {
    res.status(400).json({ error: "invalid_path" });
    return;
  }

  const rawVariant = body?.variant;
  if (
    rawVariant !== undefined &&
    rawVariant !== null &&
    rawVariant !== "card" &&
    rawVariant !== "preview"
  ) {
    res.status(400).json({ error: "invalid_variant" });
    return;
  }
  const variant: ThumbVariant = rawVariant === "preview" ? "preview" : "card";

  const auth = getOwnerAuth(req);
  const record = getGatewayFileForOwner(cleanPath, auth.userId);
  if (!record) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  const mime = (record.mime_type || "").toLowerCase();
  const isImageByExt = /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(record.filename || "");
  if (!mime.startsWith("image/") && !isImageByExt) {
    res.status(404).json({ error: "unsupported_thumbnail_type" });
    return;
  }

  const absPath = resolveSafeDiskPath(record.disk_path);
  if (!absPath) {
    res.status(404).json({ error: "not_found" });
    return;
  }

  const safeId = record.id.toLowerCase();
  const safeSha = record.sha256.toLowerCase();
  const cacheKey = `${safeId}_${safeSha}_${variant}`;
  const thumbPath = path.join(getThumbCacheDir(), `${cacheKey}.webp`);

  try {
    const cached = await readFile(thumbPath);
    if (cached.length > 0) {
      res
        .set("Content-Type", "image/webp")
        .set("Cache-Control", "private, max-age=604800, immutable")
        .set("ETag", `"${safeSha}-${variant}"`)
        .send(cached);
      return;
    }
  } catch {
    // Cache miss; generate or join in-flight job.
  }

  let pending = inFlightThumbs.get(cacheKey);
  if (!pending) {
    pending = generateAndCacheThumb(record, absPath, thumbPath, variant).finally(
      () => {
        inFlightThumbs.delete(cacheKey);
      },
    );
    inFlightThumbs.set(cacheKey, pending);
  }

  try {
    const result = await pending;
    res
      .set("Content-Type", result.contentType)
      .set("Cache-Control", "private, max-age=604800, immutable")
      .set("ETag", result.etag)
      .send(result.buffer);
  } catch (err) {
    if (err instanceof ResourceApiError) {
      res.status(err.statusCode).json({ error: err.code });
      return;
    }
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
