import { randomBytes } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import {
  buildGatewayApiProxyUrl,
  buildTimelineEmbedNoteToken,
  getGatewayFileForOwner,
  parseGatewayFilePath,
  verifyTimelineEmbedNoteToken,
} from "./files.js";

const MAX_TIMELINE_EMBED_NOTE_LENGTH = 10_000;
const SHARE_TTL_SEC = 7 * 24 * 3600;

interface StoredShareClip {
  orderNumber: number;
  shortLabel: string;
  duration: number;
  filePath: string;
}

function projectExists(projectId: string): boolean {
  const row = db
    .prepare("SELECT id FROM relay_tool_projects WHERE id = ?")
    .get(projectId) as { id: string } | undefined;
  return Boolean(row);
}

function slugifyProjectName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

interface TimelineShareShot {
  orderNumber: number;
  shotIndex: number;
  filePath: string;
  ext: string;
}

function extractFramePaths(frame: unknown): string[] {
  if (!frame || typeof frame !== "object") return [];
  const f = frame as Record<string, unknown>;
  const out: string[] = [];
  if (Array.isArray(f.selectedImages) && f.selectedImages.length > 0) {
    for (const item of f.selectedImages) {
      if (item && typeof item === "object" && typeof (item as { file_path?: unknown }).file_path === "string") {
        out.push((item as { file_path: string }).file_path.trim());
      }
    }
  } else if (f.selected && typeof f.selected === "object" && typeof (f.selected as { file_path?: unknown }).file_path === "string") {
    out.push((f.selected as { file_path: string }).file_path.trim());
  }
  return out.filter(Boolean);
}

function extractProjectShots(projectId: string, orderNumbers: number[]): TimelineShareShot[] {
  if (orderNumbers.length === 0) return [];
  const projectRow = db
    .prepare("SELECT state_json FROM relay_tool_projects WHERE id = ?")
    .get(projectId) as { state_json?: string } | undefined;
  if (!projectRow?.state_json) return [];

  let scenes: unknown[] = [];
  try {
    const state = JSON.parse(projectRow.state_json) as { scenes?: unknown };
    if (Array.isArray(state?.scenes)) scenes = state.scenes;
  } catch {
    return [];
  }

  const shots: TimelineShareShot[] = [];
  for (const orderNumber of orderNumbers) {
    const scene = scenes[orderNumber - 1];
    if (!scene || typeof scene !== "object") continue;
    const s = scene as Record<string, unknown>;
    const rawPaths = [...extractFramePaths(s.startFrame), ...extractFramePaths(s.endFrame)];
    const uniquePaths = Array.from(new Set(rawPaths));
    let shotIndex = 0;
    for (const gwPath of uniquePaths) {
      const parsed = parseGatewayFilePath(gwPath);
      if (!parsed) continue;
      const signedPath = buildGatewayApiProxyUrl(parsed.fileId);
      if (!signedPath) continue;
      shotIndex += 1;
      const dotIdx = parsed.filename.lastIndexOf(".");
      const rawExt = dotIdx >= 0 ? parsed.filename.slice(dotIdx).toLowerCase() : "";
      const ext = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : ".png";
      shots.push({ orderNumber, shotIndex, filePath: signedPath, ext });
    }
  }
  return shots;
}

function generateShareCode(): string {
  return randomBytes(6)
    .toString("base64url")
    .replace(/[-_]/g, "a")
    .slice(0, 8);
}

