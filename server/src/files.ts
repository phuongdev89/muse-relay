import fs from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db, dbPath } from "./db.js";
import { env } from "./env.js";

const execFileAsync = promisify(execFile);

export const MAX_GATEWAY_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024;
const DIRECT_VISION_IMAGE_MIME_RE = /^image\/(png|jpeg|webp|gif)$/i;
const RASTER_IMAGE_MIME_RE = /^image\/(png|jpeg|webp|gif|bmp|tiff|avif|heic|heif)$/i;
const FILE_TOKEN_TTL_SEC = 4 * 3600;
const FILE_TOKEN_LEEWAY_SEC = 30;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  zip: "application/zip",
};

export interface GatewayFileRecord {
  id: string;
  owner_id: string;
  uploader_kind: "owner" | "muse" | "api";
  recipient: string | null;
  thread_id: string | null;
  message_id: string | null;
  claim_id: string | null;
  muse_id: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  disk_path: string;
  created_at: string;
}

export interface SavedGatewayFile {
  id: string;
  gwPath: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: string;
  messageId?: string | null;
  claimId?: string | null;
  deduplicated?: boolean;
  diskPath?: string;
}

export function getFilesRootDir(): string {
  const dir = path.resolve(path.dirname(dbPath), "files");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function getThumbCacheDir(): string {
  const dir = path.resolve(path.dirname(dbPath), "thumb-cache");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Best-effort removal of cached thumbnails (`<fileId>_<sha256>_<variant>.webp`)
 * from `thumb-cache` for the given Gateway file IDs.
 */
export function cleanupThumbCacheForFileIds(fileIds: Iterable<string>): void {
  const ids = new Set<string>();
  for (const raw of fileIds) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().toLowerCase();
    if (UUID_RE.test(clean)) ids.add(clean);
  }
  if (ids.size === 0) return;

  const cacheDir = path.resolve(path.dirname(dbPath), "thumb-cache");
  if (!fs.existsSync(cacheDir)) return;

  try {
    const entries = fs.readdirSync(cacheDir);
    for (const entry of entries) {
      const sep = entry.indexOf("_");
      if (sep !== 36) continue;
      const prefix = entry.slice(0, 36).toLowerCase();
      if (ids.has(prefix)) {
        try {
          fs.rmSync(path.join(cacheDir, entry), { force: true });
        } catch {
          // Best-effort thumb cleanup.
        }
      }
    }
  } catch {
    // Best-effort thumb cleanup.
  }
}

function fileSigningKey(): string {
  return (
    process.env.RELAY_SIGNING_SECRET?.trim() ||
    env.relaySigningSecret ||
    ""
  );
}

/** Parses `gw://<uuid>/<filename>`; returns null when invalid. */
export function parseGatewayFilePath(
  raw: unknown,
): { fileId: string; filename: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("gw://") ||
    trimmed.length < 44 ||
    trimmed.length > 512 ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes("\r") ||
    trimmed.includes("\n")
  ) {
    return null;
  }
  const rest = trimmed.slice("gw://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const fileId = rest.slice(0, slashIdx).toLowerCase();
  const filename = rest.slice(slashIdx + 1);
  if (!UUID_RE.test(fileId)) return null;
  if (!filename || filename.includes("/") || filename.length > 200) {
    return null;
  }
  return { fileId, filename };
}

/** Returns true when `raw` is a syntactically valid `gw://<uuid>/<filename>` path. */
export function isGatewayFilePath(raw: unknown): raw is string {
  return parseGatewayFilePath(raw) !== null;
}

export function sanitizeGatewayFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "file";
  const cleaned = base
    .replace(/[\0\r\n]/g, "")
    .replace(/\.\./g, ".")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^_+/, "")
    .slice(0, 120);
  return cleaned || "file.bin";
}

