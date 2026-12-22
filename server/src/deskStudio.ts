import type { Request, Response, Router } from "express";
import { guardDeskProductionWrite } from "./deskProductionRoutes.js";
import { db } from "./db.js";
import { getDeskAsset } from "./deskAssetStore.js";
import { assertDeskProjectWrite, deskAudit, deskCreate, DeskError, deskOperatorFromRequest, deskPrincipal } from "./deskAuth.js";
import { relayEvents } from "./events.js";
import { getGatewayFileForOwner, readGatewayFileBuffer } from "./files.js";
import { validateRasterImage } from "./imageProviders.js";
import { ensureStudioWorkspace } from "./studioWorkspace.js";
import {
  approveCinemaResource,
  cinemaManagerInfo,
  evaluateCinemaDependencies,
  parseTargetSpecFromNodeKey,
  rejectCinemaResource,
  type ApproveAssetMeta,
} from "./cinemaManager.js";
import {
  attachDeskCharacterReference,
  clearDeskCharacterReferences,
  createDeskAssetNode,
  deleteDeskAssetNode,
  listDeskAssetNodes,
  setDeskCharacterPrompt,
  updateDeskAssetNode,
  updateDeskProjectConfig,
  createStudioProject,
  enqueueDeskStudioJob,
  generateDeskCharacterReference,
  getDeskStudioJob,
  getStudioProject,
  listDeskStudioProjects,
  readDeskProjectConfig,
  listDeskStudioJobs,
  parseStudioOrchestrator,
  patchDeskStudioProject,
  reviseDeskStudioScene,
  saveDeskStudioStoryboard,
  selectDeskStudioFrame,
  stopActiveDeskJobsForNode,
  StudioError,
  validateStudioM4aRoster,
  type ToolProjectRecord,
} from "./tools.js";

export { startDeskStudioJobs } from "./tools.js";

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

async function validateDeskImageAssetMime(
  projectId: string,
  ownerId: string,
  rawAssetId: unknown,
  invalidErrorCode: string,
): Promise<{ assetId: string; validatedMime?: string }> {
  if (typeof rawAssetId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawAssetId.trim())) {
    throw new DeskError(400, "invalid_asset_id");
  }
  const normalizedAssetId = rawAssetId.trim().toLowerCase();
  const asset = getDeskAsset(projectId, ownerId, normalizedAssetId);
  if (!asset) throw new DeskError(404, "asset_not_found");
  if (asset.kind === "export") throw new DeskError(400, invalidErrorCode);
  const rawMime = (asset.mime_type ?? "").toLowerCase();
  if (["image/png", "image/jpeg", "image/jpg", "image/webp"].includes(rawMime)) {
    return { assetId: normalizedAssetId };
  }
  const gwPath = `gw://${asset.id}/${asset.filename}`;
  const maxBytes = 20 * 1024 * 1024;
  try {
    const file = readGatewayFileBuffer(gwPath, maxBytes);
    const raster = await validateRasterImage(file.buffer, maxBytes, 40_000_000);
    return { assetId: normalizedAssetId, validatedMime: raster.mimeType };
  } catch {
    throw new DeskError(400, invalidErrorCode);
  }
}

