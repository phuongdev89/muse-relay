import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { copyDropboxFile, validateDropboxPath } from "./dropbox.js";
import {
  insertMuseJob,
  isMuseLive,
  pollMuseResult,
  readResultOutput,
  resolveMuseModel,
  type MuseRow,
} from "./gateway.js";
import {
  extractCompletionContent,
  fetchOpenAIAgentById,
  fetchOpenAIChatStreamed,
  formatOpenAIHttpError,
  normalizeChatCompletionsUrl,
  parseCompletionPayload,
  type OpenAIAgentRow,
} from "./openai.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FIXED_TOOL_IDS = new Set(["cinemaflow"]);
const SUPPORTED_ASPECT_RATIOS = new Set(["9:16", "16:9", "1:1", "4:5", "3:4"]);
const SCENE_ROLES = new Set(["hook", "setup", "body", "reward"]);

const MUSE_JOB_TIMEOUT_MS = 300_000;
const OPENAI_CHAT_TIMEOUT_MS = 180_000;
const SSE_KEEPALIVE_INTERVAL_MS = 15_000;
const MIN_SCENE_COUNT = 4;
const MAX_SCENE_COUNT = 50;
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
  state_revision: number;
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
  state_revision: number;
  rr_cursors: RrCursors;
  created_at: string;
  updated_at: string;
}

export type GenerationNodeType = "start" | "end" | "video";
export type GenerationJobStatus = "running" | "done" | "failed" | "cancelled";

export interface GenerationTarget {
  scene_index: number;
  node_type: GenerationNodeType;
}

export interface GenerationJobMeta {
  index: number;
  recipient: string;
  muse_name: string;
}

export interface GenerateJobResult {
  index: number;
  recipient: string;
  muse_name: string;
  dropbox_paths: string[];
  error: string | null;
}

export interface ToolGenerationJob {
  id: string;
  project_id: string;
  scene_index: number;
  node_type: GenerationNodeType;
  kind: "image" | "video";
  status: GenerationJobStatus;
  expected_count: number;
  results: GenerateJobResult[];
  jobs: GenerationJobMeta[];
  last_state_revision: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

interface ToolGenerationJobDbRow {
  id: string;
  project_id: string;
  owner_id: string;
  scene_index: number;
  node_type: string;
  kind: string;
  status: string;
  expected_count: number;
  results_json: string;
  jobs_meta_json: string;
  last_state_revision: number;
  error: string | null;
  created_at: string;
  updated_at: string;
}

const activeJobControllers = new Map<string, AbortController>();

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
  state_revision: number;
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

function parseResultsJson(raw: string): GenerateJobResult[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: GenerateJobResult[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const index =
        typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0
          ? item.index
          : results.length;
      const recipient = typeof item.recipient === "string" ? item.recipient : "";
      const museName = typeof item.muse_name === "string" ? item.muse_name : "";
      const paths = Array.isArray(item.dropbox_paths)
        ? item.dropbox_paths.filter((p): p is string => typeof p === "string")
        : [];
      const error = typeof item.error === "string" ? item.error : null;
      results.push({
        index,
        recipient,
        muse_name: museName,
        dropbox_paths: paths,
        error,
      });
    }
    return results;
  } catch {
    return [];
  }
}

function parseJobsMetaJson(raw: string): GenerationJobMeta[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const metas: GenerationJobMeta[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      metas.push({
        index:
          typeof item.index === "number" && Number.isInteger(item.index) && item.index >= 0
            ? item.index
            : metas.length,
        recipient: typeof item.recipient === "string" ? item.recipient : "",
        muse_name: typeof item.muse_name === "string" ? item.muse_name : "",
      });
    }
    return metas;
  } catch {
    return [];
  }
}

function rowToGenerationJob(row: ToolGenerationJobDbRow): ToolGenerationJob {
  const nodeType: GenerationNodeType =
    row.node_type === "end" || row.node_type === "video" ? row.node_type : "start";
  const kind: "image" | "video" = row.kind === "video" ? "video" : "image";
  const status: GenerationJobStatus =
    row.status === "done" || row.status === "failed" || row.status === "cancelled"
      ? row.status
      : "running";
  return {
    id: row.id,
    project_id: row.project_id,
    scene_index: row.scene_index,
    node_type: nodeType,
    kind,
    status,
    expected_count: row.expected_count,
    results: parseResultsJson(row.results_json),
    jobs: parseJobsMetaJson(row.jobs_meta_json),
    last_state_revision:
      typeof row.last_state_revision === "number" && Number.isFinite(row.last_state_revision)
        ? row.last_state_revision
        : 0,
    error: row.error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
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
    state_revision:
      typeof row.state_revision === "number" && Number.isFinite(row.state_revision)
        ? row.state_revision
        : 0,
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
    state_revision:
      typeof row.state_revision === "number" && Number.isFinite(row.state_revision)
        ? row.state_revision
        : 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---- SQLite prepared statements ---------------------------------------------

const selectProjectsByOwnerStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, state_revision, rr_cursors_json,
         created_at, updated_at
  FROM relay_tool_projects
  WHERE owner_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectProjectsByOwnerToolStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, state_revision, rr_cursors_json,
         created_at, updated_at
  FROM relay_tool_projects
  WHERE owner_id = ? AND tool_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectProjectByIdOwnerStmt = db.prepare(`
  SELECT id, owner_id, tool_id, name, description, openai_agent_id,
         muse_recipients_json, state_json, state_revision, rr_cursors_json,
         created_at, updated_at
  FROM relay_tool_projects
  WHERE id = ? AND owner_id = ?
  LIMIT 1
`);

const insertProjectStmt = db.prepare(`
  INSERT INTO relay_tool_projects
    (id, owner_id, tool_id, name, description, openai_agent_id,
     muse_recipients_json, state_json, state_revision, rr_cursors_json,
     created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
`);

const updateProjectStmt = db.prepare(`
  UPDATE relay_tool_projects
  SET name = ?, description = ?, openai_agent_id = ?, muse_recipients_json = ?,
      state_json = ?, state_revision = ?, updated_at = ?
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

const updateProjectStateStmt = db.prepare(`
  UPDATE relay_tool_projects
  SET state_json = ?, state_revision = ?, updated_at = ?
  WHERE id = ? AND owner_id = ?
`);

const selectRunningGenJobsByProjectStmt = db.prepare(`
  SELECT id, project_id, owner_id, scene_index, node_type, kind, status,
         expected_count, results_json, jobs_meta_json, last_state_revision,
         error, created_at, updated_at
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND status = 'running'
  ORDER BY created_at DESC
`);

const selectRunningGenJobsForTargetStmt = db.prepare(`
  SELECT id
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND scene_index = ? AND node_type = ? AND status = 'running'
`);

const selectRunningGenJobIdsByProjectStmt = db.prepare(`
  SELECT id
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND status = 'running'
`);

const selectGenJobByIdStmt = db.prepare(`
  SELECT id, project_id, owner_id, scene_index, node_type, kind, status,
         expected_count, results_json, jobs_meta_json, last_state_revision,
         error, created_at, updated_at
  FROM relay_tool_generation_jobs
  WHERE id = ? AND project_id = ? AND owner_id = ?
  LIMIT 1
`);

const insertGenJobStmt = db.prepare(`
  INSERT INTO relay_tool_generation_jobs
    (id, project_id, owner_id, scene_index, node_type, kind, status,
     expected_count, results_json, jobs_meta_json, last_state_revision,
     error, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, 'running', ?, '[]', ?, 0, NULL, ?, ?)
`);

const updateGenJobCancelledForTargetStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET status = 'cancelled', updated_at = ?
  WHERE project_id = ? AND owner_id = ? AND scene_index = ? AND node_type = ? AND status = 'running'
`);

const updateGenJobCancelledByIdStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET status = 'cancelled', updated_at = ?
  WHERE id = ? AND project_id = ? AND owner_id = ? AND status = 'running'
`);

const updateGenJobCancelledAllStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET status = 'cancelled', updated_at = ?
  WHERE project_id = ? AND owner_id = ? AND status = 'running'
`);

const updateGenJobResultsStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET results_json = ?, updated_at = ?
  WHERE id = ? AND project_id = ? AND owner_id = ? AND status = 'running'
`);

const updateGenJobLastRevisionStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET last_state_revision = ?, updated_at = ?
  WHERE id = ? AND project_id = ? AND owner_id = ?
`);

