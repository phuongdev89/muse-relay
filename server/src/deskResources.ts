import { createHash } from "node:crypto";
import express, { type Express, type Request, type Response, type Router } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { approveCinemaResource, parseTargetSpecFromNodeKey, type ApproveAssetMeta } from "./cinemaManager.js";
import { db } from "./db.js";
import { attachDeskAsset, deskAssetDto, getDeskAsset, listDeskAssets, resolveDeskAssetPath } from "./deskAssetStore.js";
import { deskAudit, deskCreate, DeskError, deskOperatorFromRequest, deskPrincipal } from "./deskAuth.js";
import { relayEvents } from "./events.js";
import { MAX_GATEWAY_FILE_BYTES, saveGatewayFile, streamGatewayFileToResponse, unlinkGatewayDiskFiles } from "./files.js";
import { validateRasterImage } from "./imageProviders.js";
import { buildGroupRules, createRelayGroup, loadGroupRoster } from "./relay/groups.js";
import { storeDeskGroupMessage } from "./deskGroupMessages.js";
import { deskGroupAuthor } from "./deskProduction.js";
import { guardDeskProductionWrite } from "./deskProductionRoutes.js";
import { attachDeskCharacterReference, StudioError } from "./tools.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Group = { id: string; name: string; rules: string | null; created_at: string };
type Member = { muse_recipient: string; name: string };
type ReadContext = { projectId: string; ownerId: string };

function requestId(req: Request, key: string): string {
  const value = req.params[key];
  if (typeof value !== "string" || !UUID_RE.test(value)) throw new DeskError(400, "invalid_id");
  return value.toLowerCase();
}

function projectContext(req: Request, ownerId: string): ReadContext {
  const projectId = requestId(req, "id");
  if (!db.prepare("SELECT 1 FROM relay_tool_projects WHERE id = ? AND owner_id = ?").get(projectId, ownerId)) {
    throw new DeskError(404, "project_not_found");
  }
  return { projectId, ownerId };
}

function jsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseJson(raw: string | null) {
  try {
    return jsonRecord(JSON.parse(raw ?? "{}"));
  } catch {
    return {};
  }
}

function readProjectGroups({ projectId, ownerId }: ReadContext, groupId: string | null = null) {
  return db.prepare(`
    WITH project_groups AS (
      SELECT group_id FROM relay_desk_project_groups WHERE project_id = ?
      UNION SELECT group_id FROM relay_cinema_managers WHERE project_id = ? AND owner_id = ?
    )
    SELECT g.id, g.name, g.rules, g.created_at
    FROM relay_groups g JOIN project_groups p ON p.group_id = g.id
    WHERE g.owner_id = ? AND (? IS NULL OR g.id = ?)
    ORDER BY g.created_at, g.id
  `).all(projectId, projectId, ownerId, ownerId, groupId, groupId) as Group[];
}

function groupDto(group: Group) {
  const members = db.prepare(`
    SELECT muse_recipient, name FROM relay_group_members
    WHERE group_id = ? ORDER BY joined_at, muse_recipient
  `).all(group.id) as Member[];
  return { ...group, members };
}

function groupFor(ctx: ReadContext, groupId: string): Group {
  const group = readProjectGroups(ctx, groupId)[0];
  if (!group) throw new DeskError(404, "group_not_found");
  return group;
}

