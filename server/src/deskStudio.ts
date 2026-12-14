import type { Request, Response, Router } from "express";
import { db } from "./db.js";
import { deskAudit, deskCreate, DeskError, deskOperatorFromRequest, deskPrincipal } from "./deskAuth.js";
import { relayEvents } from "./events.js";
import { ensureStudioWorkspace } from "./studioWorkspace.js";
import {
  approveCinemaResource,
  cinemaManagerInfo,
  configureCinemaManager,
  evaluateCinemaDependencies,
  rejectCinemaResource,
  retryCinemaNode,
  startCinemaManager,
} from "./cinemaManager.js";
import {
  attachDeskCharacterReference,
  clearDeskCharacterReferences,
  setDeskCharacterPrompt,
  updateDeskProjectConfig,
  createStudioProject,
  enqueueDeskStudioJob,
  generateDeskCharacterReference,
  getDeskStudioJob,
  getStudioProject,
  readDeskProjectConfig,
  listDeskStudioJobs,
  parseStudioOrchestrator,
  patchDeskStudioProject,
  reviseDeskStudioScene,
  saveDeskStudioStoryboard,
  selectDeskStudioFrame,
  stopActiveDeskJobsForNode,
  StudioError,
  validateDeskProjectAgentSelection,
  type ToolProjectRecord,
} from "./tools.js";

export { startDeskStudioJobs } from "./tools.js";

const startingCinemaManagers = new Map<string, ReturnType<typeof startCinemaManager>>();

function sendStudioUpdate(project: ToolProjectRecord): void {
  relayEvents.emitToolProjectUpdated(project.id, {
    state_revision: project.state_revision,
    updated_at: project.updated_at,
  });
}

function handleStudioRoute(handler: (req: Request, res: Response) => void | Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof StudioError) {
        throw new DeskError(error.status, error.code, error.message, error.details);
      }
      throw error;
    }
  };
}