export function inferMimeType(filename: string, provided?: string): string {
  const cleanProvided = provided?.split(";")[0]?.trim().toLowerCase();
  if (
    cleanProvided &&
    cleanProvided !== "application/octet-stream" &&
    /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(cleanProvided)
  ) {
    return cleanProvided;
  }
  const dot = filename.lastIndexOf(".");
  const ext = dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function resolveSafeDiskPath(relativeOrAbs: string): string | null {
  const root = getFilesRootDir();
  const resolved = path.isAbsolute(relativeOrAbs)
    ? path.resolve(relativeOrAbs)
    : path.resolve(root, relativeOrAbs);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return resolved;
}

const GW_URL_UUID_RE =
  /gw:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//gi;

/**
 * Recursively extracts all Gateway file UUIDs (`gw://<uuid>/...`) from any
 * string, array, Set, or plain object. Never throws on malformed JSON or cycles.
 */
export function extractGatewayFileIds(
  value: unknown,
  out: Set<string> = new Set<string>(),
  seen?: WeakSet<object>,
): Set<string> {
  if (value === null || value === undefined) return out;
  if (typeof value === "string") {
    if (!value.includes("gw:")) return out;
    const text = value.includes("\\/") ? value.replace(/\\\//g, "/") : value;
    GW_URL_UUID_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = GW_URL_UUID_RE.exec(text)) !== null) {
      if (match[1]) out.add(match[1].toLowerCase());
    }
    return out;
  }
  if (typeof value !== "object") return out;

  const tracker = seen ?? new WeakSet<object>();
  if (tracker.has(value)) return out;
  tracker.add(value);

  if (Array.isArray(value) || value instanceof Set) {
    for (const item of value) {
      extractGatewayFileIds(item, out, tracker);
    }
    return out;
  }

  for (const v of Object.values(value as Record<string, unknown>)) {
    extractGatewayFileIds(v, out, tracker);
  }
  return out;
}

const selectConvByIdStmt = db.prepare(
  "SELECT id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
);
const selectConvByGroupStmt = db.prepare(
  "SELECT id FROM relay_conversations WHERE group_id = ? AND owner_id = ? LIMIT 1",
);
const selectConvByCinemaProjectStmt = db.prepare(
  "SELECT conversation_id FROM relay_cinema_managers WHERE project_id = ? AND owner_id = ? LIMIT 1",
);

/**
 * Resolves a `thread_id` (conversation ID, group ID, or CinemaFlow controller
 * review thread `${projectId}-<suffix>`) to its `relay_conversations.id`.
 */
export function resolveConversationIdByThread(
  ownerId: string,
  threadId: string | null | undefined,
): string | null {
  if (!ownerId || typeof threadId !== "string") return null;
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanThread = threadId.trim();
  if (!cleanOwner || !cleanThread) return null;

  const byId = selectConvByIdStmt.get(cleanThread, cleanOwner) as
    | { id: string }
    | undefined;
  if (byId) return byId.id;

  const byGroup = selectConvByGroupStmt.get(cleanThread, cleanOwner) as
    | { id: string }
    | undefined;
  if (byGroup) return byGroup.id;

  if (cleanThread.length > 37 && cleanThread[36] === "-") {
    const prefix = cleanThread.slice(0, 36);
    if (UUID_RE.test(prefix)) {
      const byProj = selectConvByCinemaProjectStmt.get(prefix, cleanOwner) as
        | { conversation_id: string }
        | undefined;
      if (byProj) return byProj.conversation_id;
    }
  }
  return null;
}

const linkConversationFileStmt = db.prepare(`
  INSERT INTO relay_conversation_files
    (conversation_id, file_id, owner_id, first_seen_at, last_seen_at)
  SELECT c.id, f.id, c.owner_id, ?, ?
  FROM relay_conversations c
  JOIN relay_files f ON f.id = ? AND f.owner_id = c.owner_id
  WHERE c.id = ? AND c.owner_id = ?
  ON CONFLICT(conversation_id, file_id) DO UPDATE SET
    last_seen_at = excluded.last_seen_at
`);

function collectLinkableFileIds(gwOrIds: unknown): Set<string> {
  const ids = new Set<string>();
  if (typeof gwOrIds === "string") {
    const trimmed = gwOrIds.trim().toLowerCase();
    if (UUID_RE.test(trimmed)) {
      ids.add(trimmed);
      return ids;
    }
    return extractGatewayFileIds(gwOrIds, ids);
  }
  if (Array.isArray(gwOrIds) || gwOrIds instanceof Set) {
    for (const item of gwOrIds) {
      if (typeof item === "string") {
        const trimmed = item.trim().toLowerCase();
        if (UUID_RE.test(trimmed)) {
          ids.add(trimmed);
          continue;
        }
      }
      extractGatewayFileIds(item, ids);
    }
    return ids;
  }
  return extractGatewayFileIds(gwOrIds, ids);
}

/**
 * Best-effort M2M link between a conversation and one or more Gateway files.
 * Uses `INSERT ... SELECT ... JOIN` so concurrent deletes never throw FK errors.
 */
