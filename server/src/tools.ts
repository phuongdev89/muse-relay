import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { copyDropboxFile, validateDropboxPath } from "./dropbox.js";
import {
  insertMuseJob,
  pollMuseResult,
  readResultOutput,
  resolveMuseModel,
  type MuseRow,
} from "./gateway.js";
import {
  extractCompletionContent,
  fetchOpenAIAgentById,
  formatOpenAIHttpError,
  normalizeChatCompletionsUrl,
  parseCompletionPayload,
  type OpenAIAgentRow,
} from "./openai.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FIXED_TOOL_IDS = new Set(["cinemaflow"]);
const IMAGE_ASPECT_RATIOS = new Set(["9:16", "16:9", "1:1", "4:5", "3:4"]);
const VIDEO_ASPECT_RATIOS = new Set(["9:16", "16:9"]);
const SCENE_ROLES = new Set(["hook", "setup", "body", "reward"]);

const MUSE_JOB_TIMEOUT_MS = 300_000;
const OPENAI_CHAT_TIMEOUT_MS = 180_000;
const MAX_MUSE_RECIPIENTS = 32;
const MAX_PROMPT_CHARS = 4000;

export interface RrCursors {
  image: number;
  video: number;
  chat: number;
}

export interface ToolProjectSummary {
  id: string;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients: string[];
  topic: string;
  scene_count: number;
  created_at: string;
  updated_at: string;
}

export interface ToolProjectRecord {
  id: string;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients: string[];
  state: Record<string, unknown>;
  rr_cursors: RrCursors;
  created_at: string;
  updated_at: string;
}

export interface CinemaFlowScenePlan {
  id: string;
  nameVi: string;
  role: "hook" | "setup" | "body" | "reward";
  durationSeconds: number;
  editorialTrimNotes: string;
  startPrompt: string;
  endPrompt: string;
  videoPrompt: string;
  scaleAnchorDesc: string;
  stateChange: string;
}

export interface CinemaFlowStoryboard {
  topic: string;
  category: string;
  totalDurationSeconds: number;
  scenes: CinemaFlowScenePlan[];
  dependencyExplanation: string;
}

