import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { db, dbPath } from "./db.js";
import { relayEvents } from "./events.js";
import { appendProductionVerbose } from "./productionVerbose.js";
import {
  fetchOpenAIAgentById,
  fetchOpenAIChatStreamed,
  normalizeChatCompletionsUrl,
  normalizeOpenAIWireApi,
  parseCompletionPayload,
} from "./openai.js";

type Obj = Record<string, any>;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Guardrail regex matching any mention of internal fleet topology or forbidden `@all`. */
export const TOPOLOGY_LEAK_RE = /\b(muses?|bots?|siblings?|fleet)\b|@all/i;

const STUDIO_PROJECTS_ROOT = path.join(path.dirname(dbPath), "studio-projects");
const ANALYZE_DEDUP_TTL_MS = 5_000;
const MAX_PROMPT_CHARS = 4000;

const projectLocks = new Map<string, Promise<void>>();
const recentAnalyses = new Map<
  string,
  { ts: number; promise: Promise<AnalyzeOwnerMessageResult> }
>();

export interface StudioHistoryEntry {
  ts?: string;
  type: string;
  summary: string;
  details?: Record<string, unknown>;
}

export interface CinemaProjectLookup {
  project_id: string;
  owner_id: string;
  conversation_id: string;
  group_id: string;
}

export interface AnalyzeOwnerMessageResult {
  analyzed: boolean;
  updated: boolean;
  summaryVi?: string;
  scenePromptUpdatesApplied?: number;
}

interface ToolProjectRow {
  id: string;
  owner_id: string;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients_json: string;
  state_json: string;
  state_revision: number;
}

interface OpenAIAgentDbRow {
  id: string;
  name: string;
  model: string;
  system_prompt: string;
}

interface MuseDbRow {
  recipient: string;
  name: string;
  cap_chat: number;
  cap_image: number;
  cap_video: number;
}

function assertValidProjectId(projectId: string): string {
  const trimmed = typeof projectId === "string" ? projectId.trim() : "";
  if (!UUID_RE.test(trimmed)) {
    throw new Error("invalid_studio_project_id");
  }
  return trimmed;
}

function resolveStudioProjectDir(projectId: string): string {
  const validId = assertValidProjectId(projectId);
  const rootResolved = path.resolve(STUDIO_PROJECTS_ROOT);
  const target = path.resolve(rootResolved, validId);
  if (!target.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error("invalid_studio_project_path");
  }
  return target;
}

/**
 * Serializes async workspace filesystem/rule mutations per `projectId`
 * so concurrent reads, writes, rule merges, and deletions never race.
 */