export function linkGatewayFilesToConversation(
  ownerId: string,
  conversationId: string,
  gwOrIds: unknown,
): void {
  const cleanOwner = ownerId?.trim?.().toLowerCase() ?? "";
  const cleanConv = conversationId?.trim?.() ?? "";
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanConv)) return;

  const fileIds = collectLinkableFileIds(gwOrIds);
  if (fileIds.size === 0) return;

  const nowIso = new Date().toISOString();
  try {
    for (const fileId of fileIds) {
      linkConversationFileStmt.run(nowIso, nowIso, fileId, cleanConv, cleanOwner);
    }
  } catch {
    // Best-effort linking; concurrent deletes must never fail callers.
  }
}

/**
 * Best-effort post-commit unlinking of Gateway files under `data/files/`
 * and their corresponding cached thumbnails under `data/thumb-cache/`.
 * Never deletes paths outside `getFilesRootDir()`.
 */
export function unlinkGatewayDiskFiles(diskPaths: Iterable<string>): void {
  const fileIdsToClean: string[] = [];
  for (const relOrAbs of diskPaths) {
    if (!relOrAbs) continue;
    const base = path.basename(relOrAbs);
    if (base.length > 37 && base[36] === "_") {
      const maybeId = base.slice(0, 36).toLowerCase();
      if (UUID_RE.test(maybeId)) fileIdsToClean.push(maybeId);
    }
    const abs = resolveSafeDiskPath(relOrAbs);
    if (!abs) continue;
    try {
      fs.rmSync(abs, { force: true });
    } catch {
      // Best-effort disk unlink.
    }
  }
  if (fileIdsToClean.length > 0) {
    cleanupThumbCacheForFileIds(fileIdsToClean);
  }
}

/**
 * Persists a buffer to local Gateway disk storage (`data/files/`) and records
 * metadata in SQLite `relay_files`, with optional SHA-256 verification,
 * owner-scoped SHA-256 deduplication/reuse, and claim-bound authorization via
 * `relay_file_claims`.
 */