const finalizeGenJobRowStmt = db.prepare(`
  UPDATE relay_tool_generation_jobs
  SET status = ?, results_json = ?, error = ?, updated_at = ?
  WHERE id = ? AND project_id = ? AND owner_id = ? AND status = 'running'
`);

const selectChangedOrRunningJobsByRevForPatchStmt = db.prepare(`
  SELECT scene_index, node_type, status, last_state_revision, updated_at
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND (status = 'running' OR last_state_revision > ?)
`);

const selectChangedOrRunningJobsByTimeForPatchStmt = db.prepare(`
  SELECT scene_index, node_type, status, last_state_revision, updated_at
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND (status = 'running' OR updated_at > ?)
`);

const selectRunningJobTargetsForPatchStmt = db.prepare(`
  SELECT scene_index, node_type, status, last_state_revision, updated_at
  FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ? AND status = 'running'
`);

const deleteGenJobsByProjectStmt = db.prepare(`
  DELETE FROM relay_tool_generation_jobs
  WHERE project_id = ? AND owner_id = ?
`);

function abortJobControllers(jobIds: string[]): void {
  for (const id of jobIds) {
    const ctrl = activeJobControllers.get(id);
    if (ctrl) {
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
      activeJobControllers.delete(id);
    }
  }
}

function hasValidSelectedMedia(frame: Record<string, unknown>): boolean {
  return (
    isRecord(frame.selected) &&
    typeof frame.selected.dropbox_path === "string" &&
    frame.selected.dropbox_path.trim().length > 0
  );
}

function extractMediaRefObjects(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of raw) {
    if (
      isRecord(item) &&
      typeof item.dropbox_path === "string" &&
      item.dropbox_path.trim().length > 0
    ) {
      out.push(item);
    }
  }
  return out;
}

function mergeCandidatesByPath(
  existingRaw: unknown,
  incomingRaw: unknown,
): Record<string, unknown>[] {
  const existing = extractMediaRefObjects(existingRaw);
  const incoming = extractMediaRefObjects(incomingRaw);
  const merged: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...incoming]) {
    const p = String(item.dropbox_path).trim();
    if (!p || seen.has(p)) continue;
    seen.add(p);
    merged.push(item);
  }
  return merged;
}