/** Mounts endpoints for timeline short-links, embed share hydration, and auto-saving embed notes. */
export function mountTimelineEmbedNotes(app: Express): void {
  const jsonParser = express.json({ limit: "64kb" });

  app.post("/api/tools/projects/:id/timeline-embed-token", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    const projectId = String(req.params.id ?? "").trim();
    const project = db
      .prepare("SELECT id FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
      .get(projectId, auth.userId) as { id: string } | undefined;
    if (!project) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const issued = buildTimelineEmbedNoteToken(project.id);
    if (!issued) {
      res.status(503).json({ error: "signing_unavailable" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(issued);
  });

  app.post("/api/tools/projects/:id/timeline-share", requireOwnerAuth, jsonParser, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    const projectId = String(req.params.id ?? "").trim();
    const project = db
      .prepare("SELECT id, name FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
      .get(projectId, auth.userId) as { id: string; name: string } | undefined;
    if (!project) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    const body = (req.body ?? {}) as { clips?: unknown };
    if (!Array.isArray(body.clips) || body.clips.length === 0 || body.clips.length > 200) {
      res.status(400).json({ error: "invalid_clips" });
      return;
    }

    const normalized: StoredShareClip[] = [];
    for (const raw of body.clips) {
      if (!raw || typeof raw !== "object") {
        res.status(400).json({ error: "invalid_clips" });
        return;
      }
      const item = raw as Record<string, unknown>;
      const orderNumber = item.orderNumber;
      const shortLabel = item.shortLabel;
      const duration = item.duration;
      const filePath = typeof item.filePath === "string" ? item.filePath.trim() : "";
      if (
        typeof orderNumber !== "number" ||
        !Number.isSafeInteger(orderNumber) ||
        orderNumber <= 0 ||
        typeof shortLabel !== "string" ||
        !shortLabel.trim() ||
        typeof duration !== "number" ||
        !Number.isFinite(duration) ||
        duration <= 0
      ) {
        res.status(400).json({ error: "invalid_clips" });
        return;
      }
      if (filePath && !getGatewayFileForOwner(filePath, auth.userId)) {
        res.status(403).json({ error: "forbidden_file" });
        return;
      }
      normalized.push({
        orderNumber,
        shortLabel: shortLabel.trim().slice(0, 40),
        duration,
        filePath,
      });
    }

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + SHARE_TTL_SEC * 1000;
    const expiresAt = new Date(expiresAtMs).toISOString();
    const code = generateShareCode();

    db.prepare(`
      INSERT INTO relay_timeline_shares (code, project_id, owner_id, project_name, clips_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(code, project.id, auth.userId, project.name, JSON.stringify(normalized), createdAt, expiresAt);

    res.setHeader("Cache-Control", "no-store");
    res.json({
      code,
      shortPath: `/s/${code}`,
      expiresAt: expiresAtMs,
    });
  });

  app.get("/s/:code", (req: Request, res: Response) => {
    const code = String(req.params.code ?? "").trim();
    if (!/^[a-zA-Z0-9]{6,16}$/.test(code)) {
      res.status(404).type("text/plain; charset=utf-8").send("Link chia sẻ không hợp lệ hoặc đã hết hạn.");
      return;
    }
    const nowIso = new Date().toISOString();
    const row = db
      .prepare("SELECT code, project_name FROM relay_timeline_shares WHERE code = ? AND expires_at > ?")
      .get(code, nowIso) as { code: string; project_name: string } | undefined;
    if (!row) {
      res.status(404).type("text/plain; charset=utf-8").send("Link chia sẻ không tồn tại hoặc đã hết hạn.");
      return;
    }
    const slug = slugifyProjectName(row.project_name);
    const target = slug
      ? `/embed/timeline?p=${encodeURIComponent(slug)}&s=${encodeURIComponent(row.code)}`
      : `/embed/timeline?s=${encodeURIComponent(row.code)}`;
    res.redirect(302, target);
  });

  app.get("/api/timeline-embed/share/:code", (req: Request, res: Response) => {
    const code = String(req.params.code ?? "").trim();
    if (!/^[a-zA-Z0-9]{6,16}$/.test(code)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const nowIso = new Date().toISOString();
    const row = db
      .prepare("SELECT code, project_id, project_name, clips_json, expires_at FROM relay_timeline_shares WHERE code = ? AND expires_at > ?")
      .get(code, nowIso) as {
        code: string;
        project_id: string;
        project_name: string;
        clips_json: string;
        expires_at: string;
      } | undefined;
    if (!row) {
      res.status(404).json({ error: "not_found" });
      return;
    }

    let storedClips: StoredShareClip[] = [];
    try {
      const parsed = JSON.parse(row.clips_json) as unknown;
      if (Array.isArray(parsed)) storedClips = parsed as StoredShareClip[];
    } catch {
      storedClips = [];
    }

    const clips = storedClips.map((clip) => {
      let signedPath = "";
      if (clip.filePath) {
        const parsed = parseGatewayFilePath(clip.filePath);
        if (parsed) {
          signedPath = buildGatewayApiProxyUrl(parsed.fileId) ?? "";
        }
      }
      return {
        sceneIndex: clip.orderNumber - 1,
        orderNumber: clip.orderNumber,
        shortLabel: clip.shortLabel,
        nodeName: `${clip.shortLabel}_VIDEO`,
        filePath: signedPath,
        fallbackDurationSec: clip.duration,
        isReady: Boolean(signedPath),
        isRendering: false,
        error: null,
      };
    });

    const shots = extractProjectShots(
      row.project_id,
      clips.map((c) => c.orderNumber),
    );
    const noteToken = buildTimelineEmbedNoteToken(row.project_id)?.token ?? null;
    res.setHeader("Cache-Control", "no-store");
    res.json({
      projectName: row.project_name,
      clips,
      shots,
      noteToken,
      expiresAt: Date.parse(row.expires_at),
    });
  });

  app.get("/api/timeline-embed/note", (req: Request, res: Response) => {
    const token = typeof req.query.token === "string" ? req.query.token : "";
    const projectId = verifyTimelineEmbedNoteToken(token);
    if (!projectId) {
      res.status(401).json({ error: "invalid_or_expired_token" });
      return;
    }
    if (!projectExists(projectId)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const row = db
      .prepare("SELECT note, updated_at FROM relay_timeline_embed_notes WHERE project_id = ?")
      .get(projectId) as { note: string; updated_at: string } | undefined;
    res.setHeader("Cache-Control", "no-store");
    res.json({ note: row?.note ?? "", updatedAt: row?.updated_at ?? null });
  });

  app.put("/api/timeline-embed/note", jsonParser, (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body.token === "string" ? body.token : "";
    const projectId = verifyTimelineEmbedNoteToken(token);
    if (!projectId) {
      res.status(401).json({ error: "invalid_or_expired_token" });
      return;
    }
    if (typeof body.note !== "string" || body.note.length > MAX_TIMELINE_EMBED_NOTE_LENGTH) {
      res.status(400).json({ error: "invalid_note" });
      return;
    }
    if (!projectExists(projectId)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const updatedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO relay_timeline_embed_notes (project_id, note, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        note = excluded.note,
        updated_at = excluded.updated_at
    `).run(projectId, body.note, updatedAt);
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, note: body.note, updatedAt });
  });
}
