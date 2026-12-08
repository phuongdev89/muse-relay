import fs from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import sharp from "sharp";
import { getOwnerAuth, requireAdminAuth, requireOwnerAuth } from "./auth.js";
import { db, dbPath } from "./db.js";
import { env } from "./env.js";
import { sanitizeGatewayFileName, saveGatewayFile } from "./files.js";
import { ImageProviderError, validateRasterImage } from "./imageProviders.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_KOC_NAME_CHARS = 80;
const MAX_KOC_PERSONA_CHARS = 4000;
const MAX_KOC_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_KOC_IMAGE_PIXELS = 40_000_000;
const MAX_MATERIALIZE_IMAGES = 4;
const KOC_TOKEN_TTL_SEC = 4 * 3600;
const KOC_TOKEN_LEEWAY_SEC = 30;
const KOC_THUMB_MAX_DIM = 480;
const KOC_THUMB_QUALITY = 78;

interface KocDbRow {
  id: string;
  owner_id: string;
  name: string;
  persona: string;
  avatar_image_id: string | null;
  created_at: string;
  updated_at: string;
}

interface KocImageDbRow {
  id: string;
  koc_id: string;
  owner_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  disk_path: string;
  created_at: string;
}

export interface KocImageRecord {
  id: string;
  koc_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  thumb_url: string;
  file_url: string;
  created_at: string;
}

export interface KocRecord {
  id: string;
  name: string;
  persona: string;
  avatar_image_id: string | null;
  images: KocImageRecord[];
  created_at: string;
  updated_at: string;
}

type KocImageVariant = "card" | "raw";

function getKocLibraryRootDir(): string {
  const dir = path.resolve(path.dirname(dbPath), "koc-library");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getKocThumbCacheDir(): string {
  const dir = path.resolve(path.dirname(dbPath), "koc-thumb-cache");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function resolveSafeKocDiskPath(diskPath: string): string | null {
  if (!diskPath || typeof diskPath !== "string") return null;
  const root = getKocLibraryRootDir();
  const resolved = path.isAbsolute(diskPath)
    ? path.resolve(diskPath)
    : path.resolve(root, diskPath);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return resolved;
}

function resolveSafeKocDir(ownerId: string, kocId: string): string | null {
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanKoc = kocId.trim().toLowerCase();
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanKoc)) {
    return null;
  }
  const root = getKocLibraryRootDir();
  const resolved = path.resolve(root, cleanOwner, cleanKoc);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return resolved;
}

function cleanupKocThumbCache(imageIds: Iterable<string>): void {
  const ids = new Set<string>();
  for (const raw of imageIds) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().toLowerCase();
    if (UUID_RE.test(clean)) ids.add(clean);
  }
  if (ids.size === 0) return;

  const cacheDir = path.resolve(path.dirname(dbPath), "koc-thumb-cache");
  if (!fs.existsSync(cacheDir)) return;

  try {
    for (const entry of fs.readdirSync(cacheDir)) {
      const sep = entry.indexOf("_");
      if (sep !== 36) continue;
      const prefix = entry.slice(0, 36).toLowerCase();
      if (!ids.has(prefix)) continue;
      const target = path.resolve(cacheDir, entry);
      if (!target.startsWith(`${cacheDir}${path.sep}`)) continue;
      try {
        fs.rmSync(target, { force: true });
      } catch {
        // Best-effort thumb cleanup.
      }
    }
  } catch {
    // Best-effort thumb cleanup.
  }
}

function kocSigningKey(): string {
  return (
    process.env.RELAY_SIGNING_SECRET?.trim() ||
    env.relaySigningSecret ||
    ""
  );
}

function signKocImageToken(
  kocId: string,
  imageId: string,
  variant: KocImageVariant,
  expUnix: number,
): string {
  const secret = kocSigningKey();
  if (!secret) {
    throw new Error("file_signing_unavailable");
  }
  return createHmac("sha256", secret)
    .update(
      `koc-image-v1|${kocId.toLowerCase()}|${imageId.toLowerCase()}|${variant}|${expUnix}`,
    )
    .digest("hex");
}

