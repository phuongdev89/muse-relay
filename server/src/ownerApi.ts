import {
  createNativeM4aGroup, isNativeM4aGroup, loadNativeM4aGroupMembers, loadProjectM4aAccounts,
  NativeRoomError, selectNativeRoomAccounts, setNativeM4aGroupMembers,
} from "./muse4ai/nativeRooms.js";
import { relayEvents } from "./events.js";
import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireAdminAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { getImageEndpoints, parseImageConfig } from "./imageProviders.js";
import { latestRunnerProgress } from "./relay/progress.js";
import { appendProductionVerbose, linkProductionExchange } from "./productionVerbose.js";
import { isSubmitFrozen, legacyHelperEnabled } from "./env.js";
import { listMuse4aiAccounts, type Muse4aiAccount } from "./muse4ai/client.js";
import { getMuse4aiConnection } from "./muse4ai/settingsStore.js";
import { readMuse4aiProjectRoster, writeMuse4aiProjectRoster } from "./db/muse4aiProjectAgents.js";
import { approveCinemaResource, handleCinemaOwnerChat } from "./cinemaManager.js";
import {
  extractGatewayFileIds,
  linkGatewayFilesToConversation,
  resolveConversationIdByThread,
  unlinkGatewayDiskFiles,
} from "./files.js";
import {
  collectMuse4aiRoomFileRefs,
  deleteConversationAndGc,
  deleteRelayProjectAndGc,
  gcUnreferencedOwnerFiles,
  syncConversationFilesFromDb,
} from "./fileGc.js";
import { submitRelayMessageSync } from "./relay/queue.js";
import { getMuse4aiPrivateResults, tryEnqueueMuse4aiPrivateChat } from "./muse4ai/privateChat.js";
import { resetMuseGenerationCounters } from "./relay/generationCounters.js";
import { deskProductionLocksOwner, isDeskProductionGroup, recordTrustedDeskOwnerMessage } from "./deskProduction.js";
import { CINEMAFLOW_BAN_RE, createRelayGroup } from "./relay/groups.js";
import {
  analyzeAndMergeOwnerMessageToRules,
  findCinemaProjectByGroup,
} from "./studioWorkspace.js";
import {
  getAllRuntimeSettingsWithMeta,
  resetRuntimeSettings,
  updateRuntimeSettings,
} from "./runtimeSettings.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const VALID_CONVERSATION_MODES = new Set([
  "muse_single",
  "muse_group",
  "openai",
  "mixed",
]);
const VALID_AGENT_KINDS = new Set(["muse", "openai"]);

async function loadProjectAccountDirectory(ownerId: string): Promise<Muse4aiAccount[]> {
  const connection = getMuse4aiConnection(ownerId);
  if (!connection) throw new Error("muse4ai_unconfigured");
  return listMuse4aiAccounts(connection);
}

function paramStr(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : "";
}

function queryStr(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  return null;
}

function parseIntBounded(
  raw: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

const DEFAULT_THREAD_PAGE_LIMIT = 40;
const MAX_THREAD_PAGE_LIMIT = 200;

interface ThreadCursor {
  before: string;
  beforeId: string | null;
}

function parseThreadCursor(req: Request): { limit: number; cursor: ThreadCursor | null } {
  const limit = parseIntBounded(
    queryStr(req.query.limit),
    1,
    MAX_THREAD_PAGE_LIMIT,
    DEFAULT_THREAD_PAGE_LIMIT,
  );
  const beforeRaw = queryStr(req.query.before)?.trim() ?? "";
  const beforeIdRaw = queryStr(req.query.before_id)?.trim() ?? "";
  if (!beforeRaw) return { limit, cursor: null };
  return {
    limit,
    cursor: {
      before: beforeRaw,
      beforeId: beforeIdRaw || null,
    },
  };
}

function buildKeysetBeforeFilter(
  cursor: ThreadCursor | null,
  idColumn: "id" | "message_id" = "id",
): { sql: string; params: unknown[] } {
  if (!cursor) return { sql: "", params: [] };
  if (cursor.beforeId) {
    return {
      sql: ` AND (created_at < ? OR (created_at = ? AND ${idColumn} < ?))`,
      params: [cursor.before, cursor.before, cursor.beforeId],
    };
  }
  return { sql: " AND created_at < ?", params: [cursor.before] };
}

function isValidRecipient(raw: string): boolean {
  return raw === "nyx" || UUID_RE.test(raw);
}

function parseJsonValue(raw: string | null | undefined, fallback: unknown): unknown {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  const parsed = parseJsonValue(raw, null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  const parsed = parseJsonValue(raw, null);
  return Array.isArray(parsed) ? parsed : [];
}

function isSqliteUniqueError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return (
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    code === "SQLITE_CONSTRAINT_PRIMARYKEY"
  );
}

// ---- Row mappers ------------------------------------------------------------

interface MuseDbRow {
  recipient: string;
  name: string;
  email_owner: string | null;
  cap_chat: number;
  cap_image: number;
  cap_video: number;
  setup_done: number;
  first_connected_at: string | null;
  last_claim_at: string | null;
  last_result_at: string | null;
  token_rotated_at: string | null;
  relay_version: string | null;
  patch_seq: number | null;
  relay_features: string | null;
  relay_code_sha256: string | null;
  version_checked_at: string | null;
  gen_image_count: number;
  gen_video_count: number;
  gen_counter_reset_at: string | null;
  last_muse_id: string | null;
  created_at: string;
}

function mapMuseRow(row: MuseDbRow) {
  return {
    recipient: row.recipient,
    name: row.name,
    email_owner: row.email_owner,
    cap_chat: Boolean(row.cap_chat),
    cap_image: Boolean(row.cap_image),
    cap_video: Boolean(row.cap_video),
    setup_done: Boolean(row.setup_done),
    first_connected_at: row.first_connected_at,
    last_claim_at: row.last_claim_at,
    last_result_at: row.last_result_at,
    token_rotated_at: row.token_rotated_at,
    relay_version: row.relay_version,
    patch_seq: row.patch_seq,
    relay_features: row.relay_features
      ? parseJsonValue(row.relay_features, null)
      : null,
    relay_code_sha256: row.relay_code_sha256,
    version_checked_at: row.version_checked_at,
    gen_image_count: Number(row.gen_image_count ?? 0),
    gen_video_count: Number(row.gen_video_count ?? 0),
    gen_counter_reset_at: row.gen_counter_reset_at ?? null,
    last_muse_id: row.last_muse_id ?? null,
    created_at: row.created_at,
  };
}

interface RelayMessageDbRow {
  id: string;
  recipient: string;
  action: string;
  params: string;
  status: string;
  attempts: number;
  created_at: string;
  expires_at: string | null;
  claim_expires_at: string | null;
  claim_muse_id?: string | null;
  transport?: "muse4ai" | null;
  transport_note?: string | null;
}

interface RelayResultDbRow {
  message_id: string;
  status: string;
  output: string;
  error: string | null;
  worker_chat_id: string | null;
  runner_id: string | null;
  muse_id: string | null;
  created_at: string;
}

function mapRelayMessage(row: RelayMessageDbRow) {
  return {
    id: row.id,
    recipient: row.recipient,
    action: row.action,
    params: parseJsonObject(row.params),
    status: row.status,
    attempts: row.attempts,
    created_at: row.created_at,
    expires_at: row.expires_at,
    claim_expires_at: row.claim_expires_at,
    claim_muse_id: row.claim_muse_id ?? null,
    ...(row.transport ? { transport: row.transport, transport_note: row.transport_note } : {}),
  };
}

function mapRelayResult(row: RelayResultDbRow) {
  return {
    message_id: row.message_id,
    status: row.status,
    output: parseJsonObject(row.output),
    error: row.error,
    worker_chat_id: row.worker_chat_id ?? null,
    runner_id: row.runner_id ?? null,
    muse_id: row.muse_id ?? null,
    created_at: row.created_at,
  };
}

function fetchResultsByMessageIds(
  messageIds: string[],
): Map<string, ReturnType<typeof mapRelayResult>> {
  const byMessage = new Map<string, ReturnType<typeof mapRelayResult>>();
  if (messageIds.length === 0) return byMessage;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT message_id, status, output, error, worker_chat_id, runner_id, muse_id, created_at
       FROM relay_results
       WHERE message_id IN (${placeholders})`,
    )
    .all(...messageIds) as RelayResultDbRow[];
  for (const r of rows) {
    byMessage.set(r.message_id, mapRelayResult(r));
  }
  return byMessage;
}

interface RelayProgressDbRow {
  id: string;
  message_id: string;
  claim_id: string;
  seq: number;
  output: string;
  need_extend_lease: number;
  muse_id: string | null;
  worker_chat_id: string | null;
  runner_id: string | null;
  claim_expires_at: string | null;
  created_at: string;
}

function mapRelayProgress(row: RelayProgressDbRow) {
  return {
    id: row.id,
    message_id: row.message_id,
    claim_id: row.claim_id,
    seq: row.seq,
    output: parseJsonObject(row.output),
    need_extend_lease: Boolean(row.need_extend_lease),
    muse_id: row.muse_id ?? null,
    worker_chat_id: row.worker_chat_id ?? null,
    runner_id: row.runner_id ?? null,
    claim_expires_at: row.claim_expires_at ?? null,
    created_at: row.created_at,
  };
}

function fetchProgressByMessageIds(
  messageIds: string[],
): Map<string, ReturnType<typeof mapRelayProgress>[]> {
  const byMessage = new Map<string, ReturnType<typeof mapRelayProgress>[]>();
  if (messageIds.length === 0) return byMessage;
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT id, message_id, claim_id, seq, output, need_extend_lease,
              muse_id, worker_chat_id, runner_id, claim_expires_at, created_at
       FROM relay_message_progress
       WHERE message_id IN (${placeholders})
       ORDER BY seq ASC, created_at ASC`,
    )
    .all(...messageIds) as RelayProgressDbRow[];
  for (const r of rows) {
    const list = byMessage.get(r.message_id) ?? [];
    list.push(mapRelayProgress(r));
    byMessage.set(r.message_id, list);
  }
  return byMessage;
}

interface MuseNotificationDbRow {
  id: string;
  recipient: string;
  thread_id: string | null;
  kind: string;
  text: string;
  dedup_key: string;
  muse_id: string | null;
  worker_chat_id: string | null;
  runner_id: string | null;
  created_at: string;
  created_at_ms: number;
}

function mapMuseNotification(row: MuseNotificationDbRow) {
  return {
    id: row.id,
    recipient: row.recipient,
    thread_id: row.thread_id ?? null,
    kind: row.kind,
    text: row.text,
    dedup_key: row.dedup_key,
    muse_id: row.muse_id ?? null,
    worker_chat_id: row.worker_chat_id ?? null,
    runner_id: row.runner_id ?? null,
    created_at: row.created_at,
    created_at_ms: row.created_at_ms,
  };
}

const PROGRESS_QUERY_STATES = new Set([
  "processing",
  "stuck",
  "done",
  "failed",
  "not_found",
]);

function parseStrictProgressCommandPayload(rawText: string): {
  message_id: string;
  state: "processing" | "stuck" | "done" | "failed" | "not_found";
  progress_seq: number | null;
  last_progress_text: string | null;
  last_progress_at: string | null;
  claim_expires_at: string | null;
} | null {
  if (!rawText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const state = typeof obj.state === "string" ? obj.state.trim() : "";
  if (!PROGRESS_QUERY_STATES.has(state)) {
    return null;
  }
  const msgId = typeof obj.message_id === "string" ? obj.message_id.trim() : "";
  if (!msgId) return null;
  const seqRaw = obj.progress_seq;
  const progressSeq =
    typeof seqRaw === "number" && Number.isInteger(seqRaw) && seqRaw >= 0
      ? seqRaw
      : null;
  return {
    message_id: msgId,
    state: state as "processing" | "stuck" | "done" | "failed" | "not_found",
    progress_seq: progressSeq,
    last_progress_text:
      typeof obj.last_progress_text === "string" ? obj.last_progress_text : null,
    last_progress_at:
      typeof obj.last_progress_at === "string" ? obj.last_progress_at : null,
    claim_expires_at:
      typeof obj.claim_expires_at === "string" ? obj.claim_expires_at : null,
  };
}

function sanitizeWatcherSection(
  raw: unknown,
): Record<string, number> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.total !== "number" ||
    !Number.isInteger(obj.total) ||
    obj.total < 0
  ) {
    return null;
  }
  const out: Record<string, number> = { total: obj.total };
  for (const [k, v] of Object.entries(obj)) {
    if (k === "total" || k === "by_state") continue;
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(k)) continue;
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

