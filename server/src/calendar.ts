import { openAsBlob } from "node:fs";
import type { Express, Request, Response } from "express";
import express from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { getGatewayFileForOwner, resolveSafeDiskPath } from "./files.js";
import { validateResourcePath } from "./resources.js";

export const DEFAULT_CALENDAR_API_URL = "http://192.168.10.132:59592";
export const MAX_CALENDAR_UPLOAD_BYTES = 256 * 1024 * 1024;

export interface CalendarTaskSummary {
  id: string;
  title: string;
  date: string;
  scheduled_date: string;
  status: string;
  koc: string;
}

export interface CalendarConfig {
  baseUrl: string;
  token: string;
}

export function getCalendarConfig(): CalendarConfig {
  const rawUrl = (process.env.CALENDAR_API_URL || DEFAULT_CALENDAR_API_URL).trim();
  const baseUrl = rawUrl.replace(/\/+$/, "") || DEFAULT_CALENDAR_API_URL;
  const token = (process.env.CALENDAR_API_TOKEN || "").trim();
  return { baseUrl, token };
}

function buildCalendarHeaders(token: string): Record<string, string> {
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

export function normalizeCalendarTask(raw: unknown): CalendarTaskSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) return null;
  const title = typeof obj.title === "string" ? obj.title.trim() : id;
  const date = typeof obj.date === "string" ? obj.date.trim() : "";
  const scheduled_date = typeof obj.scheduled_date === "string" ? obj.scheduled_date.trim() : "";
  const status = typeof obj.status === "string" ? obj.status.trim() : "";
  const kocWorkflow =
    obj.koc_workflow && typeof obj.koc_workflow === "object" && !Array.isArray(obj.koc_workflow)
      ? (obj.koc_workflow as Record<string, unknown>)
      : null;
  const koc =
    typeof kocWorkflow?.key === "string"
      ? kocWorkflow.key.trim()
      : typeof obj.koc === "string"
        ? obj.koc.trim()
        : "";
  return { id, title, date, scheduled_date, status, koc };
}

export interface CalendarUploadDependencies {
  getConfig?: () => CalendarConfig;
  fetchImpl?: typeof fetch;
  getOwnerId?: (req: Request) => string;
  resolveOwnerFile?: (
    gwPath: string,
    ownerId: string,
  ) => { absPath: string; sizeBytes: number; mimeType: string; filename: string } | null;
  openBlob?: (absPath: string, mimeType: string) => Promise<Blob>;
}

function defaultResolveOwnerFile(gwPath: string, ownerId: string) {
  const record = getGatewayFileForOwner(gwPath, ownerId);
  if (!record) return null;
  const absPath = resolveSafeDiskPath(record.disk_path);
  if (!absPath) return null;
  return {
    absPath,
    sizeBytes: record.size_bytes,
    mimeType: record.mime_type || "video/mp4",
    filename: record.filename,
  };
}