function groupFields(raw: unknown, ownerId: string, current?: Group) {
  const body = jsonRecord(raw);
  const name = body.name === undefined && current ? current.name
    : typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 64) throw new DeskError(400, "invalid_group_name");

  let rules = current?.rules ?? null;
  if (body.rules !== undefined) {
    if (body.rules !== null && (typeof body.rules !== "string" || body.rules.length > 12000)) {
      throw new DeskError(400, "invalid_group_rules");
    }
    rules = typeof body.rules === "string" ? body.rules.trim() || null : null;
  }

  if (current && body.members === undefined) return { name, rules, members: null };
  const { members } = body;
  if (!Array.isArray(members) || members.length < 1 || members.length > 64) {
    throw new DeskError(400, "invalid_group_members");
  }
  const seen = new Set<string>();
  const ownedRecipient = db.prepare("SELECT 1 FROM relay_muses WHERE recipient = ? AND owner_id = ? AND cap_chat = 1");
  const parsed = members.map((value: unknown): Member => {
    const member = jsonRecord(value);
    const recipient = typeof member.muse_recipient === "string" ? member.muse_recipient.trim().toLowerCase() : "";
    const memberName = typeof member.name === "string" ? member.name.trim() : "";
    if (!UUID_RE.test(recipient) || seen.has(recipient) || !memberName || memberName.length > 64) {
      throw new DeskError(400, "invalid_group_members");
    }
    if (!ownedRecipient.get(recipient, ownerId)) throw new DeskError(404, "group_member_not_found");
    seen.add(recipient);
    return { muse_recipient: recipient, name: memberName };
  });
  return { name, rules, members: parsed };
}

function replaceMembers(groupId: string, members: Member[]) {
  const remove = db.prepare("DELETE FROM relay_group_members WHERE group_id = ? AND muse_recipient = ?");
  const existing = db.prepare("SELECT muse_recipient FROM relay_group_members WHERE group_id = ?")
    .all(groupId) as Array<{ muse_recipient: string }>;
  const wanted = new Set(members.map((m) => m.muse_recipient));
  for (const member of existing) {
    if (!wanted.has(member.muse_recipient)) remove.run(groupId, member.muse_recipient);
  }
  const upsert = db.prepare(`
    INSERT INTO relay_group_members (group_id, muse_recipient, name)
    VALUES (?, ?, ?)
    ON CONFLICT(group_id, muse_recipient) DO UPDATE SET name = excluded.name
  `);
  for (const member of members) upsert.run(groupId, member.muse_recipient, member.name);

  // Preserve additional collaborators used by an existing Studio conversation.
  const update = db.prepare(`
    UPDATE relay_conversations SET participants = ? WHERE id = ? AND group_id = ?
  `);
  const conversations = db.prepare("SELECT id, participants FROM relay_conversations WHERE group_id = ?")
    .all(groupId) as Array<{ id: string; participants: string }>;
  for (const conv of conversations) {
    const participants = JSON.parse(conv.participants) as Array<{ kind: string }>;
    update.run(JSON.stringify([
      ...participants.filter((p) => p.kind !== "muse"),
      ...members.map((m) => ({ kind: "muse", ref: m.muse_recipient, name: m.name })),
    ]), conv.id, groupId);
  }
}

function readMessages(ctx: ReadContext, groupId: string, req: Request, res: Response) {
  groupFor(ctx, groupId);
  const { limit = "50", before, before_id: beforeId } = req.query;
  const count = Number(limit);
  if (typeof limit !== "string" || !Number.isInteger(count) || count < 1 || count > 100 ||
    ((before !== undefined || beforeId !== undefined) &&
      (typeof before !== "string" || !Number.isFinite(Date.parse(before)) ||
        typeof beforeId !== "string" || !UUID_RE.test(beforeId)))) {
    throw new DeskError(400, "invalid_cursor");
  }

  const descending = db.prepare(`
    SELECT p.message_id AS id, p.from_kind, p.from_name, p.turn, p.batch_id, p.created_at,
           m.params, m.status, r.output
    FROM relay_group_posts p
    JOIN relay_messages m ON m.id = p.message_id AND m.owner_id = p.owner_id
    LEFT JOIN relay_results r ON r.message_id = p.message_id AND r.owner_id = p.owner_id
    WHERE p.group_id = ? AND p.owner_id = ?
      AND (? IS NULL OR (p.created_at, p.message_id) < (?, ?))
    ORDER BY p.created_at DESC, p.message_id DESC LIMIT ?
  `).all(groupId, ctx.ownerId, before ?? null, before ?? null, beforeId ?? null, count + 1) as Array<{
    id: string; from_kind: string; from_name: string; turn: number; batch_id: string;
    created_at: string; params: string; status: string; output: string | null;
  }>;
  const hasMore = descending.length > count;
  const items = descending.slice(0, count).reverse().map(({ params, output, ...row }) => {
    const label = `[${row.from_name}]: `;
    const prompt = parseJson(params).prompt;
    const text = row.from_kind === "owner" && typeof prompt === "string"
      ? (prompt.startsWith(label) ? prompt.slice(label.length) : prompt)
      : parseJson(output).text;
    return { ...row, text: typeof text === "string" ? text : "" };
  });
  const oldest = items[0];
  res.json({
    items,
    has_more: hasMore,
    next_cursor: hasMore && oldest ? { before: oldest.created_at, before_id: oldest.id } : null,
  });
}