export function mountDeskStudio(router: Router): void {
  router.get("/projects", handleStudioRoute((req, res) => {
    const { id, ownerId } = deskPrincipal(req);
    const rawToolId = typeof req.query.tool_id === "string" ? req.query.tool_id.trim() : undefined;
    const grants = new Set((db.prepare(
      "SELECT project_id FROM relay_desk_project_grants WHERE credential_id = ?",
    ).all(id) as Array<{ project_id: string }>).map(grant => grant.project_id));
    const projects = listDeskStudioProjects(ownerId, rawToolId || undefined)
      .filter(project => grants.has(project.id));
    deskAudit(req, "project.list", rawToolId || ownerId);
    res.json({ projects });
  }));

  router.post("/projects", handleStudioRoute(async (req, res) => {
    const { ownerId } = deskPrincipal(req);
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new StudioError(400, "invalid_body");
    const input = body as Record<string, unknown>;
    const roster = await validateStudioM4aRoster(ownerId,
      input.m4a_account_ids !== undefined ? input.m4a_account_ids : input.muse_recipients ?? null);
    let createdProject: ToolProjectRecord | undefined;
    const created = deskCreate(req, res, "project.create", req.body, () => {
      let toolId: unknown = input.tool_id;
      if (toolId === undefined || toolId === null) {
        if (input.studio_type !== undefined && input.studio_type !== null) {
          if (input.studio_type === "ingredients") toolId = "ingredients";
          else if (input.studio_type === "start_end_frames") toolId = "cinemaflow";
          else throw new StudioError(400, "invalid_studio_type");
        } else {
          toolId = "ingredients";
        }
      }
      const orchestrator = parseStudioOrchestrator(input.orchestrator, "desk");
      if (orchestrator !== "desk") throw new DeskError(422, "capability_unavailable");
      createdProject = createStudioProject(ownerId, {
        ...input,
        tool_id: toolId,
      }, orchestrator, deskOperatorFromRequest(req), roster);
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

  router.patch("/projects/:id", handleStudioRoute(async (req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw new DeskError(400, "invalid_body");
    if (req.body?.orchestrator === "cinema_manager") throw new DeskError(422, "capability_unavailable");
    const { muse_recipients, m4a_account_ids, ...input } = req.body ?? {};
    const roster = m4a_account_ids !== undefined || muse_recipients !== undefined
      ? await validateStudioM4aRoster(ownerId, m4a_account_ids === undefined ? muse_recipients : m4a_account_ids)
      : undefined;
    assertDeskProjectWrite(req);
    guardDeskProductionWrite(req);
    const project = db.transaction(() => {
      const updated = patchDeskStudioProject(projectId, ownerId, input, deskOperatorFromRequest(req), roster);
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

  router.post("/projects/:id/manager", handleStudioRoute((req) => {
    if (req.body?.action !== "start") throw new DeskError(400, "invalid_manager_action");
    throw new DeskError(422, "capability_unavailable");
  }));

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
        const project = getStudioProject(projectId, ownerId);
        if (project.orchestrator !== "desk") throw new DeskError(409, "cinema_manager_controls_production");
        if (typeof input.asset_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.asset_id.trim())) {
          throw new DeskError(400, "invalid_asset_id");
        }
        const normalizedAssetId = input.asset_id.trim().toLowerCase();
        const asset = getDeskAsset(projectId, ownerId, normalizedAssetId);
        if (!asset) throw new DeskError(404, "asset_not_found");
        if (asset.kind === "export") throw new DeskError(400, "invalid_character_image");
        let validatedMime: string | undefined;
        const rawMime = (asset.mime_type ?? "").toLowerCase();
        if (!["image/png", "image/jpeg", "image/jpg", "image/webp"].includes(rawMime)) {
          const gwPath = `gw://${asset.id}/${asset.filename}`;
          const maxBytes = 20 * 1024 * 1024;
          try {
            const file = readGatewayFileBuffer(gwPath, maxBytes);
            const raster = await validateRasterImage(file.buffer, maxBytes, 40_000_000);
            validatedMime = raster.mimeType;
          } catch {
            throw new DeskError(400, "invalid_character_image");
          }
        }
        guardDeskProductionWrite(req);
        const result = attachDeskCharacterReference(
          projectId,
          ownerId,
          normalizedAssetId,
          input.prompt,
          input.character_id,
          true,
          validatedMime,
        );
        deskAudit(req, "character_reference.attach", result.asset_id);
        res.json(result);
      } else if (input.prompt_only === true && typeof input.prompt === "string" && input.prompt.trim()) {
        const result = setDeskCharacterPrompt(projectId, ownerId, input.prompt, input.character_id);
        deskAudit(req, "character_reference.prompt", projectId);
        res.json(result);
      } else if (typeof input.prompt === "string" && input.prompt.trim()) {
        deskAudit(req, "character_reference.generate", projectId);
        await generateDeskCharacterReference(req, res, projectId, ownerId, () => guardDeskProductionWrite(req));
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
    const characterId = typeof req.query.character_id === "string" ? req.query.character_id : undefined;
    const result = clearDeskCharacterReferences(projectId, ownerId, assetId, characterId);
    deskAudit(req, "character_reference.delete", assetId ?? projectId);
    res.json(result);
  }));

  router.get("/projects/:id/asset-nodes", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const result = listDeskAssetNodes(projectId, ownerId);
    deskAudit(req, "asset_node.list", projectId);
    res.json(result);
  }));

  router.post("/projects/:id/asset-nodes", handleStudioRoute(async (req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DeskError(400, "invalid_body");
    }
    const input = body as Record<string, unknown>;
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    let validatedMime: string | undefined;
    if (input.asset_id !== undefined && input.asset_id !== null) {
      const checked = await validateDeskImageAssetMime(projectId, ownerId, input.asset_id, "invalid_asset_image");
      validatedMime = checked.validatedMime;
    }
    guardDeskProductionWrite(req);
    deskCreate(req, res, "asset_node.create", req.body, () => {
      const created = createDeskAssetNode(projectId, ownerId, req.body, validatedMime);
      return {
        status: 201,
        body: created,
        resourceId: created.asset_node.id,
      };
    });
  }));

  router.patch("/projects/:id/asset-nodes/:nodeId", handleStudioRoute(async (req, res) => {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new DeskError(400, "invalid_body");
    }
    const input = body as Record<string, unknown>;
    const projectId = String(req.params.id);
    const nodeId = String(req.params.nodeId);
    const { ownerId } = deskPrincipal(req);
    let validatedMime: string | undefined;
    if (input.asset_id !== undefined && input.asset_id !== null) {
      const checked = await validateDeskImageAssetMime(projectId, ownerId, input.asset_id, "invalid_asset_image");
      validatedMime = checked.validatedMime;
    }
    guardDeskProductionWrite(req);
    const result = updateDeskAssetNode(projectId, ownerId, nodeId, req.body, validatedMime);
    deskAudit(req, "asset_node.update", result.asset_node.id);
    res.json(result);
  }));

  router.delete("/projects/:id/asset-nodes/:nodeId", handleStudioRoute((req, res) => {
    const projectId = String(req.params.id);
    const nodeId = String(req.params.nodeId);
    const { ownerId } = deskPrincipal(req);
    guardDeskProductionWrite(req);
    const result = deleteDeskAssetNode(projectId, ownerId, nodeId);
    deskAudit(req, "asset_node.delete", result.deleted_node_id);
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

  router.post("/projects/:id/approve", handleStudioRoute(async (req, res) => {
    const projectId = String(req.params.id);
    const { ownerId } = deskPrincipal(req);
    const project = getStudioProject(projectId, ownerId);
    if (project.orchestrator !== "desk") throw new DeskError(409, "cinema_manager_controls_production");
    const { target_key, file_path, message_id, asset_id, name, kind, prompt } = req.body ?? {};
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const VALID_ASSET_KINDS = new Set(["product", "prop", "background", "character", "setting", "other"]);

    if (message_id !== undefined) {
      if (typeof message_id !== "string" || !message_id.trim()) {
        throw new DeskError(400, "invalid_resource_approval");
      }
      if (target_key !== undefined && (typeof target_key !== "string" || !parseTargetSpecFromNodeKey(target_key))) {
        throw new DeskError(400, "invalid_target_key");
      }
      const ok = approveCinemaResource({
        projectId,
        ownerId,
        messageId: message_id.trim(),
        ...(typeof target_key === "string" ? { targetKey: target_key } : {}),
      });
      if (!ok) throw new DeskError(409, "resource_no_longer_approvable");
      deskAudit(req, "resource.approve", projectId);
      res.json({ ok: true });
      return;
    }

    if (typeof target_key !== "string") {
      throw new DeskError(400, "invalid_target_key");
    }
    const trimmedTargetKey = target_key.trim();
    const isAssetNew = trimmedTargetKey === "asset_new";
    const parsedTarget = isAssetNew ? null : parseTargetSpecFromNodeKey(trimmedTargetKey);
    if (!isAssetNew && !parsedTarget) {
      throw new DeskError(400, "invalid_target_key");
    }
    const isAssetTarget = isAssetNew || parsedTarget?.targetType === "asset";
    const isVideoTarget = parsedTarget?.targetType === "scene" && parsedTarget.node === "video";

    let resolvedFilePath: string;
    let hasExplicitAssetId = false;
    if (asset_id !== undefined && asset_id !== null) {
      if (typeof asset_id !== "string" || !UUID_RE.test(asset_id)) {
        throw new DeskError(400, "invalid_asset_id");
      }
      const asset = getDeskAsset(projectId, ownerId, asset_id.toLowerCase());
      if (!asset) throw new DeskError(404, "asset_not_found");
      const gwPath = `gw://${asset.id}/${asset.filename}`;
      if (file_path !== undefined && file_path !== gwPath) {
        throw new DeskError(400, "invalid_resource_approval");
      }
      resolvedFilePath = gwPath;
      hasExplicitAssetId = true;
    } else if (typeof file_path === "string" && file_path.trim()) {
      resolvedFilePath = file_path.trim();
    } else {
      throw new DeskError(400, "invalid_resource_approval");
    }

    const assetMeta: ApproveAssetMeta = {};
    if (name !== undefined) {
      if (typeof name !== "string" || !name.trim()) throw new DeskError(400, "invalid_asset_name");
      assetMeta.name = name.trim();
    }
    if (kind !== undefined) {
      const normalizedKind = typeof kind === "string" ? kind.trim().toLowerCase() : "";
      if (!VALID_ASSET_KINDS.has(normalizedKind)) throw new DeskError(400, "invalid_asset_kind");
      assetMeta.kind = normalizedKind as ApproveAssetMeta["kind"];
    }
    if (prompt !== undefined) {
      if (typeof prompt !== "string") throw new DeskError(400, "invalid_prompt");
      assetMeta.prompt = prompt;
    }

    let matchesCandidate = false;
    if (!isAssetNew && parsedTarget) {
      const state = project.state as Record<string, any>;
      const stateCands: unknown[] =
        parsedTarget.targetType === "asset"
          ? (Array.isArray(state.assets?.[parsedTarget.assetIndex]?.candidates) ? state.assets[parsedTarget.assetIndex].candidates : [])
          : parsedTarget.node === "video"
            ? (Array.isArray(state.scenes?.[parsedTarget.scene]?.video?.candidates) ? state.scenes[parsedTarget.scene].video.candidates : [])
            : (Array.isArray(state.scenes?.[parsedTarget.scene]?.[parsedTarget.node]?.candidates) ? state.scenes[parsedTarget.scene][parsedTarget.node].candidates : []);
      matchesCandidate = stateCands.some(
        (c) => Boolean(c && typeof c === "object" && (c as Record<string, unknown>).file_path === resolvedFilePath),
      );
      if (!matchesCandidate) {
        const manager = cinemaManagerInfo(projectId);
        if (manager?.progress_json) {
          try {
            const parsedProgress = JSON.parse(manager.progress_json) as { nodes?: Record<string, { candidates?: Array<{ filePath?: string }> }> };
            const nodeCands = parsedProgress.nodes?.[trimmedTargetKey]?.candidates ?? [];
            matchesCandidate = nodeCands.some((c) => c.filePath === resolvedFilePath);
          } catch {
            // ignore malformed progress_json
          }
        }
      }
    }

    if (!isVideoTarget && (hasExplicitAssetId || !matchesCandidate)) {
      const errCode = isAssetTarget ? "invalid_asset_image" : "invalid_frame_upload";
      if (!resolvedFilePath.startsWith("gw://") || !getGatewayFileForOwner(resolvedFilePath, ownerId)) {
        throw new DeskError(400, errCode);
      }
      const maxBytes = 20 * 1024 * 1024;
      try {
        const file = readGatewayFileBuffer(resolvedFilePath, maxBytes);
        await validateRasterImage(file.buffer, maxBytes, 40_000_000);
      } catch {
        throw new DeskError(400, errCode);
      }
    }

    guardDeskProductionWrite(req);
    const ok = approveCinemaResource({
      projectId,
      ownerId,
      targetKey: trimmedTargetKey,
      filePath: resolvedFilePath,
      allowReplace: !isVideoTarget && (hasExplicitAssetId || !matchesCandidate),
      ...(Object.keys(assetMeta).length > 0 ? { assetMeta } : {}),
      sourceLabel: "Desk",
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

  router.post("/projects/:id/retry", handleStudioRoute(() => {
    throw new DeskError(422, "capability_unavailable");
  }));
}