export function saveGatewayFile(opts: {
  ownerId: string;
  uploaderKind: "owner" | "muse" | "api";
  recipient?: string | null;
  threadId?: string | null;
  messageId?: string | null;
  claimId?: string | null;
  museId?: string | null;
  expectedSha256?: string | null;
  filename: string;
  mimeType?: string;
  buffer: Buffer;
}): SavedGatewayFile {
  if (!Buffer.isBuffer(opts.buffer) || opts.buffer.length < 1) {
    throw new Error("empty_file");
  }
  if (opts.buffer.length > MAX_GATEWAY_FILE_BYTES) {
    throw new Error("file_too_large");
  }

  const ownerId = opts.ownerId.trim().toLowerCase();
  if (!UUID_RE.test(ownerId)) {
    throw new Error("invalid_owner_id");
  }
  const recipient = opts.recipient ? opts.recipient.trim().toLowerCase() : null;
  const threadId =
    opts.threadId && THREAD_ID_RE.test(opts.threadId.trim())
      ? opts.threadId.trim()
      : null;
  const messageId = opts.messageId ? opts.messageId.trim().toLowerCase() : null;
  const claimId = opts.claimId ? opts.claimId.trim().toLowerCase() : null;
  const museId =
    opts.museId && UUID_RE.test(opts.museId.trim())
      ? opts.museId.trim().toLowerCase()
      : null;
  const expectedSha256 = opts.expectedSha256
    ? opts.expectedSha256.trim().toLowerCase()
    : null;

  const safeName = sanitizeGatewayFileName(opts.filename);
  const sha256 = createHash("sha256").update(opts.buffer).digest("hex");
  if (expectedSha256 && expectedSha256 !== sha256) {
    throw new Error("sha256_mismatch");
  }

  const persistTx = db.transaction((): SavedGatewayFile => {
    const existingRows = db
      .prepare(
        `SELECT id, owner_id, uploader_kind, recipient, thread_id, message_id, claim_id, muse_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
         FROM relay_files
         WHERE owner_id = ? AND sha256 = ?
         ORDER BY created_at ASC
         LIMIT 5`,
      )
      .all(ownerId, sha256) as GatewayFileRecord[];

    for (const existing of existingRows) {
      const abs = resolveSafeDiskPath(existing.disk_path);
      if (!abs || !fs.existsSync(abs)) {
        db.prepare("DELETE FROM relay_files WHERE id = ?").run(existing.id);
        cleanupThumbCacheForFileIds([existing.id]);
        continue;
      }
      if (messageId && claimId && recipient) {
        db.prepare(
          `INSERT OR IGNORE INTO relay_file_claims
             (owner_id, recipient, message_id, claim_id, file_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(ownerId, recipient, messageId, claimId, existing.id);
      }
      return {
        id: existing.id,
        gwPath: `gw://${existing.id}/${existing.filename}`,
        filename: existing.filename,
        mimeType: existing.mime_type,
        size: existing.size_bytes,
        sha256: existing.sha256,
        createdAt: existing.created_at,
        messageId: messageId ?? existing.message_id ?? null,
        claimId: claimId ?? existing.claim_id ?? null,
        deduplicated: true,
        diskPath: existing.disk_path,
      };
    }

    const id = randomUUID().toLowerCase();
    const mimeType = inferMimeType(safeName, opts.mimeType);
    const createdAt = new Date().toISOString();

    const relPath = path.join(ownerId, `${id}_${safeName}`);
    const absPath = resolveSafeDiskPath(relPath);
    if (!absPath) {
      throw new Error("invalid_disk_path");
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, opts.buffer);

    try {
      db.prepare(
        `INSERT INTO relay_files
           (id, owner_id, uploader_kind, recipient, thread_id, message_id, claim_id, muse_id, filename, mime_type, size_bytes, sha256, disk_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        ownerId,
        opts.uploaderKind,
        recipient,
        threadId,
        messageId,
        claimId,
        museId,
        safeName,
        mimeType,
        opts.buffer.length,
        sha256,
        relPath,
        createdAt,
      );
      if (messageId && claimId && recipient) {
        db.prepare(
          `INSERT OR IGNORE INTO relay_file_claims
             (owner_id, recipient, message_id, claim_id, file_id)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(ownerId, recipient, messageId, claimId, id);
      }
    } catch (err) {
      fs.rmSync(absPath, { force: true });
      throw err;
    }

    return {
      id,
      gwPath: `gw://${id}/${safeName}`,
      filename: safeName,
      mimeType,
      size: opts.buffer.length,
      sha256,
      createdAt,
      messageId,
      claimId,
      deduplicated: false,
      diskPath: relPath,
    };
  });

  return persistTx.immediate();
}

export function getGatewayFileById(id: string): GatewayFileRecord | null {
  const cleanId = id.trim().toLowerCase();
  if (!UUID_RE.test(cleanId)) return null;
  const row = db
    .prepare(
      `SELECT id, owner_id, uploader_kind, recipient, thread_id, message_id, claim_id, muse_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
       FROM relay_files
       WHERE id = ?
       LIMIT 1`,
    )
    .get(cleanId) as GatewayFileRecord | undefined;
  return row ?? null;
}

export function getGatewayFileForOwner(
  gwPathOrId: string,
  ownerId: string,
): GatewayFileRecord | null {
  const parsed = parseGatewayFilePath(gwPathOrId);
  const fileId = parsed ? parsed.fileId : gwPathOrId.trim().toLowerCase();
  const row = getGatewayFileById(fileId);
  if (!row) return null;
  if (row.owner_id.toLowerCase() !== ownerId.trim().toLowerCase()) {
    return null;
  }
  const abs = resolveSafeDiskPath(row.disk_path);
  if (!abs || !fs.existsSync(abs)) {
    return null;
  }
  return row;
}

export function isGatewayFileOwnedBy(gwPath: string, ownerId: string): boolean {
  return getGatewayFileForOwner(gwPath, ownerId) !== null;
}

/**
 * Verifies that a `gw://` output path submitted by an agent exists on disk,
 * belongs to the expected owner, and is authorized for `(recipient, messageId, claimId)`
 * either via `relay_file_claims` or legacy direct binding on `relay_files`.
 */
export function verifyMuseOutputGatewayFile(
  gwPath: string,
  expected: {
    ownerId: string;
    recipient: string;
    messageId: string;
    claimId: string;
  },
):
  | { ok: true }
  | {
      ok: false;
      code:
        | "invalid_path"
        | "file_not_found"
        | "file_ownership_mismatch"
        | "file_binding_mismatch";
      message: string;
    } {
  const parsed = parseGatewayFilePath(gwPath);
  if (!parsed) {
    return {
      ok: false,
      code: "invalid_path",
      message: "Invalid gateway file path",
    };
  }
  const record = getGatewayFileById(parsed.fileId);
  if (!record) {
    return {
      ok: false,
      code: "file_not_found",
      message: "Gateway file not found",
    };
  }
  const abs = resolveSafeDiskPath(record.disk_path);
  if (!abs || !fs.existsSync(abs)) {
    return {
      ok: false,
      code: "file_not_found",
      message: "Gateway file missing on disk",
    };
  }
  const expectedOwnerId = expected.ownerId.trim().toLowerCase();
  const expectedRecipient = expected.recipient.trim().toLowerCase();
  const expectedMessageId = expected.messageId.trim().toLowerCase();
  const expectedClaimId = expected.claimId.trim().toLowerCase();

  if (record.owner_id.toLowerCase() !== expectedOwnerId) {
    return {
      ok: false,
      code: "file_ownership_mismatch",
      message: "Gateway file belongs to another owner",
    };
  }

  const claimMatch = db
    .prepare(
      `SELECT 1
       FROM relay_file_claims
       WHERE owner_id = ? AND recipient = ? AND message_id = ? AND claim_id = ? AND file_id = ?
       LIMIT 1`,
    )
    .get(
      expectedOwnerId,
      expectedRecipient,
      expectedMessageId,
      expectedClaimId,
      record.id,
    );
  if (claimMatch) {
    return { ok: true };
  }

  if (
    record.uploader_kind === "muse" &&
    (record.recipient ?? "").toLowerCase() === expectedRecipient &&
    (record.message_id ?? "").toLowerCase() === expectedMessageId &&
    (record.claim_id ?? "").toLowerCase() === expectedClaimId
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    code: "file_binding_mismatch",
    message: "Gateway file is not bound to this message claim",
  };
}

export function readGatewayFileBuffer(
  gwPath: string,
  maxBytes = MAX_GATEWAY_FILE_BYTES,
): { buffer: Buffer; name: string; size: number; mimeType: string } {
  const parsed = parseGatewayFilePath(gwPath);
  if (!parsed) {
    throw new Error("invalid_gateway_file_path");
  }
  const record = getGatewayFileById(parsed.fileId);
  if (!record) {
    throw new Error("gateway_file_not_found");
  }
  if (record.size_bytes > maxBytes) {
    throw new Error(`gateway_file_too_large (${record.size_bytes} > ${maxBytes})`);
  }
  const abs = resolveSafeDiskPath(record.disk_path);
  if (!abs || !fs.existsSync(abs)) {
    throw new Error("gateway_file_missing_on_disk");
  }
  const buffer = fs.readFileSync(abs);
  return {
    buffer,
    name: record.filename,
    size: buffer.length,
    mimeType: record.mime_type,
  };
}

/** Produces a Canvas clip at its intended duration while preserving the full shot. */
export async function conformGatewayVideoDuration(
  gwPath: string,
  ownerId: string,
  seconds: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("invalid_video_duration");
  if (!getGatewayFileForOwner(gwPath, ownerId)) throw new Error("gateway_file_not_found");
  const file = readGatewayFileBuffer(gwPath);
  const dir = await mkdtemp(path.join(tmpdir(), "canvas-video-"));
  try {
    const input = path.join(dir, "input");
    const output = path.join(dir, "clip.mp4");
    await writeFile(input, file.buffer);
    const probe = await execFileAsync("ffprobe", [
      "-v", "error", "-protocol_whitelist", "file,pipe", "-select_streams", "v:0",
      "-show_entries", "stream=duration:format=duration", "-of", "json", input,
    ], { timeout: 15_000, signal });
    const info = JSON.parse(probe.stdout);
    const duration = Number(info.streams?.[0]?.duration ?? info.format?.duration);
    if (!info.streams?.length || !Number.isFinite(duration) || duration <= 0) {
      throw new Error("invalid_video_duration");
    }
    if (Math.abs(duration - seconds) < 0.005) return gwPath;

    const tempo = duration / seconds;
    await execFileAsync("ffmpeg", [
      "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-i", input,
      "-map", "0:v:0", "-map", "0:a:0?", "-t", String(seconds),
      "-vf", `setpts=(PTS-STARTPTS)/${tempo},fps=30,tpad=stop_mode=clone:stop_duration=1`,
      "-af", `atempo=${tempo},apad`,
      "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", output,
    ], { timeout: 60_000, signal });
    const buffer = await readFile(output);
    signal?.throwIfAborted();
    return saveGatewayFile({
      ownerId,
      uploaderKind: "api",
      filename: `${path.parse(file.name).name}-${seconds}s.mp4`,
      mimeType: "video/mp4",
      buffer,
    }).gwPath;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Converts a Gateway raster image buffer into a Vision-safe data URI, resizing/re-encoding to JPEG when > maxDirectBytes. */
export async function imageBufferToVisionDataUrl(
  buffer: Buffer,
  mimeType: string,
  opts?: {
    maxDirectBytes?: number;
    maxOutputBytes?: number;
    maxDimension?: number;
  },
): Promise<{ dataUrl: string; mimeType: string; size: number; compressed: boolean }> {
  const cleanMime = mimeType.split(";")[0]?.trim().toLowerCase() || "";
  if (!RASTER_IMAGE_MIME_RE.test(cleanMime)) {
    throw new Error("invalid_image_type");
  }
  const maxDirectBytes = opts?.maxDirectBytes ?? MAX_VISION_IMAGE_BYTES;
  const maxOutputBytes = opts?.maxOutputBytes ?? MAX_VISION_IMAGE_BYTES;
  const maxDimension = opts?.maxDimension ?? 2048;

  if (DIRECT_VISION_IMAGE_MIME_RE.test(cleanMime) && buffer.length <= maxDirectBytes) {
    return {
      dataUrl: `data:${cleanMime};base64,${buffer.toString("base64")}`,
      mimeType: cleanMime,
      size: buffer.length,
      compressed: false,
    };
  }

  const dir = await mkdtemp(path.join(tmpdir(), "gw-vision-"));
  try {
    const input = path.join(dir, "input");
    const output = path.join(dir, "out.jpg");
    await writeFile(input, buffer);

    const passes: Array<{ dim: number; q: string }> = [
      { dim: maxDimension, q: "2" },
      { dim: Math.min(maxDimension, 1280), q: "4" },
    ];
    let lastSize = buffer.length;
    for (const pass of passes) {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-v",
          "error",
          "-nostdin",
          "-i",
          input,
          "-vf",
          `scale=w=min(${pass.dim}\\,iw):h=min(${pass.dim}\\,ih):force_original_aspect_ratio=decrease,format=yuvj420p`,
          "-frames:v",
          "1",
          "-q:v",
          pass.q,
          output,
        ],
        { timeout: 30_000 },
      );
      const outBuf = await readFile(output);
      lastSize = outBuf.length;
      if (outBuf.length <= maxOutputBytes) {
        return {
          dataUrl: `data:image/jpeg;base64,${outBuf.toString("base64")}`,
          mimeType: "image/jpeg",
          size: outBuf.length,
          compressed: true,
        };
      }
    }
    throw new Error(`gateway_file_too_large (${lastSize} > ${maxOutputBytes})`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function readGatewayImageAsDataUrl(
  gwPath: string,
  opts?: {
    maxSourceBytes?: number;
    maxDirectBytes?: number;
    maxOutputBytes?: number;
    maxDimension?: number;
    fallbackMimeType?: string;
  },
): Promise<{ dataUrl: string; name: string; mimeType: string; size: number; compressed: boolean }> {
  const file = readGatewayFileBuffer(gwPath, opts?.maxSourceBytes ?? MAX_GATEWAY_FILE_BYTES);
  const mime = RASTER_IMAGE_MIME_RE.test(file.mimeType.split(";")[0]?.trim() || "")
    ? file.mimeType
    : (opts?.fallbackMimeType ?? file.mimeType);
  const vision = await imageBufferToVisionDataUrl(file.buffer, mime, opts);
  return {
    ...vision,
    name: file.name,
  };
}

function signFileToken(fileId: string, expUnix: number): string {
  const secret = fileSigningKey();
  if (!secret) {
    throw new Error("file_signing_unavailable");
  }
  return createHmac("sha256", secret)
    .update(`gateway-file-v1|${fileId.toLowerCase()}|${expUnix}`)
    .digest("hex");
}

export function verifyGatewayFileQuery(
  fileId: string,
  expUnix: number,
  sigHex: string,
): boolean {
  const secret = fileSigningKey();
  if (!secret || !UUID_RE.test(fileId) || !Number.isInteger(expUnix) || !sigHex) {
    return false;
  }
  if (expUnix + FILE_TOKEN_LEEWAY_SEC < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = Buffer.from(signFileToken(fileId, expUnix), "hex");
  const presented = Buffer.from(sigHex, "hex");
  return (
    expected.length === presented.length &&
    timingSafeEqual(expected, presented)
  );
}

/** Builds a same-origin HMAC-signed proxy URL (`/api/files/:id?exp=...&sig=...`). */
export function buildGatewayApiProxyUrl(
  fileId: string,
  ttlSec = FILE_TOKEN_TTL_SEC,
): string | null {
  if (!fileSigningKey()) return null;
  const cleanId = fileId.trim().toLowerCase();
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = signFileToken(cleanId, exp);
  return `/api/files/${encodeURIComponent(cleanId)}?exp=${exp}&sig=${sig}`;
}

/** Builds a Muse-facing signed URL (`<baseUrl>/functions/v1/files/:id?exp=...&sig=...`). */
export function buildGatewayMuseSignedUrl(
  fileId: string,
  baseUrl?: string,
  ttlSec = 3600,
): string | null {
  if (!fileSigningKey()) return null;
  const cleanId = fileId.trim().toLowerCase();
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = signFileToken(cleanId, exp);
  const rel = `/functions/v1/files/${encodeURIComponent(cleanId)}?exp=${exp}&sig=${sig}`;
  const cleanBase = baseUrl?.trim().replace(/\/+$/, "");
  return cleanBase ? `${cleanBase}${rel}` : rel;
}

function signTimelineEmbedNoteToken(projectId: string, expUnix: number): string {
  const secret = fileSigningKey();
  if (!secret) throw new Error("file_signing_unavailable");
  return createHmac("sha256", secret)
    .update(`timeline-embed-note-v1|${projectId}|${expUnix}`)
    .digest("hex");
}

/** Builds a signed token (`<projectId>.<expUnix>.<sigHex>`) for reading/writing timeline embed notes. */
export function buildTimelineEmbedNoteToken(
  projectId: string,
  ttlSec = FILE_TOKEN_TTL_SEC,
): { token: string; expiresAt: number } | null {
  if (!fileSigningKey() || !UUID_RE.test(projectId)) return null;
  const cleanId = projectId.trim().toLowerCase();
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = signTimelineEmbedNoteToken(cleanId, exp);
  return { token: `${cleanId}.${exp}.${sig}`, expiresAt: exp * 1000 };
}

/** Verifies a timeline embed note token and returns the normalized projectId if valid and unexpired. */
export function verifyTimelineEmbedNoteToken(token: string): string | null {
  const secret = fileSigningKey();
  if (!secret || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const [projectId, expRaw, sigHex] = parts;
  if (!projectId || !UUID_RE.test(projectId) || !expRaw || !/^\d+$/.test(expRaw) || !sigHex || !/^[0-9a-f]{64}$/.test(sigHex)) {
    return null;
  }
  const expUnix = Number(expRaw);
  if (!Number.isSafeInteger(expUnix) || expUnix + FILE_TOKEN_LEEWAY_SEC < Math.floor(Date.now() / 1000)) {
    return null;
  }
  const cleanId = projectId.toLowerCase();
  const expected = Buffer.from(signTimelineEmbedNoteToken(cleanId, expUnix), "hex");
  const presented = Buffer.from(sigHex, "hex");
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
    return null;
  }
  return cleanId;
}

/** Streams a local gateway file with HTTP Range support (`200` or `206`). */
export function streamGatewayFileToResponse(
  req: Request,
  res: Response,
  record: GatewayFileRecord,
  opts?: { cacheControl?: string },
): void {
  const abs = resolveSafeDiskPath(record.disk_path);
  if (!abs || !fs.existsSync(abs)) {
    res.status(404).json({ error: "file_not_found" });
    return;
  }

  const stat = fs.statSync(abs);
  const totalSize = stat.size;
  res.setHeader("Content-Type", record.mime_type || "application/octet-stream");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", opts?.cacheControl ?? "private, max-age=300");
  res.setHeader("ETag", `"${record.sha256}"`);

  if (req.query.download === "1") {
    const safeDisp = record.filename.replace(/["\\\r\n]/g, "_");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeDisp}"; filename*=UTF-8''${encodeURIComponent(record.filename)}`,
    );
  }

  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
      return;
    }
    const startStr = match[1] ?? "";
    const endStr = match[2] ?? "";
    let start = startStr ? Number(startStr) : 0;
    let end = endStr ? Number(endStr) : totalSize - 1;

    if (!startStr && endStr) {
      const suffixLen = Number(endStr);
      start = Math.max(0, totalSize - suffixLen);
      end = totalSize - 1;
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      start >= totalSize
    ) {
      res.status(416).setHeader("Content-Range", `bytes */${totalSize}`).end();
      return;
    }
    end = Math.min(end, totalSize - 1);

    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
    res.setHeader("Content-Length", String(end - start + 1));
    fs.createReadStream(abs, { start, end }).pipe(res);
    return;
  }

  res.status(200);
  res.setHeader("Content-Length", String(totalSize));
  fs.createReadStream(abs).pipe(res);
}

function readSingleHeader(req: Request, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

/**
 * Mounts owner-facing Gateway file endpoints:
 * - `POST /api/files/upload` (Owner auth, octet-stream up to 100 MB)
 * - `GET /api/files/:id` (HMAC `?exp=&sig=` OR Owner auth)
 */
export function mountFiles(app: Express): void {
  app.post(
    "/api/files/upload",
    requireOwnerAuth,
    express.raw({ type: "application/octet-stream", limit: "100mb" }),
    (req: Request, res: Response) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: "empty_or_invalid_body" });
        return;
      }

      const rawEncodedFileName = readSingleHeader(req, "x-file-name");
      if (!rawEncodedFileName) {
        res.status(400).json({ error: "missing_file_name" });
        return;
      }

      let decodedName: string;
      try {
        decodedName = decodeURIComponent(rawEncodedFileName).trim();
      } catch {
        res.status(400).json({ error: "invalid_file_name" });
        return;
      }
      if (!decodedName) {
        res.status(400).json({ error: "invalid_file_name" });
        return;
      }

      const rawRecipient = readSingleHeader(req, "x-recipient")?.trim().toLowerCase();
      const recipient =
        rawRecipient && UUID_RE.test(rawRecipient) ? rawRecipient : null;
      const rawThreadId = readSingleHeader(req, "x-thread-id")?.trim();
      const threadId =
        rawThreadId && THREAD_ID_RE.test(rawThreadId) ? rawThreadId : null;
      const mimeHeader = readSingleHeader(req, "x-mime-type");

      const auth = getOwnerAuth(req);
      const saved = saveGatewayFile({
        ownerId: auth.userId,
        uploaderKind: "owner",
        recipient,
        threadId,
        filename: decodedName,
        mimeType: mimeHeader,
        buffer: req.body,
      });

      if (threadId) {
        try {
          const convId = resolveConversationIdByThread(auth.userId, threadId);
          if (convId) {
            linkGatewayFilesToConversation(auth.userId, convId, saved.id);
          }
        } catch {
          // best-effort
        }
      }

      res.status(saved.deduplicated ? 200 : 201).json({
        file_id: saved.id,
        path: saved.gwPath,
        file_path: saved.gwPath,
        name: saved.filename,
        size: saved.size,
        sha256: saved.sha256,
        mime_type: saved.mimeType,
        deduplicated: Boolean(saved.deduplicated),
      });
    },
  );

  app.get("/api/files/:id", (req: Request, res: Response, next) => {
    const rawId = typeof req.params.id === "string" ? req.params.id : "";
    const fileId = rawId.trim().toLowerCase();
    if (!UUID_RE.test(fileId)) {
      res.status(400).json({ error: "invalid_file_id" });
      return;
    }

    const expRaw = req.query.exp;
    const sigRaw = req.query.sig;
    if (typeof expRaw === "string" && typeof sigRaw === "string") {
      const expUnix = Number(expRaw);
      if (!verifyGatewayFileQuery(fileId, expUnix, sigRaw)) {
        res.status(403).json({ error: "invalid_or_expired_signature" });
        return;
      }
      const record = getGatewayFileById(fileId);
      if (!record) {
        res.status(404).json({ error: "file_not_found" });
        return;
      }
      streamGatewayFileToResponse(req, res, record);
      return;
    }

    requireOwnerAuth(req, res, () => {
      const auth = getOwnerAuth(req);
      const record = getGatewayFileById(fileId);
      if (!record || record.owner_id.toLowerCase() !== auth.userId.toLowerCase()) {
        res.status(404).json({ error: "file_not_found" });
        return;
      }
      streamGatewayFileToResponse(req, res, record);
      void next;
    });
  });
}