export function mountDeskStudio(router: Router): void {
  router.post("/projects", handleStudioRoute((req, res) => {
    const { ownerId } = deskPrincipal(req);
    let createdProject: ToolProjectRecord | undefined;
    const created = deskCreate(req, res, "project.create", req.body, () => {
      const body: unknown = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new StudioError(400, "invalid_body");
      const input = body as Record<string, unknown>;
      const toolId = input.tool_id === undefined || input.tool_id === null ? "cinemaflow" : input.tool_id;
      const orchestrator = parseStudioOrchestrator(input.orchestrator, "desk");
      createdProject = createStudioProject(ownerId, {
        ...input,
        tool_id: toolId,
        ...(orchestrator === "cinema_manager" && input.llm_managed === undefined ? { llm_managed: true } : {}),
      }, orchestrator, deskOperatorFromRequest(req));
      return { status: 201, body: { project: createdProject }, resourceId: createdProject.id };
    });
    if (created && createdProject) {
      sendStudioUpdate(createdProject);
      void ensureStudioWorkspace(createdProject.id, ownerId).catch(() => {
        console.error("[desk] Studio workspace initialization failed");
      });
    }
  }));

  router.get("/projects/:id", handleStudioRoute((req, res) => {
    const project = getStudioProject(String(req.params.id), deskPrincipal(req).ownerId);
    deskAudit(req, "project.read", project.id);
    res.json({ project: { ...project, config: readDeskProjectConfig(project.state, project) } });
  }));

  router.patch("/projects/:id", handleStudioRoute((req, res) => {
    const project = db.transaction(() => {
      const updated = patchDeskStudioProject(String(req.params.id), deskPrincipal(req).ownerId, req.body, deskOperatorFromRequest(req));
      deskAudit(req, "project.update", updated.id);
      return updated;
    }).immediate();
    sendStudioUpdate(project);
    res.json({ project });
  }));

  router.put("/projects/:id/storyboard", handleStudioRoute((req, res) => {
    const project = db.transaction(() => {
      const updated = saveDeskStudioStoryboard(String(req.params.id), deskPrincipal(req).ownerId, req.body);
      deskAudit(req, "storyboard.save", updated.id);
      return updated;
    }).immediate();
    sendStudioUpdate(project);
    res.json({ project });
  }));

  router.patch("/projects/:id/scenes/:sceneId", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const sceneId = String(req.params.sceneId);
    const { ownerId } = deskPrincipal(req);
    const result = db.transaction(() => {
      const revised = reviseDeskStudioScene(projectId, ownerId, sceneId, req.body);
      deskAudit(req, "scene.revise", `${revised.project.id}:${revised.scene_id}`);
      return revised;
    }).immediate();
    if (result.changed_fields.length > 0) {
      sendStudioUpdate(result.project);
    }
    res.json({
      project: result.project,
      project_id: result.project.id,
      scene_id: result.scene_id,
      storyboard_revision: result.project.state_revision,
      state_revision: result.project.state_revision,
      total_duration_seconds: result.total_duration_seconds,
      changed_fields: result.changed_fields,
      nodes_to_retry: result.nodes_to_retry,
      updated_at: result.project.updated_at,
    });
  }));

  router.post("/projects/:id/manager", async (req, res, next) => {
    try {
      const projectId = String(req.params.id);
      const { ownerId } = deskPrincipal(req);
      const project = getStudioProject(projectId, ownerId);
      if (project.orchestrator !== "cinema_manager") throw new DeskError(409, "desk_controls_production");
      if (req.body?.action !== "start") throw new DeskError(400, "invalid_manager_action");
      const manager = cinemaManagerInfo(projectId);
      if (manager?.enabled && manager.status === "running") {
        deskAudit(req, "manager.start", projectId);
        res.json({ manager });
        return;
      }
      let pending = startingCinemaManagers.get(projectId);
      if (!pending) {
        if (!manager?.enabled) configureCinemaManager(projectId, ownerId, true);
        pending = startCinemaManager(projectId, ownerId);
        startingCinemaManagers.set(projectId, pending);
      }
      let result: Awaited<ReturnType<typeof startCinemaManager>>;
      try {
        result = await pending;
      } finally {
        if (startingCinemaManagers.get(projectId) === pending) startingCinemaManagers.delete(projectId);
      }
      if (!result.ok) {
        const current = cinemaManagerInfo(projectId);
        if (result.error !== "manager_busy" || !current?.enabled || current.status !== "running") {
          throw new DeskError(result.status, result.error);
        }
      }
      deskAudit(req, "manager.start", projectId);
      res.json({ manager: cinemaManagerInfo(projectId) });
    } catch (error) {
      next(
        error instanceof StudioError
          ? new DeskError(error.status, error.code, error.message, error.details)
          : error,
      );
    }
  });

  router.post("/projects/:id/character-reference", async (req, res, next) => {
    try {
      const body: unknown = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new DeskError(400, "invalid_body");
      }
      const input = body as Record<string, unknown>;
      const projectId = String(req.params.id);
      const { ownerId } = deskPrincipal(req);
      if (input.asset_id !== undefined) {
        const result = attachDeskCharacterReference(projectId, ownerId, input.asset_id, input.prompt);
        deskAudit(req, "character_reference.attach", result.asset_id);
        res.json(result);
      } else if (input.prompt_only === true && typeof input.prompt === "string" && input.prompt.trim()) {
        const result = setDeskCharacterPrompt(projectId, ownerId, input.prompt);
        deskAudit(req, "character_reference.prompt", projectId);
        res.json(result);
      } else if (typeof input.prompt === "string" && input.prompt.trim()) {
        deskAudit(req, "character_reference.generate", projectId);
        await generateDeskCharacterReference(req, res, projectId, ownerId);
      } else {
        throw new DeskError(400, "invalid_character_reference_request");
      }
    } catch (error) {
      next(
        error instanceof StudioError
          ? new DeskError(error.status, error.code, error.message, error.details)
          : error,
      );
    }
  });

  router.delete("/projects/:id/character-reference", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const assetId = typeof req.query.asset_id === "string" ? req.query.asset_id : undefined;
    const result = clearDeskCharacterReferences(projectId, ownerId, assetId);
    deskAudit(req, "character_reference.delete", assetId ?? projectId);
    res.json(result);
  }));

  router.patch("/projects/:id/config", handleStudioRoute((req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DeskError(400, "invalid_body");
    }
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const result = updateDeskProjectConfig(projectId, ownerId, body as Record<string, unknown>);
    deskAudit(req, "project.config.update", projectId);
    res.json(result);
  }));

  router.post("/projects/:id/jobs", handleStudioRoute((req, res) => {
    const { ownerId } = deskPrincipal(req);
    let launch: (() => void) | undefined;
    const created = deskCreate(req, res, "job.create", req.body, () => {
      const job = enqueueDeskStudioJob(String(req.params.id), ownerId, req.body);
      launch = job.launch;
      return { status: 202, body: { job_id: job.jobId }, resourceId: job.jobId };
    });
    if (created) launch?.();
  }));

  router.get("/projects/:id/jobs", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const jobs = listDeskStudioJobs(projectId, deskPrincipal(req).ownerId);
    deskAudit(req, "job.list", projectId);
    res.json({ jobs });
  }));

  router.get("/projects/:id/jobs/:jobId", handleStudioRoute((req, res) => {
    const job = getDeskStudioJob(String(req.params.id), deskPrincipal(req).ownerId, String(req.params.jobId));
    deskAudit(req, "job.read", job.id);
    res.json({ job });
  }));

  router.put("/projects/:id/jobs/:jobId/selection", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const ownerId = deskPrincipal(req).ownerId;
    const jobId = String(req.params.jobId);
    const project = db.transaction(() => {
      const updated = selectDeskStudioFrame(
        projectId, ownerId, jobId, req.body,
      );
      deskAudit(req, "frame.select", projectId);
      return updated;
    }).immediate();
    const selectedJob = getDeskStudioJob(projectId, ownerId, jobId);
    if (selectedJob.scene_id) {
      stopActiveDeskJobsForNode(projectId, ownerId, selectedJob.scene_id, selectedJob.node_type, undefined);
    }
    sendStudioUpdate(project);
    res.json({ asset_id: req.body.asset_id });
  }));

  router.post("/projects/:id/jobs/:jobId/cancel", handleStudioRoute((req, res) => {
    const job = getDeskStudioJob(String(req.params.id), deskPrincipal(req).ownerId, String(req.params.jobId), true);
    deskAudit(req, "job.cancel", job.id);
    res.json({ job });
  }));

  router.get("/projects/:id/dependencies", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const result = evaluateCinemaDependencies({ projectId, ownerId });
    if (!result) throw new DeskError(404, "project_not_found");
    deskAudit(req, "dependencies.read", projectId);
    res.json(result);
  }));

  router.post("/projects/:id/approve", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const project = getStudioProject(projectId, ownerId);
    if (project.orchestrator !== "desk") throw new DeskError(409, "cinema_manager_controls_production");
    const { target_key, file_path, message_id } = req.body ?? {};
    const ok = approveCinemaResource({
      projectId,
      ownerId,
      ...(typeof message_id === "string" ? { messageId: message_id } : {}),
      ...(typeof target_key === "string" ? { targetKey: target_key } : {}),
      ...(typeof file_path === "string" ? { filePath: file_path } : {}),
    });
    if (!ok) throw new DeskError(409, "resource_no_longer_approvable");
    deskAudit(req, "resource.approve", projectId);
    res.json({ ok: true });
  }));

  router.post("/projects/:id/reject", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const project = getStudioProject(projectId, ownerId);
    if (project.orchestrator !== "desk") throw new DeskError(409, "cinema_manager_controls_production");
    const { target_key, file_path } = req.body ?? {};
    if (typeof target_key !== "string") throw new DeskError(400, "invalid_target_key");
    const ok = rejectCinemaResource({
      projectId,
      ownerId,
      targetKey: target_key,
      ...(typeof file_path === "string" ? { filePath: file_path } : {}),
    });
    if (!ok) throw new DeskError(409, "resource_not_rejectable");
    deskAudit(req, "resource.reject", projectId);
    res.json({ ok: true });
  }));

  router.post("/projects/:id/retry", handleStudioRoute(async (req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const project = getStudioProject(projectId, ownerId);
    if (project.orchestrator !== "cinema_manager") {
      throw new DeskError(409, "cinema_manager_not_active");
    }
    const { target_key, preferred_agent, exclude_agent_ids } = req.body ?? {};
    if (typeof target_key !== "string") throw new DeskError(400, "invalid_target_key");
    const kind = target_key.endsWith(":video") ? "video" : "image";
    const selection =
      preferred_agent !== undefined || exclude_agent_ids !== undefined
        ? validateDeskProjectAgentSelection(projectId, ownerId, kind, {
            preferredAgent: preferred_agent,
            excludeAgentIds: exclude_agent_ids,
          })
        : undefined;
    const result = await retryCinemaNode({
      projectId,
      ownerId,
      targetKey: target_key,
      preferredAgent: selection?.preferredRecipient,
      excludeAgentIds: selection?.excludeRecipients,
    });
    if (!result.ok) throw new DeskError(409, result.reason ?? "retry_failed");
    deskAudit(req, "node.retry", projectId);
    res.json(result);
  }));
}