function sceneExists(ctx: ReadContext, sceneId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM relay_tool_projects p, json_each(p.state_json, '$.scenes') s
    WHERE p.id = ? AND p.owner_id = ? AND json_extract(s.value, '$.plan.id') = ?
    UNION ALL
    SELECT 1 FROM relay_tool_projects p, json_each(p.state_json, '$.storyboard.scenes') s
    WHERE p.id = ? AND p.owner_id = ? AND json_extract(s.value, '$.id') = ?
    LIMIT 1
  `).get(ctx.projectId, ctx.ownerId, sceneId, ctx.projectId, ctx.ownerId, sceneId));
}

type ReadHandler = (ctx: ReadContext, req: Request, res: Response) => void;

const assetList: ReadHandler = ({ projectId, ownerId }, _req, res) => {
  res.json({ items: listDeskAssets(projectId, ownerId).map(deskAssetDto) });
};

const assetDownload: ReadHandler = ({ projectId, ownerId }, req, res) => {
  const record = getDeskAsset(projectId, ownerId, requestId(req, "assetId"));
  if (!record) throw new DeskError(404, "asset_not_found");
  res.attachment(record.filename);
  res.setHeader("X-Content-Type-Options", "nosniff");
  streamGatewayFileToResponse(req, res, record, { cacheControl: "private, no-store" });
};

const groupList: ReadHandler = (ctx, _req, res) => {
  res.json({ items: readProjectGroups(ctx).map(groupDto) });
};

const groupDetail: ReadHandler = (ctx, req, res) => {
  res.json(groupDto(groupFor(ctx, requestId(req, "groupId"))));
};

const groupHistory: ReadHandler = (ctx, req, res) => readMessages(ctx, requestId(req, "groupId"), req, res);

const readRoutes = [
  ["/projects/:id/assets", assetList],
  ["/projects/:id/assets/:assetId", assetDownload],
  ["/projects/:id/groups", groupList],
  ["/projects/:id/groups/:groupId", groupDetail],
  ["/projects/:id/groups/:groupId/messages", groupHistory],
] as const;

function decodeOptionalHeader(req: Request, name: string, maxLen: number, errorCode: string): string | undefined {
  const raw = req.get(name);
  if (raw === undefined) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    throw new DeskError(400, errorCode);
  }
  if (/[\0\r\n]/.test(decoded) || decoded.length > maxLen) {
    throw new DeskError(400, errorCode);
  }
  return decoded || undefined;
}

export function mountDeskResources(router: Router): void {
  for (const [path, handler] of readRoutes) {
    router.get(path, (req, res) => handler(projectContext(req, deskPrincipal(req).ownerId), req, res));
  }

  router.post("/projects/:id/assets", express.raw({ type: "application/octet-stream", limit: MAX_GATEWAY_FILE_BYTES }), async (req, res) => {
    const ctx = projectContext(req, deskPrincipal(req).ownerId);
    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || buffer.length < 1) throw new DeskError(400, "empty_or_invalid_body");
    let filename: string;
    try {
      filename = decodeURIComponent(req.get("X-File-Name") ?? "").trim();
    } catch {
      throw new DeskError(400, "invalid_file_name");
    }
    if (!filename || filename.length > 200 || /[\0\r\n]/.test(filename)) {
      throw new DeskError(400, "invalid_file_name");
    }
    const kind = req.get("X-Asset-Kind") ?? "reference";
    if (kind !== "export" && kind !== "reference") throw new DeskError(400, "invalid_asset_kind");
    const sceneId = req.get("X-Scene-Id") || null;
    let mime = req.get("X-Mime-Type");
    const sha256 = createHash("sha256").update(buffer).digest("hex");

    const rawTargetKey = req.get("X-Target-Key")?.trim() || undefined;
    const rawExpectedRevision = req.get("X-Expected-Revision")?.trim();
    let expectedRevision: number | undefined;
    if (rawExpectedRevision !== undefined && rawExpectedRevision !== "") {
      const parsedRev = Number(rawExpectedRevision);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
        throw new DeskError(400, "invalid_expected_revision");
      }
      expectedRevision = parsedRev;
    }
    const assetName = decodeOptionalHeader(req, "X-Asset-Name", 120, "invalid_asset_name");
    const rawAssetNodeKind = req.get("X-Asset-Node-Kind")?.trim().toLowerCase() || undefined;
    const assetPrompt = decodeOptionalHeader(req, "X-Asset-Prompt", 6000, "invalid_prompt");
    const VALID_ASSET_NODE_KINDS = new Set(["product", "prop", "setting", "other"]);
    if (rawAssetNodeKind !== undefined && !VALID_ASSET_NODE_KINDS.has(rawAssetNodeKind)) {
      throw new DeskError(400, "invalid_asset_kind");
    }

    const isCharacterTarget = Boolean(
      rawTargetKey && (rawTargetKey === "character" || /^character_[A-Za-z0-9_-]{1,64}$/.test(rawTargetKey)),
    );
    const parsedTarget =
      rawTargetKey && !isCharacterTarget && rawTargetKey !== "asset_new"
        ? parseTargetSpecFromNodeKey(rawTargetKey)
        : null;
    if (rawTargetKey) {
      if (kind !== "reference") throw new DeskError(400, "invalid_asset_kind");
      if (!isCharacterTarget && rawTargetKey !== "asset_new") {
        if (!parsedTarget || (parsedTarget.targetType === "scene" && parsedTarget.node === "video")) {
          throw new DeskError(400, "invalid_target_key");
        }
      }
      try {
        const raster = await validateRasterImage(buffer, MAX_GATEWAY_FILE_BYTES, 40_000_000);
        mime = raster.mimeType;
      } catch {
        throw new DeskError(400, isCharacterTarget ? "invalid_character_image" : "invalid_asset_image");
      }
    }

    guardDeskProductionWrite(req);
    const fingerprintPayload = rawTargetKey
      ? {
          sceneId,
          mime,
          kind,
          filename,
          sha256,
          targetKey: rawTargetKey,
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          assetName,
          assetNodeKind: rawAssetNodeKind,
          assetPrompt,
        }
      : { sceneId, mime, kind, filename, sha256 };

    const created = deskCreate(req, res, "asset.upload", fingerprintPayload, () => {
      if (sceneId && !sceneExists(ctx, sceneId)) throw new DeskError(404, "scene_not_found");
      if (rawTargetKey) {
        const projRow = db.prepare("SELECT orchestrator, state_json, state_revision FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
          .get(ctx.projectId, ctx.ownerId) as { orchestrator?: string; state_json: string; state_revision: number } | undefined;
        if (!projRow) throw new DeskError(404, "project_not_found");
        if (projRow.orchestrator !== "desk") throw new DeskError(409, "cinema_manager_controls_production");
        if (expectedRevision !== undefined && projRow.state_revision !== expectedRevision) {
          throw new DeskError(409, "revision_conflict", "Project state_revision changed; retry with latest snapshot.", {
            expected_revision: expectedRevision,
            actual_revision: projRow.state_revision,
          });
        }
        if (parsedTarget?.targetType === "scene" && sceneId) {
          const stateObj = parseJson(projRow.state_json);
          const scenes = Array.isArray(stateObj.scenes) ? stateObj.scenes : [];
          const targetScene = jsonRecord(scenes[parsedTarget.scene]);
          const targetPlan = jsonRecord(targetScene.plan);
          const targetSceneId =
            typeof targetPlan.id === "string"
              ? targetPlan.id
              : typeof targetScene.id === "string"
                ? targetScene.id
                : undefined;
          if (!targetSceneId || targetSceneId !== sceneId) {
            throw new DeskError(409, "scene_target_mismatch", "Target scene index does not match X-Scene-Id.", {
              scene_id: sceneId,
              target_scene_id: targetSceneId ?? null,
              target_key: rawTargetKey,
            });
          }
        }
      }
      const file = saveGatewayFile({ ownerId: ctx.ownerId, uploaderKind: "api", filename, mimeType: mime, buffer });
      try {
        const id = attachDeskAsset(ctx.projectId, file.id, sceneId, kind);
        const row = getDeskAsset(ctx.projectId, ctx.ownerId, id);
        if (!row) throw new Error("asset_commit_failed");

        if (!rawTargetKey) {
          return { status: 201, body: deskAssetDto(row), resourceId: id };
        }

        if (isCharacterTarget) {
          try {
            const attached = attachDeskCharacterReference(ctx.projectId, ctx.ownerId, id, assetPrompt, rawTargetKey, false);
            return {
              status: 201,
              body: { ...deskAssetDto(row), target_key: rawTargetKey, state_revision: attached.state_revision },
              resourceId: id,
            };
          } catch (err) {
            if (err instanceof StudioError) throw new DeskError(err.status, err.code, err.message, err.details);
            throw err;
          }
        }

        const assetMeta: ApproveAssetMeta = {
          ...(assetName ? { name: assetName } : {}),
          ...(rawAssetNodeKind ? { kind: rawAssetNodeKind as ApproveAssetMeta["kind"] } : {}),
          ...(assetPrompt !== undefined ? { prompt: assetPrompt } : {}),
        };
        const ok = approveCinemaResource({
          projectId: ctx.projectId,
          ownerId: ctx.ownerId,
          targetKey: rawTargetKey,
          filePath: `gw://${row.id}/${row.filename}`,
          allowReplace: true,
          ...(Object.keys(assetMeta).length > 0 ? { assetMeta } : {}),
          sourceLabel: "Desk",
          emitEvent: false,
        });
        if (!ok) throw new DeskError(409, "resource_no_longer_approvable");
        const updated = db.prepare("SELECT state_revision FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
          .get(ctx.projectId, ctx.ownerId) as { state_revision: number } | undefined;
        return {
          status: 201,
          body: { ...deskAssetDto(row), target_key: rawTargetKey, state_revision: updated?.state_revision },
          resourceId: id,
        };
      } catch (err) {
        if (!file.deduplicated && file.diskPath) {
          unlinkGatewayDiskFiles([file.diskPath]);
        }
        throw err;
      }
    });
    if (created) {
      const revRow = db.prepare("SELECT state_revision, updated_at FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
        .get(ctx.projectId, ctx.ownerId) as { state_revision: number; updated_at: string } | undefined;
      relayEvents.emitToolProjectUpdated(ctx.projectId, revRow);
    }
  });

  router.post("/projects/:id/groups", (req, res) => {
    const ctx = projectContext(req, deskPrincipal(req).ownerId);
    const created = deskCreate(req, res, "group.create", req.body, () => {
      const { name, rules, members } = groupFields(req.body, ctx.ownerId);
      const id = createRelayGroup(ctx.ownerId, name, rules, members ?? []);
      db.prepare("INSERT INTO relay_desk_project_groups (project_id, group_id) VALUES (?, ?)")
        .run(ctx.projectId, id);
      return { status: 201, body: groupDto(groupFor(ctx, id)), resourceId: id };
    });
    if (created) relayEvents.emitToolProjectUpdated(ctx.projectId);
  });

  router.patch("/projects/:id/groups/:groupId", (req, res) => {
    const ctx = projectContext(req, deskPrincipal(req).ownerId);
    const groupId = requestId(req, "groupId");
    const updated = db.transaction(() => {
      const current = groupFor(ctx, groupId);
      if (db.prepare("SELECT 1 FROM relay_cinema_managers WHERE project_id = ? AND group_id = ?")
        .get(ctx.projectId, groupId)) throw new DeskError(409, "manager_group_locked");
      const { name, rules, members } = groupFields(req.body, ctx.ownerId, current);
      let nextRules = rules;
      if (jsonRecord(req.body).rules === undefined && (members || name !== current.name) && rules) {
        const roster = loadGroupRoster({ groupId, ownerId: ctx.ownerId });
        const workers = roster.filter((entry) => entry.kind !== "openai");
        const collaborators = roster.filter((entry) => entry.kind === "openai");
        if (rules === buildGroupRules(current.name, workers, collaborators)) {
          nextRules = buildGroupRules(name, members ?? workers, collaborators);
        }
      }
      db.prepare("UPDATE relay_groups SET name = ?, rules = ? WHERE id = ? AND owner_id = ?")
        .run(name, nextRules, groupId, ctx.ownerId);
      if (members) replaceMembers(groupId, members);
      deskAudit(req, "group.update", groupId);
      return groupDto(groupFor(ctx, groupId));
    }).immediate();
    relayEvents.emitToolProjectUpdated(ctx.projectId);
    res.json(updated);
  });

  router.post("/projects/:id/groups/:groupId/messages", (req, res) => {
    const principal = deskPrincipal(req);
    const ctx = projectContext(req, principal.ownerId);
    const groupId = requestId(req, "groupId");
    const author = deskGroupAuthor(ctx.projectId, principal.id, req.get("X-Desk-Session"), groupId, req.get("X-Desk-Owner-Message"));
    const operator = deskOperatorFromRequest(req);
    const queued: Array<[string, string]> = [];
    const created = deskCreate(req, res, `group.message.${groupId}`, req.body, () => {
      groupFor(ctx, groupId);
      const body = jsonRecord(req.body);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text || text.length > 6000 || /gw:\/\//i.test(text)) throw new DeskError(400, "invalid_group_message");
      const refs = body.reference_asset_ids ?? [];
      if (!Array.isArray(refs) || refs.length > 4) throw new DeskError(400, "invalid_asset_references");
      const paths = refs.map((id: unknown) => {
        if (typeof id !== "string" || !UUID_RE.test(id)) throw new DeskError(400, "invalid_asset_id");
        const path = resolveDeskAssetPath(ctx.projectId, ctx.ownerId, id.toLowerCase());
        if (!path) throw new DeskError(404, "asset_not_found");
        return path;
      });
      const foreignMember = db.prepare(`
        SELECT 1 FROM relay_group_members gm
        WHERE gm.group_id = ? AND NOT EXISTS (
          SELECT 1 FROM relay_muses m WHERE m.recipient = gm.muse_recipient AND m.owner_id = ?
        )
      `).get(groupId, ctx.ownerId);
      if (foreignMember) throw new DeskError(409, "group_membership_invalid");
      const result = storeDeskGroupMessage({
        groupId, ownerId: ctx.ownerId, credentialId: principal.id,
        agentName: author?.agentName ?? (operator.agentName ?? operator.credentialName).slice(0, 64),
        text, paths, dispatch: author?.dispatch ?? true,
        onMessageQueued: (recipient, id) => queued.push([recipient, id]),
      });
      return { status: 201, body: result, resourceId: result.id };
    });
    if (!created) return;
    for (const [recipient, id] of queued) relayEvents.emitMessageQueued(recipient, id);
    relayEvents.emitToolProjectUpdated(ctx.projectId);
  });
}

export function mountStudioResources(app: Express): void {
  for (const [path, handler] of readRoutes) {
    app.get(`/api/tools${path}`, requireOwnerAuth, (req, res, next) => {
      try {
        handler(projectContext(req, getOwnerAuth(req).userId), req, res);
      } catch (error) {
        if (error instanceof DeskError) res.status(error.status).json({ error: error.code });
        else next(error);
      }
    });
  }
}