function verifyKocImageQuery(
  kocId: string,
  imageId: string,
  variant: KocImageVariant,
  expUnix: number,
  sigHex: string,
): boolean {
  const secret = kocSigningKey();
  if (
    !secret ||
    !UUID_RE.test(kocId) ||
    !UUID_RE.test(imageId) ||
    !Number.isInteger(expUnix) ||
    !sigHex ||
    !/^[0-9a-f]+$/i.test(sigHex)
  ) {
    return false;
  }
  if (expUnix + KOC_TOKEN_LEEWAY_SEC < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const expected = Buffer.from(
    signKocImageToken(kocId, imageId, variant, expUnix),
    "hex",
  );
  const presented = Buffer.from(sigHex, "hex");
  return (
    expected.length === presented.length &&
    timingSafeEqual(expected, presented)
  );
}

function buildKocImageUrl(
  kocId: string,
  imageId: string,
  variant: KocImageVariant,
): string {
  const cleanKoc = kocId.trim().toLowerCase();
  const cleanImage = imageId.trim().toLowerCase();
  const basePath = `/api/kocs/${encodeURIComponent(cleanKoc)}/images/${encodeURIComponent(cleanImage)}/file`;
  if (!kocSigningKey()) {
    return `${basePath}?variant=${variant}`;
  }
  const exp = Math.floor(Date.now() / 1000) + KOC_TOKEN_TTL_SEC;
  const sig = signKocImageToken(cleanKoc, cleanImage, variant, exp);
  return `${basePath}?variant=${variant}&exp=${exp}&sig=${sig}`;
}

function toKocImageRecord(row: KocImageDbRow): KocImageRecord {
  return {
    id: row.id,
    koc_id: row.koc_id,
    filename: row.filename,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    thumb_url: buildKocImageUrl(row.koc_id, row.id, "card"),
    file_url: buildKocImageUrl(row.koc_id, row.id, "raw"),
    created_at: row.created_at,
  };
}

function toKocRecord(row: KocDbRow, images: KocImageDbRow[]): KocRecord {
  return {
    id: row.id,
    name: row.name,
    persona: row.persona,
    avatar_image_id: row.avatar_image_id ?? null,
    images: images.map(toKocImageRecord),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function readSingleHeader(req: Request, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return !!val && typeof val === "object" && !Array.isArray(val);
}

function parseUuidParam(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return UUID_RE.test(clean) ? clean : null;
}

const selectKocsByOwnerStmt = db.prepare(`
  SELECT id, owner_id, name, persona, avatar_image_id, created_at, updated_at
  FROM relay_kocs
  WHERE owner_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectKocByIdOwnerStmt = db.prepare(`
  SELECT id, owner_id, name, persona, avatar_image_id, created_at, updated_at
  FROM relay_kocs
  WHERE id = ? AND owner_id = ?
  LIMIT 1
`);

const selectKocImagesByOwnerStmt = db.prepare(`
  SELECT id, koc_id, owner_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
  FROM relay_koc_images
  WHERE owner_id = ?
  ORDER BY created_at ASC
`);

const selectKocImagesByKocOwnerStmt = db.prepare(`
  SELECT id, koc_id, owner_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
  FROM relay_koc_images
  WHERE koc_id = ? AND owner_id = ?
  ORDER BY created_at ASC
`);

const selectKocImageByIdKocStmt = db.prepare(`
  SELECT id, koc_id, owner_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
  FROM relay_koc_images
  WHERE id = ? AND koc_id = ?
  LIMIT 1
`);

const selectKocImageByIdKocOwnerStmt = db.prepare(`
  SELECT id, koc_id, owner_id, filename, mime_type, size_bytes, sha256, disk_path, created_at
  FROM relay_koc_images
  WHERE id = ? AND koc_id = ? AND owner_id = ?
  LIMIT 1
`);

function getOwnedKocRecord(kocId: string, ownerId: string): KocRecord | null {
  const koc = selectKocByIdOwnerStmt.get(kocId, ownerId) as KocDbRow | undefined;
  if (!koc) return null;
  const images = selectKocImagesByKocOwnerStmt.all(kocId, ownerId) as KocImageDbRow[];
  return toKocRecord(koc, images);
}

function handleListKocs(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const kocs = selectKocsByOwnerStmt.all(auth.userId) as KocDbRow[];
  const allImages = selectKocImagesByOwnerStmt.all(auth.userId) as KocImageDbRow[];
  const byKoc = new Map<string, KocImageDbRow[]>();
  for (const img of allImages) {
    const list = byKoc.get(img.koc_id);
    if (list) list.push(img);
    else byKoc.set(img.koc_id, [img]);
  }
  res.json({
    data: kocs.map((koc) => toKocRecord(koc, byKoc.get(koc.id) ?? [])),
  });
}

function handleCreateKoc(req: Request, res: Response): void {
  if (!isPlainRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }
  const rawName = typeof req.body.name === "string" ? req.body.name.trim() : "";
  if (!rawName || rawName.length > MAX_KOC_NAME_CHARS) {
    res.status(400).json({ error: "invalid_koc_name" });
    return;
  }
  let persona = "";
  if (req.body.persona !== undefined && req.body.persona !== null) {
    if (
      typeof req.body.persona !== "string" ||
      req.body.persona.length > MAX_KOC_PERSONA_CHARS
    ) {
      res.status(400).json({ error: "invalid_koc_persona" });
      return;
    }
    persona = req.body.persona.trim();
  }

  const auth = getOwnerAuth(req);
  const id = randomUUID().toLowerCase();
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO relay_kocs
       (id, owner_id, name, persona, avatar_image_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?)`,
  ).run(id, auth.userId, rawName, persona, now, now);

  const created = getOwnedKocRecord(id, auth.userId);
  res.status(201).json({ data: created });
}

function handlePatchKoc(req: Request, res: Response): void {
  const kocId = parseUuidParam(req.params.id);
  if (!kocId) {
    res.status(400).json({ error: "invalid_koc_id" });
    return;
  }
  if (!isPlainRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  const auth = getOwnerAuth(req);
  const existing = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
    | KocDbRow
    | undefined;
  if (!existing) {
    res.status(404).json({ error: "koc_not_found" });
    return;
  }

  let nextName = existing.name;
  if (req.body.name !== undefined) {
    const trimmed = typeof req.body.name === "string" ? req.body.name.trim() : "";
    if (!trimmed || trimmed.length > MAX_KOC_NAME_CHARS) {
      res.status(400).json({ error: "invalid_koc_name" });
      return;
    }
    nextName = trimmed;
  }

  let nextPersona = existing.persona;
  if (req.body.persona !== undefined) {
    if (
      typeof req.body.persona !== "string" ||
      req.body.persona.length > MAX_KOC_PERSONA_CHARS
    ) {
      res.status(400).json({ error: "invalid_koc_persona" });
      return;
    }
    nextPersona = req.body.persona.trim();
  }

  let nextAvatarId = existing.avatar_image_id;
  if (req.body.avatar_image_id !== undefined) {
    if (req.body.avatar_image_id === null || req.body.avatar_image_id === "") {
      nextAvatarId = null;
    } else {
      const avatarId = parseUuidParam(req.body.avatar_image_id);
      if (!avatarId) {
        res.status(400).json({ error: "invalid_avatar_image_id" });
        return;
      }
      const img = selectKocImageByIdKocOwnerStmt.get(
        avatarId,
        kocId,
        auth.userId,
      ) as KocImageDbRow | undefined;
      if (!img) {
        res.status(404).json({ error: "koc_image_not_found" });
        return;
      }
      nextAvatarId = img.id;
    }
  }

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE relay_kocs
     SET name = ?, persona = ?, avatar_image_id = ?, updated_at = ?
     WHERE id = ? AND owner_id = ?`,
  ).run(nextName, nextPersona, nextAvatarId, now, kocId, auth.userId);

  const updated = getOwnedKocRecord(kocId, auth.userId);
  res.json({ data: updated });
}

function handleDeleteKoc(req: Request, res: Response): void {
  const kocId = parseUuidParam(req.params.id);
  if (!kocId) {
    res.status(400).json({ error: "invalid_koc_id" });
    return;
  }

  const auth = getOwnerAuth(req);
  const outcome = db.transaction((): { deleted: boolean; imageIds: string[] } => {
    const koc = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
      | KocDbRow
      | undefined;
    if (!koc) return { deleted: false, imageIds: [] };
    const images = selectKocImagesByKocOwnerStmt.all(kocId, auth.userId) as KocImageDbRow[];
    db.prepare("DELETE FROM relay_kocs WHERE id = ? AND owner_id = ?").run(
      kocId,
      auth.userId,
    );
    return {
      deleted: true,
      imageIds: images.map((img) => img.id),
    };
  }).immediate();

  if (!outcome.deleted) {
    res.status(404).json({ error: "koc_not_found" });
    return;
  }

  const kocDir = resolveSafeKocDir(auth.userId, kocId);
  if (kocDir) {
    try {
      fs.rmSync(kocDir, { recursive: true, force: true });
    } catch {
      // Best-effort disk cleanup.
    }
  }
  cleanupKocThumbCache(outcome.imageIds);
  res.json({ ok: true });
}

async function handleUploadKocImage(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const kocId = parseUuidParam(req.params.id);
    if (!kocId) {
      res.status(400).json({ error: "invalid_koc_id" });
      return;
    }

    const auth = getOwnerAuth(req);
    const ownerId = auth.userId.trim().toLowerCase();
    if (!UUID_RE.test(ownerId)) {
      res.status(400).json({ error: "invalid_owner_id" });
      return;
    }

    const existingKoc = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
      | KocDbRow
      | undefined;
    if (!existingKoc) {
      res.status(404).json({ error: "koc_not_found" });
      return;
    }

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

    let raster: Awaited<ReturnType<typeof validateRasterImage>>;
    try {
      raster = await validateRasterImage(
        req.body,
        MAX_KOC_IMAGE_BYTES,
        MAX_KOC_IMAGE_PIXELS,
      );
    } catch (err) {
      if (err instanceof ImageProviderError) {
        const status = err.code === "image_file_too_large" ? 413 : 400;
        res.status(status).json({ error: err.code });
        return;
      }
      throw err;
    }

    let safeName = sanitizeGatewayFileName(decodedName);
    if (!path.extname(safeName)) {
      safeName = `${safeName}.${raster.extension}`;
    }

    const imageId = randomUUID().toLowerCase();
    const sha256 = createHash("sha256").update(req.body).digest("hex");
    const relPath = path.join(ownerId, kocId, `${imageId}_${safeName}`);
    const absPath = path.resolve(
      path.dirname(dbPath),
      "koc-library",
      ownerId,
      kocId,
      `${imageId}_${safeName}`,
    );
    const root = getKocLibraryRootDir();
    if (!absPath.startsWith(`${root}${path.sep}`)) {
      res.status(400).json({ error: "invalid_disk_path" });
      return;
    }

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, req.body);

    const now = new Date().toISOString();
    const inserted = db.transaction((): KocImageDbRow | null => {
      const freshKoc = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
        | KocDbRow
        | undefined;
      if (!freshKoc) return null;

      db.prepare(
        `INSERT INTO relay_koc_images
           (id, koc_id, owner_id, filename, mime_type, size_bytes, sha256, disk_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        imageId,
        kocId,
        auth.userId,
        safeName,
        raster.mimeType,
        req.body.length,
        sha256,
        relPath,
        now,
      );

      if (!freshKoc.avatar_image_id) {
        db.prepare(
          `UPDATE relay_kocs
           SET avatar_image_id = ?, updated_at = ?
           WHERE id = ? AND owner_id = ?`,
        ).run(imageId, now, kocId, auth.userId);
      } else {
        db.prepare(
          `UPDATE relay_kocs
           SET updated_at = ?
           WHERE id = ? AND owner_id = ?`,
        ).run(now, kocId, auth.userId);
      }

      return selectKocImageByIdKocOwnerStmt.get(
        imageId,
        kocId,
        auth.userId,
      ) as KocImageDbRow;
    }).immediate();

    if (!inserted) {
      fs.rmSync(absPath, { force: true });
      res.status(404).json({ error: "koc_not_found" });
      return;
    }

    res.status(201).json({ data: toKocImageRecord(inserted) });
  } catch (err) {
    next(err);
  }
}