function parseStrictWatcherReport(rawText: string): {
  messages: Record<string, number>;
  runners: Record<string, number>;
  workers: Record<string, number>;
} | null {
  if (!rawText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const messages = sanitizeWatcherSection(obj.messages);
  const runners = sanitizeWatcherSection(obj.runners);
  const workers = sanitizeWatcherSection(obj.workers);
  if (!messages || !runners || !workers) return null;
  return { messages, runners, workers };
}

interface OpenAIMessageDbRow {
  id: string;
  conversation_id: string;
  role: string;
  agent_ref: string | null;
  agent_name: string;
  content: string;
  file_paths: string;
  reply_to: string | null;
  status: string;
  error: string | null;
  turn: number | null;
  claimed_at: string | null;
  execution_kind: string;
  image_job_id: string | null;
  created_at: string;
}

function mapOpenAIMessageRow(row: OpenAIMessageDbRow) {
  return {
    id: row.id,
    conversation_id: row.conversation_id,
    role: row.role,
    agent_ref: row.agent_ref,
    agent_name: row.agent_name,
    content: row.content,
    file_paths: parseJsonArray(row.file_paths).filter(
      (p): p is string => typeof p === "string" && p.length > 0,
    ),
    reply_to: row.reply_to ? parseJsonValue(row.reply_to, null) : null,
    status: row.status,
    error: row.error,
    turn: row.turn,
    claimed_at: row.claimed_at,
    execution_kind: row.execution_kind ?? "chat",
    image_job_id: row.image_job_id ?? null,
    created_at: row.created_at,
  };
}

interface ConversationDbRow {
  id: string;
  project_id: string;
  title: string;
  mode: string;
  group_id: string | null;
  participants: string;
  system_prompt: string | null;
  created_at: string;
  is_production?: number;
  desk_production_group?: number;
  production_project_id?: string | null;
  production_tool_id?: string | null;
  production_manager_enabled?: number | null;
  production_manager_status?: string | null;
  image_membership_revision: number;
  m4a_group?: number;
}

const CONVERSATION_SELECT_COLUMNS = `
  id, project_id, title, mode, group_id, participants, system_prompt, image_membership_revision, created_at,
  EXISTS(SELECT 1 FROM relay_m4a_rooms r WHERE r.group_id = relay_conversations.group_id) AS m4a_group,
  (
    SELECT tp.id
    FROM relay_cinema_managers m
    JOIN relay_tool_projects tp
      ON tp.id = m.project_id AND tp.owner_id = relay_conversations.owner_id
    WHERE m.owner_id = relay_conversations.owner_id
      AND (m.conversation_id = relay_conversations.id OR m.group_id = relay_conversations.group_id)
    LIMIT 1
  ) AS production_project_id,
  (
    SELECT tp.tool_id
    FROM relay_cinema_managers m
    JOIN relay_tool_projects tp
      ON tp.id = m.project_id AND tp.owner_id = relay_conversations.owner_id
    WHERE m.owner_id = relay_conversations.owner_id
      AND (m.conversation_id = relay_conversations.id OR m.group_id = relay_conversations.group_id)
    LIMIT 1
  ) AS production_tool_id,
  (
    SELECT m.enabled
    FROM relay_cinema_managers m
    WHERE m.owner_id = relay_conversations.owner_id
      AND (m.conversation_id = relay_conversations.id OR m.group_id = relay_conversations.group_id)
    LIMIT 1
  ) AS production_manager_enabled,
  (
    SELECT m.status
    FROM relay_cinema_managers m
    WHERE m.owner_id = relay_conversations.owner_id
      AND (m.conversation_id = relay_conversations.id OR m.group_id = relay_conversations.group_id)
    LIMIT 1
  ) AS production_manager_status,
  EXISTS(
    SELECT 1 FROM relay_cinema_managers m
    WHERE m.owner_id = relay_conversations.owner_id
      AND (m.conversation_id = relay_conversations.id OR m.group_id = relay_conversations.group_id)
  ) AS is_production,
  EXISTS(
    SELECT 1 FROM relay_desk_production_sessions s
    JOIN relay_tool_projects t ON t.id = s.project_id
    WHERE s.group_id = relay_conversations.group_id AND t.owner_id = relay_conversations.owner_id
      AND t.orchestrator = 'desk'
  ) AS desk_production_group
`;

function mapConversationRow(row: ConversationDbRow) {
  const productionProjectId =
    typeof row.production_project_id === "string" && row.production_project_id.length > 0
      ? row.production_project_id
      : null;
  const productionToolId =
    typeof row.production_tool_id === "string" && row.production_tool_id.length > 0
      ? row.production_tool_id
      : null;
  const rawManagerStatus = row.production_manager_status;
  const productionManagerStatus: "idle" | "running" | "paused" | null =
    rawManagerStatus === "idle" || rawManagerStatus === "running" || rawManagerStatus === "paused"
      ? rawManagerStatus
      : null;
  return {
    id: row.id,
    project_id: row.project_id,
    title: row.title,
    mode: row.mode,
    group_id: row.group_id,
    m4a_group: Boolean(row.m4a_group),
    participants: parseJsonArray(row.participants),
    system_prompt:
      typeof row.system_prompt === "string" && row.system_prompt.length > 0
        ? row.system_prompt
        : null,
    created_at: row.created_at,
    is_production: Boolean(productionProjectId || row.is_production),
    desk_production_group: Boolean(row.desk_production_group),
    production_project_id: productionProjectId,
    production_tool_id: productionToolId,
    production_manager_enabled: Boolean(row.production_manager_enabled),
    production_manager_status: productionManagerStatus,
    image_membership_revision: row.image_membership_revision ?? 0,
  };
}

// ---- Mount Owner API --------------------------------------------------------

/**
 * Mounts all owner-authenticated dashboard CRUD and query endpoints (`/api/*`)
 * backed directly by local SQLite.
 */
export function mountOwnerApi(app: Express): void {
  const jsonParser = express.json({ limit: "2mb" });

  // ---- Muses ----------------------------------------------------------------

  app.get("/api/muses", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    const rows = db
      .prepare(
        `SELECT id, recipient, name, email_owner,
                cap_chat, cap_image, cap_video, setup_done,
                first_connected_at, last_claim_at, last_result_at,
                token_rotated_at, relay_version, patch_seq,
                relay_features, relay_code_sha256, version_checked_at,
                gen_image_count, gen_video_count, gen_counter_reset_at,
                last_muse_id, created_at
         FROM relay_muses
         WHERE owner_id = ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(auth.userId) as Array<MuseDbRow & { id: string }>;
    const reportedStatus = db.prepare("SELECT status, at FROM relay_reported_status WHERE muse_id = ?");
    res.json({ data: rows.map(row => ({
      ...mapMuseRow(row),
      reported_status: reportedStatus.get(row.id) ?? null,
      runner_progress: latestRunnerProgress(auth.userId, row.recipient),
    })) });
  });

  app.post(
    "/api/muses",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;

      const recipient =
        typeof body.recipient === "string"
          ? body.recipient.trim().toLowerCase()
          : "";
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        res.status(400).json({ error: "invalid_name" });
        return;
      }

      const tokenHash =
        typeof body.token_hash === "string"
          ? body.token_hash.trim().toLowerCase()
          : "";
      if (!SHA256_HEX_RE.test(tokenHash)) {
        res.status(400).json({ error: "invalid_token_hash" });
        return;
      }

      let emailOwner: string | null = null;
      if (body.email_owner !== undefined && body.email_owner !== null) {
        if (typeof body.email_owner !== "string") {
          res.status(400).json({ error: "invalid_email_owner" });
          return;
        }
        const trimmed = body.email_owner.trim();
        if (trimmed.length > 256) {
          res.status(400).json({ error: "invalid_email_owner" });
          return;
        }
        emailOwner = trimmed || null;
      }

      const capChat = body.cap_chat === undefined ? true : Boolean(body.cap_chat);
      const capImage = body.cap_image === undefined ? true : Boolean(body.cap_image);
      const capVideo = body.cap_video === undefined ? true : Boolean(body.cap_video);

      const id = randomUUID();
      const createdAt = new Date().toISOString();

      try {
        db.prepare(
          `INSERT INTO relay_muses
             (id, owner_id, recipient, name, token_hash, email_owner,
              cap_chat, cap_image, cap_video, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          auth.userId,
          recipient,
          name,
          tokenHash,
          emailOwner,
          capChat ? 1 : 0,
          capImage ? 1 : 0,
          capVideo ? 1 : 0,
          createdAt,
        );
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          res.status(409).json({ error: "muse_or_token_conflict" });
          return;
        }
        res.status(500).json({ error: "muse_create_failed" });
        return;
      }

      const created = db
        .prepare(
          `SELECT recipient, name, email_owner,
                  cap_chat, cap_image, cap_video, setup_done,
                  first_connected_at, last_claim_at, last_result_at,
                  token_rotated_at, relay_version, patch_seq,
                  relay_features, relay_code_sha256, version_checked_at,
                  gen_image_count, gen_video_count, gen_counter_reset_at,
                  last_muse_id, created_at
           FROM relay_muses
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id) as MuseDbRow;

      res.status(201).json({ data: mapMuseRow(created) });
    },
  );

  app.patch(
    "/api/muses/:recipient",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const recipient = paramStr(req.params.recipient).trim().toLowerCase();
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const sets: string[] = [];
      const values: unknown[] = [];
      let updatedName: string | null = null;

      if (body.name !== undefined) {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (name.length < 1 || name.length > 64) {
          res.status(400).json({ error: "invalid_name" });
          return;
        }
        sets.push("name = ?");
        values.push(name);
        updatedName = name;
      }
      if (body.email_owner !== undefined) {
        if (body.email_owner !== null && typeof body.email_owner !== "string") {
          res.status(400).json({ error: "invalid_email_owner" });
          return;
        }
        const trimmed =
          typeof body.email_owner === "string" ? body.email_owner.trim() : "";
        if (trimmed.length > 256) {
          res.status(400).json({ error: "invalid_email_owner" });
          return;
        }
        sets.push("email_owner = ?");
        values.push(trimmed || null);
      }
      if (body.cap_chat !== undefined) {
        if (typeof body.cap_chat !== "boolean") {
          res.status(400).json({ error: "invalid_cap_chat" });
          return;
        }
        sets.push("cap_chat = ?");
        values.push(body.cap_chat ? 1 : 0);
      }
      if (body.cap_image !== undefined) {
        if (typeof body.cap_image !== "boolean") {
          res.status(400).json({ error: "invalid_cap_image" });
          return;
        }
        sets.push("cap_image = ?");
        values.push(body.cap_image ? 1 : 0);
      }
      if (body.cap_video !== undefined) {
        if (typeof body.cap_video !== "boolean") {
          res.status(400).json({ error: "invalid_cap_video" });
          return;
        }
        sets.push("cap_video = ?");
        values.push(body.cap_video ? 1 : 0);
      }

      if (sets.length === 0) {
        res.json({ ok: true });
        return;
      }

      const updated = db.transaction(() => {
        const upd = db
          .prepare(
            `UPDATE relay_muses SET ${sets.join(", ")} WHERE LOWER(recipient) = ? AND owner_id = ?`,
          )
          .run(...values, recipient, auth.userId);
        if (upd.changes === 0) return false;

        if (updatedName !== null) {
          db.prepare(
            `UPDATE relay_project_agents
             SET agent_name = ?
             WHERE owner_id = ? AND agent_kind = 'muse' AND LOWER(agent_ref) = ?`,
          ).run(updatedName, auth.userId, recipient);
        }
        return true;
      })();

      if (!updated) {
        res.status(404).json({ error: "muse_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.post(
    "/api/muses/:recipient/rotate-token",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const recipient = paramStr(req.params.recipient).trim().toLowerCase();
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const body = (req.body ?? {}) as { token_hash?: unknown };
      const tokenHash =
        typeof body.token_hash === "string"
          ? body.token_hash.trim().toLowerCase()
          : "";
      if (!SHA256_HEX_RE.test(tokenHash)) {
        res.status(400).json({ error: "invalid_token_hash" });
        return;
      }

      try {
        const upd = db
          .prepare(
            `UPDATE relay_muses
             SET token_hash = ?, token_rotated_at = ?
             WHERE LOWER(recipient) = ? AND owner_id = ?`,
          )
          .run(tokenHash, new Date().toISOString(), recipient, auth.userId);
        if (upd.changes === 0) {
          res.status(404).json({ error: "muse_not_found" });
          return;
        }
        res.json({ ok: true });
      } catch (err) {
        if (isSqliteUniqueError(err)) {
          res.status(409).json({ error: "token_hash_conflict" });
          return;
        }
        res.status(500).json({ error: "rotate_token_failed" });
      }
    },
  );

  app.post(
    "/api/muses/:recipient/reset-counters",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const recipient = paramStr(req.params.recipient).trim().toLowerCase();
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const resetResult = resetMuseGenerationCounters(db, {
        ownerId: auth.userId,
        recipient,
      });
      if (!resetResult) {
        res.status(404).json({ error: "muse_not_found" });
        return;
      }

      const updated = db
        .prepare(
          `SELECT recipient, name, email_owner,
                  cap_chat, cap_image, cap_video, setup_done,
                  first_connected_at, last_claim_at, last_result_at,
                  token_rotated_at, relay_version, patch_seq,
                  relay_features, relay_code_sha256, version_checked_at,
                  gen_image_count, gen_video_count, gen_counter_reset_at,
                  last_muse_id, created_at
           FROM relay_muses
           WHERE LOWER(recipient) = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(recipient, auth.userId) as MuseDbRow | undefined;

      res.json({
        ok: true,
        data: updated ? mapMuseRow(updated) : resetResult,
      });
    },
  );

  app.delete(
    "/api/muses/:recipient/thread",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const recipient = paramStr(req.params.recipient).trim().toLowerCase();
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const threadId = queryStr(req.query.thread_id)?.trim();
      if (threadId && !THREAD_ID_RE.test(threadId)) {
        res.status(400).json({ error: "invalid_thread_id" });
        return;
      }

      const diskPaths = db
        .transaction(() => {
          const msgRows = (
            threadId
              ? db
                  .prepare(
                    `SELECT m.id, m.params, r.output AS result_output
                     FROM relay_messages m
                     LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
                     WHERE m.owner_id = ? AND LOWER(m.recipient) = ? AND json_extract(m.params, '$.thread_id') = ?`,
                  )
                  .all(auth.userId, recipient, threadId)
              : db
                  .prepare(
                    `SELECT m.id, m.params, r.output AS result_output
                     FROM relay_messages m
                     LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
                     WHERE m.owner_id = ?
                       AND LOWER(m.recipient) = ?
                       AND (
                         json_extract(m.params, '$.thread_id') IS NULL
                         OR (
                           json_extract(m.params, '$.thread_id') NOT IN (SELECT id FROM relay_conversations WHERE owner_id = ?)
                           AND json_extract(m.params, '$.thread_id') NOT IN (SELECT id FROM relay_groups WHERE owner_id = ?)
                         )
                       )`,
                  )
                  .all(auth.userId, recipient, auth.userId, auth.userId)
          ) as Array<{ id: string; params: string; result_output: string | null }>;

          const detachedFileIds = new Set<string>();
          const msgIds: string[] = [];
          for (const row of msgRows) {
            msgIds.push(row.id);
            extractGatewayFileIds(row.params, detachedFileIds);
            extractGatewayFileIds(row.result_output, detachedFileIds);
          }
          const privateTurns = db.prepare(`
            SELECT params, output FROM relay_muse4ai_private_turns
            WHERE owner_id = ? AND recipient = ? AND thread_id IS ?
          `).all(auth.userId, recipient, threadId ?? null) as Array<{ params: string; output: string | null }>;
          for (const row of privateTurns) {
            extractGatewayFileIds(row.params, detachedFileIds);
            extractGatewayFileIds(row.output, detachedFileIds);
          }
          db.prepare(`
            DELETE FROM relay_muse4ai_private_turns WHERE owner_id = ? AND recipient = ? AND thread_id IS ?
          `).run(auth.userId, recipient, threadId ?? null);

          for (let i = 0; i < msgIds.length; i += 400) {
            const chunk = msgIds.slice(i, i + 400);
            const placeholders = chunk.map(() => "?").join(",");
            const claimRows = db
              .prepare(
                `SELECT file_id FROM relay_file_claims WHERE owner_id = ? AND message_id IN (${placeholders})`,
              )
              .all(auth.userId, ...chunk) as Array<{ file_id: string }>;
            for (const cr of claimRows) {
              detachedFileIds.add(cr.file_id.toLowerCase());
            }
            const directFiles = db
              .prepare(
                `SELECT id FROM relay_files WHERE owner_id = ? AND message_id IN (${placeholders})`,
              )
              .all(auth.userId, ...chunk) as Array<{ id: string }>;
            for (const df of directFiles) {
              detachedFileIds.add(df.id.toLowerCase());
            }
          }

          const candidates = new Set<string>(detachedFileIds);
          const threadFiles = (
            threadId
              ? db
                  .prepare(
                    `SELECT id FROM relay_files
                     WHERE owner_id = ? AND thread_id = ? AND (recipient IS NULL OR LOWER(recipient) = ?)`,
                  )
                  .all(auth.userId, threadId, recipient)
              : db
                  .prepare(
                    `SELECT id FROM relay_files
                     WHERE owner_id = ? AND LOWER(recipient) = ?
                       AND (
                         thread_id IS NULL
                         OR (
                           thread_id NOT IN (SELECT id FROM relay_conversations WHERE owner_id = ?)
                           AND thread_id NOT IN (SELECT id FROM relay_groups WHERE owner_id = ?)
                         )
                       )`,
                  )
                  .all(auth.userId, recipient, auth.userId, auth.userId)
          ) as Array<{ id: string }>;
          for (const tf of threadFiles) {
            candidates.add(tf.id.toLowerCase());
          }

          if (threadId) {
            db.prepare(
              `DELETE FROM relay_messages
               WHERE owner_id = ? AND LOWER(recipient) = ? AND json_extract(params, '$.thread_id') = ?`,
            ).run(auth.userId, recipient, threadId);

            const convId = resolveConversationIdByThread(auth.userId, threadId);
            if (convId) {
              syncConversationFilesFromDb(auth.userId, convId);
            }
          } else {
            db.prepare(
              `DELETE FROM relay_messages
               WHERE owner_id = ?
                 AND LOWER(recipient) = ?
                 AND (
                   json_extract(params, '$.thread_id') IS NULL
                   OR (
                     json_extract(params, '$.thread_id') NOT IN (SELECT id FROM relay_conversations WHERE owner_id = ?)
                     AND json_extract(params, '$.thread_id') NOT IN (SELECT id FROM relay_groups WHERE owner_id = ?)
                   )
                 )`,
            ).run(auth.userId, recipient, auth.userId, auth.userId);
          }

          return gcUnreferencedOwnerFiles(auth.userId, candidates, {
            protectRecentOwnerDrafts: true,
            detachedFileIds,
          });
        })
        .immediate();

      unlinkGatewayDiskFiles(diskPaths);
      res.json({ ok: true });
    },
  );

  app.get(
    "/api/muses/:recipient/thread",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const recipient = paramStr(req.params.recipient).trim().toLowerCase();
      if (!isValidRecipient(recipient)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const threadId = queryStr(req.query.thread_id)?.trim();
      if (threadId && !THREAD_ID_RE.test(threadId)) {
        res.status(400).json({ error: "invalid_thread_id" });
        return;
      }

      const { limit, cursor } = parseThreadCursor(req);
      const beforeFilter = buildKeysetBeforeFilter(cursor, "id");

      const rawRows = db.prepare(`
        SELECT * FROM relay_private_timeline_messages
        WHERE owner_id = ? AND LOWER(recipient) = ? AND action != 'command' AND thread_id IS ?${beforeFilter.sql}
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(auth.userId, recipient, threadId || null, ...beforeFilter.params, limit + 1) as RelayMessageDbRow[];

      const hasMore = rawRows.length > limit;
      const rowsDesc = hasMore ? rawRows.slice(0, limit) : rawRows;
      const rowsAsc = [...rowsDesc].reverse();
      const messageIds = rowsAsc.map((r) => r.id);
      const byMessage = fetchResultsByMessageIds(messageIds);
      for (const result of getMuse4aiPrivateResults(auth.userId, messageIds)) {
        byMessage.set(result.message_id, mapRelayResult(result));
      }
      const progressByMessage = fetchProgressByMessageIds(messageIds);
      const items = rowsAsc.map((m) => ({
        message: mapRelayMessage(m),
        result: byMessage.get(m.id) ?? null,
        progress: progressByMessage.get(m.id) ?? [],
      }));
      const rawNotifications = threadId
        ? (db
            .prepare(
              `SELECT id, recipient, thread_id, kind, text, dedup_key, muse_id, worker_chat_id, runner_id, created_at, created_at_ms
               FROM relay_muse_notifications
               WHERE owner_id = ? AND LOWER(recipient) = ? AND thread_id = ?
               ORDER BY created_at ASC, id ASC
               LIMIT 200`,
            )
            .all(auth.userId, recipient, threadId) as MuseNotificationDbRow[])
        : (db
            .prepare(
              `SELECT id, recipient, thread_id, kind, text, dedup_key, muse_id, worker_chat_id, runner_id, created_at, created_at_ms
               FROM relay_muse_notifications
               WHERE owner_id = ? AND LOWER(recipient) = ? AND thread_id IS NULL
               ORDER BY created_at ASC, id ASC
               LIMIT 200`,
            )
            .all(auth.userId, recipient) as MuseNotificationDbRow[]);
      const notifications = rawNotifications.map(mapMuseNotification);
      const nextCursor =
        hasMore && rowsAsc.length > 0
          ? { before: rowsAsc[0]!.created_at, before_id: rowsAsc[0]!.id }
          : null;
      res.json({ items, notifications, has_more: hasMore, next_cursor: nextCursor });
    },
  );

  // ---- Message submission ---------------------------------------------------

  app.post(
    "/api/messages/submit",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      if (isSubmitFrozen()) {
        res.status(503).json({ error: "submit_frozen" });
        return;
      }
      const auth = getOwnerAuth(req);
      const privateChat = tryEnqueueMuse4aiPrivateChat(auth.userId, req.body);
      if (privateChat) {
        res.status(privateChat.status).json(privateChat.body);
        return;
      }
      const verboseGroup = typeof req.body?.group_id === "string"
        ? findCinemaProjectByGroup(req.body.group_id, auth.userId) : null;
      if (req.body?.owner_approve === true) {
        const messageId = req.body.params?.reply_to?.message_id;
        if (!verboseGroup || req.body.speaker || typeof messageId !== "string") {
          res.status(400).json({ error: "invalid_resource_approval" });
          return;
        }
        if (deskProductionLocksOwner(verboseGroup.project_id)) {
          res.status(409).json({ error: "desk_controls_production" });
          return;
        }
        const ok = approveCinemaResource({ projectId: verboseGroup.project_id, ownerId: auth.userId, messageId });
        res.status(ok ? 200 : 409).json(ok ? { ok } : { error: "resource_no_longer_approvable" });
        return;
      }
      if (verboseGroup) {
        appendProductionVerbose(verboseGroup.project_id, {
          ts: new Date().toISOString(), type: "group_submit_request",
          conversationId: verboseGroup.conversation_id, request: req.body,
        });
      }
      const groupId = typeof req.body?.group_id === "string" ? req.body.group_id : null;
      const deskGroup = groupId !== null && isDeskProductionGroup(auth.userId, groupId);
      const prompt = req.body?.params?.prompt;
      const queued: Array<[string, string]> = [];
      const result = db.transaction(() => {
        const submitted = submitRelayMessageSync(
          auth.userId, req.body, (recipient, id) => queued.push([recipient, id]),
          deskGroup && req.body?.speaker === undefined,
        );
        const messageIds = submitted.body.message_ids;
        if (deskGroup && auth.actorId === auth.userId && req.body?.speaker === undefined &&
            submitted.status === 201 && typeof prompt === "string" && prompt.trim() &&
            Array.isArray(messageIds) && typeof messageIds[0] === "string") {
          recordTrustedDeskOwnerMessage(auth.userId, groupId, messageIds[0], prompt.trim());
        }
        return submitted;
      }).immediate();
      for (const [recipient, id] of queued) relayEvents.emitMessageQueued(recipient, id);
      if (verboseGroup) {
        appendProductionVerbose(verboseGroup.project_id, {
          ts: new Date().toISOString(), type: "group_submit_response",
          conversationId: verboseGroup.conversation_id, response: result,
        });
      }
      if (
        result.status === 201 &&
        result.body.status === "pending" &&
        req.body &&
        typeof req.body === "object" &&
        !Array.isArray(req.body) &&
        !(req.body as { speaker?: unknown }).speaker &&
        typeof (req.body as { group_id?: unknown }).group_id === "string"
      ) {
        const groupId = (req.body as { group_id: string }).group_id;
        const params = (req.body as { params?: unknown }).params;
        const prompt =
          params &&
          typeof params === "object" &&
          !Array.isArray(params) &&
          typeof (params as { prompt?: unknown }).prompt === "string"
            ? (params as { prompt: string }).prompt
            : "";
        const replyToRaw =
          params &&
          typeof params === "object" &&
          !Array.isArray(params) &&
          (params as { reply_to?: unknown }).reply_to &&
          typeof (params as { reply_to?: unknown }).reply_to === "object" &&
          !Array.isArray((params as { reply_to?: unknown }).reply_to)
            ? ((params as { reply_to: { sender?: string; excerpt?: string; message_id?: string } }).reply_to)
            : null;
        if (prompt) {
          const cinemaProj = findCinemaProjectByGroup(groupId, auth.userId);
          if (cinemaProj) {
            void handleCinemaOwnerChat({
              projectId: cinemaProj.project_id,
              ownerId: auth.userId,
              conversationId: cinemaProj.conversation_id,
              groupId,
              prompt,
              replyTo: replyToRaw,
            });
          }
        }
      }
      res.status(result.status).json(result.body);
    },
  );

  // ---- Fleet feeds ----------------------------------------------------------

  app.get(
    "/api/fleet/activity",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const limit = parseIntBounded(req.query.limit, 1, 200, 30);
      const offset = parseIntBounded(req.query.offset, 0, 100_000, 0);

      const rows = db
        .prepare(
          `SELECT id, recipient, action, params, status, attempts, created_at, expires_at, claim_expires_at, claim_muse_id
           FROM relay_messages
           WHERE owner_id = ?
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(auth.userId, limit, offset) as RelayMessageDbRow[];

      const messageIds = rows.map((r) => r.id);
      const byMessage = fetchResultsByMessageIds(messageIds);
      const progressByMessage = fetchProgressByMessageIds(messageIds);
      const items = rows.map((m) => {
        const message = mapRelayMessage(m);
        const tid = message.params.thread_id;
        return {
          recipient: m.recipient,
          threadId: typeof tid === "string" && tid.length > 0 ? tid : null,
          message,
          result: byMessage.get(m.id) ?? null,
          progress: progressByMessage.get(m.id) ?? [],
        };
      });
      const rawNotifications = db
        .prepare(
          `SELECT id, recipient, thread_id, kind, text, dedup_key, muse_id, worker_chat_id, runner_id, created_at, created_at_ms
           FROM relay_muse_notifications
           WHERE owner_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(auth.userId, limit, offset) as MuseNotificationDbRow[];
      res.json({ items, notifications: rawNotifications.map(mapMuseNotification) });
    },
  );

  app.get(
    "/api/fleet/usage-reports",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const msgs = db
        .prepare(
          `SELECT id, recipient, created_at
           FROM relay_messages
           WHERE owner_id = ? AND json_extract(params, '$.command') = 'usage'
           ORDER BY created_at DESC
           LIMIT 100`,
        )
        .all(auth.userId) as Array<{ id: string; recipient: string; created_at: string }>;

      if (msgs.length === 0) {
        res.json({ rows: [] });
        return;
      }

      const placeholders = msgs.map(() => "?").join(",");
      const resultRows = db
        .prepare(
          `SELECT message_id, status, output, created_at
           FROM relay_results
           WHERE message_id IN (${placeholders}) AND status = 'done'`,
        )
        .all(...msgs.map((m) => m.id)) as Array<{
        message_id: string;
        status: string;
        output: string;
        created_at: string;
      }>;

      const msgById = new Map(msgs.map((m) => [m.id, m]));
      const rows = resultRows
        .map((r) => {
          const msg = msgById.get(r.message_id);
          if (!msg) return null;
          return {
            message_id: r.message_id,
            recipient: msg.recipient,
            message_created_at: msg.created_at,
            status: r.status,
            output: parseJsonObject(r.output),
            created_at: r.created_at,
          };
        })
        .filter((r): r is NonNullable<typeof r> => r !== null);

      res.json({ rows });
    },
  );

  app.get(
    "/api/fleet/command-states",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const rawRows = db
        .prepare(
          `SELECT id, recipient, status, params, created_at, expires_at, claim_expires_at
           FROM relay_messages
           WHERE owner_id = ? AND action = 'command'
           ORDER BY created_at DESC
           LIMIT 300`,
        )
        .all(auth.userId) as Array<{
        id: string;
        recipient: string;
        status: string;
        params: string;
        created_at: string;
        expires_at: string | null;
        claim_expires_at: string | null;
      }>;

      const rows = rawRows.map((r) => ({
        id: r.id,
        recipient: r.recipient,
        status: r.status,
        params: parseJsonObject(r.params),
        created_at: r.created_at,
        expires_at: r.expires_at,
        claim_expires_at: r.claim_expires_at,
      }));
      res.json({ rows });
    },
  );

  app.post(
    "/api/messages/:id/ask-progress",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const targetMessageId = paramStr(req.params.id).trim().toLowerCase();
      if (!UUID_RE.test(targetMessageId)) {
        res.status(400).json({ error: "invalid_message_id" });
        return;
      }

      const body = (req.body ?? {}) as { timeout_ms?: unknown };
      let waitMs = 30_000;
      if (body.timeout_ms !== undefined) {
        if (typeof body.timeout_ms !== "number" || !Number.isFinite(body.timeout_ms)) {
          res.status(400).json({ error: "invalid_timeout_ms" });
          return;
        }
        waitMs = Math.min(30_000, Math.max(100, Math.floor(body.timeout_ms)));
      }

      const msgRow = db
        .prepare(
          `SELECT id, recipient, status
           FROM relay_messages
           WHERE id = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(targetMessageId, auth.userId) as
        | { id: string; recipient: string; status: string }
        | undefined;

      if (!msgRow) {
        res.status(404).json({ error: "message_not_found" });
        return;
      }
      if (msgRow.status !== "processing") {
        res.status(409).json({ error: "message_not_processing" });
        return;
      }

      const submitted = submitRelayMessageSync(auth.userId, {
        recipient: msgRow.recipient,
        action: "command",
        params: {
          command: "progress",
          prompt: `/progress ${msgRow.id.toLowerCase()}`,
        },
      });
      if (submitted.status !== 201 || typeof submitted.body.message_id !== "string") {
        res.status(submitted.status).json(submitted.body);
        return;
      }
      const commandId = submitted.body.message_id;

      const ac = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) {
          ac.abort();
        }
      };
      res.on("close", onResClose);

      try {
        await relayEvents.waitForMessageResult(commandId, waitMs, ac.signal);
      } finally {
        res.removeListener("close", onResClose);
      }

      if (res.writableEnded) return;

      const resultRow = db
        .prepare(
          `SELECT status, output, error
           FROM relay_results
           WHERE message_id = ?
           LIMIT 1`,
        )
        .get(commandId) as
        | { status: string; output: string; error: string | null }
        | undefined;

      if (!resultRow) {
        res.json({
          ok: false,
          timed_out: true,
          command_message_id: commandId,
          target_message_id: msgRow.id,
          error: "worker_no_response",
          message: "worker chưa phản hồi",
        });
        return;
      }

      if (resultRow.status === "failed") {
        res.json({
          ok: false,
          timed_out: false,
          command_message_id: commandId,
          target_message_id: msgRow.id,
          result_status: "failed",
          error: resultRow.error ?? "command_failed",
        });
        return;
      }

      const outputObj = parseJsonObject(resultRow.output);
      const rawText =
        typeof outputObj.text === "string" && outputObj.text.trim()
          ? outputObj.text.trim()
          : typeof outputObj.notes === "string"
            ? outputObj.notes.trim()
            : "";
      const progress = parseStrictProgressCommandPayload(rawText);
      if (!progress) {
        res.json({
          ok: false,
          timed_out: false,
          command_message_id: commandId,
          target_message_id: msgRow.id,
          result_status: "done",
          error: "invalid_progress_payload",
          raw_text: rawText,
        });
        return;
      }

      res.json({
        ok: true,
        timed_out: false,
        command_message_id: commandId,
        target_message_id: msgRow.id,
        result_status: "done",
        progress,
        raw_text: rawText,
      });
    },
  );

  app.get(
    "/api/fleet/watcher-reports",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const joinedRows = db
        .prepare(
          `SELECT m.id AS message_id, m.recipient, m.created_at AS message_created_at,
                  r.output, r.created_at AS created_at
           FROM relay_messages m
           JOIN relay_results r ON r.message_id = m.id
           WHERE m.owner_id = ?
             AND m.action = 'command'
             AND json_extract(m.params, '$.command') = 'watcher'
             AND r.status = 'done'
           ORDER BY r.created_at DESC, m.created_at DESC
           LIMIT 200`,
        )
        .all(auth.userId) as Array<{
        message_id: string;
        recipient: string;
        message_created_at: string;
        output: string;
        created_at: string;
      }>;

      const seenRecipients = new Set<string>();
      const rows: Array<{
        recipient: string;
        message_id: string;
        message_created_at: string;
        created_at: string;
        report: {
          messages: Record<string, number>;
          runners: Record<string, number>;
          workers: Record<string, number>;
        };
      }> = [];

      for (const r of joinedRows) {
        const normRec = r.recipient.trim().toLowerCase();
        if (seenRecipients.has(normRec)) continue;
        const outputObj = parseJsonObject(r.output);
        const rawText =
          typeof outputObj.text === "string" && outputObj.text.trim()
            ? outputObj.text.trim()
            : typeof outputObj.notes === "string"
              ? outputObj.notes.trim()
              : "";
        const report = parseStrictWatcherReport(rawText);
        if (!report) continue;
        seenRecipients.add(normRec);
        rows.push({
          recipient: normRec,
          message_id: r.message_id,
          message_created_at: r.message_created_at,
          created_at: r.created_at,
          report,
        });
      }

      res.json({ rows });
    },
  );

  // ---- Groups ---------------------------------------------------------------

  app.post(
    "/api/groups",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as {
        name?: unknown;
        members?: unknown;
        rules?: unknown;
      };

      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        res.status(400).json({ error: "invalid_name" });
        return;
      }

      if (!Array.isArray(body.members) || body.members.length === 0) {
        res.status(400).json({ error: "invalid_members" });
        return;
      }

      const members: Array<{ muse_recipient: string; name: string }> = [];
      const seen = new Set<string>();
      for (const item of body.members) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          res.status(400).json({ error: "invalid_members" });
          return;
        }
        const m = item as Record<string, unknown>;
        const rec =
          typeof m.muse_recipient === "string"
            ? m.muse_recipient.trim().toLowerCase()
            : "";
        const mName = typeof m.name === "string" ? m.name.trim() : "";
        if (!isValidRecipient(rec) || mName.length < 1 || mName.length > 64) {
          res.status(400).json({ error: "invalid_members" });
          return;
        }
        if (seen.has(rec)) continue;
        seen.add(rec);
        members.push({ muse_recipient: rec, name: mName });
      }
      if (members.length === 0) {
        res.status(400).json({ error: "invalid_members" });
        return;
      }

      let rules: string | null = null;
      if (body.rules !== undefined && body.rules !== null) {
        if (typeof body.rules !== "string") {
          res.status(400).json({ error: "invalid_rules" });
          return;
        }
        const trimmed = body.rules.trim();
        rules = trimmed.length > 0 ? trimmed : null;
      }

      const groupId = createRelayGroup(auth.userId, name, rules, members);
      res.status(201).json({ id: groupId });
    },
  );

  app.delete(
    "/api/groups/:id",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_group_id" });
        return;
      }
      const deleted = db.transaction(() => {
        const files = collectMuse4aiRoomFileRefs(auth.userId, id);
        const del = db.prepare("DELETE FROM relay_groups WHERE id = ? AND owner_id = ?").run(id, auth.userId);
        return del.changes ? gcUnreferencedOwnerFiles(auth.userId, files) : null;
      }).immediate();
      if (!deleted) {
        res.status(404).json({ error: "group_not_found" });
        return;
      }
      unlinkGatewayDiskFiles(deleted);
      res.json({ ok: true });
    },
  );

  app.patch(
    "/api/groups/:id/rules",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_group_id" });
        return;
      }
      const body = (req.body ?? {}) as { rules?: unknown };
      if (body.rules !== null && body.rules !== undefined && typeof body.rules !== "string") {
        res.status(400).json({ error: "invalid_rules" });
        return;
      }
      const trimmed = typeof body.rules === "string" ? body.rules.trim() : "";
      const rules = trimmed.length > 0 ? trimmed : null;

      const upd = db
        .prepare("UPDATE relay_groups SET rules = ? WHERE id = ? AND owner_id = ?")
        .run(rules, id, auth.userId);
      if (upd.changes === 0) {
        res.status(404).json({ error: "group_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.get(
    "/api/groups/:id/thread",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const groupId = paramStr(req.params.id).trim();
      if (!UUID_RE.test(groupId)) {
        res.status(400).json({ error: "invalid_group_id" });
        return;
      }

      const group = db
        .prepare("SELECT rules FROM relay_groups WHERE id = ? AND owner_id = ? LIMIT 1")
        .get(groupId, auth.userId) as { rules: string | null } | undefined;
      if (!group) {
        res.status(404).json({ error: "group_not_found" });
        return;
      }
      const rules =
        typeof group.rules === "string" && group.rules.length > 0
          ? group.rules
          : null;

      const { limit, cursor } = parseThreadCursor(req);
      const beforeFilter = buildKeysetBeforeFilter(cursor, "message_id");

      type GroupPostDbRow = {
        message_id: string;
        group_id: string;
        from_kind: string;
        from_name: string;
        turn: number;
        batch_id: string;
        created_at: string;
      };

      const rawPosts = db
        .prepare(
          `SELECT message_id, group_id, from_kind, from_name, turn, batch_id, created_at
           FROM relay_room_timeline_posts
           WHERE group_id = ? AND owner_id = ?${beforeFilter.sql}
           ORDER BY created_at DESC, message_id DESC
           LIMIT ?`,
        )
        .all(groupId, auth.userId, ...beforeFilter.params, limit + 1) as GroupPostDbRow[];

      const hasMoreInitial = rawPosts.length > limit;
      const postsDesc = hasMoreInitial ? rawPosts.slice(0, limit) : rawPosts;
      const seenPostIds = new Set(postsDesc.map((p) => p.message_id));
      const oldestInSlice = postsDesc[postsDesc.length - 1];
      if (hasMoreInitial && oldestInSlice && oldestInSlice.from_kind === "owner") {
        const siblings = db
          .prepare(
            `SELECT message_id, group_id, from_kind, from_name, turn, batch_id, created_at
             FROM relay_room_timeline_posts
             WHERE group_id = ? AND owner_id = ? AND batch_id = ? AND from_kind = 'owner'`,
          )
          .all(groupId, auth.userId, oldestInSlice.batch_id) as GroupPostDbRow[];
        for (const sib of siblings) {
          if (!seenPostIds.has(sib.message_id)) {
            seenPostIds.add(sib.message_id);
            postsDesc.push(sib);
          }
        }
      }

      const posts = [...postsDesc].sort(
        (a, b) =>
          a.created_at.localeCompare(b.created_at) ||
          a.message_id.localeCompare(b.message_id),
      );
      const oldestIncluded = posts[0];
      let hasMore = false;
      if (oldestIncluded) {
        const moreRow = db
          .prepare(
            `SELECT 1 FROM relay_room_timeline_posts
             WHERE group_id = ? AND owner_id = ?
               AND (created_at < ? OR (created_at = ? AND message_id < ?))
             LIMIT 1`,
          )
          .get(
            groupId,
            auth.userId,
            oldestIncluded.created_at,
            oldestIncluded.created_at,
            oldestIncluded.message_id,
          );
        hasMore = Boolean(moreRow);
      }
      const nextCursor =
        hasMore && oldestIncluded
          ? { before: oldestIncluded.created_at, before_id: oldestIncluded.message_id }
          : null;

      const members = db
        .prepare(
          `SELECT muse_recipient, name
           FROM relay_group_members
           WHERE group_id = ?
           ORDER BY joined_at ASC`,
        )
        .all(groupId) as Array<{ muse_recipient: string; name: string }>;

      members.push(...loadNativeM4aGroupMembers(groupId, auth.userId).map(({ id, alias }) => ({
        muse_recipient: id, name: alias,
      })));
      const muses = db
        .prepare("SELECT recipient, name FROM relay_muses WHERE owner_id = ?")
        .all(auth.userId) as Array<{ recipient: string; name: string }>;

      const ids = [...new Set(posts.map((p) => p.message_id))];
      let messages: Array<{
        id: string;
        recipient: string;
        action: string;
        status: string;
        params: Record<string, unknown>;
        claim_muse_id: string | null;
        created_at: string;
      }> = [];
      let results: Array<ReturnType<typeof mapRelayResult>> = [];
      const progressByMessageObj: Record<
        string,
        ReturnType<typeof mapRelayProgress>[]
      > = {};

      if (ids.length > 0) {
        const placeholders = ids.map(() => "?").join(",");
        const rawMsgs = db
          .prepare(
            `SELECT id, recipient, action, status, params, claim_muse_id, created_at
             FROM relay_room_timeline_messages
             WHERE owner_id = ? AND id IN (${placeholders})`,
          )
          .all(auth.userId, ...ids) as Array<{
          id: string;
          recipient: string;
          action: string;
          status: string;
          params: string;
          claim_muse_id: string | null;
          created_at: string;
        }>;
        messages = rawMsgs.map((m) => ({
          id: m.id,
          recipient: m.recipient,
          action: m.action,
          status: m.status,
          params: parseJsonObject(m.params),
          claim_muse_id: m.claim_muse_id ?? null,
          created_at: m.created_at,
        }));
        const deskDeliveryIds = new Set(messages.filter(m => m.params.desk_agent_delivery === true).map(m => m.id));
        for (const post of posts) {
          if (deskDeliveryIds.has(post.message_id)) post.from_kind = "muse";
        }

        const rawResults = db
          .prepare(
            `SELECT message_id, status, output, error, worker_chat_id, runner_id, muse_id, created_at
             FROM relay_room_timeline_results
             WHERE message_id IN (${placeholders})`,
          )
          .all(...ids) as RelayResultDbRow[];
        results = rawResults.map(mapRelayResult);

        const progressByMessage = fetchProgressByMessageIds(ids);
        for (const id of ids) {
          progressByMessageObj[id] = progressByMessage.get(id) ?? [];
        }
      }

      const boundConvs = db
        .prepare(
          "SELECT id FROM relay_conversations WHERE group_id = ? AND owner_id = ?",
        )
        .all(groupId, auth.userId) as Array<{ id: string }>;
      const threadIds = [groupId, ...boundConvs.map((c) => c.id)];
      const threadPlaceholders = threadIds.map(() => "?").join(",");
      const rawNotifications = db
        .prepare(
          `SELECT id, recipient, thread_id, kind, text, dedup_key, muse_id, worker_chat_id, runner_id, created_at, created_at_ms
           FROM relay_muse_notifications
           WHERE owner_id = ? AND thread_id IN (${threadPlaceholders})
           ORDER BY created_at ASC, id ASC
           LIMIT 200`,
        )
        .all(auth.userId, ...threadIds) as MuseNotificationDbRow[];

      res.json({
        posts,
        members,
        rules,
        messages,
        results,
        progress_by_message: progressByMessageObj,
        notifications: rawNotifications.map(mapMuseNotification),
        muses,
        has_more: hasMore,
        next_cursor: nextCursor,
      });
    },
  );

  // ---- OpenAI Agents --------------------------------------------------------

  app.get(
    "/api/openai-agents",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const rows = db
        .prepare(
          `SELECT id, name, CASE WHEN modality = 'image' AND ? != 'admin' THEN '' ELSE base_url END AS base_url, model, CASE WHEN ? = 'admin' THEN api_key ELSE '' END AS api_key, wire_api, CASE WHEN modality = 'image' AND ? != 'admin' THEN '' ELSE system_prompt END AS system_prompt, modality, image_config_json, archived_at, created_at
           FROM relay_agents_openai
           WHERE owner_id = ?
           ORDER BY created_at ASC`,
        )
        .all(auth.role, auth.role, auth.role, auth.userId);
      res.json({ data: (rows as Array<Record<string, unknown>>).map(row => { const { image_config_json, ...rest } = row; return { ...rest, image_config: image_config_json ? parseJsonValue(String(image_config_json), null) : null }; }) });
    },
  );

  app.post(
    "/api/openai-agents",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as Record<string, unknown>;

      const name = typeof body.name === "string" ? body.name.trim() : "";
      const baseUrl = typeof body.base_url === "string" ? body.base_url.trim() : "";
      const model = typeof body.model === "string" ? body.model.trim() : "";
      const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
      const wireApiRaw =
        body.wire_api === undefined ? "chat_completions" : body.wire_api;
      const systemPrompt =
        typeof body.system_prompt === "string" ? body.system_prompt : "";

      if (name.length < 1 || name.length > 64) {
        res.status(400).json({ error: "invalid_name" });
        return;
      }
      if (baseUrl.length < 1 || baseUrl.length > 512) {
        res.status(400).json({ error: "invalid_base_url" });
        return;
      }
      if (model.length < 1 || model.length > 128) {
        res.status(400).json({ error: "invalid_model" });
        return;
      }
      if (apiKey.length < 1 || apiKey.length > 512) {
        res.status(400).json({ error: "invalid_api_key" });
        return;
      }
      if (
        wireApiRaw !== "chat_completions" &&
        wireApiRaw !== "responses" &&
        wireApiRaw !== "anthropic"
      ) {
        res.status(400).json({ error: "invalid_wire_api" });
        return;
      }

      const modality = body.modality ?? "chat";
      if (modality !== "chat" && modality !== "image") { res.status(400).json({ error: "invalid_modality" }); return; }
      let imageConfig = null;
      try {
        if (modality === "image") { getImageEndpoints(baseUrl); imageConfig = parseImageConfig(body.image_config ?? {}); }
        else if (body.image_config != null) { res.status(400).json({ error: "image_config_requires_image_agent" }); return; }
      } catch { res.status(400).json({ error: "invalid_image_agent_config" }); return; }
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO relay_agents_openai
           (id, owner_id, name, base_url, model, api_key, wire_api, system_prompt, modality, image_config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        auth.userId,
        name,
        baseUrl,
        model,
        apiKey,
        wireApiRaw,
        systemPrompt,
        modality,
        imageConfig ? JSON.stringify(imageConfig) : null,
        createdAt,
      );

      res.status(201).json({
        data: {
          id,
          name,
          base_url: baseUrl,
          model,
          api_key: apiKey,
          wire_api: wireApiRaw,
          system_prompt: systemPrompt,
          modality,
          image_config: imageConfig,
          archived_at: null,
          created_at: createdAt,
        },
      });
    },
  );

  app.patch(
    "/api/openai-agents/:id",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim().toLowerCase();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_agent_id" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const existing = db.prepare("SELECT modality, base_url, image_config_json FROM relay_agents_openai WHERE id = ? AND owner_id = ?").get(id, auth.userId) as { modality: string; base_url: string; image_config_json: string | null } | undefined;
      if (!existing) { res.status(404).json({ error: "agent_not_found" }); return; }
      // Modality is immutable so existing chat topology and history retain their meaning.
      if (body.modality !== undefined && body.modality !== existing.modality) { res.status(400).json({ error: "agent_modality_immutable" }); return; }
      const sets: string[] = [];
      const values: unknown[] = [];
      let updatedName: string | null = null;

      if (body.name !== undefined) {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (name.length < 1 || name.length > 64) {
          res.status(400).json({ error: "invalid_name" });
          return;
        }
        sets.push("name = ?");
        values.push(name);
        updatedName = name;
      }
      if (body.base_url !== undefined) {
        const baseUrl =
          typeof body.base_url === "string" ? body.base_url.trim() : "";
        if (baseUrl.length < 1 || baseUrl.length > 512) {
          res.status(400).json({ error: "invalid_base_url" });
          return;
        }
        sets.push("base_url = ?");
        values.push(baseUrl);
      }
      if (body.model !== undefined) {
        const model = typeof body.model === "string" ? body.model.trim() : "";
        if (model.length < 1 || model.length > 128) {
          res.status(400).json({ error: "invalid_model" });
          return;
        }
        sets.push("model = ?");
        values.push(model);
      }
      if (body.api_key !== undefined) {
        const apiKey =
          typeof body.api_key === "string" ? body.api_key.trim() : "";
        if (apiKey.length < 1 || apiKey.length > 512) {
          res.status(400).json({ error: "invalid_api_key" });
          return;
        }
        sets.push("api_key = ?");
        values.push(apiKey);
      }
      if (body.wire_api !== undefined) {
        if (
          body.wire_api !== "chat_completions" &&
          body.wire_api !== "responses" &&
          body.wire_api !== "anthropic"
        ) {
          res.status(400).json({ error: "invalid_wire_api" });
          return;
        }
        sets.push("wire_api = ?");
        values.push(body.wire_api);
      }
      if (body.system_prompt !== undefined) {
        if (typeof body.system_prompt !== "string") {
          res.status(400).json({ error: "invalid_system_prompt" });
          return;
        }
        sets.push("system_prompt = ?");
        values.push(body.system_prompt);
      }

      try {
        if (existing.modality === "image") {
          getImageEndpoints(typeof body.base_url === "string" ? body.base_url.trim() : existing.base_url);
          if (body.image_config !== undefined) { sets.push("image_config_json = ?"); values.push(JSON.stringify(parseImageConfig(body.image_config))); }
        } else if (body.image_config != null) { res.status(400).json({ error: "image_config_requires_image_agent" }); return; }
      } catch { res.status(400).json({ error: "invalid_image_agent_config" }); return; }
      if (sets.length === 0) {
        res.json({ ok: true });
        return;
      }

      const updated = db.transaction(() => {
        const upd = db
          .prepare(
            `UPDATE relay_agents_openai SET ${sets.join(", ")} WHERE LOWER(id) = ? AND owner_id = ?`,
          )
          .run(...values, id, auth.userId);
        if (upd.changes === 0) return false;

        if (updatedName !== null) {
          db.prepare(
            `UPDATE relay_project_agents
             SET agent_name = ?
             WHERE owner_id = ? AND agent_kind = 'openai' AND LOWER(agent_ref) = ?`,
          ).run(updatedName, auth.userId, id);
        }
        return true;
      })();

      if (!updated) {
        res.status(404).json({ error: "agent_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  // ---- OpenAI Messages ------------------------------------------------------

  app.get(
    "/api/conversations/:id/openai-messages",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const convId = paramStr(req.params.id).trim();
      if (!UUID_RE.test(convId)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }

      const conv = db
        .prepare(
          "SELECT id, group_id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
        )
        .get(convId, auth.userId) as { id: string; group_id: string | null } | undefined;
      if (!conv) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }

      const { limit, cursor } = parseThreadCursor(req);
      const beforeFilter = buildKeysetBeforeFilter(cursor, "id");

      const rawRows = db
        .prepare(
          `SELECT id, conversation_id, role, agent_ref, agent_name, content,
                  file_paths, reply_to, status, error, turn, claimed_at, execution_kind, image_job_id, created_at
           FROM relay_openai_messages
           WHERE conversation_id = ? AND owner_id = ?${beforeFilter.sql}
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(convId, auth.userId, ...beforeFilter.params, limit + 1) as OpenAIMessageDbRow[];

      const hasMore = rawRows.length > limit;
      const rowsDesc = hasMore ? rawRows.slice(0, limit) : rawRows;
      const rowsAsc = [...rowsDesc].reverse();
      const nextCursor =
        hasMore && rowsAsc.length > 0
          ? { before: rowsAsc[0]!.created_at, before_id: rowsAsc[0]!.id }
          : null;

      res.json({
        data: rowsAsc.map(mapOpenAIMessageRow),
        has_more: hasMore,
        next_cursor: nextCursor,
      });
    },
  );

  app.post(
    "/api/conversations/:id/openai-messages",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const convId = paramStr(req.params.id).trim();
      if (!UUID_RE.test(convId)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }

      const conv = db
        .prepare(
          "SELECT id, group_id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
        )
        .get(convId, auth.userId) as { id: string; group_id: string | null } | undefined;
      if (!conv) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      if (body.image_job_id !== undefined || (body.execution_kind !== undefined && body.execution_kind !== "chat")) { res.status(403).json({ error: "image_message_server_owned" }); return; }
      if (typeof body.agent_ref === "string" && db.prepare("SELECT id FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? AND (modality = 'image' OR archived_at IS NOT NULL)").get(body.agent_ref.toLowerCase(), auth.userId)) { res.status(403).json({ error: "image_agent_requires_image_job" }); return; }
      const role = body.role;
      if (role !== "owner" && role !== "agent") {
        res.status(400).json({ error: "invalid_role" });
        return;
      }

      const agentRef =
        body.agent_ref === undefined || body.agent_ref === null
          ? null
          : typeof body.agent_ref === "string"
            ? body.agent_ref.trim() || null
            : null;
      const agentName =
        typeof body.agent_name === "string" ? body.agent_name.trim() : "";
      if (agentName.length < 1 || agentName.length > 64) {
        res.status(400).json({ error: "invalid_agent_name" });
        return;
      }

      if (typeof body.content !== "string") {
        res.status(400).json({ error: "invalid_content" });
        return;
      }
      if (conv.group_id !== null && CINEMAFLOW_BAN_RE.test(body.content)) {
        res.status(400).json({ error: "cinemaflow_forbidden_in_group" });
        return;
      }

      const status = body.status ?? "done";
      if (status !== "done" && status !== "failed" && status !== "pending") {
        res.status(400).json({ error: "invalid_status" });
        return;
      }

      const error =
        body.error === undefined || body.error === null
          ? null
          : typeof body.error === "string"
            ? body.error
            : null;

      let filePaths: string[] = [];
      if (body.file_paths !== undefined && body.file_paths !== null) {
        if (!Array.isArray(body.file_paths)) {
          res.status(400).json({ error: "invalid_file_paths" });
          return;
        }
        filePaths = body.file_paths.filter(
          (p): p is string => typeof p === "string" && p.length > 0,
        );
      }

      let replyToJson: string | null = null;
      if (body.reply_to !== undefined && body.reply_to !== null) {
        if (typeof body.reply_to !== "object" || Array.isArray(body.reply_to)) {
          res.status(400).json({ error: "invalid_reply_to" });
          return;
        }
        replyToJson = JSON.stringify(body.reply_to);
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO relay_openai_messages
           (id, conversation_id, owner_id, role, agent_ref, agent_name, content,
            status, error, file_paths, reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        convId,
        auth.userId,
        role,
        agentRef,
        agentName,
        body.content,
        status,
        error,
        JSON.stringify(filePaths),
        replyToJson,
        createdAt,
      );

      const created = db
        .prepare(
          `SELECT id, conversation_id, role, agent_ref, agent_name, content,
                  file_paths, reply_to, status, error, turn, claimed_at, execution_kind, image_job_id, created_at
           FROM relay_openai_messages
           WHERE id = ?
           LIMIT 1`,
        )
        .get(id) as OpenAIMessageDbRow;

      try {
        linkGatewayFilesToConversation(auth.userId, convId, [
          filePaths,
          body.content,
          replyToJson,
        ]);
      } catch {
        // best-effort
      }

      linkProductionExchange(convId, auth.userId, id, body.verbose_exchange_id);
      res.status(201).json({ data: mapOpenAIMessageRow(created) });
    },
  );

  app.get(
    "/api/openai-messages/:id",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_message_id" });
        return;
      }
      const row = db
        .prepare(
          `SELECT id, conversation_id, role, agent_ref, agent_name, content,
                  file_paths, reply_to, status, error, turn, claimed_at, execution_kind, image_job_id, created_at
           FROM relay_openai_messages
           WHERE id = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(id, auth.userId) as OpenAIMessageDbRow | undefined;
      if (!row) {
        res.status(404).json({ error: "message_not_found" });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        data: mapOpenAIMessageRow(row),
      });
    },
  );

  app.patch(
    "/api/openai-messages/:id",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_message_id" });
        return;
      }

      const existingMsg = db
        .prepare(
          `SELECT m.id, m.execution_kind, m.image_job_id, c.group_id
           FROM relay_openai_messages m
           JOIN relay_conversations c ON c.id = m.conversation_id
           WHERE m.id = ? AND m.owner_id = ?`,
        )
        .get(id, auth.userId) as
        | {
            id: string;
            execution_kind: string;
            image_job_id: string | null;
            group_id: string | null;
          }
        | undefined;
      if (
        existingMsg &&
        (existingMsg.execution_kind === "image" || existingMsg.image_job_id !== null)
      ) {
        res.status(403).json({ error: "image_message_server_owned" });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const sets: string[] = [];
      const values: unknown[] = [];

      if (body.status !== undefined) {
        if (
          body.status !== "done" &&
          body.status !== "failed" &&
          body.status !== "pending"
        ) {
          res.status(400).json({ error: "invalid_status" });
          return;
        }
        sets.push("status = ?");
        values.push(body.status);
      }
      if (body.content !== undefined) {
        if (typeof body.content !== "string") {
          res.status(400).json({ error: "invalid_content" });
          return;
        }
        if (
          existingMsg &&
          existingMsg.group_id !== null &&
          CINEMAFLOW_BAN_RE.test(body.content)
        ) {
          res.status(400).json({ error: "cinemaflow_forbidden_in_group" });
          return;
        }
        sets.push("content = ?");
        values.push(body.content);
      }
      if (body.error !== undefined) {
        if (body.error !== null && typeof body.error !== "string") {
          res.status(400).json({ error: "invalid_error" });
          return;
        }
        sets.push("error = ?");
        values.push(body.error);
      }

      if (sets.length === 0) {
        res.json({ ok: true });
        return;
      }

      const upd = db
        .prepare(
          `UPDATE relay_openai_messages SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`,
        )
        .run(...values, id, auth.userId);
      if (upd.changes === 0) {
        res.status(404).json({ error: "message_not_found" });
        return;
      }
      const message = db.prepare("SELECT conversation_id FROM relay_openai_messages WHERE id = ? AND owner_id = ?")
        .get(id, auth.userId) as { conversation_id: string } | undefined;
      if (message) {
        if (typeof body.content === "string") {
          try {
            linkGatewayFilesToConversation(
              auth.userId,
              message.conversation_id,
              body.content,
            );
          } catch {
            // best-effort
          }
        }
        linkProductionExchange(message.conversation_id, auth.userId, id, body.verbose_exchange_id);
      }
      res.json({ ok: true });
    },
  );

  app.post(
    "/api/openai-messages/:id/claim",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_message_id" });
        return;
      }

      const nowIso = new Date().toISOString();
      const staleBefore = new Date(Date.now() - 5 * 60_000).toISOString();
      const upd = db
        .prepare(
          `UPDATE relay_openai_messages
           SET claimed_at = ?
           WHERE id = ? AND owner_id = ? AND status = 'pending' AND execution_kind = 'chat' AND image_job_id IS NULL
             AND (claimed_at IS NULL OR claimed_at < ?)`,
        )
        .run(nowIso, id, auth.userId, staleBefore);

      res.json({ claimed: upd.changes === 1 });
    },
  );

  // ---- Projects & Project Agents --------------------------------------------

  app.get("/api/projects", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    const rows = db
      .prepare(
        `SELECT id, name, description, created_at
         FROM relay_projects
         WHERE owner_id = ?
         ORDER BY created_at ASC`,
      )
      .all(auth.userId);
    res.json({ data: rows });
  });

  app.post(
    "/api/projects",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 64) {
        res.status(400).json({ error: "invalid_name" });
        return;
      }
      const description =
        typeof body.description === "string" ? body.description : "";

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare(
        `INSERT INTO relay_projects (id, owner_id, name, description, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(id, auth.userId, name, description, createdAt);

      res.status(201).json({
        data: { id, name, description, created_at: createdAt },
      });
    },
  );

  app.patch(
    "/api/projects/:id",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_project_id" });
        return;
      }

      const body = (req.body ?? {}) as { name?: unknown; description?: unknown };
      const sets: string[] = [];
      const values: unknown[] = [];

      if (body.name !== undefined) {
        const name = typeof body.name === "string" ? body.name.trim() : "";
        if (name.length < 1 || name.length > 64) {
          res.status(400).json({ error: "invalid_name" });
          return;
        }
        sets.push("name = ?");
        values.push(name);
      }
      if (body.description !== undefined) {
        if (typeof body.description !== "string") {
          res.status(400).json({ error: "invalid_description" });
          return;
        }
        sets.push("description = ?");
        values.push(body.description);
      }

      if (sets.length === 0) {
        res.json({ ok: true });
        return;
      }

      const upd = db
        .prepare(
          `UPDATE relay_projects SET ${sets.join(", ")} WHERE id = ? AND owner_id = ?`,
        )
        .run(...values, id, auth.userId);
      if (upd.changes === 0) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.delete(
    "/api/projects/:id",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_project_id" });
        return;
      }

      const outcome = deleteRelayProjectAndGc(auth.userId, id);

      if (!outcome.deleted) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.get(
    "/api/project-agents",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const rows = db
        .prepare(
          `SELECT id, project_id, agent_kind, agent_ref, agent_name, created_at
           FROM relay_project_agents
           WHERE owner_id = ? AND (? OR agent_kind = 'openai')
           ORDER BY created_at ASC`,
        )
        .all(auth.userId, Number(legacyHelperEnabled));
      if (legacyHelperEnabled) {
        res.json({ data: rows });
        return;
      }
      const projects = db.prepare("SELECT id, created_at FROM relay_projects WHERE owner_id = ?")
        .all(auth.userId) as { id: string; created_at: string }[];
      const accounts = projects.length ? await loadProjectAccountDirectory(auth.userId).catch(() => null) : [];
      const m4a = projects.flatMap(({ id, created_at }) => {
        const selected = readMuse4aiProjectRoster(db, id);
        return (accounts ?? []).filter(({ id }) => selected === null || selected.has(id)).map((account) => ({
          id: JSON.stringify([id, account.id]), project_id: id, agent_kind: "m4a",
          agent_ref: account.id, agent_name: account.alias, created_at,
        }));
      });
      res.json({ data: [...rows, ...m4a] });
    },
  );

  app.put(
    "/api/projects/:id/agents",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const projectId = paramStr(req.params.id).trim();
      if (!UUID_RE.test(projectId)) {
        res.status(400).json({ error: "invalid_project_id" });
        return;
      }

      const body = (req.body ?? {}) as { desired?: unknown; agents?: unknown; m4a_account_ids?: unknown };
      const rawAgents = body.desired ?? body.agents;
      if (!Array.isArray(rawAgents)) {
        res.status(400).json({ error: "invalid_agents" });
        return;
      }

      const projectExists = db.prepare("SELECT 1 FROM relay_projects WHERE id = ? AND owner_id = ?")
        .get(projectId, auth.userId);
      if (!projectExists) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }
      let m4aSelection: string[] | undefined;
      if (!legacyHelperEnabled && body.m4a_account_ids !== undefined) {
        const ids = body.m4a_account_ids;
        if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id) || new Set(ids).size !== ids.length) {
          res.status(400).json({ error: "invalid_m4a_account_ids" });
          return;
        }
        const accounts = await loadProjectAccountDirectory(auth.userId).catch(() => null);
        if (!accounts) {
          res.status(503).json({ error: "m4a_directory_unavailable" });
          return;
        }
        const valid = new Set(accounts.map(({ id }) => id));
        if (ids.some(id => !valid.has(id))) {
          res.status(400).json({ error: "m4a_account_not_found" });
          return;
        }
        m4aSelection = ids;
      }

      const desired: Array<{
        agent_kind: "muse" | "openai";
        agent_ref: string;
        agent_name: string;
      }> = [];
      for (const item of rawAgents) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          res.status(400).json({ error: "invalid_agents" });
          return;
        }
        const a = item as Record<string, unknown>;
        const kind = a.agent_kind;
        const ref =
          typeof a.agent_ref === "string" ? a.agent_ref.trim().toLowerCase() : "";
        const name = typeof a.agent_name === "string" ? a.agent_name.trim() : "";
        if (
          typeof kind !== "string" ||
          !VALID_AGENT_KINDS.has(kind) ||
          (!legacyHelperEnabled && kind === "muse") ||
          ref.length < 1 ||
          ref.length > 128 ||
          name.length < 1 ||
          name.length > 64
        ) {
          res.status(400).json({ error: "invalid_agents" });
          return;
        }
        const registered = kind === "openai"
          ? db.prepare("SELECT name FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? AND archived_at IS NULL").get(ref, auth.userId)
          : db.prepare("SELECT name FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ?").get(ref, auth.userId);
        if (!registered) { res.status(400).json({ error: "agent_not_found" }); return; }
        desired.push({
          agent_kind: kind as "muse" | "openai",
          agent_ref: ref,
          agent_name: (registered as { name: string }).name,
        });
      }

      const foundProject = db.transaction(() => {
        const proj = db
          .prepare(
            "SELECT id FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1",
          )
          .get(projectId, auth.userId) as { id: string } | undefined;
        if (!proj) return false;

        const existing = db
          .prepare(
            `SELECT id, agent_kind, agent_ref, agent_name
             FROM relay_project_agents
             WHERE project_id = ? AND owner_id = ? AND (? OR agent_kind = 'openai')`,
          )
          .all(projectId, auth.userId, Number(legacyHelperEnabled)) as Array<{
          id: string;
          agent_kind: "muse" | "openai";
          agent_ref: string;
          agent_name: string;
        }>;

        const keyOf = (k: string, r: string) => `${k}:${r.toLowerCase()}`;
        const desiredMap = new Map(
          desired.map((d) => [keyOf(d.agent_kind, d.agent_ref), d]),
        );
        const existingMap = new Map(
          existing.map((e) => [keyOf(e.agent_kind, e.agent_ref), e]),
        );

        const delStmt = db.prepare(
          "DELETE FROM relay_project_agents WHERE id = ? AND owner_id = ?",
        );
        for (const e of existing) {
          if (!desiredMap.has(keyOf(e.agent_kind, e.agent_ref))) {
            delStmt.run(e.id, auth.userId);
          }
        }

        const nowIso = new Date().toISOString();
        const insStmt = db.prepare(
          `INSERT INTO relay_project_agents
             (id, project_id, owner_id, agent_kind, agent_ref, agent_name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const d of desired) {
          if (!existingMap.has(keyOf(d.agent_kind, d.agent_ref))) {
            insStmt.run(
              randomUUID(),
              projectId,
              auth.userId,
              d.agent_kind,
              d.agent_ref,
              d.agent_name,
              nowIso,
            );
          }
        }

        const updStmt = db.prepare(
          "UPDATE relay_project_agents SET agent_name = ? WHERE id = ? AND owner_id = ?",
        );
        for (const e of existing) {
          const target = desiredMap.get(keyOf(e.agent_kind, e.agent_ref));
          if (target && target.agent_name !== e.agent_name) {
            updStmt.run(target.agent_name, e.id, auth.userId);
          }
        }

        if (m4aSelection !== undefined) writeMuse4aiProjectRoster(db, projectId, m4aSelection);
        return true;
      })();

      if (!foundProject) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.delete(
    "/api/projects/:id/agents/:kind/:ref",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const projectId = paramStr(req.params.id).trim();
      const kind = paramStr(req.params.kind).trim();
      const rawRef = paramStr(req.params.ref).trim();
      const ref = rawRef.toLowerCase();

      if (!UUID_RE.test(projectId)) {
        res.status(400).json({ error: "invalid_project_id" });
        return;
      }
      if (kind === "m4a" && !legacyHelperEnabled) {
        const accounts = await loadProjectAccountDirectory(auth.userId).catch(() => null);
        if (!accounts) {
          res.status(503).json({ error: "m4a_directory_unavailable" });
          return;
        }
        const removed = db.transaction(() => {
          if (!db.prepare("SELECT 1 FROM relay_projects WHERE id = ? AND owner_id = ?").get(projectId, auth.userId)) return false;
          const selected = readMuse4aiProjectRoster(db, projectId) ?? new Set(accounts.map(({ id }) => id));
          if (selected.delete(rawRef)) writeMuse4aiProjectRoster(db, projectId, [...selected]);
          return true;
        }).immediate();
        if (!removed) {
          res.status(404).json({ error: "project_not_found" });
          return;
        }
        res.json({ ok: true });
        return;
      }
      if (!VALID_AGENT_KINDS.has(kind)) {
        res.status(400).json({ error: "invalid_agent_kind" });
        return;
      }
      if (!ref || ref.length > 128) {
        res.status(400).json({ error: "invalid_agent_ref" });
        return;
      }

      db.prepare(
        `DELETE FROM relay_project_agents
         WHERE project_id = ? AND owner_id = ? AND agent_kind = ? AND LOWER(agent_ref) = ?`,
      ).run(projectId, auth.userId, kind, ref);

      res.json({ ok: true });
    },
  );

  // ---- Conversations --------------------------------------------------------

  app.get(
    "/api/conversations",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const rows = db
        .prepare(
          `SELECT ${CONVERSATION_SELECT_COLUMNS}
           FROM relay_conversations
           WHERE owner_id = ?
           ORDER BY created_at ASC`,
        )
        .all(auth.userId) as ConversationDbRow[];
      res.json({ data: rows.map(mapConversationRow) });
    },
  );

  app.post(
    "/api/conversations",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as {
        project_id?: unknown;
        title?: unknown;
        mode?: unknown;
        group_id?: unknown;
        participants?: unknown;
        m4a_account_ids?: unknown;
        m4a_rules?: unknown;
      };

      const projectId =
        typeof body.project_id === "string" ? body.project_id.trim() : "";
      if (!UUID_RE.test(projectId)) {
        res.status(400).json({ error: "invalid_project_id" });
        return;
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length < 1 || title.length > 80) {
        res.status(400).json({ error: "invalid_title" });
        return;
      }
      let mode = typeof body.mode === "string" ? body.mode.trim() : "";
      if (!VALID_CONVERSATION_MODES.has(mode)) {
        res.status(400).json({ error: "invalid_mode" });
        return;
      }

      let groupId: string | null = null;
      if (body.group_id !== undefined && body.group_id !== null) {
        if (typeof body.group_id !== "string" || !UUID_RE.test(body.group_id.trim())) {
          res.status(400).json({ error: "invalid_group_id" });
          return;
        }
        groupId = body.group_id.trim();
      }

      if (!Array.isArray(body.participants)) {
        res.status(400).json({ error: "invalid_participants" });
        return;
      }
      let participants = body.participants
        .filter(
          (p): p is Record<string, unknown> =>
            Boolean(p) &&
            typeof p === "object" &&
            !Array.isArray(p) &&
            "kind" in p &&
            "ref" in p &&
            "name" in p,
        )
        .map((p) => ({
          kind: p.kind === "openai" ? "openai" : "muse",
          ref: String(p.ref),
          name: String(p.name),
        }));

      const proj = db
        .prepare(
          "SELECT id FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1",
        )
        .get(projectId, auth.userId) as { id: string } | undefined;
      if (!proj) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }

      if (groupId) {
        const grp = db
          .prepare(
            "SELECT id FROM relay_groups WHERE id = ? AND owner_id = ? LIMIT 1",
          )
          .get(groupId, auth.userId) as { id: string } | undefined;
        if (!grp) {
          res.status(404).json({ error: "group_not_found" });
          return;
        }
      }

      for (const participant of participants) {
        if (participant.kind !== "openai") continue;
        const image = db.prepare("SELECT name, archived_at, modality FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ?").get(participant.ref.toLowerCase(), auth.userId) as { name: string; archived_at: string | null; modality: string } | undefined;
        if (!image || image.archived_at) { res.status(400).json({ error: "agent_not_found" }); return; }
        if (image.modality === "image") {
          if (!db.prepare("SELECT 1 FROM relay_project_agents WHERE project_id = ? AND owner_id = ? AND agent_kind = 'openai' AND LOWER(agent_ref) = ?").get(projectId, auth.userId, participant.ref.toLowerCase())) { res.status(403).json({ error: "image_agent_not_in_project" }); return; }
          participant.name = image.name;
        }
      }
      let nativeAccounts: ReturnType<typeof selectNativeRoomAccounts> | undefined;
      if (body.m4a_account_ids !== undefined) {
        if (groupId || (body.m4a_rules !== undefined && (
          typeof body.m4a_rules !== "string" || body.m4a_rules.length > 32_000
        ))) {
          res.status(400).json({ error: "invalid_m4a_group" });
          return;
        }
        try {
          nativeAccounts = selectNativeRoomAccounts(
            body.m4a_account_ids, await loadProjectM4aAccounts(projectId, auth.userId),
          );
        } catch (error) {
          if (!(error instanceof NativeRoomError)) throw error;
          res.status(error.status).json({ error: error.message });
          return;
        }
        const openai = participants.filter(({ kind }) => kind === "openai");
        participants = [...openai, ...nativeAccounts.map(({ id, alias }) => ({
          kind: "muse" as const, ref: id, name: alias,
        }))];
        mode = openai.length ? "mixed" : "muse_group";
      } else if (groupId && isNativeM4aGroup(groupId)) {
        res.status(409).json({ error: "m4a_group_already_bound" });
        return;
      }

      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const nativeRules = typeof body.m4a_rules === "string" ? body.m4a_rules.trim() || null : null;
      db.transaction(() => {
        if (nativeAccounts) groupId = createNativeM4aGroup(auth.userId, title.slice(0, 64), nativeRules, nativeAccounts);
        db.prepare(`
          INSERT INTO relay_conversations
            (id, project_id, owner_id, title, mode, group_id, participants, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, auth.userId, title, mode, groupId, JSON.stringify(participants), createdAt);
      }).immediate();

      res.status(201).json({
        data: {
          id,
          project_id: projectId,
          title,
          mode,
          group_id: groupId,
          m4a_group: Boolean(nativeAccounts),
          participants,
          system_prompt: null,
          image_membership_revision: 0,
          created_at: createdAt,
        },
      });
    },
  );

  app.patch(
    "/api/conversations/:id/m4a-members",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const { userId, displayName } = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }
      const read = () => db.prepare(`
        SELECT ${CONVERSATION_SELECT_COLUMNS} FROM relay_conversations WHERE id = ? AND owner_id = ?
      `).get(id, userId) as ConversationDbRow | undefined;
      const existing = read();
      if (!existing) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }
      if (existing.is_production || existing.desk_production_group) {
        res.status(409).json({ error: "m4a_production_room_conversion_unavailable" });
        return;
      }
      const legacy = parseJsonArray(existing.participants).filter(
        (p): p is { kind: "muse"; ref: string; name: string } =>
          Boolean(p && typeof p === "object" && "kind" in p && p.kind === "muse" &&
            "ref" in p && typeof p.ref === "string" && "name" in p && typeof p.name === "string"),
      );
      const automatic = req.body?.auto === true;
      if (automatic && (existing.m4a_group || legacy.length === 0)) {
        res.status(409).json({ error: "m4a_group_matching_required" });
        return;
      }
      try {
        const available = await loadProjectM4aAccounts(existing.project_id, userId);
        const ids = automatic ? legacy.map(({ ref, name }) => {
          const exact = available.find(({ id }) => id === ref);
          if (exact) return exact.id;
          const alias = available.filter(({ alias }) => alias.toLowerCase() === name.toLowerCase());
          if (alias.length !== 1) throw new NativeRoomError(409, "m4a_group_matching_required");
          return alias[0]!.id;
        }) : req.body?.account_ids;
        const selected = selectNativeRoomAccounts(ids, available);

        const updated = db.transaction(() => {
          const latest = read();
          if (!latest) throw new NativeRoomError(404, "conversation_not_found");
          if (latest.is_production || latest.desk_production_group) {
            throw new NativeRoomError(409, "m4a_production_room_conversion_unavailable");
          }
          if (automatic && (latest.m4a_group || latest.participants !== existing.participants)) {
            throw new NativeRoomError(409, "muse4ai_room_roster_changed");
          }
          let groupId = latest.group_id;
          if (groupId) {
            if (db.prepare("SELECT 1 FROM relay_conversations WHERE group_id = ? AND id <> ?").get(groupId, id)) {
              throw new NativeRoomError(409, "m4a_shared_group_requires_separate_room");
            }
            setNativeM4aGroupMembers(groupId, userId, selected);
          } else {
            groupId = createNativeM4aGroup(userId, latest.title.slice(0, 64), null, selected);
            if (legacy.length > 0) {
              const inList = legacy.map(() => "?").join(",");
              db.prepare(`
                INSERT OR IGNORE INTO relay_group_posts
                  (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at)
                SELECT id, ?, owner_id, 'owner', ?, 1, id, created_at FROM relay_messages
                WHERE owner_id = ? AND action = 'chat' AND recipient IN (${inList})
                  AND json_valid(params) AND json_extract(params, '$.thread_id') = ?
              `).run(groupId, displayName.slice(0, 64) || "Owner", userId, ...legacy.map(({ ref }) => ref), id);
            }
          }
          const participants = parseJsonArray(latest.participants).filter(
            (p) => Boolean(p && typeof p === "object" && "kind" in p && p.kind === "openai"),
          );
          const mode = participants.length > 0 ? "mixed" : "muse_group";
          participants.push(...selected.map(({ id, alias }) => ({ kind: "muse", ref: id, name: alias })));
          db.prepare(`
            UPDATE relay_conversations SET group_id = ?, mode = ?, participants = ? WHERE id = ? AND owner_id = ?
          `).run(groupId, mode, JSON.stringify(participants), id, userId);
          return read()!;
        }).immediate();
        res.json({ data: mapConversationRow(updated) });
      } catch (error) {
        if (!(error instanceof NativeRoomError)) throw error;
        res.status(error.status).json({ error: error.message });
      }
    },
  );

  app.patch(
    "/api/conversations/:id/system-prompt",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }

      const body = (req.body ?? {}) as { system_prompt?: unknown };
      if (
        body.system_prompt !== null &&
        body.system_prompt !== undefined &&
        typeof body.system_prompt !== "string"
      ) {
        res.status(400).json({ error: "invalid_system_prompt" });
        return;
      }
      const trimmed =
        typeof body.system_prompt === "string" ? body.system_prompt.trim() : "";
      const systemPrompt = trimmed.length > 0 ? trimmed : null;

      const upd = db
        .prepare(
          "UPDATE relay_conversations SET system_prompt = ? WHERE id = ? AND owner_id = ?",
        )
        .run(systemPrompt, id, auth.userId);
      if (upd.changes === 0) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.patch(
    "/api/conversations/:id",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }

      const body = (req.body ?? {}) as { title?: unknown };
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length < 1 || title.length > 80) {
        res.status(400).json({ error: "invalid_title" });
        return;
      }

      const updatedRow = db.transaction(() => {
        const conv = db
          .prepare(
            "SELECT id, group_id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
          )
          .get(id, auth.userId) as { id: string; group_id: string | null } | undefined;
        if (!conv) return null;

        db.prepare(
          "UPDATE relay_conversations SET title = ?, title_customized = 1 WHERE id = ? AND owner_id = ?",
        ).run(title, id, auth.userId);

        if (conv.group_id) {
          db.prepare(
            "UPDATE relay_groups SET name = ? WHERE id = ? AND owner_id = ?",
          ).run(title.slice(0, 64), conv.group_id, auth.userId);
        }

        return db
          .prepare(
            `SELECT ${CONVERSATION_SELECT_COLUMNS}
             FROM relay_conversations
             WHERE id = ? AND owner_id = ?
             LIMIT 1`,
          )
          .get(id, auth.userId) as ConversationDbRow | undefined;
      }).immediate();

      if (!updatedRow) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }
      res.json({ data: mapConversationRow(updatedRow) });
    },
  );

  app.delete(
    "/api/conversations/:id",
    requireOwnerAuth,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const id = paramStr(req.params.id).trim();
      if (!UUID_RE.test(id)) {
        res.status(400).json({ error: "invalid_conversation_id" });
        return;
      }

      const outcome = deleteConversationAndGc(auth.userId, id);

      if (!outcome.deleted) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }
      res.json({ ok: true });
    },
  );

  app.get("/api/settings/runtime", requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ data: getAllRuntimeSettingsWithMeta() });
  });

  app.patch("/api/settings/runtime", requireAdminAuth, jsonParser, (req: Request, res: Response) => {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "invalid_request_body" });
      return;
    }
    try {
      const updated = updateRuntimeSettings(body as Record<string, unknown>);
      res.json({ data: updated });
    } catch (err) {
      const message = err instanceof Error ? err.message : "invalid_runtime_settings";
      res.status(400).json({ error: message });
    }
  });

  app.post("/api/settings/runtime/reset", requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ data: resetRuntimeSettings() });
  });
}
