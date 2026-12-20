import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { sha256Hex } from "./apikeys.js";
import { getOwnerAuth, requireAdminAuth } from "./auth.js";
import { DeskProductionError } from "./deskProduction.js";
import { db, insertUsageRow } from "./db.js";
import { isMuseLive } from "./gateway.js";
import { buildDeskQualityPresets } from "./productionSettings.js";

interface DeskPrincipal {
  id: string;
  ownerId: string;
  name: string;
  canCreateProjects: boolean;
}

export interface DeskOperatorRequestInfo {
  credentialId: string;
  credentialName: string;
  agentName: string | null;
  model: string | null;
  hasExplicitAgent: boolean;
  hasExplicitModel: boolean;
}

declare global {
  namespace Express {
    interface Request {
      desk?: DeskPrincipal;
    }
  }
}

export class DeskError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code);
  }
}

export function deskUsageMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedMs = performance.now();
  res.on("finish", () => {
    if (!req.desk) return;
    try {
      insertUsageRow({
        ownerId: req.desk.ownerId,
        keyId: req.desk.id,
        endpoint: `/api/desk/v1${req.path}`,
        model: deskOperatorFromRequest(req).model,
        status: res.statusCode,
        latencyMs: Math.max(0, Math.round(performance.now() - startedMs)),
        promptTokens: null,
        completionTokens: null,
        error: res.statusCode >= 400 ? `http_${res.statusCode}` : null,
      });
    } catch (err) {
      console.error("desk relay_api_usage insert failed:", err);
    }
  });
  next();
}

export function deskPrincipal(req: Request): DeskPrincipal {
  if (!req.desk) throw new DeskError(401, "invalid_desk_credential");
  return req.desk;
}

function credentialRow(where: "c.id" | "c.token_hash", value: string) {
  return db.prepare(
    `SELECT c.id, c.owner_id, c.name, c.can_create_projects
     FROM relay_desk_credentials c JOIN owner_users u ON u.id = c.issued_by
     WHERE ${where} = ? AND c.revoked_at IS NULL AND u.disabled = 0 AND u.role = 'admin'
       AND COALESCE(u.workspace_owner_id, u.id) = c.owner_id`,
  ).get(value) as { id: string; owner_id: string; name: string; can_create_projects: number } | undefined;
}

function sanitizeDeskHeaderValue(raw: string | undefined, maxLen = 128): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

const RECOGNIZED_DESK_UA_RE = /^(?:Antigravity|Codex|muse-desk)\/[^\s]+/i;

export function deskOperatorFromRequest(req: Request): DeskOperatorRequestInfo {
  const principal = deskPrincipal(req);
  const explicitAgent =
    sanitizeDeskHeaderValue(req.get("X-Desk-Agent")) ??
    sanitizeDeskHeaderValue(req.get("X-Desktop-Agent")) ??
    sanitizeDeskHeaderValue(req.get("X-Agent-Name")) ??
    (() => {
      const ua = sanitizeDeskHeaderValue(req.get("User-Agent"), 256);
      if (!ua) return null;
      const match = RECOGNIZED_DESK_UA_RE.exec(ua);
      return match ? match[0].slice(0, 128) : null;
    })();
  const explicitModel =
    sanitizeDeskHeaderValue(req.get("X-Desk-Model")) ??
    sanitizeDeskHeaderValue(req.get("X-Desktop-Model")) ??
    sanitizeDeskHeaderValue(req.get("X-Agent-Model"));
  return {
    credentialId: principal.id,
    credentialName: principal.name,
    agentName: explicitAgent,
    model: explicitModel,
    hasExplicitAgent: explicitAgent !== null,
    hasExplicitModel: explicitModel !== null,
  };
}

export const requireDeskCredential: RequestHandler = (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  const token = /^Bearer (sk-desk-[A-Za-z0-9_-]{43})$/i.exec(req.get("authorization") ?? "")?.[1];
  const row = token ? credentialRow("c.token_hash", sha256Hex(token)) : undefined;
  if (!row) {
    res.setHeader("WWW-Authenticate", "Bearer");
    next(new DeskError(401, "invalid_desk_credential"));
    return;
  }
  req.desk = {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    canCreateProjects: Boolean(row.can_create_projects),
  };
  next();
};