function upsertGenerateResult(
  existing: GenerateJobResult[],
  incoming: GenerateJobResult,
): GenerateJobResult[] {
  const byIndex = new Map<number, GenerateJobResult>();
  for (const item of existing) {
    byIndex.set(item.index, item);
  }
  byIndex.set(incoming.index, incoming);
  return [...byIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((entry) => entry[1]);
}

const startDetachedGenerationJobTx = db.transaction(
  (opts: {
    jobId: string;
    projectId: string;
    ownerId: string;
    target: GenerationTarget;
    kind: "image" | "video";
    expectedCount: number;
    jobsMeta: GenerationJobMeta[];
    now: string;
  }): string[] => {
    const priorRows = selectRunningGenJobsForTargetStmt.all(
      opts.projectId,
      opts.ownerId,
      opts.target.scene_index,
      opts.target.node_type,
    ) as Array<{ id: string }>;
    if (priorRows.length > 0) {
      updateGenJobCancelledForTargetStmt.run(
        opts.now,
        opts.projectId,
        opts.ownerId,
        opts.target.scene_index,
        opts.target.node_type,
      );
    }
    insertGenJobStmt.run(
      opts.jobId,
      opts.projectId,
      opts.ownerId,
      opts.target.scene_index,
      opts.target.node_type,
      opts.kind,
      opts.expectedCount,
      JSON.stringify(opts.jobsMeta),
      opts.now,
      opts.now,
    );
    return priorRows.map((r) => r.id);
  },
);

const mergeGenerationResultTx = db.transaction(
  (
    jobId: string,
    projectId: string,
    ownerId: string,
    target: GenerationTarget,
    result: GenerateJobResult,
  ): { updated_at: string; state_revision: number } | null => {
    const jobRow = selectGenJobByIdStmt.get(jobId, projectId, ownerId) as
      | ToolGenerationJobDbRow
      | undefined;
    if (!jobRow || jobRow.status !== "running") return null;

    const now = new Date().toISOString();
    const existingResults = parseResultsJson(jobRow.results_json);
    const updatedResults = upsertGenerateResult(existingResults, result);
    updateGenJobResultsStmt.run(
      JSON.stringify(updatedResults),
      now,
      jobId,
      projectId,
      ownerId,
    );

    const projRow = selectProjectByIdOwnerStmt.get(projectId, ownerId) as
      | ToolProjectDbRow
      | undefined;
    if (!projRow) return null;

    const validPaths = result.dropbox_paths.filter(
      (p): p is string => typeof p === "string" && p.trim().length > 0,
    );
    if (validPaths.length === 0) {
      return {
        updated_at: projRow.updated_at,
        state_revision: projRow.state_revision,
      };
    }

    const state = parseJsonObject(projRow.state_json);
    if (!Array.isArray(state.scenes)) {
      return {
        updated_at: projRow.updated_at,
        state_revision: projRow.state_revision,
      };
    }
    const rawScene = state.scenes[target.scene_index];
    if (!isRecord(rawScene)) {
      return {
        updated_at: projRow.updated_at,
        state_revision: projRow.state_revision,
      };
    }

    const scene = { ...rawScene };
    const newRefs = validPaths.map((dropboxPath) => ({
      id: randomUUID(),
      dropbox_path: dropboxPath,
      muse_recipient: result.recipient,
      muse_name: result.muse_name,
      created_at: now,
    }));

    if (target.node_type === "start" || target.node_type === "end") {
      const frameKey = target.node_type === "start" ? "startFrame" : "endFrame";
      const existingFrame = isRecord(scene[frameKey]) ? scene[frameKey] : {};
      scene[frameKey] = {
        ...existingFrame,
        candidates: mergeCandidatesByPath(existingFrame.candidates, newRefs),
        error: null,
      };
    } else {
      const existingVideo = isRecord(scene.video) ? scene.video : {};
      scene.video = {
        ...existingVideo,
        candidates: mergeCandidatesByPath(existingVideo.candidates, newRefs),
        error: null,
      };
    }

    const nextRevision = projRow.state_revision + 1;
    const nextScenes = [...state.scenes];
    nextScenes[target.scene_index] = scene;
    updateProjectStateStmt.run(
      JSON.stringify({ ...state, scenes: nextScenes }),
      nextRevision,
      now,
      projectId,
      ownerId,
    );
    updateGenJobLastRevisionStmt.run(
      nextRevision,
      now,
      jobId,
      projectId,
      ownerId,
    );
    return { updated_at: now, state_revision: nextRevision };
  },
);

const finalizeGenerationJobTx = db.transaction(
  (
    jobId: string,
    projectId: string,
    ownerId: string,
    target: GenerationTarget,
    results: GenerateJobResult[],
  ): { updated_at: string; state_revision: number } | null => {
    const jobRow = selectGenJobByIdStmt.get(jobId, projectId, ownerId) as
      | ToolGenerationJobDbRow
      | undefined;
    const projRow = selectProjectByIdOwnerStmt.get(projectId, ownerId) as
      | ToolProjectDbRow
      | undefined;
    if (!jobRow || jobRow.status !== "running") {
      return projRow
        ? {
            updated_at: projRow.updated_at,
            state_revision: projRow.state_revision,
          }
        : null;
    }

    const now = new Date().toISOString();
    const hasAnyOutput = results.some((r) =>
      r.dropbox_paths.some((p) => typeof p === "string" && p.trim().length > 0),
    );
    const firstError =
      results.find((r) => typeof r.error === "string" && r.error.trim().length > 0)
        ?.error ?? "muse_generation_failed";
    const finalStatus: GenerationJobStatus = hasAnyOutput ? "done" : "failed";

    finalizeGenJobRowStmt.run(
      finalStatus,
      JSON.stringify(results),
      finalStatus === "done" ? null : firstError,
      now,
      jobId,
      projectId,
      ownerId,
    );

    if (!projRow) return null;

    const state = parseJsonObject(projRow.state_json);
    if (!Array.isArray(state.scenes)) {
      return {
        updated_at: projRow.updated_at,
        state_revision: projRow.state_revision,
      };
    }
    const rawScene = state.scenes[target.scene_index];
    if (!isRecord(rawScene)) {
      return {
        updated_at: projRow.updated_at,
        state_revision: projRow.state_revision,
      };
    }

    const nextScenes = [...state.scenes];
    const scene = { ...rawScene };
    let stateModified = false;

    if (target.node_type === "start" || target.node_type === "end") {
      const frameKey = target.node_type === "start" ? "startFrame" : "endFrame";
      const existingFrame = isRecord(scene[frameKey]) ? scene[frameKey] : {};
      const candidates = extractMediaRefObjects(existingFrame.candidates);
      const hasSelected = hasValidSelectedMedia(existingFrame);

      if (!hasSelected && candidates.length === 1) {
        const promoted = candidates[0]!;
        scene[frameKey] = {
          ...existingFrame,
          selected: promoted,
          candidates: [],
          error: null,
        };
        stateModified = true;

        if (
          target.node_type === "end" &&
          state.autoReuseImages === true &&
          target.scene_index + 1 >= 2
        ) {
          const nextIdx = target.scene_index + 1;
          const hasNextEdge =
            Array.isArray(state.imageEdges) &&
            state.imageEdges.some(
              (edge) =>
                isRecord(edge) &&
                edge.from === `end_${target.scene_index}` &&
                edge.to === `start_${nextIdx}`,
            );
          const rawNextScene = nextScenes[nextIdx];
          if (hasNextEdge && isRecord(rawNextScene)) {
            const nextStart = isRecord(rawNextScene.startFrame)
              ? rawNextScene.startFrame
              : {};
            if (!hasValidSelectedMedia(nextStart)) {
              nextScenes[nextIdx] = {
                ...rawNextScene,
                startFrame: {
                  ...nextStart,
                  selected: promoted,
                  candidates: [],
                  isExactVisualReuse: true,
                },
              };
            }
          }
        }
      } else if (!hasSelected && candidates.length === 0) {
        scene[frameKey] = {
          ...existingFrame,
          error: firstError,
        };
        stateModified = true;
      }
    } else {
      const existingVideo = isRecord(scene.video) ? scene.video : {};
      const candidates = extractMediaRefObjects(existingVideo.candidates);
      const hasVideoPath = Boolean(nonEmptyString(existingVideo.dropbox_path));

      if (!hasVideoPath && candidates.length === 1) {
        const only = candidates[0]!;
        const nextVideo: Record<string, unknown> = {
          ...existingVideo,
          dropbox_path: only.dropbox_path,
          candidates: [],
          error: null,
        };
        if (typeof only.muse_recipient === "string" && only.muse_recipient) {
          nextVideo.muse_recipient = only.muse_recipient;
        }
        if (typeof only.muse_name === "string" && only.muse_name) {
          nextVideo.muse_name = only.muse_name;
        }
        scene.video = nextVideo;
        stateModified = true;
      } else if (!hasVideoPath && candidates.length === 0) {
        scene.video = {
          ...existingVideo,
          error: firstError,
        };
        stateModified = true;
      }
    }

    if (stateModified) {
      const nextRevision = projRow.state_revision + 1;
      nextScenes[target.scene_index] = scene;
      updateProjectStateStmt.run(
        JSON.stringify({ ...state, scenes: nextScenes }),
        nextRevision,
        now,
        projectId,
        ownerId,
      );
      updateGenJobLastRevisionStmt.run(
        nextRevision,
        now,
        jobId,
        projectId,
        ownerId,
      );
      return { updated_at: now, state_revision: nextRevision };
    }

    return {
      updated_at: projRow.updated_at,
      state_revision: projRow.state_revision,
    };
  },
);

const cancelAllProjectJobsTx = db.transaction(
  (projectId: string, ownerId: string): string[] => {
    const running = selectRunningGenJobIdsByProjectStmt.all(
      projectId,
      ownerId,
    ) as Array<{ id: string }>;
    if (running.length === 0) return [];
    updateGenJobCancelledAllStmt.run(
      new Date().toISOString(),
      projectId,
      ownerId,
    );
    return running.map((r) => r.id);
  },
);

const deleteProjectTx = db.transaction((projectId: string, ownerId: string): number => {
  const running = selectRunningGenJobIdsByProjectStmt.all(projectId, ownerId) as Array<{
    id: string;
  }>;
  const info = deleteProjectStmt.run(projectId, ownerId);
  if (Number(info.changes) > 0) {
    deleteGenJobsByProjectStmt.run(projectId, ownerId);
    abortJobControllers(running.map((r) => r.id));
  }
  return Number(info.changes);
});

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
  ownerId: string,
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
  const lookup = await fetchOpenAIAgentById(agentId, ownerId);
  if (lookup.error) {
    return {
      ok: false,
      status: 502,
      error: "db_lookup_failed",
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

const ASPECT_DIMENSION_HEADERS: Record<string, string> = {
  "9:16": "9:16 vertical 1080x1920",
  "16:9": "16:9 horizontal 1920x1080",
  "1:1": "1:1 square 1080x1080",
  "4:5": "4:5 vertical 1080x1350",
  "3:4": "3:4 vertical 1080x1440",
};

const ASPECT_ORIENTATIONS: Record<string, string> = {
  "9:16": "vertical",
  "16:9": "horizontal",
  "1:1": "square",
  "4:5": "vertical",
  "3:4": "vertical",
};

function parseAspectRatio(raw: unknown, res: Response): string | null {
  if (raw === undefined || raw === null || raw === "") {
    return "9:16";
  }
  if (typeof raw !== "string") {
    res.status(400).json({ error: "invalid_aspect_ratio" });
    return null;
  }
  const candidate = raw.trim();
  if (!SUPPORTED_ASPECT_RATIOS.has(candidate)) {
    res.status(400).json({
      error: "invalid_aspect_ratio",
      message: `aspect_ratio "${candidate}" is not supported`,
    });
    return null;
  }
  return candidate;
}

function buildCinemaFlowDirectorPrompt(
  topic: string,
  sceneCount: number,
  aspectRatio = "9:16",
): string {
  const lastCode = `S${String(sceneCount).padStart(2, "0")}`;
  const dimensionHeader =
    ASPECT_DIMENSION_HEADERS[aspectRatio] ?? "9:16 vertical 1080x1920";
  const orientation = ASPECT_ORIENTATIONS[aspectRatio] ?? "vertical";

  return `You are a world-class creative video director and storyboard architect for "CinemaFlow 2026-11-26".
You plan and design realistic cinematic video sequences for ANY topic, genre, or creative vision (cinematic narratives, commercial ads, DIY & craftsmanship, product showcases, culinary mastery, nature & travel, documentaries, etc.). Adapt cleanly to the given topic without hardcoding any unrelated character, brand, or setting.

Strict storyboard structural rules:
1. Exact scene count: ${sceneCount} scenes (S01 to ${lastCode}).
2. Hook: Scene 01 must be an attention-grabbing hook (durationSeconds: 5 to 6).
3. Body scenes: Progressive, coherent storytelling with clear visual transitions from scene to scene.
4. Reward: Final scene (${lastCode}) must deliver a satisfying visual payoff, culmination, or climactic result.
5. Strict continuity: S01 starts the story; each subsequent scene S(n) naturally develops and builds upon the preceding scene S(n-1).
6. Model durations: Supported integer seconds clamped strictly between 5 and 10 (5, 6, 7, 8, 9, 10) for Muse video relay compatibility.
7. Output budget & escaping: Keep every startPrompt, endPrompt, and videoPrompt vivid, complete, and strictly under 3000 characters. Inside JSON strings, escape newlines properly as \\n before Negative: (e.g., "...\\nNegative: ...").

Mandatory prompt engineering standard (Star Topology + First->Last Context Locking + Frames-to-Video 3A):
- startPrompt (First Frame — Photorealistic Still):
  - Begin with exact aspect/resolution header, shot size, camera angle, and setting: "${dimensionHeader}, <shot size>, <camera angle e.g. high-angle (~45 deg downward) medium close-up, locked tripod framing>, <realistic setting>."
  - Subject & identity lock: If human subject(s) appear in frame, lock exact identity, face, hair, skin tone, wardrobe, gloves/accessories, focused expression, and natural five-finger hand anatomy from any provided character reference images. If no people belong in the shot, explicitly write: "No people in frame, no hands, no silhouette or reflection."
  - Spatial & lighting anchors: Define exact foreground, subject posture & hand placement, prop positions/orientations, and background details (upper-left / center / upper-right), plus natural or studio Kelvin color temperature (e.g., ~5400K or ~5800K) and key-to-fill ratio (e.g., ~2.5:1 or ~3:1).
  - End with a newline and negative block (\\nNegative: ...) containing:
    - Text/UI/frame bans: subtitles, captions, on-screen text, typography, numbers, watermark, logo, split screen, collage
    - Anatomy/identity drift bans: extra fingers, fused fingers, missing fingers, deformed hands, distorted face, morphed face, clone, duplicate person
    - Shot-specific physical failure bans relevant to that scene (e.g., floating tools, clipped props, premature spill, melted geometry).

- endPrompt (Last Frame — Star Topology & First->Last Reference Lock):
  - MUST start verbatim with:
    "Using the provided Start Frame reference image as the exact scene, camera framing, lighting, and prop placement reference (combined with any character reference images to lock exact identity and wardrobe without drift), keep the background and props 100% consistent and transition smoothly to the end action state: "
  - Keep camera framing, background, lighting, and untouched props 100% identical while describing ONLY the exact physical progression / state change (new angles, fill levels, positions, intact vs altered objects, hand/tool end positions).
  - End with \\nNegative: ... containing the universal text/UI/anatomy/drift bans plus shot-specific physical failure bans.

- videoPrompt (Frames-to-Video 3A bridging Start Frame -> End Frame):
  - Begin with a concise framing + camera stability + lighting header: "${aspectRatio} ${orientation} <shot size & camera angle>, locked tripod, <lighting & Kelvin temp e.g. soft ~5400K daylight>."
  - Describe timed micro-beat motion matching the scene duration (e.g., "Within 0.0-2.5s, ... Within 2.5-5.0s, ...") detailing the continuous physical transition from Start Frame to End Frame: specify which anchor/hands/props remain steady vs what moves, natural weight and gravity, followed by a calm steady hold through the end of the clip.
  - Include an explicit between-frames lock: either "Maintain exact actor identity, steady wardrobe, and natural five-finger hand anatomy between Start Frame and End Frame; no face morphing, no speaking, no camera drift." or (if person-free) "Maintain 100% steady static camera, locked prop anchors, and natural physics between Start Frame and End Frame; no people appearing, no camera drift."
  - End the positive text with an explicit audio layer: "SFX: <specific tactile sound effect>. Ambient noise: <quiet room/environment tone>."
  - End with \\nNegative: ... containing: subtitles, captions, on-screen text, dialogue, voiceover, speech, lip-sync, extra fingers, deformed hands, face morphing, camera shake, sudden zoom, split screen, plus shot-specific physical motion failure bans.

Topic to produce: "${topic}".
Target aspect ratio: ${aspectRatio} (${dimensionHeader}).

Return ONLY valid JSON (no markdown fences, no commentary) matching this structure:
{
  "category": "creative",
  "scenes": [
    {
      "id": "S01",
      "nameVi": "Tên cảnh tiếng Việt ngắn gọn",
      "role": "hook",
      "durationSeconds": 5,
      "editorialTrimNotes": "Ghi chú nhịp điệu và biên tập cảnh",
      "startPrompt": "${dimensionHeader}, medium close-up, eye-level locked tripod framing in a realistic setting... (subject/identity lock or 'No people in frame, no hands, no silhouette or reflection.'), spatial foreground/background anchors, soft ~5400K daylight 3:1 key-to-fill.\\nNegative: subtitles, captions, on-screen text, typography, numbers, watermark, logo, split screen, collage, extra fingers, fused fingers, missing fingers, deformed hands, distorted face, morphed face, clone, duplicate person, <shot-specific physical failure bans>",
      "endPrompt": "Using the provided Start Frame reference image as the exact scene, camera framing, lighting, and prop placement reference (combined with any character reference images to lock exact identity and wardrobe without drift), keep the background and props 100% consistent and transition smoothly to the end action state: <exact physical state change while keeping camera, background, lighting, and untouched props identical>.\\nNegative: subtitles, captions, on-screen text, typography, numbers, watermark, logo, split screen, collage, extra fingers, fused fingers, missing fingers, deformed hands, distorted face, morphed face, clone, duplicate person, <shot-specific physical failure bans>",
      "videoPrompt": "${aspectRatio} ${orientation} MCU, locked tripod, soft ~5400K daylight. Within 0.0-3.5s, <continuous micro-beat physical transition from Start Frame to End Frame with steady anchors and natural gravity>. Within 3.5-5.0s, calm steady hold. Maintain exact actor identity, steady wardrobe, and natural five-finger hand anatomy between Start Frame and End Frame; no face morphing, no speaking, no camera drift. SFX: <specific tactile sound>. Ambient noise: <quiet environment tone>.\\nNegative: subtitles, captions, on-screen text, dialogue, voiceover, speech, lip-sync, extra fingers, deformed hands, face morphing, camera shake, sudden zoom, split screen, <shot-specific motion failure bans>",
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

  const rawScenes = parsed.scenes.slice(0, MAX_SCENE_COUNT);
  const scenes: CinemaFlowScenePlan[] = rawScenes.map((entry, idx) => {
    const s = isRecord(entry) ? entry : {};
    const defaultRole: CinemaFlowScenePlan["role"] =
      idx === 0 ? "hook" : idx === rawScenes.length - 1 ? "reward" : "body";
    const rawRole = typeof s.role === "string" ? s.role.trim() : "";
    const role = SCENE_ROLES.has(rawRole)
      ? (rawRole as CinemaFlowScenePlan["role"])
      : defaultRole;

    const hasNumericDuration =
      typeof s.durationSeconds === "number" ||
      (typeof s.durationSeconds === "string" && s.durationSeconds.trim() !== "");
    const rawDuration = hasNumericDuration ? Number(s.durationSeconds) : NaN;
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
    auth.userId,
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
      state_revision: 0,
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
  const activeRows = selectRunningGenJobsByProjectStmt.all(
    row.id,
    auth.userId,
  ) as ToolGenerationJobDbRow[];
  res.json({
    project: rowToProjectRecord(row),
    active_jobs: activeRows.map(rowToGenerationJob),
  });
}

function handleGetProjectJobs(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const project = getOwnedProjectOr404(req, res, auth.userId);
  if (!project) return;

  const requestedIds: string[] = [];
  if (typeof req.query.ids === "string" && req.query.ids.trim()) {
    const seen = new Set<string>();
    for (const part of req.query.ids.split(",")) {
      const id = part.trim().toLowerCase();
      if (!id) continue;
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_job_id" });
        return;
      }
      if (!seen.has(id)) {
        seen.add(id);
        requestedIds.push(id);
        if (requestedIds.length >= 100) break;
      }
    }
  }

  let rows: ToolGenerationJobDbRow[];
  if (requestedIds.length === 0) {
    rows = selectRunningGenJobsByProjectStmt.all(
      project.id,
      auth.userId,
    ) as ToolGenerationJobDbRow[];
  } else {
    const placeholders = requestedIds.map(() => "?").join(", ");
    rows = db
      .prepare(
        `SELECT id, project_id, owner_id, scene_index, node_type, kind, status,
                expected_count, results_json, jobs_meta_json, last_state_revision,
                error, created_at, updated_at
         FROM relay_tool_generation_jobs
         WHERE project_id = ? AND owner_id = ?
           AND (status = 'running' OR id IN (${placeholders}))
         ORDER BY created_at DESC`,
      )
      .all(project.id, auth.userId, ...requestedIds) as ToolGenerationJobDbRow[];
  }

  res.json({
    jobs: rows.map(rowToGenerationJob),
    project: rowToProjectRecord(project),
  });
}

function handleCancelProjectJob(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const project = getOwnedProjectOr404(req, res, auth.userId);
  if (!project) return;

  const jobId = String(req.params.jobId ?? "").trim().toLowerCase();
  if (!UUID_RE.test(jobId)) {
    res.status(400).json({ error: "invalid_job_id" });
    return;
  }

  const existing = selectGenJobByIdStmt.get(jobId, project.id, auth.userId) as
    | ToolGenerationJobDbRow
    | undefined;
  if (!existing) {
    res.status(404).json({ error: "job_not_found" });
    return;
  }

  if (existing.status === "running") {
    updateGenJobCancelledByIdStmt.run(
      new Date().toISOString(),
      jobId,
      project.id,
      auth.userId,
    );
    abortJobControllers([jobId]);
  }

  const updated = selectGenJobByIdStmt.get(jobId, project.id, auth.userId) as
    | ToolGenerationJobDbRow
    | undefined;
  res.json({
    ok: true,
    job: rowToGenerationJob(updated ?? existing),
  });
}

function handleCancelAllProjectJobs(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const project = getOwnedProjectOr404(req, res, auth.userId);
  if (!project) return;

  const cancelledIds = cancelAllProjectJobsTx.immediate(project.id, auth.userId);
  abortJobControllers(cancelledIds);

  res.json({
    ok: true,
    cancelled_count: cancelledIds.length,
    cancelled_ids: cancelledIds,
  });
}

function mergeIncomingProjectState(
  projectId: string,
  ownerId: string,
  existingStateRaw: string,
  incomingState: Record<string, unknown>,
  baseStateRevision: number | undefined,
  baseUpdatedAt: string | undefined,
): Record<string, unknown> {
  const jobTargets = (
    baseStateRevision !== undefined
      ? selectChangedOrRunningJobsByRevForPatchStmt.all(
          projectId,
          ownerId,
          baseStateRevision,
        )
      : baseUpdatedAt !== undefined
        ? selectChangedOrRunningJobsByTimeForPatchStmt.all(
            projectId,
            ownerId,
            baseUpdatedAt,
          )
        : selectRunningJobTargetsForPatchStmt.all(projectId, ownerId)
  ) as Array<{
    scene_index: number;
    node_type: string;
    status: string;
    last_state_revision: number;
    updated_at: string;
  }>;

  if (jobTargets.length === 0) {
    return incomingState;
  }

  const existingState = parseJsonObject(existingStateRaw);
  if (!Array.isArray(existingState.scenes) || !Array.isArray(incomingState.scenes)) {
    return incomingState;
  }

  const targetMap = new Map<
    string,
    { sceneIndex: number; nodeType: GenerationNodeType; hasRunning: boolean }
  >();
  for (const row of jobTargets) {
    if (
      row.node_type !== "start" &&
      row.node_type !== "end" &&
      row.node_type !== "video"
    ) {
      continue;
    }
    const isRunning = row.status === "running";
    const matchesRevision =
      baseStateRevision !== undefined &&
      row.last_state_revision > baseStateRevision;
    const matchesUpdatedAt =
      baseStateRevision === undefined &&
      baseUpdatedAt !== undefined &&
      row.updated_at > baseUpdatedAt;
    if (!isRunning && !matchesRevision && !matchesUpdatedAt) {
      continue;
    }

    const key = `${row.scene_index}:${row.node_type}`;
    const prev = targetMap.get(key);
    if (prev) {
      prev.hasRunning = prev.hasRunning || isRunning;
    } else {
      targetMap.set(key, {
        sceneIndex: row.scene_index,
        nodeType: row.node_type,
        hasRunning: isRunning,
      });
    }
  }

  if (targetMap.size === 0) {
    return incomingState;
  }

  const nextScenes = [...incomingState.scenes];
  let mutated = false;

  for (const { sceneIndex, nodeType, hasRunning } of targetMap.values()) {
    const srvScene = existingState.scenes[sceneIndex];
    const cliScene = nextScenes[sceneIndex];
    if (!isRecord(srvScene) || !isRecord(cliScene)) continue;

    const updatedScene = { ...cliScene };

    if (nodeType === "start" || nodeType === "end") {
      const frameKey = nodeType === "start" ? "startFrame" : "endFrame";
      const srvFrame = isRecord(srvScene[frameKey]) ? srvScene[frameKey] : null;
      const cliFrame = isRecord(cliScene[frameKey]) ? cliScene[frameKey] : null;
      if (!srvFrame || !cliFrame) continue;

      const nextFrame: Record<string, unknown> = { ...cliFrame };
      const cliHasSelected = hasValidSelectedMedia(cliFrame);
      const srvHasSelected = hasValidSelectedMedia(srvFrame);
      const cliCandidates = extractMediaRefObjects(cliFrame.candidates);
      const srvCandidates = extractMediaRefObjects(srvFrame.candidates);

      if (!cliHasSelected && srvHasSelected) {
        nextFrame.selected = srvFrame.selected;
        if (srvFrame.isExactVisualReuse === true) {
          nextFrame.isExactVisualReuse = true;
        }
      }

      if (
        hasRunning ||
        (!cliHasSelected && !hasValidSelectedMedia(nextFrame) && srvCandidates.length > 0)
      ) {
        nextFrame.candidates = mergeCandidatesByPath(cliCandidates, srvCandidates);
      }

      updatedScene[frameKey] = nextFrame;
      nextScenes[sceneIndex] = updatedScene;
      mutated = true;

      if (
        nodeType === "end" &&
        existingState.autoReuseImages === true &&
        sceneIndex + 1 >= 2
      ) {
        const nextIdx = sceneIndex + 1;
        const hasNextEdge =
          Array.isArray(existingState.imageEdges) &&
          existingState.imageEdges.some(
            (edge) =>
              isRecord(edge) &&
              edge.from === `end_${sceneIndex}` &&
              edge.to === `start_${nextIdx}`,
          );
        const srvNextScene = existingState.scenes[nextIdx];
        const cliNextScene = nextScenes[nextIdx];
        if (hasNextEdge && isRecord(srvNextScene) && isRecord(cliNextScene)) {
          const srvNextStart = isRecord(srvNextScene.startFrame)
            ? srvNextScene.startFrame
            : null;
          const cliNextStart = isRecord(cliNextScene.startFrame)
            ? cliNextScene.startFrame
            : null;
          if (
            srvNextStart &&
            cliNextStart &&
            srvNextStart.isExactVisualReuse === true &&
            hasValidSelectedMedia(srvNextStart) &&
            !hasValidSelectedMedia(cliNextStart)
          ) {
            nextScenes[nextIdx] = {
              ...cliNextScene,
              startFrame: {
                ...cliNextStart,
                selected: srvNextStart.selected,
                candidates: [],
                isExactVisualReuse: true,
              },
            };
          }
        }
      }
    } else {
      const srvVideo = isRecord(srvScene.video) ? srvScene.video : null;
      const cliVideo = isRecord(cliScene.video) ? cliScene.video : null;
      if (!srvVideo || !cliVideo) continue;

      const nextVideo: Record<string, unknown> = { ...cliVideo };
      const cliPath = nonEmptyString(cliVideo.dropbox_path);
      const srvPath = nonEmptyString(srvVideo.dropbox_path);
      const cliCandidates = extractMediaRefObjects(cliVideo.candidates);
      const srvCandidates = extractMediaRefObjects(srvVideo.candidates);

      if (!cliPath && srvPath) {
        nextVideo.dropbox_path = srvPath;
        if (
          !nonEmptyString(nextVideo.muse_recipient) &&
          nonEmptyString(srvVideo.muse_recipient)
        ) {
          nextVideo.muse_recipient = srvVideo.muse_recipient;
        }
        if (
          !nonEmptyString(nextVideo.muse_name) &&
          nonEmptyString(srvVideo.muse_name)
        ) {
          nextVideo.muse_name = srvVideo.muse_name;
        }
      }

      if (
        hasRunning ||
        (!cliPath && !nonEmptyString(nextVideo.dropbox_path) && srvCandidates.length > 0)
      ) {
        nextVideo.candidates = mergeCandidatesByPath(cliCandidates, srvCandidates);
      }

      updatedScene.video = nextVideo;
      nextScenes[sceneIndex] = updatedScene;
      mutated = true;
    }
  }

  return mutated ? { ...incomingState, scenes: nextScenes } : incomingState;
}

const updateProjectTx = db.transaction(
  (opts: {
    projectId: string;
    ownerId: string;
    name?: string;
    description?: string;
    openaiAgentId?: string;
    museRecipientsJson?: string;
    incomingState?: Record<string, unknown>;
    baseStateRevision?: number;
    baseUpdatedAt?: string;
    now: string;
  }): ToolProjectDbRow | undefined => {
    const latest = selectProjectByIdOwnerStmt.get(opts.projectId, opts.ownerId) as
      | ToolProjectDbRow
      | undefined;
    if (!latest) return undefined;

    let nextStateJson = latest.state_json;
    let nextStateRevision = latest.state_revision;
    if (opts.incomingState !== undefined) {
      const mergedState = mergeIncomingProjectState(
        opts.projectId,
        opts.ownerId,
        latest.state_json,
        opts.incomingState,
        opts.baseStateRevision,
        opts.baseUpdatedAt,
      );
      nextStateJson = JSON.stringify(mergedState);
      nextStateRevision = latest.state_revision + 1;
    }

    updateProjectStmt.run(
      opts.name ?? latest.name,
      opts.description ?? latest.description,
      opts.openaiAgentId ?? latest.openai_agent_id,
      opts.museRecipientsJson ?? latest.muse_recipients_json,
      nextStateJson,
      nextStateRevision,
      opts.now,
      opts.projectId,
      opts.ownerId,
    );

    return selectProjectByIdOwnerStmt.get(opts.projectId, opts.ownerId) as
      | ToolProjectDbRow
      | undefined;
  },
);

async function handleUpdateProject(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const existing = getOwnedProjectOr404(req, res, auth.userId);
  if (!existing) return;

  if (!isRecord(req.body)) {
    res.status(400).json({ error: "invalid_body" });
    return;
  }

  let nextName: string | undefined;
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

  let nextDescription: string | undefined;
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

  let baseStateRevision: number | undefined;
  if (
    req.body.base_state_revision !== undefined &&
    req.body.base_state_revision !== null
  ) {
    if (
      typeof req.body.base_state_revision !== "number" ||
      !Number.isInteger(req.body.base_state_revision) ||
      req.body.base_state_revision < 0
    ) {
      res.status(400).json({ error: "invalid_base_state_revision" });
      return;
    }
    baseStateRevision = req.body.base_state_revision;
  }

  let baseUpdatedAt: string | undefined;
  if (req.body.base_updated_at !== undefined && req.body.base_updated_at !== null) {
    if (typeof req.body.base_updated_at !== "string") {
      res.status(400).json({ error: "invalid_base_updated_at" });
      return;
    }
    const trimmed = req.body.base_updated_at.trim();
    const parsedMs = Date.parse(trimmed);
    if (!trimmed || !Number.isFinite(parsedMs)) {
      res.status(400).json({ error: "invalid_base_updated_at" });
      return;
    }
    baseUpdatedAt = new Date(parsedMs).toISOString();
  }

  let nextAgentId: string | undefined;
  if (req.body.openai_agent_id !== undefined) {
    const agentCheck = await validateOpenAIAgentForOwner(
      req.body.openai_agent_id,
      auth.userId,
    );
    if (!agentCheck.ok) {
      res
        .status(agentCheck.status)
        .json({ error: agentCheck.error, message: agentCheck.message });
      return;
    }
    nextAgentId = agentCheck.agentId;
  }

  let nextRecipientsJson: string | undefined;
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

  let incomingState: Record<string, unknown> | undefined;
  if (req.body.state !== undefined) {
    if (!isRecord(req.body.state)) {
      res.status(400).json({
        error: "invalid_state",
        message: "state must be a JSON object",
      });
      return;
    }
    incomingState = req.body.state;
  }

  const now = new Date().toISOString();
  const updated = updateProjectTx.immediate({
    projectId: existing.id,
    ownerId: auth.userId,
    name: nextName,
    description: nextDescription,
    openaiAgentId: nextAgentId,
    museRecipientsJson: nextRecipientsJson,
    incomingState,
    baseStateRevision,
    baseUpdatedAt,
    now,
  });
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
  const changes = deleteProjectTx.immediate(projectId, auth.userId);
  if (changes === 0) {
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
    sceneCount < MIN_SCENE_COUNT ||
    sceneCount > MAX_SCENE_COUNT
  ) {
    res.status(400).json({
      error: "invalid_scene_count",
      message: `scene_count must be an integer between ${MIN_SCENE_COUNT} and ${MAX_SCENE_COUNT}`,
    });
    return;
  }

  const aspectRatio = parseAspectRatio(req.body.aspect_ratio, res);
  if (!aspectRatio) return;

  const lookup = await fetchOpenAIAgentById(project.openai_agent_id, auth.userId);
  if (lookup.error) {
    res.status(502).json({ error: "db_lookup_failed" });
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
  const agentSystemPrompt = nonEmptyString(lookup.row.system_prompt);

  if (!baseUrl || !model || !apiKey) {
    res.status(400).json({ error: "incomplete_agent_config" });
    return;
  }

  const targetUrl = normalizeChatCompletionsUrl(baseUrl);
  if (!targetUrl) {
    res.status(400).json({ error: "invalid_base_url" });
    return;
  }

  const directorDirective =
    "You are an expert creative video director and storyboard designer for CinemaFlow 2026-11-26. Output strictly valid JSON without markdown fences.";
  const systemPrompt = agentSystemPrompt
    ? `${agentSystemPrompt}\n\n${directorDirective}`
    : directorDirective;
  const userPrompt = buildCinemaFlowDirectorPrompt(
    topic,
    sceneCount,
    aspectRatio,
  );

  const result = await fetchOpenAIChatStreamed({
    targetUrl,
    apiKey,
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    idleTimeoutMs: OPENAI_CHAT_TIMEOUT_MS,
  });

  if (!result.ok) {
    if (result.isTimeout) {
      console.error(
        `storyboard timeout after 180s: host=${new URL(targetUrl).host} model=${model}`,
      );
    }
    res.status(502).json({
      error: result.error,
      message: result.message,
    });
    return;
  }

  const storyboard = normalizeCinemaFlowStoryboard(result.content, topic);
  if (!storyboard) {
    res.status(502).json({
      error: "invalid_storyboard_json",
      message: "OpenAI agent did not return valid storyboard JSON with scenes",
    });
    return;
  }

  res.json({ storyboard, agent_name: agentName });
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
  const fullPrefix = `${normalizedRoot}/tool-${projectId}/refs/${Date.now()}_${jobIndex}_${refIndex}_`;
  const compactPrefix = `${normalizedRoot}/refs/${Date.now().toString(36)}_${jobIndex}_${refIndex}_`;
  const minimalPrefix = `${normalizedRoot}/r/${jobIndex}_${refIndex}_`;
  const prefix =
    512 - fullPrefix.length >= 8
      ? fullPrefix
      : 512 - compactPrefix.length >= 8
        ? compactPrefix
        : 512 - minimalPrefix.length >= 4
          ? minimalPrefix
          : `${normalizedRoot}/`;
  const maxBaseLen = Math.max(1, 512 - prefix.length);
  let safeBase = rawBase;
  if (safeBase.length > maxBaseLen) {
    const dot = safeBase.lastIndexOf(".");
    if (dot > 0 && safeBase.length - dot <= 16) {
      const ext = safeBase.slice(dot);
      if (ext.length < maxBaseLen) {
        safeBase = `${safeBase.slice(0, maxBaseLen - ext.length)}${ext}`;
      } else {
        safeBase = safeBase.slice(0, maxBaseLen);
      }
    } else {
      safeBase = safeBase.slice(0, maxBaseLen);
    }
  }
  const dest = `${prefix}${safeBase}`;
  return dest.length > 512 ? dest.slice(0, 512) : dest;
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

function toGenerateErrorResult(
  index: number,
  muse: MuseRow,
  err: unknown,
): GenerateJobResult {
  return {
    index,
    recipient: muse.recipient,
    muse_name: muse.name,
    dropbox_paths: [],
    error:
      err instanceof Error && err.message
        ? err.message
        : "muse_generation_failed",
  };
}

/**
 * Inserts a shot variation marker before a trailing `\nNegative:` block when
 * present so image variation cues stay inside the positive prompt while
 * preserving `MAX_PROMPT_CHARS`.
 */
function injectShotVariation(prompt: string, variationTag: string): string {
  const negRe = /\r?\nNegative:/gi;
  let negIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = negRe.exec(prompt)) !== null) {
    negIndex = match.index;
  }

  if (negIndex === -1) {
    return `${prompt.slice(0, Math.max(0, MAX_PROMPT_CHARS - variationTag.length))}${variationTag}`;
  }

  const positivePart = prompt.slice(0, negIndex).trimEnd();
  const negativePart = prompt.slice(negIndex);
  const budget = Math.max(0, MAX_PROMPT_CHARS - variationTag.length);

  if (negativePart.length <= budget) {
    const maxPos = budget - negativePart.length;
    const prefix = positivePart.slice(0, maxPos).trimEnd();
    return `${prefix ? prefix + variationTag : variationTag.trimStart()}${negativePart}`;
  }

  const trimmedTag = variationTag.trimStart();
  const negBudget = Math.max(0, MAX_PROMPT_CHARS - trimmedTag.length);
  return `${trimmedTag}${negativePart.slice(0, negBudget)}`;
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
  signal?: AbortSignal;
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
    signal,
  } = opts;

  try {
    const resolvedRefs = await resolveRefsForTargetMuse(
      refPaths,
      targetMuse,
      projectId,
      jobIndex,
    );

    if (signal?.aborted) {
      return {
        index: jobIndex,
        recipient: targetMuse.recipient,
        muse_name: targetMuse.name,
        dropbox_paths: [],
        error: "client_disconnected",
      };
    }

    const jobPrompt =
      kind === "image" && jobCount > 1
        ? injectShotVariation(prompt, ` (shot angle variation ${jobIndex + 1})`)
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

    const outcome = await pollMuseResult(job.id, MUSE_JOB_TIMEOUT_MS, signal);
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
    return toGenerateErrorResult(jobIndex, targetMuse, err);
  }
}

function parseGenerationTarget(
  raw: unknown,
  kind: "image" | "video",
  res: Response,
): { ok: true; target: GenerationTarget | null } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, target: null };
  }
  if (!isRecord(raw)) {
    res.status(400).json({
      error: "invalid_target",
      message: "target must be an object with scene_index and node_type",
    });
    return { ok: false };
  }
  const sceneIndex = raw.scene_index;
  if (
    typeof sceneIndex !== "number" ||
    !Number.isInteger(sceneIndex) ||
    sceneIndex < 0
  ) {
    res.status(400).json({
      error: "invalid_target",
      message: "target.scene_index must be an integer >= 0",
    });
    return { ok: false };
  }
  const nodeType = raw.node_type;
  if (nodeType !== "start" && nodeType !== "end" && nodeType !== "video") {
    res.status(400).json({
      error: "invalid_target",
      message: 'target.node_type must be "start", "end", or "video"',
    });
    return { ok: false };
  }
  if (kind === "image" && nodeType === "video") {
    res.status(400).json({
      error: "invalid_target",
      message: 'target.node_type must be "start" or "end" when kind is "image"',
    });
    return { ok: false };
  }
  if (kind === "video" && nodeType !== "video") {
    res.status(400).json({
      error: "invalid_target",
      message: 'target.node_type must be "video" when kind is "video"',
    });
    return { ok: false };
  }
  return {
    ok: true,
    target: { scene_index: sceneIndex, node_type: nodeType },
  };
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

  const targetCheck = parseGenerationTarget(req.body.target, kind, res);
  if (!targetCheck.ok) return;
  const target = targetCheck.target;

  const prompt = typeof req.body.prompt === "string" ? req.body.prompt.trim() : "";
  if (prompt.length < 1 || prompt.length > MAX_PROMPT_CHARS) {
    res.status(400).json({
      error: "invalid_prompt",
      message: `prompt must be 1-${MAX_PROMPT_CHARS} characters`,
    });
    return;
  }

  const aspectRatio = parseAspectRatio(req.body.aspect_ratio, res);
  if (!aspectRatio) return;

  let count = 1;
  if (req.body.count !== undefined && req.body.count !== null) {
    if (
      typeof req.body.count !== "number" ||
      !Number.isInteger(req.body.count) ||
      req.body.count < 1 ||
      req.body.count > 4
    ) {
      res.status(400).json({
        error: "invalid_count",
        message: "count must be an integer 1-4",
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

  const maxRefs = kind === "image" ? 4 : 6;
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

  const liveCapable = capable.filter((muse) => isMuseLive(muse));
  if (liveCapable.length === 0) {
    res.status(503).json({
      error: "no_live_muse",
      message: `No Live Muse available for ${kind} generation (${capable.length} capable Muse(s) are standby or offline)`,
    });
    return;
  }

  const jobCount = count;
  const assignedMuses = reserveMuseRoundRobinTx.immediate(
    project.id,
    auth.userId,
    kind,
    liveCapable,
    jobCount,
  );
  if (!assignedMuses) {
    res.status(404).json({ error: "project_not_found" });
    return;
  }

  const jobsMeta: GenerationJobMeta[] = assignedMuses.map((m, idx) => ({
    index: idx,
    recipient: m.recipient,
    muse_name: m.name,
  }));

  let detachedJobId: string | null = null;
  let detachedController: AbortController | null = null;

  if (target) {
    detachedJobId = randomUUID();
    detachedController = new AbortController();
    activeJobControllers.set(detachedJobId, detachedController);
    const priorIds = startDetachedGenerationJobTx.immediate({
      jobId: detachedJobId,
      projectId: project.id,
      ownerId: auth.userId,
      target,
      kind,
      expectedCount: jobCount,
      jobsMeta,
      now: new Date().toISOString(),
    });
    abortJobControllers(priorIds);
  }

  const startJob = (
    targetMuse: MuseRow,
    jobIndex: number,
    signal?: AbortSignal,
  ): Promise<GenerateJobResult> =>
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
      signal,
    });

  if (req.body.stream === true) {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let closed = false;
    const sseAbort = target ? null : new AbortController();
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

    const markSseClosed = (abortPendingIfEphemeral: boolean): void => {
      closed = true;
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (abortPendingIfEphemeral && sseAbort && !sseAbort.signal.aborted) {
        sseAbort.abort();
      }
    };

    // Listen on `res` rather than `req`: in Node 22+, `req` emits `close` as soon
    // as `express.json()` finishes reading the POST body, before jobs finish.
    // For detached targeted jobs, disconnect only closes SSE writes and never
    // aborts the background Muse job controller.
    res.on("close", () => {
      markSseClosed(!res.writableEnded);
    });
    res.on("error", () => {
      markSseClosed(true);
    });

    const writeRaw = (chunk: string): void => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        markSseClosed(true);
      }
    };

    const writeEvent = (event: string, data: unknown): void => {
      writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    keepaliveTimer = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        markSseClosed(!res.writableEnded);
        return;
      }
      writeRaw(": keepalive\n\n");
    }, SSE_KEEPALIVE_INTERVAL_MS);

    const jobSignal = detachedController ? detachedController.signal : sseAbort!.signal;

    try {
      writeEvent(
        "started",
        detachedJobId ? { job_id: detachedJobId, jobs: jobsMeta } : { jobs: jobsMeta },
      );

      const results: GenerateJobResult[] = new Array(assignedMuses.length);
      const jobPromises = assignedMuses.map((targetMuse, jobIndex) =>
        startJob(targetMuse, jobIndex, jobSignal)
          .catch((err: unknown) => toGenerateErrorResult(jobIndex, targetMuse, err))
          .then((result) => {
            results[jobIndex] = result;
            let mergeMeta: { updated_at: string; state_revision: number } | null = null;
            if (target && detachedJobId) {
              mergeMeta = mergeGenerationResultTx.immediate(
                detachedJobId,
                project.id,
                auth.userId,
                target,
                result,
              );
            }
            writeEvent(
              "result",
              mergeMeta
                ? {
                    ...result,
                    updated_at: mergeMeta.updated_at,
                    state_revision: mergeMeta.state_revision,
                  }
                : result,
            );
          }),
      );

      await Promise.all(jobPromises);
      let finalizeMeta: { updated_at: string; state_revision: number } | null = null;
      if (target && detachedJobId) {
        finalizeMeta = finalizeGenerationJobTx.immediate(
          detachedJobId,
          project.id,
          auth.userId,
          target,
          results,
        );
      }
      writeEvent(
        "done",
        detachedJobId
          ? {
              job_id: detachedJobId,
              results,
              ...(finalizeMeta
                ? {
                    updated_at: finalizeMeta.updated_at,
                    state_revision: finalizeMeta.state_revision,
                  }
                : {}),
            }
          : { results },
      );
    } finally {
      if (detachedJobId) {
        activeJobControllers.delete(detachedJobId);
      }
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (!closed && !res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          closed = true;
        }
      }
    }
    return;
  }

  if (target && detachedJobId && detachedController) {
    try {
      const results: GenerateJobResult[] = new Array(assignedMuses.length);
      const jobPromises = assignedMuses.map((targetMuse, jobIndex) =>
        startJob(targetMuse, jobIndex, detachedController.signal)
          .catch((err: unknown) => toGenerateErrorResult(jobIndex, targetMuse, err))
          .then((result) => {
            results[jobIndex] = result;
            mergeGenerationResultTx.immediate(
              detachedJobId,
              project.id,
              auth.userId,
              target,
              result,
            );
          }),
      );

      await Promise.all(jobPromises);
      const finalizeMeta = finalizeGenerationJobTx.immediate(
        detachedJobId,
        project.id,
        auth.userId,
        target,
        results,
      );
      if (!res.writableEnded && !res.destroyed) {
        res.json({
          job_id: detachedJobId,
          results,
          ...(finalizeMeta
            ? {
                updated_at: finalizeMeta.updated_at,
                state_revision: finalizeMeta.state_revision,
              }
            : {}),
        });
      }
    } finally {
      activeJobControllers.delete(detachedJobId);
    }
    return;
  }

  const settled = await Promise.allSettled(
    assignedMuses.map((targetMuse, jobIndex) => startJob(targetMuse, jobIndex)),
  );

  const results: GenerateJobResult[] = settled.map((outcome, idx) => {
    const muse = assignedMuses[idx]!;
    if (outcome.status === "fulfilled") {
      return outcome.value;
    }
    return toGenerateErrorResult(idx, muse, outcome.reason);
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
  app.get(
    "/api/tools/projects/:id/jobs",
    requireOwnerAuth,
    handleGetProjectJobs,
  );
  app.post(
    "/api/tools/projects/:id/jobs/cancel-all",
    requireOwnerAuth,
    handleCancelAllProjectJobs,
  );
  app.post(
    "/api/tools/projects/:id/jobs/:jobId/cancel",
    requireOwnerAuth,
    handleCancelProjectJob,
  );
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