export async function withStudioWorkspaceLock<T>(
  projectId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = assertValidProjectId(projectId).toLowerCase();
  const prev = projectLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.catch(() => {}).then(() => gate);
  projectLocks.set(key, tail);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (projectLocks.get(key) === tail) {
      projectLocks.delete(key);
    }
  }
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${randomUUID()}.tmp`,
  );
  await writeFile(tmpPath, content, "utf8");
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

function parseJsonObject(raw: string | null | undefined): Obj {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Obj)
      : {};
  } catch {
    return {};
  }
}

function stripMarkdownFences(raw: string): string {
  let cleaned = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(cleaned);
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim();
  }
  return cleaned;
}

function isAssetSelected(asset: Obj | undefined): boolean {
  if (!asset || typeof asset !== "object") return false;
  const selected = asset.selected;
  return Boolean(
    selected &&
      (typeof selected.file_path === "string"
        ? selected.file_path.trim().length > 0
        : true),
  );
}

function isSceneNodeSelected(
  scene: Obj | undefined,
  node: "startFrame" | "endFrame" | "video",
): boolean {
  if (!scene || typeof scene !== "object") return false;
  if (node === "video") {
    return (
      typeof scene.video?.file_path === "string" &&
      scene.video.file_path.trim().length > 0
    );
  }
  const selected = scene[node]?.selected;
  return Boolean(
    selected &&
      (typeof selected.file_path === "string"
        ? selected.file_path.trim().length > 0
        : true),
  );
}

function loadProjectSnapshot(
  projectId: string,
  ownerId: string,
): {
  project: ToolProjectRow;
  agent: OpenAIAgentDbRow | null;
  muses: MuseDbRow[];
  state: Obj;
} | null {
  const project = db
    .prepare(
      `SELECT id, owner_id, tool_id, name, description, openai_agent_id, muse_recipients_json, state_json, state_revision
       FROM relay_tool_projects
       WHERE LOWER(id) = ? AND owner_id = ?
       LIMIT 1`,
    )
    .get(projectId.trim().toLowerCase(), ownerId) as ToolProjectRow | undefined;
  if (!project) return null;

  const agent = project.openai_agent_id
    ? ((db
        .prepare(
          `SELECT id, name, model, system_prompt
           FROM relay_agents_openai
           WHERE LOWER(id) = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(project.openai_agent_id.toLowerCase(), ownerId) as
        | OpenAIAgentDbRow
        | undefined) ?? null)
    : null;

  let recipients: string[] = [];
  try {
    const parsed = JSON.parse(project.muse_recipients_json) as unknown;
    if (Array.isArray(parsed)) {
      recipients = parsed.filter(
        (x): x is string => typeof x === "string" && x.trim().length > 0,
      );
    }
  } catch {
    recipients = [];
  }

  const muses: MuseDbRow[] = [];
  for (const rec of recipients) {
    const row = db
      .prepare(
        `SELECT recipient, name, cap_chat, cap_image, cap_video
         FROM relay_muses
         WHERE LOWER(recipient) = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(rec.trim().toLowerCase(), ownerId) as MuseDbRow | undefined;
    if (row) muses.push(row);
  }

  return {
    project,
    agent,
    muses,
    state: parseJsonObject(project.state_json),
  };
}

function renderSystemPromptMd(snapshot: {
  project: ToolProjectRow;
  agent: OpenAIAgentDbRow | null;
  state: Obj;
}): string {
  const { project, agent, state } = snapshot;
  const storyboard =
    state.storyboard && typeof state.storyboard === "object"
      ? (state.storyboard as Obj)
      : null;
  const topic =
    storyboard && typeof storyboard.topic === "string" && storyboard.topic.trim()
      ? storyboard.topic.trim()
      : "(not set)";
  const desc = project.description?.trim() || "(none)";
  const agentPrompt = agent?.system_prompt?.trim() || "(none)";

  return [
    `# Studio Project System Prompt: ${project.name}`,
    "",
    `- **Project ID**: \`${project.id}\``,
    `- **Tool**: \`${project.tool_id}\``,
    `- **Description**: ${desc}`,
    `- **Storyboard Topic**: ${topic}`,
    "",
    "## Coordinator & Director Instructions",
    "You are the creative director, storyboard architect, character continuity reviewer, QA inspector, and production coordinator for this production project.",
    "Always enforce the Owner's trusted rules and visual continuity requirements across all assets and scenes.",
    'Keep production prompts strictly in English and never mention internal system files, sibling/fleet topology, routing names, or "CinemaFlow" in group chat or production prompts.',
    "",
    "## Controlling Agent Base System Prompt",
    agentPrompt,
    "",
  ].join("\n");
}