function checkProjectScope(principal: DeskPrincipal, projectId: unknown, write: boolean): void {
  const grant = db.prepare(
    `SELECT g.scope FROM relay_desk_project_grants g
     JOIN relay_tool_projects p ON p.id = g.project_id
     WHERE g.credential_id = ? AND g.project_id = ? AND p.owner_id = ? AND p.tool_id IN ('cinemaflow', 'ingredients')`,
  ).get(principal.id, projectId, principal.ownerId) as { scope: string } | undefined;
  if (!grant) throw new DeskError(404, "project_not_found");
  if (write && grant.scope !== "write") {
    throw new DeskError(403, "project_write_required");
  }
}

export const requireDeskProject: RequestHandler = (req, _res, next) => {
  checkProjectScope(deskPrincipal(req), req.params.id, req.method !== "GET" && req.method !== "HEAD");
  next();
};

export const requireDeskProjectCreate: RequestHandler = (req, _res, next) => {
  if (!deskPrincipal(req).canCreateProjects) throw new DeskError(403, "project_create_required");
  next();
};

function audit(ownerId: string, principalId: string, operation: string, projectId: string | null, resourceId: string): void {
  db.prepare(
    `INSERT INTO relay_desk_audit (owner_id, principal_id, operation, project_id, resource_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(ownerId, principalId, operation, projectId, resourceId, new Date().toISOString());
}

export function deskAudit(req: Request, operation: string, resourceId: string): void {
  const principal = deskPrincipal(req);
  audit(principal.ownerId, principal.id, operation, typeof req.params.id === "string" ? req.params.id : null, resourceId);
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  }) ?? "null";
}

interface CreatedResource {
  status: number;
  body: Record<string, unknown>;
  resourceId: string;
}

function deskRequestIdentity(req: Request, operation: string, payload: unknown) {
  const principal = deskPrincipal(req);
  const key = req.get("Idempotency-Key");
  if (!key) throw new DeskError(400, "idempotency_key_required");
  if (!/^[!-~]{1,128}$/.test(key) || key.includes(",")) throw new DeskError(400, "invalid_idempotency_key");
  const projectId = typeof req.params.id === "string" ? req.params.id : "";
  const fingerprint = sha256Hex(canonicalJson(payload));
  const messageId = projectId ? req.get("X-Desk-Owner-Message") : undefined;
  const requestKey = messageId ? `owner-message:${messageId}:${fingerprint}` : key;
  return { principal, projectId, fingerprint, args: [principal.id, operation, projectId, sha256Hex(requestKey)] };
}

function previousResponse(args: string[], fingerprint: string): { status: number; body: Record<string, unknown> } | undefined {
  const prior = db.prepare(
    `SELECT fingerprint, status, response_json FROM relay_desk_idempotency
     WHERE credential_id = ? AND operation = ? AND project_key = ? AND request_key = ?`,
  ).get(...args) as { fingerprint: string; status: number; response_json: string } | undefined;
  if (!prior) return undefined;
  if (prior.fingerprint !== fingerprint) throw new DeskError(409, "idempotency_conflict");
  return { status: prior.status, body: JSON.parse(prior.response_json) as Record<string, unknown> };
}

/** Commits the resource, grant, audit and replay response before replying. */
export function deskCreate(
  req: Request,
  res: Response,
  operation: string,
  payload: unknown,
  create: () => CreatedResource,
): boolean {
  const { principal, projectId, fingerprint, args } = deskRequestIdentity(req, operation, payload);
  const result = db.transaction(() => {
    const credential = credentialRow("c.id", principal.id);
    if (!credential || credential.owner_id !== principal.ownerId) throw new DeskError(401, "invalid_desk_credential");
    if (projectId) checkProjectScope(principal, projectId, true);
    if (operation === "project.create" && !credential.can_create_projects) {
      throw new DeskError(403, "project_create_required");
    }
    const previous = previousResponse(args, fingerprint);
    if (previous) return { ...previous, created: false };
    const created = create();
    if (operation === "project.create") {
      db.prepare(
        "INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, 'write')",
      ).run(principal.id, created.resourceId);
    }
    db.prepare(
      `INSERT INTO relay_desk_idempotency
       (credential_id, operation, project_key, request_key, fingerprint, status, response_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(...args, fingerprint, created.status, JSON.stringify(created.body));
    audit(principal.ownerId, principal.id, operation, projectId || created.resourceId, created.resourceId);
    return { ...created, created: true };
  }).immediate();
  res.status(result.status).json(result.body);
  return result.created;
}