export function createCalendarHandlers(deps: CalendarUploadDependencies = {}) {
  const getConfig = deps.getConfig ?? getCalendarConfig;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getOwnerId = deps.getOwnerId ?? ((req: Request) => getOwnerAuth(req).userId);
  const resolveOwnerFile = deps.resolveOwnerFile ?? defaultResolveOwnerFile;
  const openBlob =
    deps.openBlob ??
    ((absPath: string, mimeType: string) => openAsBlob(absPath, { type: mimeType }));

  async function handleListTasks(req: Request, res: Response): Promise<void> {
    const cfg = getConfig();
    try {
      const upstream = await fetchImpl(`${cfg.baseUrl}/api/campaigns`, {
        method: "GET",
        headers: buildCalendarHeaders(cfg.token),
        signal: AbortSignal.timeout(15_000),
      });
      const bodyText = await upstream.text();
      if (!upstream.ok) {
        res.status(upstream.status >= 400 ? upstream.status : 502).json({
          error: "calendar_upstream_error",
          httpStatus: upstream.status,
          detail: bodyText || upstream.statusText,
        });
        return;
      }
      const parsed = JSON.parse(bodyText) as unknown;
      if (!Array.isArray(parsed)) {
        res.status(502).json({
          error: "calendar_invalid_response",
          httpStatus: upstream.status,
          detail: "Expected array from /api/campaigns",
        });
        return;
      }
      const allTasks = parsed
        .map((item) => normalizeCalendarTask(item))
        .filter((item): item is CalendarTaskSummary => item !== null);
      const q = typeof req.query.q === "string" ? req.query.q.trim().toLowerCase() : "";
      const tasks = q
        ? allTasks.filter(
            (t) =>
              t.title.toLowerCase().includes(q) ||
              t.id.toLowerCase().includes(q) ||
              t.koc.toLowerCase().includes(q),
          )
        : allTasks;
      res.json({ tasks, total: tasks.length });
    } catch (err) {
      res.status(502).json({
        error: "calendar_unreachable",
        httpStatus: 502,
        detail: err instanceof Error ? err.message : "Failed to reach Calendar API",
      });
    }
  }

  async function handleUploadClip(req: Request, res: Response): Promise<void> {
    const taskId = typeof req.params.taskId === "string" ? req.params.taskId.trim() : "";
    if (!taskId) {
      res.status(400).json({ error: "missing_task_id", detail: "Thiếu TASK_ID đích." });
      return;
    }

    const body = (req.body ?? {}) as { file_path?: unknown; filename?: unknown };
    const cleanPath = validateResourcePath(body.file_path);
    if (!cleanPath) {
      res.status(400).json({ error: "invalid_file_path", detail: "Đường dẫn tệp video không hợp lệ." });
      return;
    }

    const ownerId = getOwnerId(req);
    const resolved = resolveOwnerFile(cleanPath, ownerId);
    if (!resolved) {
      res.status(404).json({ error: "file_not_found", detail: "Không tìm thấy tệp video trên máy chủ." });
      return;
    }

    if (resolved.sizeBytes > MAX_CALENDAR_UPLOAD_BYTES) {
      res.status(413).json({
        error: "file_too_large",
        httpStatus: 413,
        detail: `Tệp vượt quá giới hạn 256 MB (${Math.round(resolved.sizeBytes / (1024 * 1024))} MB).`,
      });
      return;
    }

    const rawFilename =
      typeof body.filename === "string" && body.filename.trim()
        ? body.filename.trim()
        : resolved.filename;
    const safeFilename = rawFilename.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim() || "video.mp4";

    const cfg = getConfig();
    try {
      const blob = await openBlob(resolved.absPath, resolved.mimeType);
      const form = new FormData();
      form.append("file", blob, safeFilename);
      form.append("category", "clips");

      const upstream = await fetchImpl(
        `${cfg.baseUrl}/api/campaigns/${encodeURIComponent(taskId)}/upload-asset`,
        {
          method: "POST",
          headers: buildCalendarHeaders(cfg.token),
          body: form,
          redirect: "manual",
          signal: AbortSignal.timeout(120_000),
        },
      );
      const responseText = await upstream.text();

      if (upstream.status === 409) {
        res.status(409).json({
          ok: false,
          keptExisting: true,
          httpStatus: 409,
          taskId,
          filename: safeFilename,
          detail: responseText || "Conflict (409): tệp đích đã tồn tại trên Calendar, giữ nguyên tệp đích.",
        });
        return;
      }

      if (upstream.status !== 200) {
        res.status(upstream.status >= 400 ? upstream.status : 502).json({
          ok: false,
          httpStatus: upstream.status,
          taskId,
          filename: safeFilename,
          detail: responseText || upstream.statusText,
        });
        return;
      }

      res.json({
        ok: true,
        httpStatus: upstream.status,
        taskId,
        filename: safeFilename,
      });
    } catch (err) {
      res.status(502).json({
        ok: false,
        httpStatus: 502,
        taskId,
        filename: safeFilename,
        detail: err instanceof Error ? err.message : "Lỗi kết nối Calendar API",
      });
    }
  }

  return { handleListTasks, handleUploadClip };
}

export function mountCalendarRoutes(app: Express): void {
  const { handleListTasks, handleUploadClip } = createCalendarHandlers();
  const jsonParser = express.json({ limit: "1mb" });
  app.get("/api/calendar/tasks", requireOwnerAuth, handleListTasks);
  app.post("/api/calendar/tasks/:taskId/upload", requireOwnerAuth, jsonParser, handleUploadClip);
}
