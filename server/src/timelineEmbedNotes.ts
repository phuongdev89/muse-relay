import express, { type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { buildTimelineEmbedNoteToken, verifyTimelineEmbedNoteToken } from "./files.js";

const MAX_TIMELINE_EMBED_NOTE_LENGTH = 10_000;

function projectExists(projectId: string): boolean {
  const row = db
    .prepare("SELECT id FROM relay_tool_projects WHERE id = ?")
    .get(projectId) as { id: string } | undefined;
  return Boolean(row);
}

/** Mounts endpoints for issuing timeline embed note tokens and reading/saving embed notes. */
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