export const deskCapabilities: RequestHandler = (req, res) => {
  const principal = deskPrincipal(req);
  const projects = db.prepare(
    `SELECT g.project_id, g.scope FROM relay_desk_project_grants g JOIN relay_tool_projects p ON p.id = g.project_id
     WHERE g.credential_id = ? AND p.owner_id = ? AND p.tool_id IN ('cinemaflow', 'ingredients') ORDER BY g.project_id`,
  ).all(principal.id, principal.ownerId);
  const available = db.prepare(
    "SELECT MAX(cap_image) AS image, MAX(cap_video) AS video FROM relay_muses WHERE owner_id = ? AND token_hash IS NOT NULL",
  ).get(principal.ownerId) as { image: number | null; video: number | null };
  const museRows = db.prepare(
    `SELECT recipient, name, cap_chat, cap_image, cap_video, setup_done, last_claim_at, token_rotated_at
     FROM relay_muses
     WHERE owner_id = ? AND token_hash IS NOT NULL
     ORDER BY created_at ASC, recipient ASC`,
  ).all(principal.ownerId) as Array<{
    recipient: string;
    name: string;
    cap_chat: number;
    cap_image: number;
    cap_video: number;
    setup_done: number;
    last_claim_at: string | null;
    token_rotated_at: string | null;
  }>;
  const muses = museRows.map((row) => ({
    recipient: row.recipient,
    name: row.name,
    cap_chat: Boolean(row.cap_chat),
    cap_image: Boolean(row.cap_image),
    cap_video: Boolean(row.cap_video),
    setup_done: Boolean(row.setup_done),
    online: isMuseLive({
      setup_done: Boolean(row.setup_done),
      last_claim_at: row.last_claim_at,
      token_rotated_at: row.token_rotated_at,
    }),
  }));
  const capableImageCount = muses.filter((m) => m.cap_image).length;
  const liveImageCount = muses.filter((m) => m.cap_image && m.online).length;
  const capableVideoCount = muses.filter((m) => m.cap_video).length;
  const liveVideoCount = muses.filter((m) => m.cap_video && m.online).length;
  const quality_presets = buildDeskQualityPresets({
    capableImageCount,
    liveImageCount,
    capableVideoCount,
    liveVideoCount,
  });
  res.json({
    can_create_projects: principal.canCreateProjects,
    supports_frame_candidate_review: true,
    supports_character_reference: true,
    quality_presets,
    projects,
    media: Object.entries(available).filter(([, enabled]) => enabled === 1).map(([kind]) => kind),
    muses,
  });
};

interface CredentialSummary {
  id: string;
  name: string;
  can_create_projects: number;
  token: string | null;
  created_at: string;
  revoked_at: string | null;
}

