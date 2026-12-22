import { createHash } from "node:crypto";
import express, { type Express, type Request, type Response, type Router } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { ensureCinemaManagerConversation } from "./cinemaManager.js";
import { db } from "./db.js";
import { deskAudit, deskOperatorFromRequest, deskPrincipal } from "./deskAuth.js";
import {
  checkDeskProductionWrite,
  claimDeskOwnerMessage,
  completeDeskOwnerMessage,
  DeskProductionError,
  deskProductionLocksOwner,
  heartbeatDeskProduction,
  pauseFromDeskOwnerMessage,
  readDeskProduction,
  requestDeskProductionControl,
  reserveDeskMessageEffect,
  startDeskProduction,
} from "./deskProduction.js";
import { storeDeskGroupMessage } from "./deskGroupMessages.js";
import { relayEvents } from "./events.js";
import { syncStudioM4aGroup } from "./muse4ai/nativeRooms.js";
import { stableStringify } from "./relay/crypto.js";

function productionRoute(handler: (req: Request, res: Response) => void) {
  return (req: Request, res: Response): void => {
    try {
      handler(req, res);
    } catch (error) {
      if (!(error instanceof DeskProductionError)) throw error;
      res.status(error.status).json({ error: error.code });
    }
  };
}

const checkedSequence = new WeakMap<Request, number | null>();

export function guardDeskProductionWrite(req: Request): void {
  const principal = deskPrincipal(req);
  const sequence = checkDeskProductionWrite(String(req.params.id), principal.id, req.get("X-Desk-Session"), req.get("X-Desk-Owner-Message"));
  if (checkedSequence.has(req) && checkedSequence.get(req) !== sequence) {
    throw new DeskProductionError(409, "desk_production_changed");
  }
  checkedSequence.set(req, sequence);
}

export function mountDeskProduction(router: Router): void {
  router.post("/projects/:id/production/start", async (req, res) => {
    const { id: credentialId, ownerId } = deskPrincipal(req);
    const projectId = String(req.params.id);
    const operator = deskOperatorFromRequest(req);
    const result = db.transaction(() => {
      ensureCinemaManagerConversation(projectId, ownerId, false);
      const started = startDeskProduction({
        projectId, credentialId, ownerId,
        agentName: operator.agentName ?? operator.credentialName,
        launchId: req.body?.launch_id, groupId: req.body?.group_id,
      });
      deskAudit(req, "production.start", projectId);
      return started;
    }).immediate();
    const groupId = result.production.group_id;
    const conversationId = result.production.conversation_id;
    if (groupId && conversationId) {
      await syncStudioM4aGroup(projectId, ownerId, groupId, conversationId).catch(() => {});
    }
    relayEvents.emitToolProjectUpdated(projectId);
    res.json(result);
  });

  router.post("/projects/:id/production/heartbeat", productionRoute((req, res) => {
    const { id: credentialId, ownerId } = deskPrincipal(req);
    const projectId = String(req.params.id);
    const before = readDeskProduction(projectId);
    const result = heartbeatDeskProduction.immediate({
      projectId, ownerId, credentialId, sessionId: req.body?.session_id,
      challenge: req.body?.challenge, ackCommand: req.body?.ack_command, resumeRevision: req.body?.resume_revision,
    });
    if (before.status !== result.production.status || before.connected !== result.production.connected) {
      relayEvents.emitToolProjectUpdated(projectId);
    }
    res.json(result);
  }));

  router.post("/projects/:id/production/control", productionRoute((req, res) => {
    const { id } = deskPrincipal(req);
    const projectId = String(req.params.id);
    if (req.body?.action !== "pause") throw new DeskProductionError(400, "invalid_production_action");
    const production = db.transaction(() => {
      const paused = pauseFromDeskOwnerMessage(projectId, id, req.body.session_id, req.body.message_id);
      deskAudit(req, "production.pause", projectId);
      return paused;
    }).immediate();
    relayEvents.emitToolProjectUpdated(projectId);
    res.json({ production });
  }));

  router.post("/projects/:id/production/messages/:messageId/claim", productionRoute((req, res) => {
    const { id } = deskPrincipal(req);
    const message = claimDeskOwnerMessage.immediate(
      String(req.params.id), id, req.get("X-Desk-Session"), String(req.params.messageId),
    );
    res.json({ message });
  }));

  router.post("/projects/:id/production/messages/:messageId/complete", productionRoute((req, res) => {
    const { id, ownerId } = deskPrincipal(req);
    const projectId = String(req.params.id);
    const messageId = String(req.params.messageId);
    completeDeskOwnerMessage.immediate({
      projectId, credentialId: id, sessionId: req.get("X-Desk-Session"),
      messageId, text: req.body?.text,
      reply: (groupId, agentName, text) => {
        storeDeskGroupMessage({ groupId, ownerId, credentialId: id, agentName, text, paths: [], dispatch: false });
        deskAudit(req, "production.message.reply", messageId);
      },
    });
    relayEvents.emitToolProjectUpdated(projectId);
    res.json({ complete: true });
  }));

  router.use("/projects/:id", (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" ||
        (req.method === "POST" && /^\/groups\/[^/]+\/messages\/?$/.test(req.path))) {
      next();
      return;
    }
    try {
      guardDeskProductionWrite(req);
      const messageId = req.get("X-Desk-Owner-Message");
      const usesDeskCreate = req.method === "POST" && ["/jobs", "/assets", "/groups"].includes(req.path.replace(/\/$/, ""));
      if (messageId && !usesDeskCreate) {
        const request = [req.method, req.path, req.query, req.body ?? null];
        reserveDeskMessageEffect(messageId, createHash("sha256").update(stableStringify(request)).digest("hex"));
      }
      next();
    } catch (error) {
      if (!(error instanceof DeskProductionError)) return next(error);
      res.status(error.status).json({ error: error.code });
    }
  });
}

export function mountOwnerDeskProduction(app: Express): void {
  const path = "/api/tools/projects/:id/production";
  app.get(path, requireOwnerAuth, productionRoute((req, res) => {
    const projectId = String(req.params.id);
    const { userId } = getOwnerAuth(req);
    if (!db.prepare("SELECT 1 FROM relay_tool_projects WHERE id = ? AND owner_id = ?").get(projectId, userId)) {
      throw new DeskProductionError(404, "project_not_found");
    }
    res.json({ production: readDeskProduction(projectId) });
  }));
  app.post(path, requireOwnerAuth, express.json({ limit: "16kb" }), productionRoute((req, res) => {
    const projectId = String(req.params.id);
    const { userId, actorId } = getOwnerAuth(req);
    if (userId !== actorId) throw new DeskProductionError(403, "project_owner_required");
    const production = requestDeskProductionControl.immediate({
      projectId, ownerId: userId, sessionId: req.body?.session_id,
      sequence: req.body?.command_sequence, action: req.body?.action,
    });
    relayEvents.emitToolProjectUpdated(projectId);
    res.json({ production });
  }));
  app.use("/api/tools/projects/:id", (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    requireOwnerAuth(req, res, () => {
      const projectId = String(req.params.id);
      const { userId } = getOwnerAuth(req);
      const owned = db.prepare("SELECT 1 FROM relay_tool_projects WHERE id = ? AND owner_id = ?").get(projectId, userId);
      if (owned && deskProductionLocksOwner(projectId)) {
        res.status(409).json({ error: "desk_controls_production" });
        return;
      }
      next();
    });
  });
}