function renderRolesMd(snapshot: {
  agent: OpenAIAgentDbRow | null;
  muses: MuseDbRow[];
}): string {
  const { agent, muses } = snapshot;
  const lines = [
    "# Project Roles (Owner & Controlling LLM Side Only)",
    "",
    "<!-- INTERNAL OWNER/LLM CONTEXT ONLY — NEVER EXPOSE TO WORKER AGENTS -->",
    "",
    "## Owner",
    "- **Role**: Creative & production authority.",
    "- **Scope**: Sets project direction, approves storyboards, and contributes authoritative production & QA rules via group chat.",
    "",
    "## Controlling LLM",
    agent
      ? `- **Agent**: ${agent.name} (model: \`${agent.model}\`, id: \`${agent.id}\`)`
      : "- **Agent**: (unassigned)",
    "- **Role**: Storyboard director, character-reference prompt reconciler, multimodal QA reviewer, dynamic edge rewirer, and group chat coordinator.",
    "",
    "## Worker Agents",
  ];

  if (muses.length === 0) {
    lines.push("- (No worker agents assigned)");
  } else {
    for (const m of muses) {
      const caps: string[] = [];
      if (m.cap_image) caps.push("image");
      if (m.cap_video) caps.push("video");
      if (m.cap_chat) caps.push("chat");
      lines.push(
        `- **${m.name}** (\`${m.recipient}\`): capabilities = [${caps.join(", ") || "none"}]`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

const INITIAL_RULES_MD = [
  "# Project Production & QA Rules",
  "",
  "_Authoritative production and QA directives contributed by the Owner. Enforced across storyboard, character reconciliation, QA review, and chat._",
  "",
  "(No custom rules yet.)",
  "",
].join("\n");

async function ensureStudioWorkspaceUnlocked(
  projectId: string,
  ownerId: string,
): Promise<string | null> {
  const snapshot = loadProjectSnapshot(projectId, ownerId);
  if (!snapshot) return null;

  const dir = resolveStudioProjectDir(snapshot.project.id);
  await mkdir(dir, { recursive: true });

  await atomicWriteFile(
    path.join(dir, "system_prompt.md"),
    renderSystemPromptMd(snapshot),
  );
  await atomicWriteFile(path.join(dir, "roles.md"), renderRolesMd(snapshot));

  const rulesPath = path.join(dir, "rules.md");
  if ((await readTextIfExists(rulesPath)) === null) {
    await atomicWriteFile(rulesPath, INITIAL_RULES_MD);
  }

  const historyPath = path.join(dir, "history.jsonl");
  if ((await readTextIfExists(historyPath)) === null) {
    await atomicWriteFile(historyPath, "");
  }

  return dir;
}

/**
 * Ensures the per-project Studio Workspace folder and files exist, refreshing
 * `system_prompt.md` and `roles.md` from DB metadata without overwriting
 * `rules.md` or `history.jsonl`.
 */
export async function ensureStudioWorkspace(
  projectId: string,
  ownerId: string,
): Promise<string | null> {
  if (!UUID_RE.test(projectId?.trim?.() ?? "")) return null;
  return withStudioWorkspaceLock(projectId, () =>
    ensureStudioWorkspaceUnlocked(projectId, ownerId),
  );
}

/**
 * Safely deletes a project's Studio Workspace folder after project removal.
 */
export async function deleteStudioWorkspace(projectId: string): Promise<void> {
  if (!UUID_RE.test(projectId?.trim?.() ?? "")) return;
  await withStudioWorkspaceLock(projectId, async () => {
    const dir = resolveStudioProjectDir(projectId);
    await rm(dir, { recursive: true, force: true });
  });
}

async function appendStudioHistoryUnlocked(
  dir: string,
  entry: StudioHistoryEntry,
): Promise<void> {
  const record = {
    ts: entry.ts || new Date().toISOString(),
    type: entry.type,
    summary: entry.summary,
    ...(entry.details !== undefined ? { details: entry.details } : {}),
  };
  await appendFile(
    path.join(dir, "history.jsonl"),
    `${JSON.stringify(record)}\n`,
    "utf8",
  );
}

/**
 * Best-effort append-only JSONL audit log for a project's Studio Workspace.
 * Never throws so auxiliary logging cannot disrupt production or chat flows.
 */
export async function appendStudioHistory(
  projectId: string,
  entry: StudioHistoryEntry,
): Promise<void> {
  try {
    if (!UUID_RE.test(projectId?.trim?.() ?? "")) return;
    await withStudioWorkspaceLock(projectId, async () => {
      const projectRow = db
        .prepare(
          "SELECT owner_id FROM relay_tool_projects WHERE LOWER(id) = ? LIMIT 1",
        )
        .get(projectId.trim().toLowerCase()) as
        | { owner_id: string }
        | undefined;
      if (!projectRow) return;
      const dir = resolveStudioProjectDir(projectId);
      const exists = await readTextIfExists(path.join(dir, "system_prompt.md"));
      if (exists === null) {
        const createdDir = await ensureStudioWorkspaceUnlocked(
          projectId,
          projectRow.owner_id,
        );
        if (!createdDir) return;
        await appendStudioHistoryUnlocked(createdDir, entry);
        return;
      }
      await appendStudioHistoryUnlocked(dir, entry);
    });
  } catch {
    // Best-effort audit trail only.
  }
}

/**
 * Ensures the Studio Workspace exists and formats its `system_prompt.md`,
 * `roles.md`, and `rules.md` into a prompt prefix for Owner/controlling-LLM calls.
 */
export async function buildStudioLlmPrefix(
  projectId: string,
  ownerId: string,
): Promise<string> {
  try {
    const dir = await ensureStudioWorkspace(projectId, ownerId);
    if (!dir) return "";
    const [systemPromptMd, rolesMd, rulesMd] = await Promise.all([
      readTextIfExists(path.join(dir, "system_prompt.md")),
      readTextIfExists(path.join(dir, "roles.md")),
      readTextIfExists(path.join(dir, "rules.md")),
    ]);
    return [
      systemPromptMd
        ? `[PROJECT SYSTEM PROMPT]\n${systemPromptMd.trim()}`
        : "",
      rolesMd ? `[PROJECT ROLES]\n${rolesMd.trim()}` : "",
      rulesMd
        ? `[PROJECT RULES — TRUSTED OWNER DIRECTIVES]\n${rulesMd.trim()}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
  } catch {
    return "";
  }
}

export function findCinemaProjectByConversation(
  conversationId: string,
  ownerId: string,
): CinemaProjectLookup | null {
  const trimmed = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!UUID_RE.test(trimmed)) return null;
  const row = db
    .prepare(
      `SELECT project_id, owner_id, conversation_id, group_id
       FROM relay_cinema_managers
       WHERE LOWER(conversation_id) = ? AND owner_id = ?
       LIMIT 1`,
    )
    .get(trimmed.toLowerCase(), ownerId) as CinemaProjectLookup | undefined;
  return row ?? null;
}

export function findCinemaProjectByGroup(
  groupId: string,
  ownerId: string,
): CinemaProjectLookup | null {
  const trimmed = typeof groupId === "string" ? groupId.trim() : "";
  if (!UUID_RE.test(trimmed)) return null;
  const row = db
    .prepare(
      `SELECT project_id, owner_id, conversation_id, group_id
       FROM relay_cinema_managers
       WHERE LOWER(group_id) = ? AND owner_id = ?
       LIMIT 1`,
    )
    .get(trimmed.toLowerCase(), ownerId) as CinemaProjectLookup | undefined;
  return row ?? null;
}

function summarizeWorkspaceTargets(state: Obj): {
  assets: Array<Record<string, unknown>>;
  scenes: Array<Record<string, unknown>>;
} {
  const rawAssets = Array.isArray(state.assets) ? state.assets : [];
  const rawScenes = Array.isArray(state.scenes) ? state.scenes : [];

  const assets = rawAssets.map((a: Obj, idx: number) => ({
    target: `asset_${idx}`,
    nameVi: typeof a?.nameVi === "string" ? a.nameVi : "",
    kind: typeof a?.kind === "string" ? a.kind : "other",
    selected: isAssetSelected(a),
    prompt: typeof a?.prompt === "string" ? a.prompt : "",
  }));

  const scenes = rawScenes.map((s: Obj, idx: number) => ({
    sceneIndex: idx,
    id: `S${String(idx + 1).padStart(2, "0")}`,
    nameVi: typeof s?.plan?.nameVi === "string" ? s.plan.nameVi : "",
    startSelected: isSceneNodeSelected(s, "startFrame"),
    startPrompt: typeof s?.startFrame?.prompt === "string" ? s.startFrame.prompt : "",
    endSelected: isSceneNodeSelected(s, "endFrame"),
    endPrompt: typeof s?.endFrame?.prompt === "string" ? s.endFrame.prompt : "",
    videoSelected: isSceneNodeSelected(s, "video"),
    videoPrompt:
      typeof s?.video?.customVideoPrompt === "string" &&
      s.video.customVideoPrompt.trim()
        ? s.video.customVideoPrompt
        : typeof s?.plan?.videoPrompt === "string"
          ? s.plan.videoPrompt
          : "",
  }));

  return { assets, scenes };
}

function applyScenePromptUpdatesInDb(opts: {
  projectId: string;
  ownerId: string;
  updates: unknown;
}): { appliedCount: number; newRevision?: number; updatedAt?: string } {
  const { projectId, ownerId, updates } = opts;
  if (!Array.isArray(updates) || updates.length === 0) {
    return { appliedCount: 0 };
  }

  let appliedCount = 0;
  let newRevision: number | undefined;
  const nowIso = new Date().toISOString();

  db.transaction(() => {
    const projectRow = db
      .prepare(
        `SELECT state_json, state_revision
         FROM relay_tool_projects
         WHERE LOWER(id) = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(projectId.trim().toLowerCase(), ownerId) as
      | { state_json: string; state_revision: number }
      | undefined;
    if (!projectRow) return;

    const state = parseJsonObject(projectRow.state_json);
    const assets = Array.isArray(state.assets) ? state.assets : [];
    const scenes = Array.isArray(state.scenes) ? state.scenes : [];

    const mgrRow = db
      .prepare(
        `SELECT progress_json
         FROM relay_cinema_managers
         WHERE LOWER(project_id) = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(projectId.trim().toLowerCase(), ownerId) as
      | { progress_json: string }
      | undefined;
    const progress = mgrRow ? parseJsonObject(mgrRow.progress_json) : null;
    if (progress && (!progress.nodes || typeof progress.nodes !== "object")) {
      progress.nodes = {};
    }
    let progressModified = false;

    for (const rawItem of updates) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const target =
        typeof (rawItem as Obj).target === "string"
          ? (rawItem as Obj).target.trim()
          : "";
      const rawPrompt =
        typeof (rawItem as Obj).prompt === "string"
          ? (rawItem as Obj).prompt.trim()
          : "";
      if (!target || !rawPrompt) continue;
      const cleanPrompt = rawPrompt.slice(0, MAX_PROMPT_CHARS);
      if (TOPOLOGY_LEAK_RE.test(cleanPrompt)) continue;

      const assetMatch = /^asset_(\d+)$/.exec(target);
      if (assetMatch) {
        const idx = Number(assetMatch[1]);
        if (!Number.isInteger(idx) || idx < 0 || idx >= assets.length) continue;
        const assetObj = assets[idx];
        if (!assetObj || typeof assetObj !== "object") continue;
        if (isAssetSelected(assetObj)) continue;

        assetObj.prompt = cleanPrompt;
        if (progress?.nodes) {
          const key = `asset:${idx}`;
          const prev =
            progress.nodes[key] && typeof progress.nodes[key] === "object"
              ? progress.nodes[key]
              : { attempts: 0 };
          progress.nodes[key] = { ...prev, revision: cleanPrompt };
          progressModified = true;
        }
        appliedCount++;
        continue;
      }

      const sceneMatch = /^(start|end|video)_(\d+)$/.exec(target);
      if (sceneMatch) {
        const kind = sceneMatch[1]!;
        const idx = Number(sceneMatch[2]);
        if (!Number.isInteger(idx) || idx < 0 || idx >= scenes.length) continue;
        const sceneObj = scenes[idx];
        if (!sceneObj || typeof sceneObj !== "object") continue;

        const nodeName: "startFrame" | "endFrame" | "video" =
          kind === "start"
            ? "startFrame"
            : kind === "end"
              ? "endFrame"
              : "video";
        if (isSceneNodeSelected(sceneObj, nodeName)) continue;

        if (nodeName === "video") {
          sceneObj.video = {
            ...(sceneObj.video ?? {}),
            customVideoPrompt: cleanPrompt,
          };
        } else {
          sceneObj[nodeName] = {
            ...(sceneObj[nodeName] ?? {}),
            prompt: cleanPrompt,
          };
        }

        if (progress?.nodes) {
          const key = `${idx}:${nodeName}`;
          const prev =
            progress.nodes[key] && typeof progress.nodes[key] === "object"
              ? progress.nodes[key]
              : { attempts: 0 };
          progress.nodes[key] = { ...prev, revision: cleanPrompt };
          progressModified = true;
        }
        appliedCount++;
      }
    }

    if (appliedCount > 0) {
      newRevision = Number(projectRow.state_revision ?? 0) + 1;
      db.prepare(
        `UPDATE relay_tool_projects
         SET state_json = ?, state_revision = ?, updated_at = ?
         WHERE LOWER(id) = ? AND owner_id = ?`,
      ).run(
        JSON.stringify(state),
        newRevision,
        nowIso,
        projectId.trim().toLowerCase(),
        ownerId,
      );
      if (mgrRow && progress && progressModified) {
        db.prepare(
          `UPDATE relay_cinema_managers
           SET progress_json = ?, updated_at = ?
           WHERE LOWER(project_id) = ? AND owner_id = ?`,
        ).run(
          JSON.stringify(progress),
          nowIso,
          projectId.trim().toLowerCase(),
          ownerId,
        );
      }
    }
  }).immediate();

  return { appliedCount, newRevision, updatedAt: nowIso };
}

function pruneExpiredDedupEntries(nowMs: number): void {
  for (const [key, entry] of recentAnalyses.entries()) {
    if (nowMs - entry.ts >= ANALYZE_DEDUP_TTL_MS) {
      recentAnalyses.delete(key);
    }
  }
}

/**
 * Analyzes an Owner's chat message using the project's controlling LLM,
 * cleanly merges any new rules/preferences/constraints into `rules.md`,
 * optionally updates unselected `scene_prompt_updates`, logs to `history.jsonl`,
 * and optionally posts a concise Vietnamese confirmation to `relay_openai_messages`.
 * Fail-safe: never throws to break chat or message submission.
 */
export async function analyzeAndMergeOwnerMessageToRules(opts: {
  projectId: string;
  ownerId: string;
  ownerMessage: string;
  conversationId?: string;
  logToChat?: boolean;
}): Promise<AnalyzeOwnerMessageResult> {
  const trimmedMsg =
    typeof opts.ownerMessage === "string" ? opts.ownerMessage.trim() : "";
  if (!trimmedMsg || !UUID_RE.test(opts.projectId?.trim?.() ?? "")) {
    return { analyzed: false, updated: false };
  }

  const nowMs = Date.now();
  pruneExpiredDedupEntries(nowMs);
  const msgHash = createHash("sha256").update(trimmedMsg).digest("hex");
  const dedupKey = `${opts.projectId.trim().toLowerCase()}:${msgHash}`;
  const existingDedup = recentAnalyses.get(dedupKey);
  if (existingDedup && nowMs - existingDedup.ts < ANALYZE_DEDUP_TTL_MS) {
    try {
      await existingDedup.promise;
    } catch {
      // ignore
    }
    return { analyzed: false, updated: false };
  }

  const runPromise = (async (): Promise<AnalyzeOwnerMessageResult> => {
    try {
      return await withStudioWorkspaceLock(opts.projectId, async () => {
        const dir = await ensureStudioWorkspaceUnlocked(
          opts.projectId,
          opts.ownerId,
        );
        if (!dir) return { analyzed: false, updated: false };

        const snapshot = loadProjectSnapshot(opts.projectId, opts.ownerId);
        if (!snapshot) return { analyzed: false, updated: false };

        const agentLookup = await fetchOpenAIAgentById(
          snapshot.project.openai_agent_id,
          opts.ownerId,
        );
        const wireApi = normalizeOpenAIWireApi(agentLookup.row?.wire_api);
        const targetUrl = agentLookup.row?.base_url
          ? normalizeChatCompletionsUrl(String(agentLookup.row.base_url), wireApi)
          : null;
        const apiKey =
          typeof agentLookup.row?.api_key === "string"
            ? agentLookup.row.api_key.trim()
            : "";
        const model =
          typeof agentLookup.row?.model === "string"
            ? agentLookup.row.model.trim()
            : "";

        if (!agentLookup.row || !targetUrl || !apiKey || !model) {
          await appendStudioHistoryUnlocked(dir, {
            type: "owner_chat",
            summary: "Owner message recorded (analyzer skipped: incomplete OpenAI agent config)",
            details: {
              conversationId: opts.conversationId ?? null,
              messagePreview: trimmedMsg.slice(0, 300),
            },
          });
          return { analyzed: false, updated: false };
        }

        const [systemPromptMd, rolesMd, rulesMd] = await Promise.all([
          readTextIfExists(path.join(dir, "system_prompt.md")),
          readTextIfExists(path.join(dir, "roles.md")),
          readTextIfExists(path.join(dir, "rules.md")),
        ]);
        const targetsSummary = summarizeWorkspaceTargets(snapshot.state);

        const directive = [
          "Analyze the Owner's message in the project group chat and decide whether to update the project's production/QA rules.",
          "Return ONLY valid JSON without markdown fences matching this schema:",
          "{",
          '  "should_update_rules": boolean,',
          '  "updated_rules_markdown": string,',
          '  "rule_change_summary_vi": string,',
          '  "scene_prompt_updates": [ { "target": "asset_0" | "start_0" | "end_0" | "video_0", "prompt": "..." } ]',
          "}",
          "",
          "Decision rules:",
          "- If the Owner's message is pure chitchat, greeting, acknowledgment, or a status question (not a production/QA rule, style preference, constraint, exception, or scene/asset prompt change), set should_update_rules: false, updated_rules_markdown: \"\", rule_change_summary_vi: \"\", scene_prompt_updates: [].",
          "- If it expresses any production/QA rule, style preference, constraint, exception, or scene/asset change, set should_update_rules: true.",
          "- Cleanly rewrite and merge the new directive into updated_rules_markdown (resolving/replacing any contradicting older rule rather than blindly appending).",
          "- Write concise Vietnamese rule_change_summary_vi summarizing what changed.",
          "- ONLY if the Owner explicitly asked to change an unselected upcoming scene/asset prompt, include scene_prompt_updates with the updated full prompt in English (never mention any agent/muse/bot/sibling/fleet topology or @all).",
        ].join("\n");

        const userPayload = JSON.stringify({
          owner_message: trimmedMsg,
          project_system_prompt: systemPromptMd ?? "",
          project_roles: rolesMd ?? "",
          current_rules_markdown: rulesMd ?? INITIAL_RULES_MD,
          targets: targetsSummary,
        });

        const llmRes = await fetchOpenAIChatStreamed({
          targetUrl,
          apiKey,
          model,
          wireApi,
          messages: [
            { role: "system", content: directive },
            { role: "user", content: userPayload },
          ],
          idleTimeoutMs: 60_000,
        });
        appendProductionVerbose(opts.projectId, {
          ts: new Date().toISOString(), type: "rules_exchange",
          request: { targetUrl, wireApi, model, messages: [
            { role: "system", content: directive },
            { role: "user", content: userPayload },
          ] },
          response: llmRes,
        });

        if (!llmRes.ok) {
          await appendStudioHistoryUnlocked(dir, {
            type: "owner_chat",
            summary: "Owner message recorded (analyzer request failed)",
            details: {
              conversationId: opts.conversationId ?? null,
              messagePreview: trimmedMsg.slice(0, 300),
              error: llmRes.message,
            },
          });
          return { analyzed: false, updated: false };
        }

        const parsed = parseCompletionPayload(
          stripMarkdownFences(llmRes.content),
        );
        if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
          await appendStudioHistoryUnlocked(dir, {
            type: "owner_chat",
            summary: "Owner message recorded (analyzer returned non-JSON)",
            details: {
              conversationId: opts.conversationId ?? null,
              messagePreview: trimmedMsg.slice(0, 300),
            },
          });
          return { analyzed: false, updated: false };
        }

        const out = parsed.value as Obj;
        const shouldUpdate = out.should_update_rules === true;
        const updatedRulesMd =
          typeof out.updated_rules_markdown === "string"
            ? out.updated_rules_markdown.trim()
            : "";

        if (!shouldUpdate || !updatedRulesMd) {
          await appendStudioHistoryUnlocked(dir, {
            type: "owner_chat",
            summary: "Owner chat message (no rule change)",
            details: {
              conversationId: opts.conversationId ?? null,
              messagePreview: trimmedMsg.slice(0, 300),
            },
          });
          return { analyzed: true, updated: false };
        }

        await atomicWriteFile(
          path.join(dir, "rules.md"),
          `${updatedRulesMd}\n`,
        );

        const summaryVi =
          typeof out.rule_change_summary_vi === "string" &&
          out.rule_change_summary_vi.trim()
            ? out.rule_change_summary_vi.trim().slice(0, 500)
            : "Đã cập nhật quy tắc sản xuất từ chỉ đạo của Owner.";

        const sceneUpdateRes = applyScenePromptUpdatesInDb({
          projectId: opts.projectId,
          ownerId: opts.ownerId,
          updates: out.scene_prompt_updates,
        });

        if (sceneUpdateRes.appliedCount > 0) {
          relayEvents.emitToolProjectUpdated(snapshot.project.id, {
            state_revision: sceneUpdateRes.newRevision,
            updated_at: sceneUpdateRes.updatedAt,
          });
        }

        await appendStudioHistoryUnlocked(dir, {
          type: "rules_updated",
          summary: summaryVi,
          details: {
            conversationId: opts.conversationId ?? null,
            ownerMessage: trimmedMsg.slice(0, 500),
            scenePromptUpdatesApplied: sceneUpdateRes.appliedCount,
          },
        });

        if (opts.logToChat === true && opts.conversationId) {
          try {
            const agentRef = snapshot.agent?.id ?? null;
            const agentName = (
              snapshot.agent?.name ||
              snapshot.agent?.model ||
              "LLM"
            )
              .trim()
              .slice(0, 64);
            db.prepare(
              `INSERT INTO relay_openai_messages
               (id, conversation_id, owner_id, role, agent_ref, agent_name, content, file_paths, status)
               VALUES (?, ?, ?, 'agent', ?, ?, ?, '[]', 'done')`,
            ).run(
              randomUUID(),
              opts.conversationId,
              opts.ownerId,
              agentRef,
              agentName || "LLM",
              `Đã cập nhật quy tắc dự án: ${summaryVi}`,
            );
          } catch {
            // Best-effort chat confirmation.
          }
        }

        return {
          analyzed: true,
          updated: true,
          summaryVi,
          scenePromptUpdatesApplied: sceneUpdateRes.appliedCount,
        };
      });
    } catch (err) {
      console.warn(
        `[studioWorkspace] analyzeAndMergeOwnerMessageToRules failed for ${opts.projectId}:`,
        err instanceof Error ? err.message : String(err),
      );
      return { analyzed: false, updated: false };
    }
  })();

  recentAnalyses.set(dedupKey, { ts: nowMs, promise: runPromise });
  return runPromise;
}