export function mountDeskCredentials(app: Express, canIssue = true): void {
  const router = express.Router();
  router.use(requireAdminAuth, express.json({ limit: "16kb" }), (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/", (req, res) => {
    const rows = db.prepare(
      `SELECT id, name, can_create_projects, token_secret AS token, created_at, revoked_at
       FROM relay_desk_credentials WHERE owner_id = ? ORDER BY created_at DESC, id`,
    ).all(getOwnerAuth(req).userId) as CredentialSummary[];
    res.json({
      can_issue: canIssue,
      credentials: rows.map((row) => ({ ...row, can_create_projects: Boolean(row.can_create_projects) })),
    });
  });

  router.post("/", (req, res) => {
    if (!canIssue) throw new DeskError(410, "relay_helper_retired");
    const { userId, actorId } = getOwnerAuth(req);
    const { name, can_create_projects: canCreate = false } = req.body ?? {};
    if (typeof name !== "string" || !name.trim() || name.trim().length > 64 || typeof canCreate !== "boolean") {
      throw new DeskError(400, "invalid_credential");
    }
    const id = randomUUID();
    const token = `sk-desk-${randomBytes(32).toString("base64url")}`;
    const createdAt = new Date().toISOString();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO relay_desk_credentials
         (id, owner_id, issued_by, name, token_hash, token_secret, can_create_projects, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, userId, actorId, name.trim(), sha256Hex(token), token, Number(canCreate), createdAt);
      audit(userId, actorId, "credential.issue", null, id);
    }).immediate();
    res.status(201).json({ id, name: name.trim(), token, can_create_projects: canCreate, created_at: createdAt, revoked_at: null });
  });

  router.put("/:id/projects/:projectId", (req, res) => {
    if (!canIssue) throw new DeskError(410, "relay_helper_retired");
    const { userId, actorId } = getOwnerAuth(req);
    const { id, projectId } = req.params;
    const scope: unknown = req.body?.scope;
    if (scope !== "read" && scope !== "write") throw new DeskError(400, "invalid_scope");
    db.transaction(() => {
      const credential = db.prepare(
        "SELECT id FROM relay_desk_credentials WHERE id = ? AND owner_id = ? AND revoked_at IS NULL",
      ).get(id, userId);
      if (!credential) throw new DeskError(404, "credential_not_found");
      const project = db.prepare(
        "SELECT id FROM relay_tool_projects WHERE id = ? AND owner_id = ? AND tool_id IN ('cinemaflow', 'ingredients')",
      ).get(projectId, userId);
      if (!project) throw new DeskError(404, "project_not_found");
      db.prepare(
        `INSERT INTO relay_desk_project_grants (credential_id, project_id, scope) VALUES (?, ?, ?)
         ON CONFLICT(credential_id, project_id) DO UPDATE SET scope = excluded.scope`,
      ).run(id, projectId, scope);
      audit(userId, actorId, "credential.grant", projectId, id);
    }).immediate();
    res.json({ project_id: projectId, scope });
  });

  router.post("/:id/revoke", (req, res) => {
    const { userId, actorId } = getOwnerAuth(req);
    const { id } = req.params;
    db.transaction(() => {
      const credential = db.prepare("SELECT revoked_at FROM relay_desk_credentials WHERE id = ? AND owner_id = ?")
        .get(id, userId) as { revoked_at: string | null } | undefined;
      if (!credential) throw new DeskError(404, "credential_not_found");
      if (credential.revoked_at) return;
      db.prepare("UPDATE relay_desk_credentials SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      audit(userId, actorId, "credential.revoke", null, id);
    }).immediate();
    res.json({ ok: true });
  });

  router.delete("/:id", (req, res) => {
    const { userId, actorId } = getOwnerAuth(req);
    const { id } = req.params;
    db.transaction(() => {
      const deleted = db.prepare("DELETE FROM relay_desk_credentials WHERE id = ? AND owner_id = ?").run(id, userId);
      if (!deleted.changes) throw new DeskError(404, "credential_not_found");
      audit(userId, actorId, "credential.delete", null, id);
    }).immediate();
    res.json({ ok: true });
  });

  router.use(handleDeskError);
  app.use("/api/desk/credentials", router);
}

export const handleDeskError: express.ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof DeskProductionError) {
    res.status(error.status).json({ error: error.code });
    return;
  }
  if (error instanceof DeskError) {
    res.status(error.status).json({
      error: error.code,
      ...(error.message && error.message !== error.code ? { message: error.message } : {}),
      ...(error.details ? { details: error.details } : {}),
    });
    return;
  }
  if (error.type === "entity.parse.failed" || error.type === "entity.too.large") {
    res.status(error.status).json({ error: error.type === "entity.parse.failed" ? "invalid_json" : "payload_too_large" });
    return;
  }
  console.error("[desk] request failed", error instanceof Error ? error.name : "unknown");
  res.status(500).json({ error: "internal_error" });
};