function handleDeleteKocImage(req: Request, res: Response): void {
  const kocId = parseUuidParam(req.params.id);
  const imageId = parseUuidParam(req.params.imageId);
  if (!kocId || !imageId) {
    res.status(400).json({ error: "invalid_koc_or_image_id" });
    return;
  }

  const auth = getOwnerAuth(req);
  const outcome = db.transaction((): { deleted: boolean; diskPath: string | null } => {
    const koc = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
      | KocDbRow
      | undefined;
    if (!koc) return { deleted: false, diskPath: null };

    const img = selectKocImageByIdKocOwnerStmt.get(
      imageId,
      kocId,
      auth.userId,
    ) as KocImageDbRow | undefined;
    if (!img) return { deleted: false, diskPath: null };

    db.prepare(
      "DELETE FROM relay_koc_images WHERE id = ? AND koc_id = ? AND owner_id = ?",
    ).run(imageId, kocId, auth.userId);

    const now = new Date().toISOString();
    if (koc.avatar_image_id === imageId) {
      const nextAvatar = db
        .prepare(
          `SELECT id FROM relay_koc_images
           WHERE koc_id = ? AND owner_id = ?
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get(kocId, auth.userId) as { id: string } | undefined;
      db.prepare(
        `UPDATE relay_kocs
         SET avatar_image_id = ?, updated_at = ?
         WHERE id = ? AND owner_id = ?`,
      ).run(nextAvatar?.id ?? null, now, kocId, auth.userId);
    } else {
      db.prepare(
        `UPDATE relay_kocs
         SET updated_at = ?
         WHERE id = ? AND owner_id = ?`,
      ).run(now, kocId, auth.userId);
    }

    return { deleted: true, diskPath: img.disk_path };
  }).immediate();

  if (!outcome.deleted) {
    res.status(404).json({ error: "koc_image_not_found" });
    return;
  }

  if (outcome.diskPath) {
    const absPath = resolveSafeKocDiskPath(outcome.diskPath);
    if (absPath) {
      try {
        fs.rmSync(absPath, { force: true });
      } catch {
        // Best-effort disk cleanup.
      }
    }
  }
  cleanupKocThumbCache([imageId]);
  res.json({ ok: true });
}

async function serveKocImageRecord(
  req: Request,
  res: Response,
  image: KocImageDbRow,
  variant: KocImageVariant,
): Promise<void> {
  const absPath = resolveSafeKocDiskPath(image.disk_path);
  if (!absPath || !fs.existsSync(absPath)) {
    res.status(404).json({ error: "koc_image_not_found" });
    return;
  }

  if (variant === "card") {
    const cacheDir = getKocThumbCacheDir();
    const safeSha = image.sha256.toLowerCase();
    const thumbPath = path.resolve(
      cacheDir,
      `${image.id}_${safeSha}_card.webp`,
    );
    if (!thumbPath.startsWith(`${cacheDir}${path.sep}`)) {
      res.status(500).json({ error: "invalid_thumb_path" });
      return;
    }

    const etag = `"${safeSha}-card"`;
    const ifNoneMatch = req.headers["if-none-match"];
    if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() === etag) {
      res.status(304).end();
      return;
    }

    try {
      const cached = await readFile(thumbPath);
      if (cached.length > 0) {
        res.status(200);
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("Cache-Control", "private, max-age=300");
        res.setHeader("ETag", etag);
        res.setHeader("Content-Length", String(cached.length));
        res.end(cached);
        return;
      }
    } catch {
      // Cache miss; generate thumbnail below.
    }

    try {
      const webpBuf = await sharp(absPath, { failOn: "none" })
        .rotate()
        .resize({
          width: KOC_THUMB_MAX_DIM,
          height: KOC_THUMB_MAX_DIM,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: KOC_THUMB_QUALITY })
        .toBuffer();

      const tmpPath = `${thumbPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmpPath, webpBuf);
        await rename(tmpPath, thumbPath);
      } catch {
        await rm(tmpPath, { force: true }).catch(() => {});
      }

      res.status(200);
      res.setHeader("Content-Type", "image/webp");
      res.setHeader("Cache-Control", "private, max-age=300");
      res.setHeader("ETag", etag);
      res.setHeader("Content-Length", String(webpBuf.length));
      res.end(webpBuf);
      return;
    } catch {
      res.status(422).json({ error: "thumbnail_generation_failed" });
      return;
    }
  }

  const etag = `"${image.sha256}"`;
  const ifNoneMatch = req.headers["if-none-match"];
  if (typeof ifNoneMatch === "string" && ifNoneMatch.trim() === etag) {
    res.status(304).end();
    return;
  }

  const stat = fs.statSync(absPath);
  res.status(200);
  res.setHeader("Content-Type", image.mime_type || "application/octet-stream");
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("ETag", etag);
  res.setHeader("Content-Length", String(stat.size));
  fs.createReadStream(absPath).pipe(res);
}

function handleGetKocImageFile(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const kocId = parseUuidParam(req.params.id);
  const imageId = parseUuidParam(req.params.imageId);
  if (!kocId || !imageId) {
    res.status(400).json({ error: "invalid_koc_or_image_id" });
    return;
  }

  const rawVariant = req.query.variant;
  let variant: KocImageVariant = "raw";
  if (rawVariant !== undefined && rawVariant !== "") {
    if (rawVariant !== "card" && rawVariant !== "raw") {
      res.status(400).json({ error: "invalid_variant" });
      return;
    }
    variant = rawVariant;
  }

  const expRaw = req.query.exp;
  const sigRaw = req.query.sig;
  if (expRaw !== undefined || sigRaw !== undefined) {
    if (typeof expRaw !== "string" || typeof sigRaw !== "string") {
      res.status(403).json({ error: "invalid_or_expired_signature" });
      return;
    }
    const expUnix = Number(expRaw);
    if (!verifyKocImageQuery(kocId, imageId, variant, expUnix, sigRaw)) {
      res.status(403).json({ error: "invalid_or_expired_signature" });
      return;
    }
    const image = selectKocImageByIdKocStmt.get(imageId, kocId) as
      | KocImageDbRow
      | undefined;
    if (!image) {
      res.status(404).json({ error: "koc_image_not_found" });
      return;
    }
    void serveKocImageRecord(req, res, image, variant).catch(next);
    return;
  }

  requireOwnerAuth(req, res, () => {
    const auth = getOwnerAuth(req);
    const image = selectKocImageByIdKocOwnerStmt.get(
      imageId,
      kocId,
      auth.userId,
    ) as KocImageDbRow | undefined;
    if (!image) {
      res.status(404).json({ error: "koc_image_not_found" });
      return;
    }
    void serveKocImageRecord(req, res, image, variant).catch(next);
  });
}

function handleMaterializeKocImages(req: Request, res: Response): void {
  const kocId = parseUuidParam(req.params.id);
  if (!kocId) {
    res.status(400).json({ error: "invalid_koc_id" });
    return;
  }
  if (!isPlainRecord(req.body) || !Array.isArray(req.body.image_ids)) {
    res.status(400).json({ error: "invalid_image_ids" });
    return;
  }
  const rawIds = req.body.image_ids;
  if (rawIds.length < 1 || rawIds.length > MAX_MATERIALIZE_IMAGES) {
    res.status(400).json({ error: "invalid_image_ids_count" });
    return;
  }

  const imageIds: string[] = [];
  for (const rawId of rawIds) {
    const parsed = parseUuidParam(rawId);
    if (!parsed) {
      res.status(400).json({ error: "invalid_image_ids" });
      return;
    }
    if (!imageIds.includes(parsed)) {
      imageIds.push(parsed);
    }
  }

  const auth = getOwnerAuth(req);
  const koc = selectKocByIdOwnerStmt.get(kocId, auth.userId) as
    | KocDbRow
    | undefined;
  if (!koc) {
    res.status(404).json({ error: "koc_not_found" });
    return;
  }

  const resolvedImages: Array<{ row: KocImageDbRow; absPath: string }> = [];
  for (const imageId of imageIds) {
    const row = selectKocImageByIdKocOwnerStmt.get(
      imageId,
      kocId,
      auth.userId,
    ) as KocImageDbRow | undefined;
    if (!row) {
      res.status(404).json({ error: "koc_image_not_found" });
      return;
    }
    const absPath = resolveSafeKocDiskPath(row.disk_path);
    if (!absPath || !fs.existsSync(absPath)) {
      res.status(404).json({ error: "koc_image_not_found" });
      return;
    }
    resolvedImages.push({ row, absPath });
  }

  const materialized: Array<{ id: string; file_path: string; muse_name: string }> = [];
  for (const { row, absPath } of resolvedImages) {
    const buffer = fs.readFileSync(absPath);
    const saved = saveGatewayFile({
      ownerId: auth.userId,
      uploaderKind: "owner",
      filename: row.filename,
      mimeType: row.mime_type,
      buffer,
    });
    materialized.push({
      id: saved.id,
      file_path: saved.gwPath,
      muse_name: koc.name,
    });
  }

  res.json({ data: materialized });
}

/**
 * Mounts owner/admin KOC Library endpoints (`/api/kocs/*`), using isolated
 * disk storage (`data/koc-library/` & `data/koc-thumb-cache/`) separate from
 * production Gateway files.
 */
export function mountKocs(app: Express): void {
  const jsonParser = express.json({ limit: "64kb" });

  app.get("/api/kocs", requireOwnerAuth, handleListKocs);
  app.post("/api/kocs", requireAdminAuth, jsonParser, handleCreateKoc);
  app.patch("/api/kocs/:id", requireAdminAuth, jsonParser, handlePatchKoc);
  app.delete("/api/kocs/:id", requireAdminAuth, handleDeleteKoc);

  app.post(
    "/api/kocs/:id/images",
    requireAdminAuth,
    express.raw({ type: "application/octet-stream", limit: "25mb" }),
    handleUploadKocImage,
  );
  app.delete(
    "/api/kocs/:id/images/:imageId",
    requireAdminAuth,
    handleDeleteKocImage,
  );
  app.get("/api/kocs/:id/images/:imageId/file", handleGetKocImageFile);
  app.post(
    "/api/kocs/:id/materialize",
    requireOwnerAuth,
    jsonParser,
    handleMaterializeKocImages,
  );
}