interface ToolProjectDbRow {
  id: string;
  owner_id: string;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients_json: string;
  state_json: string;
  rr_cursors_json: string;
  created_at: string;
  updated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseMuseRecipients(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function parseRrCursors(raw: string): RrCursors {
  const obj = parseJsonObject(raw);
  const toNonNegInt = (val: unknown): number =>
    typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : 0;
  return {
    image: toNonNegInt(obj.image),
    video: toNonNegInt(obj.video),
    chat: toNonNegInt(obj.chat),
  };
}

function extractSummaryFromState(state: Record<string, unknown>): {
  topic: string;
  scene_count: number;
} {
  const storyboard = isRecord(state.storyboard) ? state.storyboard : null;
  const topic =
    nonEmptyString(state.topic) ??
    nonEmptyString(state.topicInput) ??
    (storyboard ? nonEmptyString(storyboard.topic) : undefined) ??
    "";
  let sceneCount = 0;
  if (storyboard && Array.isArray(storyboard.scenes)) {
    sceneCount = storyboard.scenes.length;
  } else if (Array.isArray(state.scenes)) {
    sceneCount = state.scenes.length;
  } else if (
    typeof state.sceneCount === "number" &&
    Number.isInteger(state.sceneCount) &&
    state.sceneCount >= 0
  ) {
    sceneCount = state.sceneCount;
  }
  return { topic, scene_count: sceneCount };
}

function rowToProjectRecord(row: ToolProjectDbRow): ToolProjectRecord {
  return {
    id: row.id,
    tool_id: row.tool_id,
    name: row.name,
    description: row.description,
    openai_agent_id: row.openai_agent_id,
    muse_recipients: parseMuseRecipients(row.muse_recipients_json),
    state: parseJsonObject(row.state_json),
    rr_cursors: parseRrCursors(row.rr_cursors_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function rowToProjectSummary(row: ToolProjectDbRow): ToolProjectSummary {
  const state = parseJsonObject(row.state_json);
  const { topic, scene_count } = extractSummaryFromState(state);
  return {
    id: row.id,
    tool_id: row.tool_id,
    name: row.name,
    description: row.description,
    openai_agent_id: row.openai_agent_id,
    muse_recipients: parseMuseRecipients(row.muse_recipients_json),
    topic,
    scene_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---- SQLite prepared statements ---------------------------------------------

const selectProjectsByOwnerStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at
  FROM relay_tool_projects
  WHERE owner_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectProjectsByOwnerToolStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at
  FROM relay_tool_projects
  WHERE owner_id = ? AND tool_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectProjectByIdOwnerStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at
  FROM relay_tool_projects
  WHERE id = ? AND owner_id = ?
  LIMIT 1
`);

const insertProjectStmt = db.prepare(`
  INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, description, openai_agent_id,
     muse_recipients_json, state_json, rr_cursors_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const updateProjectStmt = db.prepare(`
  UPDATE relay_tool_projects
  SET name = ?, description = ?, openai_agent_id = ?, muse_recipients_json = ?,
      state_json = ?, updated_at = ?
  WHERE id = ? AND owner_id = ?
`);

const deleteProjectStmt = db.prepare(`
  DELETE FROM relay_tool_projects
  WHERE id = ? AND owner_id = ?
`);

const selectProjectCursorsStmt = db.prepare(`
  SELECT rr_cursors_json
  FROM relay_tool_projects
  WHERE id = ? AND owner_id = ?
  LIMIT 1
`);

const updateProjectCursorsStmt = db.prepare(`
  UPDATE relay_tool_projects
  SET rr_cursors_json = ?, updated_at = ?
  WHERE id = ? AND owner_id = ?
`);

/**
 * Atomically reads the project's round-robin cursor for `kind`, assigns `count`
 * consecutive capable Muses, and persists the advanced cursor in SQLite.
 */
const reserveMuseRoundRobinTx = db.transaction(
  (
    projectId: string,
    ownerId: string,
    kind: "image" | "video",
    capable: MuseRow[],
    count: number,
  ): MuseRow[] | null => {
    const row = selectProjectCursorsStmt.get(projectId, ownerId) as
      | { rr_cursors_json: string }
      | undefined;
    if (!row) return null;

    const cursors = parseRrCursors(row.rr_cursors_json);
    const cursor = cursors[kind];
    const assigned: MuseRow[] = [];
    for (let i = 0; i < count; i++) {
      assigned.push(capable[(cursor + i) % capable.length]!);
    }
    cursors[kind] = (cursor + count) % capable.length;

    updateProjectCursorsStmt.run(
      JSON.stringify(cursors),
      new Date().toISOString(),
      projectId,
      ownerId,
    );
    return assigned;
  },
);

// ---- Shared input validators ------------------------------------------------

async function validateOpenAIAgentForOwner(
  rawAgentId: unknown,
  jwt: string,
): Promise<
  | { ok: true; agentId: string; row: OpenAIAgentRow }
  | { ok: false; status: number; error: string; message?: string }
> {
  const agentId = nonEmptyString(rawAgentId)?.toLowerCase();
  if (!agentId || !UUID_RE.test(agentId)) {
    return {
      ok: false,
      status: 400,
      error: "invalid_openai_agent_id",
      message: "openai_agent_id must be a valid UUID",
    };
  }
  const lookup = await fetchOpenAIAgentById(agentId, jwt);
  if (lookup.error) {
    return {
      ok: false,
      status: 502,
      error: "supabase_lookup_failed",
      message: lookup.error,
    };
  }
  if (!lookup.row) {
    return {
      ok: false,
      status: 404,
      error: "openai_agent_not_found",
      message: "OpenAI agent not found for owner",
    };
  }
  return { ok: true, agentId, row: lookup.row };
}

async function validateMuseRecipientsForOwner(
  rawRecipients: unknown,
  ownerId: string,
): Promise<
  | { ok: true; recipients: string[] }
  | { ok: false; status: number; error: string; message?: string }
> {
  if (
    !Array.isArray(rawRecipients) ||
    rawRecipients.length < 1 ||
    rawRecipients.length > MAX_MUSE_RECIPIENTS
  ) {
    return {
      ok: false,
      status: 400,
      error: "invalid_muse_recipients",
      message: `muse_recipients must be an array of 1-${MAX_MUSE_RECIPIENTS} Muse UUIDs`,
    };
  }

  const recipients: string[] = [];
  const seen = new Set<string>();
  for (const item of rawRecipients) {
    if (typeof item !== "string" || !UUID_RE.test(item.trim())) {
      return {
        ok: false,
        status: 400,
        error: "invalid_muse_recipients",
        message: "Every muse_recipients entry must be a valid UUID",
      };
    }
    const normalized = item.trim().toLowerCase();
    if (seen.has(normalized)) {
      return {
        ok: false,
        status: 400,
        error: "duplicate_muse_recipient",
        message: `Duplicate Muse recipient: ${normalized}`,
      };
    }
    seen.add(normalized);
    recipients.push(normalized);
  }

  const resolved = await Promise.all(
    recipients.map((rec) => resolveMuseModel(ownerId, rec)),
  );
  const missingIndex = resolved.findIndex((m) => m === null);
  if (missingIndex !== -1) {
    return {
      ok: false,
      status: 404,
      error: "muse_not_found",
      message: `Muse recipient not found: ${recipients[missingIndex]}`,
    };
  }

  return { ok: true, recipients };
}

function getOwnedProjectOr404(
  req: Request,
  res: Response,
  ownerId: string,
): ToolProjectDbRow | null {
  const projectId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(projectId)) {
    res.status(400).json({ error: "invalid_project_id" });
    return null;
  }
  const row = selectProjectByIdOwnerStmt.get(projectId, ownerId) as
    | ToolProjectDbRow
    | undefined;
  if (!row) {
    res.status(404).json({ error: "project_not_found" });
    return null;
  }
  return row;
}

// ---- CinemaFlow storyboard director prompt & parsing ------------------------

function buildCinemaFlowDirectorPrompt(topic: string, sceneCount: number): string {
  const lastCode = `S${String(sceneCount).padStart(2, "0")}`;
  return `You are a world-class creative video director and storyboard architect for "CinemaFlow 2026-11-26".
You plan and design realistic cinematic video sequences for ANY topic, genre, or creative vision (cinematic narratives, commercial ads, culinary mastery, craftsmanship, nature & travel, sci-fi, documentaries, etc.). Create high-quality, realistic visual concepts suitable for live-action or cinematic realism (no tiny/miniature constraints, no cartoon/toy restrictions).
Strict storyboard structural rules:
1. Exact scene count: ${sceneCount} scenes (S01 to ${lastCode}).
2. Hook: Scene 01 must be an attention-grabbing hook (durationSeconds: 5 to 6).
3. Body scenes: Progressive, coherent storytelling with clear visual transitions from scene to scene.
4. Reward: Final scene must deliver a satisfying visual payoff, culmination, or climactic result.
5. Strict continuity: S01 starts the story; each subsequent scene S(n) naturally develops and builds upon the preceding scene S(n-1).
6. Camera framing: Professional cinematic framing, clean composition with balanced lighting, zero dark vignetting, zero on-screen text/titles/watermarks/logos.
7. Prompts: Complete, descriptive, vivid English generation prompts optimized for 9:16 portrait.
8. Model durations: Supported integer seconds clamped strictly between 5 and 10 (5, 6, 7, 8, 9, 10) for Muse video relay compatibility.
Topic to produce: "${topic}".
Return ONLY valid JSON matching this structure:
{
  "category": "creative",
  "scenes": [
    {
      "id": "S01",
      "nameVi": "Tên cảnh tiếng Việt ngắn gọn",
      "role": "hook",
      "durationSeconds": 5,
      "editorialTrimNotes": "Ghi chú nhịp điệu và biên tập cảnh",
      "startPrompt": "Comprehensive descriptive English prompt for start frame...",
      "endPrompt": "Comprehensive descriptive English prompt for end frame showing clear progression...",
      "videoPrompt": "Dynamic motion prompt guiding the video generation model...",
      "scaleAnchorDesc": "Key visual anchor or focal subject establishing spatial continuity",
      "stateChange": "Mô tả cụ thể sự biến chuyển hành động/trạng thái trong cảnh"
    }
  ],
  "dependencyExplanation": "Giải thích cấu trúc diễn tiến tuần tự của toàn bộ kịch bản..."
}`;
}

function stripMarkdownFences(raw: string): string {
  let cleaned = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function normalizeCinemaFlowStoryboard(
  rawContent: string,
  topic: string,
): CinemaFlowStoryboard | null {
  const cleaned = stripMarkdownFences(rawContent);
  const parsedRes = parseCompletionPayload(cleaned);
  if (!parsedRes.ok || !isRecord(parsedRes.value)) {
    return null;
  }

  const parsed = parsedRes.value;
  if (!Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
    return null;
  }

  const rawScenes = parsed.scenes;
  const scenes: CinemaFlowScenePlan[] = rawScenes.map((entry, idx) => {
    const s = isRecord(entry) ? entry : {};
    const defaultRole: CinemaFlowScenePlan["role"] =
      idx === 0 ? "hook" : idx === rawScenes.length - 1 ? "reward" : "body";
    const rawRole = typeof s.role === "string" ? s.role.trim() : "";
    const role = SCENE_ROLES.has(rawRole)
      ? (rawRole as CinemaFlowScenePlan["role"])
      : defaultRole;

    const rawDuration = Number(s.durationSeconds);
    const fallbackDuration = idx === 0 ? 5 : 8;
    const durationSeconds = Number.isFinite(rawDuration)
      ? Math.min(10, Math.max(5, Math.round(rawDuration)))
      : fallbackDuration;

    return {
      id: `S${String(idx + 1).padStart(2, "0")}`,
      nameVi: nonEmptyString(s.nameVi) ?? `Cảnh ${idx + 1}`,
      role,
      durationSeconds,
      editorialTrimNotes:
        nonEmptyString(s.editorialTrimNotes) ?? "Biên tập chuyển động mượt mà.",
      startPrompt: nonEmptyString(s.startPrompt) ?? "",
      endPrompt: nonEmptyString(s.endPrompt) ?? "",
      videoPrompt: nonEmptyString(s.videoPrompt) ?? "",
      scaleAnchorDesc:
        nonEmptyString(s.scaleAnchorDesc) ??
        "Vật thể đo tỉ lệ cùng mặt phẳng nét.",
      stateChange:
        nonEmptyString(s.stateChange) ?? "Thay đổi trạng thái vật thể.",
    };
  });

  const totalDurationSeconds = scenes.reduce(
    (sum, scene) => sum + scene.durationSeconds,
    0,
  );

  return {
    topic,
    category: nonEmptyString(parsed.category) ?? "creative",
    totalDurationSeconds,
    scenes,
    dependencyExplanation:
      nonEmptyString(parsed.dependencyExplanation) ??
      "Kịch bản phân cảnh điện ảnh CinemaFlow tuần tự.",
  };
}

// ---- Project CRUD handlers --------------------------------------------------

function handleListProjects(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const rawToolId =
    typeof req.query.tool_id === "string" ? req.query.tool_id.trim() : "";

  if (rawToolId) {
    if (!FIXED_TOOL_IDS.has(rawToolId)) {
      res.status(400).json({ error: "invalid_tool_id" });
      return;
    }
    const rows = selectProjectsByOwnerToolStmt.all(
      auth.userId,
      rawToolId,
    ) as ToolProjectDbRow[];
    res.json({ projects: rows.map(rowToProjectSummary) });
    return;
  }

  const rows = selectProjectsByOwnerStmt.all(auth.userId) as ToolProjectDbRow[];
  res.json({ projects: rows.map(rowToProjectSummary) });
}

async function handleCreateProject(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  if (!isRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  const toolId =
    typeof req.body.tool_id === "string" ? req.body.tool_id.trim() : "";
  if (!FIXED_TOOL_IDS.has(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }

  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  if (name.length < 1 || name.length > 80) {
    res.status(400).json({
      error: "invalid_name",
      message: "Project name must be 1-80 characters",
    });
    return;
  }

  let description = "";
  if (req.body.description !== undefined && req.body.description !== null) {
    if (typeof req.body.description !== "string") {
      res.status(400).json({ error: "invalid_description" });
      return;
    }
    description = req.body.description.trim();
    if (description.length > 500) {
      res.status(400).json({
        error: "invalid_description",
        message: "Project description must be at most 500 characters",
      });
      return;
    }
  }

  const agentCheck = await validateOpenAIAgentForOwner(
    req.body.openai_agent_id,
    auth.jwt,
  );
  if (!agentCheck.ok) {
    res
      .status(agentCheck.status)
      .json({ error: agentCheck.error, message: agentCheck.message });
    return;
  }

  const museCheck = await validateMuseRecipientsForOwner(
    req.body.muse_recipients,
    auth.userId,
  );
  if (!museCheck.ok) {
    res
      .status(museCheck.status)
      .json({ error: museCheck.error, message: museCheck.message });
    return;
  }

  const id = randomUUID();
  const now = new Date().toISOString();
  const initialRrCursors: RrCursors = { image: 0, video: 0, chat: 0 };

  insertProjectStmt.run(
    id,
    auth.userId,
    toolId,
    name,
    description,
    agentCheck.agentId,
    JSON.stringify(museCheck.recipients),
    "{}",
    JSON.stringify(initialRrCursors),
    now,
    now,
  );

  res.status(201).json({
    project: {
      id,
      tool_id: toolId,
      name,
      description,
      openai_agent_id: agentCheck.agentId,
      muse_recipients: museCheck.recipients,
      state: {},
      rr_cursors: initialRrCursors,
      created_at: now,
      updated_at: now,
    } satisfies ToolProjectRecord,
  });
}

function handleGetProject(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const row = getOwnedProjectOr404(req, res, auth.userId);
  if (!row) return;
  res.json({ project: rowToProjectRecord(row) });
}

async function handleUpdateProject(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const existing = getOwnedProjectOr404(req, res, auth.userId);
  if (!existing) return;

  if (!isRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  let nextName = existing.name;
  if (req.body.name !== undefined) {
    if (typeof req.body.name !== "string") {
      res.status(400).json({ error: "invalid_name" });
      return;
    }
    const trimmed = req.body.name.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      res.status(400).json({
        error: "invalid_name",
        message: "Project name must be 1-80 characters",
      });
      return;
    }
    nextName = trimmed;
  }

  let nextDescription = existing.description;
  if (req.body.description !== undefined) {
    if (req.body.description === null) {
      nextDescription = "";
    } else if (typeof req.body.description === "string") {
      const trimmed = req.body.description.trim();
      if (trimmed.length > 500) {
        res.status(400).json({
          error: "invalid_description",
          message: "Project description must be at most 500 characters",
        });
        return;
      }
      nextDescription = trimmed;
    } else {
      res.status(400).json({ error: "invalid_description" });
      return;
    }
  }

  let nextAgentId = existing.openai_agent_id;
  if (req.body.openai_agent_id !== undefined) {
    const agentCheck = await validateOpenAIAgentForOwner(
      req.body.openai_agent_id,
      auth.jwt,
    );
    if (!agentCheck.ok) {
      res
        .status(agentCheck.status)
        .json({ error: agentCheck.error, message: agentCheck.message });
      return;
    }
    nextAgentId = agentCheck.agentId;
  }

  let nextRecipientsJson = existing.muse_recipients_json;
  if (req.body.muse_recipients !== undefined) {
    const museCheck = await validateMuseRecipientsForOwner(
      req.body.muse_recipients,
      auth.userId,
    );
    if (!museCheck.ok) {
      res
        .status(museCheck.status)
        .json({ error: museCheck.error, message: museCheck.message });
      return;
    }
    nextRecipientsJson = JSON.stringify(museCheck.recipients);
  }

  let nextStateJson = existing.state_json;
  if (req.body.state !== undefined) {
    if (!isRecord(req.body.state)) {
      res.status(400).json({
        error: "invalid_state",
        message: "state must be a JSON object",
      });
      return;
    }
    nextStateJson = JSON.stringify(req.body.state);
  }

  const now = new Date().toISOString();
  updateProjectStmt.run(
    nextName,
    nextDescription,
    nextAgentId,
    nextRecipientsJson,
    nextStateJson,
    now,
    existing.id,
    auth.userId,
  );

  const updated = selectProjectByIdOwnerStmt.get(existing.id, auth.userId) as
    | ToolProjectDbRow
    | undefined;
  if (!updated) {
    res.status(404).json({ error: "project_not_found" });
    return;
  }
  res.json({ project: rowToProjectRecord(updated) });
}

function handleDeleteProject(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const projectId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(projectId)) {
    res.status(400).json({ error: "invalid_project_id" });
    return;
  }
  const info = deleteProjectStmt.run(projectId, auth.userId);
  if (Number(info.changes) === 0) {
    res.status(404).json({ error: "project_not_found" });
    return;
  }
  res.json({ ok: true });
}

// ---- CinemaFlow storyboard generation ---------------------------------------

async function handleProjectStoryboard(
  req: Request,
  res: Response,
): Promise<void> {
  const auth = getOwnerAuth(req);
  const project = getOwnedProjectOr404(req, res, auth.userId);
  if (!project) return;

  if (!isRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  const topic = nonEmptyString(req.body.topic);
  if (!topic || topic.length > 2000) {
    res.status(400).json({
      error: "invalid_topic",
      message: "topic must be a non-empty string (1-2000 chars)",
    });
    return;
  }

  const sceneCount = req.body.scene_count;
  if (
    typeof sceneCount !== "number" ||
    !Number.isInteger(sceneCount) ||
    sceneCount < 4 ||
    sceneCount > 25
  ) {
    res.status(400).json({
      error: "invalid_scene_count",
      message: "scene_count must be an integer between 4 and 25",
    });
    return;
  }

  const lookup = await fetchOpenAIAgentById(project.openai_agent_id, auth.jwt);
  if (lookup.error) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }
  if (!lookup.row) {
    res.status(404).json({ error: "openai_agent_not_found" });
    return;
  }

  const baseUrl = nonEmptyString(lookup.row.base_url);
  const model = nonEmptyString(lookup.row.model);
  const apiKey = nonEmptyString(lookup.row.api_key);
  const agentName = nonEmptyString(lookup.row.name) ?? model ?? "OpenAI Agent";

  if (!baseUrl || !model || !apiKey) {
    res.status(400).json({ error: "incomplete_agent_config" });
    return;
  }

  const targetUrl = normalizeChatCompletionsUrl(baseUrl);
  if (!targetUrl) {
    res.status(400).json({ error: "invalid_base_url" });
    return;
  }

  const systemPrompt =
    "You are an expert creative video director and storyboard designer for CinemaFlow 2026-11-26. Output strictly valid JSON without markdown fences.";
  const userPrompt = buildCinemaFlowDirectorPrompt(topic, sceneCount);

  try {
    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        stream: false,
      }),
      signal: AbortSignal.timeout(OPENAI_CHAT_TIMEOUT_MS),
    });

    const rawText = await upstream.text();
    if (!upstream.ok) {
      res.status(502).json({
        error: "openai_upstream_failed",
        message: formatOpenAIHttpError(upstream.status, rawText),
      });
      return;
    }

    const parsedPayload = parseCompletionPayload(rawText);
    if (!parsedPayload.ok) {
      const snippet = rawText.trim().slice(0, 160);
      res.status(502).json({
        error: "invalid_openai_response",
        message: snippet
          ? `invalid_json_response: ${snippet}`
          : "invalid_json_response",
      });
      return;
    }

    const content = extractCompletionContent(parsedPayload.value);
    if (!content.trim()) {
      res.status(502).json({
        error: "empty_openai_reply",
        message: "OpenAI agent returned an empty reply",
      });
      return;
    }

    const storyboard = normalizeCinemaFlowStoryboard(content, topic);
    if (!storyboard) {
      res.status(502).json({
        error: "invalid_storyboard_json",
        message: "OpenAI agent did not return valid storyboard JSON with scenes",
      });
      return;
    }

    res.json({ storyboard, agent_name: agentName });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      console.error(
        `storyboard timeout after 180s: host=${new URL(targetUrl).host} model=${model}`,
      );
    }
    res.status(502).json({
      error: isTimeout ? "timeout_180s" : "upstream_request_failed",
      message: isTimeout
        ? "OpenAI storyboard request timed out after 180s"
        : err instanceof Error
          ? err.message
          : "upstream_request_failed",
    });
  }
}

// ---- Muse Round-Robin Generation & Cross-Muse Reference Copy ----------------

function buildCrossMuseRefDestPath(
  targetDropboxRoot: string,
  projectId: string,
  jobIndex: number,
  refIndex: number,
  sourcePath: string,
): string {
  const normalizedRoot = targetDropboxRoot.trim().replace(/\/+$/, "");
  const rawBase = sourcePath.slice(sourcePath.lastIndexOf("/") + 1) || "ref.png";
  const prefix = `${normalizedRoot}/tool-${projectId}/refs/${Date.now()}_${jobIndex}_${refIndex}_`;
  const maxBaseLen = Math.max(8, 512 - prefix.length);
  let safeBase = rawBase;
  if (safeBase.length > maxBaseLen) {
    const dot = safeBase.lastIndexOf(".");
    if (dot > 0 && safeBase.length - dot <= 16) {
      const ext = safeBase.slice(dot);
      safeBase = `${safeBase.slice(0, Math.max(1, maxBaseLen - ext.length))}${ext}`;
    } else {
      safeBase = safeBase.slice(0, maxBaseLen);
    }
  }
  return `${prefix}${safeBase}`;
}

async function resolveRefsForTargetMuse(
  refPaths: string[],
  targetMuse: MuseRow,
  projectId: string,
  jobIndex: number,
): Promise<string[]> {
  if (refPaths.length === 0) return [];
  const rootWithSlash = `${targetMuse.dropbox_root.trim().replace(/\/+$/, "")}/`.toLowerCase();
  const resolved: string[] = [];
  for (let i = 0; i < refPaths.length; i++) {
    const src = refPaths[i]!;
    if (src.toLowerCase().startsWith(rootWithSlash)) {
      resolved.push(src);
    } else {
      const dest = buildCrossMuseRefDestPath(
        targetMuse.dropbox_root,
        projectId,
        jobIndex,
        i,
        src,
      );
      resolved.push(await copyDropboxFile(src, dest));
    }
  }
  return resolved;
}

interface GenerateJobResult {
  index: number;
  recipient: string;
  muse_name: string;
  dropbox_paths: string[];
  error: string | null;
}

async function runSingleMuseGenerationJob(opts: {
  ownerId: string;
  projectId: string;
  jobIndex: number;
  jobCount: number;
  kind: "image" | "video";
  prompt: string;
  aspectRatio: string;
  durationSeconds: number;
  refPaths: string[];
  targetMuse: MuseRow;
}): Promise<GenerateJobResult> {
  const {
    ownerId,
    projectId,
    jobIndex,
    jobCount,
    kind,
    prompt,
    aspectRatio,
    durationSeconds,
    refPaths,
    targetMuse,
  } = opts;

  try {
    const resolvedRefs = await resolveRefsForTargetMuse(
      refPaths,
      targetMuse,
      projectId,
      jobIndex,
    );

    const suffix =
      kind === "image" && jobCount > 1
        ? ` (shot angle variation ${jobIndex + 1})`
        : "";
    const jobPrompt = suffix
      ? `${prompt.slice(0, Math.max(0, MAX_PROMPT_CHARS - suffix.length))}${suffix}`
      : prompt;

    const jobParams: Record<string, unknown> =
      kind === "image"
        ? {
            prompt: jobPrompt,
            aspect_ratio: aspectRatio,
            count: 1,
            ...(resolvedRefs.length > 0
              ? { reference_dropbox_paths: resolvedRefs }
              : {}),
          }
        : {
            prompt: jobPrompt,
            aspect_ratio: aspectRatio,
            duration_seconds: durationSeconds,
            ...(resolvedRefs.length > 0
              ? { reference_dropbox_paths: resolvedRefs }
              : {}),
          };

    const job = await insertMuseJob({
      ownerId,
      recipient: targetMuse.recipient,
      action: kind,
      params: jobParams,
    });
    if (!job) {
      return {
        index: jobIndex,
        recipient: targetMuse.recipient,
        muse_name: targetMuse.name,
        dropbox_paths: [],
        error: "muse_job_insert_failed",
      };
    }

    const outcome = await pollMuseResult(job.id, MUSE_JOB_TIMEOUT_MS);
    if (outcome.kind === "timeout") {
      return {
        index: jobIndex,
        recipient: targetMuse.recipient,
        muse_name: targetMuse.name,
        dropbox_paths: [],
        error: "job_timeout_300s",
      };
    }
    if (outcome.kind === "failed") {
      return {
        index: jobIndex,
        recipient: targetMuse.recipient,
        muse_name: targetMuse.name,
        dropbox_paths: [],
        error: outcome.error,
      };
    }

    const output = readResultOutput(outcome.output);
    return {
      index: jobIndex,
      recipient: targetMuse.recipient,
      muse_name: targetMuse.name,
      dropbox_paths: output.paths,
      error: null,
    };
  } catch (err) {
    return {
      index: jobIndex,
      recipient: targetMuse.recipient,
      muse_name: targetMuse.name,
      dropbox_paths: [],
      error:
        err instanceof Error && err.message
          ? err.message
          : "muse_generation_failed",
    };
  }
}

async function handleProjectGenerate(
  req: Request,
  res: Response,
): Promise<void> {
  const auth = getOwnerAuth(req);
  const project = getOwnedProjectOr404(req, res, auth.userId);
  if (!project) return;

  if (!isRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  const kind = req.body.kind;
  if (kind !== "image" && kind !== "video") {
    res.status(400).json({
      error: "invalid_kind",
      message: 'kind must be "image" or "video"',
    });
    return;
  }

  const prompt = typeof req.body.prompt === "string" ? req.body.prompt.trim() : "";
  if (prompt.length < 1 || prompt.length > MAX_PROMPT_CHARS) {
    res.status(400).json({
      error: "invalid_prompt",
      message: `prompt must be 1-${MAX_PROMPT_CHARS} characters`,
    });
    return;
  }

  let aspectRatio = "9:16";
  if (
    req.body.aspect_ratio !== undefined &&
    req.body.aspect_ratio !== null &&
    req.body.aspect_ratio !== ""
  ) {
    if (typeof req.body.aspect_ratio !== "string") {
      res.status(400).json({ error: "invalid_aspect_ratio" });
      return;
    }
    const candidate = req.body.aspect_ratio.trim();
    const allowed =
      kind === "image" ? IMAGE_ASPECT_RATIOS : VIDEO_ASPECT_RATIOS;
    if (!allowed.has(candidate)) {
      res.status(400).json({
        error: "invalid_aspect_ratio",
        message: `aspect_ratio "${candidate}" is not supported for ${kind}`,
      });
      return;
    }
    aspectRatio = candidate;
  }

  let count = 1;
  if (req.body.count !== undefined && req.body.count !== null) {
    if (
      typeof req.body.count !== "number" ||
      !Number.isInteger(req.body.count) ||
      (kind === "image"
        ? req.body.count < 1 || req.body.count > 4
        : req.body.count !== 1)
    ) {
      res.status(400).json({
        error: "invalid_count",
        message:
          kind === "image"
            ? "count must be an integer 1-4 for image"
            : "count must be 1 for video",
      });
      return;
    }
    count = req.body.count;
  }

  let durationSeconds = 8;
  if (
    kind === "video" &&
    req.body.duration_seconds !== undefined &&
    req.body.duration_seconds !== null
  ) {
    if (
      typeof req.body.duration_seconds !== "number" ||
      !Number.isInteger(req.body.duration_seconds) ||
      req.body.duration_seconds < 5 ||
      req.body.duration_seconds > 10
    ) {
      res.status(400).json({
        error: "invalid_duration_seconds",
        message: "duration_seconds must be an integer 5-10",
      });
      return;
    }
    durationSeconds = req.body.duration_seconds;
  }

  const maxRefs = kind === "image" ? 4 : 2;
  const referencePaths: string[] = [];
  if (
    req.body.reference_dropbox_paths !== undefined &&
    req.body.reference_dropbox_paths !== null
  ) {
    if (!Array.isArray(req.body.reference_dropbox_paths)) {
      res.status(400).json({ error: "invalid_reference_dropbox_paths" });
      return;
    }
    if (req.body.reference_dropbox_paths.length > maxRefs) {
      res.status(400).json({
        error: "too_many_references",
        message: `${kind} accepts at most ${maxRefs} reference_dropbox_paths`,
      });
      return;
    }
    for (const rawPath of req.body.reference_dropbox_paths) {
      const valid = validateDropboxPath(rawPath);
      if (!valid) {
        res.status(400).json({
          error: "invalid_dropbox_path",
          message: "Invalid path in reference_dropbox_paths",
        });
        return;
      }
      if (!referencePaths.includes(valid)) {
        referencePaths.push(valid);
      }
    }
  }

  const configuredRecipients = parseMuseRecipients(project.muse_recipients_json);
  const resolvedMuses = await Promise.all(
    configuredRecipients.map((rec) => resolveMuseModel(auth.userId, rec)),
  );
  const capable = resolvedMuses.filter((muse): muse is MuseRow => {
    if (!muse) return false;
    return kind === "image" ? muse.cap_image === true : muse.cap_video === true;
  });

  if (capable.length === 0) {
    res.status(400).json({
      error: "no_capable_muse",
      message: `No configured Muse in this project supports ${kind} generation`,
    });
    return;
  }

  const jobCount = kind === "image" ? count : 1;
  const assignedMuses = reserveMuseRoundRobinTx.immediate(
    project.id,
    auth.userId,
    kind,
    capable,
    jobCount,
  );
  if (!assignedMuses) {
    res.status(404).json({ error: "project_not_found" });
    return;
  }

  const settled = await Promise.allSettled(
    assignedMuses.map((targetMuse, jobIndex) =>
      runSingleMuseGenerationJob({
        ownerId: auth.userId,
        projectId: project.id,
        jobIndex,
        jobCount,
        kind,
        prompt,
        aspectRatio,
        durationSeconds,
        refPaths: referencePaths,
        targetMuse,
      }),
    ),
  );

  const results: GenerateJobResult[] = settled.map((outcome, idx) => {
    const muse = assignedMuses[idx]!;
    if (outcome.status === "fulfilled") {
      return outcome.value;
    }
    return {
      index: idx,
      recipient: muse.recipient,
      muse_name: muse.name,
      dropbox_paths: [],
      error:
        outcome.reason instanceof Error && outcome.reason.message
          ? outcome.reason.message
          : "muse_generation_failed",
    };
  });

  res.json({ results });
}

/** Mounts the fixed-tool project CRUD and CinemaFlow execution routes. */
export function mountTools(app: Express): void {
  const jsonParser = express.json({ limit: "10mb" });
  app.get("/api/tools/projects", requireOwnerAuth, handleListProjects);
  app.post(
    "/api/tools/projects",
    requireOwnerAuth,
    jsonParser,
    handleCreateProject,
  );
  app.get("/api/tools/projects/:id", requireOwnerAuth, handleGetProject);
  app.patch(
    "/api/tools/projects/:id",
    requireOwnerAuth,
    jsonParser,
    handleUpdateProject,
  );
  app.delete("/api/tools/projects/:id", requireOwnerAuth, handleDeleteProject);
  app.post(
    "/api/tools/projects/:id/storyboard",
    requireOwnerAuth,
    jsonParser,
    handleProjectStoryboard,
  );
  app.post(
    "/api/tools/projects/:id/generate",
    requireOwnerAuth,
    jsonParser,
    handleProjectGenerate,
  );
}
