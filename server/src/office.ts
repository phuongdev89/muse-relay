import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { ensureCinemaManagerConversation, type Manager } from "./cinemaManager.js";
import { db } from "./db.js";
import { env } from "./env.js";
import {
  buildGatewayApiProxyUrl,
  getGatewayFileForOwner,
  parseGatewayFilePath,
} from "./files.js";
import {
  fetchOpenAIAgentById,
  fetchOpenAIChatStreamed,
  normalizeChatCompletionsUrl,
  normalizeOpenAIWireApi,
} from "./openai.js";
import { submitRelayMessage } from "./relay/index.js";
import { getRuntimeSetting } from "./runtimeSettings.js";

const jsonParser = express.json({ limit: "2mb" });

const AVATAR_PALETTE = [
  "#38bdf8",
  "#a78bfa",
  "#34d399",
  "#f472b6",
  "#fbbf24",
  "#fb7185",
  "#22d3ee",
  "#818cf8",
];

const LIVE_THRESHOLD_MS = 5 * 60 * 1000;
const RECENT_RESULT_WINDOW_MS = 25_000;
const RECENT_CHAT_WINDOW_MS = 18_000;

function isStandbyMessage(action: string, rawParams: string | null): boolean {
  if (action === "command") return true;
  if (action !== "chat") return false;
  try {
    const params = JSON.parse(rawParams || "{}");
    return params.command !== undefined ||
      /^Agent, confirm standby for upcoming production work\. Reply briefly with OK\.$/i.test(String(params.prompt || "").trim());
  } catch {
    return false;
  }
}

function resolveProjectJobWaitTimeoutMs(stateJson: string | null | undefined): number {
  if (typeof stateJson === "string" && stateJson.trim()) {
    try {
      const parsed = JSON.parse(stateJson) as Record<string, unknown> | null;
      const raw = parsed?.managerTimeoutSeconds;
      const num =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && raw.trim()
            ? Number(raw)
            : NaN;
      if (Number.isFinite(num) && num >= 60 && num <= 3600) {
        return Math.round(num) * 1000;
      }
    } catch {
      // ignore malformed state_json
    }
  }
  return getRuntimeSetting("JOB_WAIT_TIMEOUT_MS");
}

function hasActiveLease(
  message: { status: string; created_at: string; expires_at_unix: number; claim_expires_at: string | null; result_status?: string | null },
  nowMs: number,
  jobWaitTimeoutMs = getRuntimeSetting("JOB_WAIT_TIMEOUT_MS"),
): boolean {
  if (message.result_status || !["pending", "processing"].includes(message.status)) return false;
  if (nowMs - Date.parse(message.created_at) >= jobWaitTimeoutMs) return false;
  return message.status === "processing"
    ? Boolean(message.claim_expires_at && Date.parse(message.claim_expires_at) > nowMs)
    : message.expires_at_unix * 1000 > nowMs;
}

interface ToolProjectRow {
  id: string;
  owner_id: string;
  tool_id: string;
  name: string;
  openai_agent_id: string | null;
  muse_recipients_json: string | null;
}

interface OfficeRoomRow {
  project_id: string;
  owner_id: string;
  room_title: string;
  conversation_id: string | null;
  briefing_active: number;
  sound_enabled: number;
  approved_docs_count: number;
  zones_json: string;
  updated_at: string;
}

interface OfficeMemberRow {
  id: string;
  project_id: string;
  owner_id: string;
  member_kind: "muse" | "openai" | "human";
  member_ref: string;
  display_name: string;
  login_handle: string;
  role_label: string;
  zone_id: string;
  avatar_color: string;
  desk_slot: number;
  bunk_slot: number;
  mood_state: string;
  mood_until: string | null;
  is_active: number;
  created_at: string;
}

interface OfficeTaskRow {
  id: string;
  project_id: string;
  owner_id: string;
  title: string;
  task_type: string;
  urgent: number;
  assigner_name: string;
  assignee_member_id: string;
  total_count: number;
  done_count: number;
  source_ref: string;
  dest_ref: string;
  deadline_at: string | null;
  completion_rule: string;
  status: string;
  review_note: string;
  linked_message_id: string | null;
  last_reminded_at: string | null;
  read_at: string | null;
  created_at: string;
  updated_at: string;
}

const DEFAULT_OFFICE_ZONES = [
  { id: "workroom", name: "Main Workroom" },
  { id: "lounge", name: "Lounge" },
  { id: "canteen", name: "Canteen" },
  { id: "dorm", name: "Dormitory" },
];

const MAX_APPROVAL_EVENTS_PER_OWNER = 50;
const APPROVAL_RETENTION_MS = 45_000;

export type OfficeApprovalKind = "asset" | "startFrame" | "endFrame" | "video" | "task";

export interface OfficeApprovalEvent {
  event_id: string;
  project_id: string;
  project_name: string;
  kind: OfficeApprovalKind;
  label: string;
  created_at: string;
}

interface StoredApprovalEntry {
  event: OfficeApprovalEvent;
  ts: number;
}

const officeApprovalsByOwner = new Map<string, StoredApprovalEntry[]>();

function pruneOwnerApprovals(ownerId: string, nowMs: number): StoredApprovalEntry[] {
  const existing = officeApprovalsByOwner.get(ownerId);
  if (!existing || existing.length === 0) return [];
  const valid = existing.filter((entry) => nowMs - entry.ts <= APPROVAL_RETENTION_MS);
  if (valid.length === 0) {
    officeApprovalsByOwner.delete(ownerId);
  } else if (valid.length !== existing.length) {
    officeApprovalsByOwner.set(ownerId, valid);
  }
  return valid;
}

function getRecentOfficeApprovals(ownerId: string, nowMs = Date.now()): OfficeApprovalEvent[] {
  return pruneOwnerApprovals(ownerId, nowMs).map((entry) => entry.event);
}

/** Records an office approval event into the owner's in-memory retention ring buffer. */
export function recordOfficeApproval(opts: {
  ownerId: string;
  projectId: string;
  projectName: string;
  kind: OfficeApprovalKind;
  label: string;
}): OfficeApprovalEvent {
  const nowMs = Date.now();
  const event: OfficeApprovalEvent = {
    event_id: randomUUID(),
    project_id: opts.projectId,
    project_name: opts.projectName,
    kind: opts.kind,
    label: opts.label,
    created_at: new Date(nowMs).toISOString(),
  };
  const valid = pruneOwnerApprovals(opts.ownerId, nowMs);
  const next = [...valid, { event, ts: nowMs }];
  const bounded =
    next.length > MAX_APPROVAL_EVENTS_PER_OWNER
      ? next.slice(-MAX_APPROVAL_EVENTS_PER_OWNER)
      : next;
  officeApprovalsByOwner.set(opts.ownerId, bounded);
  return event;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function parseStateRecord(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      return asRecord(JSON.parse(raw) as unknown);
    } catch {
      return null;
    }
  }
  return asRecord(raw);
}

function readTrimmedString(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function readSelectedFilePath(nodeRaw: unknown): string {
  const node = asRecord(nodeRaw);
  const selected = asRecord(node?.selected);
  return readTrimmedString(selected?.file_path);
}

function readVideoFilePath(videoRaw: unknown): string {
  const selectedPath = readSelectedFilePath(videoRaw);
  if (selectedPath) return selectedPath;
  const video = asRecord(videoRaw);
  return readTrimmedString(video?.file_path);
}

/** Detects newly selected asset/frame/video approvals between two CinemaFlow states and records them. */
export function recordOfficeApprovalsFromStateDiff(
  ownerId: string,
  projectId: string,
  projectName: string,
  prevStateRaw: unknown,
  nextStateRaw: unknown,
): OfficeApprovalEvent[] {
  const nextState = parseStateRecord(nextStateRaw);
  if (!nextState) return [];
  const prevState = parseStateRecord(prevStateRaw) ?? {};
  const recorded: OfficeApprovalEvent[] = [];

  const nextAssets = Array.isArray(nextState.assets) ? nextState.assets : [];
  const prevAssets = Array.isArray(prevState.assets) ? prevState.assets : [];
  const prevAssetById = new Map<string, Record<string, unknown>>();
  for (const item of prevAssets) {
    const rec = asRecord(item);
    const id = readTrimmedString(rec?.id);
    if (rec && id) prevAssetById.set(id, rec);
  }
  for (let i = 0; i < nextAssets.length; i++) {
    const nextAsset = asRecord(nextAssets[i]);
    const nextAssetId = readTrimmedString(nextAsset?.id);
    const prevAsset = nextAssetId
      ? (prevAssetById.get(nextAssetId) ?? null)
      : asRecord(prevAssets[i]);
    const nextPath = readSelectedFilePath(nextAsset);
    const prevPath = readSelectedFilePath(prevAsset);
    if (nextPath && nextPath !== prevPath) {
      const nameVi = readTrimmedString(nextAsset?.nameVi);
      recorded.push(
        recordOfficeApproval({
          ownerId,
          projectId,
          projectName,
          kind: "asset",
          label: `ảnh ${nameVi || `tài nguyên #${i + 1}`}`,
        }),
      );
    }
  }

  const nextScenes = Array.isArray(nextState.scenes) ? nextState.scenes : [];
  const prevScenes = Array.isArray(prevState.scenes) ? prevState.scenes : [];
  const prevSceneById = new Map<string, Record<string, unknown>>();
  for (const item of prevScenes) {
    const rec = asRecord(item);
    const planRec = asRecord(rec?.plan);
    const id = readTrimmedString(planRec?.id);
    if (rec && id) prevSceneById.set(id, rec);
  }
  const sceneTargets: Array<{
    kind: "startFrame" | "endFrame" | "video";
    prefix: string;
    readPath: (scene: Record<string, unknown> | null) => string;
  }> = [
    { kind: "startFrame", prefix: "shot đầu", readPath: (s) => readSelectedFilePath(s?.startFrame) },
    { kind: "endFrame", prefix: "shot cuối", readPath: (s) => readSelectedFilePath(s?.endFrame) },
    { kind: "video", prefix: "video", readPath: (s) => readVideoFilePath(s?.video) },
  ];

  for (let i = 0; i < nextScenes.length; i++) {
    const nextScene = asRecord(nextScenes[i]);
    const plan = asRecord(nextScene?.plan);
    const nextSceneId = readTrimmedString(plan?.id);
    const prevScene = nextSceneId
      ? (prevSceneById.get(nextSceneId) ?? null)
      : asRecord(prevScenes[i]);
    const sceneTitle = readTrimmedString(plan?.nameVi) || readTrimmedString(nextScene?.nameVi);
    const titleSuffix = sceneTitle ? ` (${sceneTitle})` : "";

    for (const target of sceneTargets) {
      const nextPath = target.readPath(nextScene);
      const prevPath = target.readPath(prevScene);
      if (nextPath && nextPath !== prevPath) {
        recorded.push(
          recordOfficeApproval({
            ownerId,
            projectId,
            projectName,
            kind: target.kind,
            label: `${target.prefix} Cảnh ${i + 1}${titleSuffix}`,
          }),
        );
      }
    }
  }

  return recorded;
}

interface MuseInfoRow {
  id: string;
  recipient: string;
  name: string;
  last_claim_at: string | null;
  setup_done: number;
  created_at: string;
  token_rotated_at: string | null;
  reported_status: string | null;
  reported_at: string | null;
}

interface LinkedResultFile {
  url?: string;
  name?: string;
  mime?: string;
}

type ConnectionState = "live" | "standby" | "offline";
type LiveStatus =
  | "sleeping"
  | "idle_awake"
  | "receiving"
  | "working"
  | "presenting"
  | "briefing"
  | "assigning"
  | "thinking"
  | "speaking"
  | "error";
type ActivityState = "working" | "receiving" | "presenting" | "offline" | "idle";
type BubbleKind = "assign" | "receive" | "work" | "present" | "error" | "chat";

interface MemberChatActivity {
  action?: string;
  liveStatus?: LiveStatus;
  bubbleText: string | null;
  bubbleKind: BubbleKind | null;
  eventId: string | null;
}

function cleanBubbleText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function extractPromptSnippet(rawParams: string | null): string {
  if (!rawParams) return "";
  try {
    const parsed = JSON.parse(rawParams) as Record<string, unknown>;
    const prompt = typeof parsed.prompt === "string" ? parsed.prompt : "";
    return cleanBubbleText(prompt);
  } catch {
    return "";
  }
}

function computeConnectionState(muse: MuseInfoRow | undefined, nowMs: number): ConnectionState {
  if (!muse) return "offline";
  if (muse.reported_status && muse.reported_at) {
    if (!(nowMs - Date.parse(muse.reported_at) <= LIVE_THRESHOLD_MS)) return "offline";
    const status = muse.reported_status.toLowerCase();
    if (status === "live") return "live";
    return status === "offline" || status === "error" ? "offline" : "standby";
  }
  const claim = Date.parse(muse.last_claim_at ?? "");
  const rotated = Date.parse(muse.token_rotated_at ?? "");
  if (Number.isFinite(rotated) && (!Number.isFinite(claim) || rotated > claim)) return "standby";
  return nowMs - claim <= LIVE_THRESHOLD_MS ? "live" : "offline";
}

function parseRecipients(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    }
  } catch {
    // ignore malformed JSON
  }
  return [];
}

function parseZonesJson(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatOfficeRoom(room: OfficeRoomRow) {
  return {
    ...room,
    briefing_active: Boolean(room.briefing_active),
    sound_enabled: Boolean(room.sound_enabled),
    zones: parseZonesJson(room.zones_json),
  };
}

function toHandle(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "agent";
}

function nextAvailableSlot(used: Set<number>): number {
  let slot = 0;
  while (used.has(slot)) {
    slot += 1;
  }
  used.add(slot);
  return slot;
}

function resolveMuseByRef(
  ref: string,
  ownerId: string,
): { id: string; recipient: string; name: string } | undefined {
  const clean = ref.trim();
  if (!clean) return undefined;
  return db
    .prepare(
      `SELECT id, recipient, name
       FROM relay_muses
       WHERE (LOWER(recipient) = LOWER(?) OR LOWER(id) = LOWER(?))
         AND owner_id = ?
       LIMIT 1`,
    )
    .get(clean, clean, ownerId) as { id: string; recipient: string; name: string } | undefined;
}

function resolveResultFile(fileRef: string, ownerId: string): LinkedResultFile {
  const parsedGw = parseGatewayFilePath(fileRef);
  if (parsedGw) {
    const record = getGatewayFileForOwner(fileRef, ownerId);
    if (record) {
      const url = buildGatewayApiProxyUrl(record.id);
      return {
        ...(url ? { url } : {}),
        name: record.filename,
        mime: record.mime_type,
      };
    }
    return { name: parsedGw.filename };
  }
  if (/^(https?:\/\/|\/)/i.test(fileRef)) {
    return {
      url: fileRef,
      name: fileRef.split("/").pop() || fileRef,
    };
  }
  return { name: fileRef };
}

function parseLinkedResult(
  row: { status: string; output: string | null; error: string | null } | undefined,
  ownerId: string,
) {
  if (!row) {
    return {
      linked_result: null,
      result_output: null as string | null,
      result_files: [] as LinkedResultFile[],
    };
  }

  let text: string | null = null;
  let notes: string | null = null;
  const files: LinkedResultFile[] = [];

  if (typeof row.output === "string" && row.output.length > 0) {
    try {
      const parsed = JSON.parse(row.output) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.text === "string") {
          text = obj.text;
        }
        if (typeof obj.notes === "string") {
          notes = obj.notes;
        }
        if (Array.isArray(obj.file_paths)) {
          for (const fp of obj.file_paths) {
            if (typeof fp === "string" && fp.trim().length > 0) {
              files.push(resolveResultFile(fp.trim(), ownerId));
            }
          }
        } else if (Array.isArray(obj.files)) {
          for (const item of obj.files) {
            if (typeof item === "string" && item.trim().length > 0) {
              files.push(resolveResultFile(item.trim(), ownerId));
            } else if (item && typeof item === "object" && !Array.isArray(item)) {
              const rec = item as Record<string, unknown>;
              files.push({
                ...(typeof rec.url === "string" ? { url: rec.url } : {}),
                ...(typeof rec.name === "string" ? { name: rec.name } : {}),
                ...(typeof rec.mime === "string" ? { mime: rec.mime } : {}),
              });
            }
          }
        }
      } else {
        text = row.output;
      }
    } catch {
      text = row.output;
    }
  }

  return {
    linked_result: {
      status: row.status,
      output: {
        text,
        notes,
        files,
      },
      error: row.error ?? null,
    },
    result_output: row.output ?? null,
    result_files: files,
  };
}

function ensureProvisionedRoom(project: ToolProjectRow, ownerId: string): OfficeRoomRow {
  const now = new Date().toISOString();
  let room = db
    .prepare("SELECT * FROM office_rooms WHERE project_id = ? AND owner_id = ?")
    .get(project.id, ownerId) as OfficeRoomRow | undefined;

  if (!room) {
    const defaultZones = JSON.stringify(DEFAULT_OFFICE_ZONES);
    db.prepare(
      `INSERT INTO office_rooms
       (project_id, owner_id, room_title, conversation_id, briefing_active, sound_enabled, approved_docs_count, zones_json, updated_at)
       VALUES (?, ?, ?, NULL, 0, 1, 0, ?, ?)`,
    ).run(project.id, ownerId, project.name || "Agent Office 3D", defaultZones, now);

    room = db
      .prepare("SELECT * FROM office_rooms WHERE project_id = ? AND owner_id = ?")
      .get(project.id, ownerId) as OfficeRoomRow;
  }

  const existingMembers = db
    .prepare("SELECT * FROM office_members WHERE project_id = ? AND owner_id = ?")
    .all(project.id, ownerId) as OfficeMemberRow[];

  const hasOpenai = existingMembers.some((m) => m.member_kind === "openai");
  const hasMuse = existingMembers.some((m) => m.member_kind === "muse");
  const recipients = !hasMuse ? parseRecipients(project.muse_recipients_json) : [];
  const shouldProvisionDirector = !hasOpenai && Boolean(project.openai_agent_id);
  const shouldProvisionMuses = !hasMuse && recipients.length > 0;

  if (shouldProvisionDirector || shouldProvisionMuses) {
    const usedDeskSlots = new Set(existingMembers.map((m) => m.desk_slot));
    const usedBunkSlots = new Set(existingMembers.map((m) => m.bunk_slot));

    const insertMember = db.prepare(
      `INSERT INTO office_members
       (id, project_id, owner_id, member_kind, member_ref, display_name, login_handle, role_label, zone_id, avatar_color, desk_slot, bunk_slot, mood_state, mood_until, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'neutral', NULL, 1, ?)`,
    );

    const provisionTx = db.transaction(() => {
      if (shouldProvisionDirector && project.openai_agent_id) {
        const oa = db
          .prepare("SELECT id, name FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ?")
          .get(project.openai_agent_id.toLowerCase(), ownerId) as
          | { id: string; name: string }
          | undefined;
        if (oa) {
          insertMember.run(
            randomUUID(),
            project.id,
            ownerId,
            "openai",
            oa.id,
            oa.name,
            toHandle(oa.name),
            "Director",
            "meeting",
            "#f59e0b",
            nextAvailableSlot(usedDeskSlots),
            nextAvailableSlot(usedBunkSlots),
            now,
          );
        }
      }

      if (shouldProvisionMuses) {
        recipients.forEach((museRef, idx) => {
          const muse = resolveMuseByRef(museRef, ownerId);
          const canonicalRef = muse ? muse.recipient.toLowerCase() : museRef.trim().toLowerCase();
          const displayName = muse?.name ?? `Agent ${idx + 1}`;
          insertMember.run(
            randomUUID(),
            project.id,
            ownerId,
            "muse",
            canonicalRef,
            displayName,
            toHandle(displayName),
            "Specialist",
            "workroom",
            AVATAR_PALETTE[idx % AVATAR_PALETTE.length]!,
            nextAvailableSlot(usedDeskSlots),
            nextAvailableSlot(usedBunkSlots),
            now,
          );
        });
      }
    });
    provisionTx.immediate();
  }

  return room;
}

function syncLinkedTasks(projectId: string, ownerId: string): void {
  const linkedTasks = db
    .prepare(
      `SELECT id, status, total_count, linked_message_id
       FROM office_tasks
       WHERE project_id = ? AND owner_id = ? AND linked_message_id IS NOT NULL
         AND status IN ('working', 'waiting')`,
    )
    .all(projectId, ownerId) as Array<{
    id: string;
    status: string;
    total_count: number;
    linked_message_id: string;
  }>;

  if (linkedTasks.length === 0) return;

  const now = new Date().toISOString();
  const findMsg = db.prepare(
    "SELECT status FROM relay_messages WHERE id = ? AND owner_id = ?",
  );
  const updateTask = db.prepare(
    "UPDATE office_tasks SET status = ?, done_count = ?, updated_at = ? WHERE id = ?",
  );

  for (const t of linkedTasks) {
    const msg = findMsg.get(t.linked_message_id, ownerId) as { status: string } | undefined;
    if (!msg) continue;
    if (msg.status === "done") {
      updateTask.run("needs_approval", t.total_count, now, t.id);
    } else if (msg.status === "failed") {
      updateTask.run("blocked", 0, now, t.id);
    }
  }
}

function parseJsonArraySafe(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface RecentRelayMessageRow {
  id: string;
  recipient: string;
  action: string;
  params: string | null;
  status: string;
  created_at: string;
  expires_at_unix: number;
  claim_expires_at: string | null;
  result_status: string | null;
  result_output: string | null;
  result_error: string | null;
  result_created_at: string | null;
}

interface CinemaManagerProgressRow {
  progress_json: string | null;
  state_json?: string | null;
}

interface OpenAIMessageSummaryRow {
  id: string;
  role: string;
  agent_name: string;
  content: string;
  status: string;
  created_at: string;
}

/** Load all Muses belonging to an owner ordered deterministically by creation time and name. */
function loadOwnerMuses(ownerId: string) {
  const muses = db
    .prepare(
      `SELECT m.id, m.recipient, m.name, m.last_claim_at, m.setup_done, m.created_at,
              m.token_rotated_at, status.status AS reported_status, status.at AS reported_at
       FROM relay_muses m
       LEFT JOIN relay_reported_status status ON status.muse_id = m.id
       WHERE m.owner_id = ?
       ORDER BY m.created_at ASC, m.name ASC`,
    )
    .all(ownerId) as MuseInfoRow[];
  const museMap = new Map<string, MuseInfoRow>();
  const museNameByRecipient = new Map<string, string>();
  for (const m of muses) {
    museMap.set(m.recipient.toLowerCase(), m);
    museMap.set(m.id.toLowerCase(), m);
    museNameByRecipient.set(m.recipient.toLowerCase(), m.name);
  }
  return { muses, museMap, museNameByRecipient };
}

/** Compute live per-Muse activity and receiving target names from running managers and relay messages. */
function computeMuseActivity(args: {
  ownerId: string;
  runningManagers: CinemaManagerProgressRow[];
  recentMsgs: RecentRelayMessageRow[];
  museNameByRecipient: Map<string, string>;
  nowMs: number;
}): {
  museActivity: Map<string, MemberChatActivity>;
  receivingTargets: string[];
  activeJobsCount: Map<string, number>;
} {
  const { ownerId, runningManagers, recentMsgs, museNameByRecipient, nowMs } = args;
  const museActivity = new Map<string, MemberChatActivity>();
  const activeJobsCount = new Map<string, number>();
  const seenJobIdsByMuse = new Map<string, Set<string>>();
  const setMuseActivity = (recipientLower: string, next: MemberChatActivity) => {
    if (!museActivity.has(recipientLower)) {
      museActivity.set(recipientLower, next);
    }
  };
  const recordActiveJob = (recipientLower: string, jobId: string | undefined) => {
    if (!recipientLower) return;
    let seen = seenJobIdsByMuse.get(recipientLower);
    if (!seen) {
      seen = new Set<string>();
      seenJobIdsByMuse.set(recipientLower, seen);
    }
    if (jobId) {
      if (seen.has(jobId)) return;
      seen.add(jobId);
    }
    activeJobsCount.set(recipientLower, (activeJobsCount.get(recipientLower) ?? 0) + 1);
  };

  // 1. Inspect running CinemaManager active jobs & pending QA
  const findJobMessage = db.prepare(
    `SELECT m.action, m.params, m.status, m.created_at, m.expires_at_unix,
            m.claim_expires_at, r.status AS result_status
     FROM relay_messages m
     LEFT JOIN relay_results r ON r.message_id = m.id
     WHERE m.id = ? AND m.owner_id = ?`,
  );

  const jobTimeoutByMessageId = new Map<string, number>();

  for (const manager of runningManagers) {
    if (!manager.progress_json) continue;
    const managerJobTimeoutMs = resolveProjectJobWaitTimeoutMs(manager.state_json);
    try {
      const progress = JSON.parse(manager.progress_json) as {
        jobs?: Record<string, { id?: string; recipient?: string; prompt?: string; startedAt?: number }>;
        pendingQa?: Record<string, { id?: string; recipient?: string; prompt?: string }>;
      };
      if (progress.jobs && typeof progress.jobs === "object") {
        for (const job of Object.values(progress.jobs)) {
          const rec = typeof job.recipient === "string" ? job.recipient.trim().toLowerCase() : "";
          if (!rec) continue;
          const jobId = typeof job.id === "string" && job.id.trim() ? job.id.trim() : undefined;
          if (jobId) {
            jobTimeoutByMessageId.set(jobId, managerJobTimeoutMs);
          }
          const message = findJobMessage.get(job.id ?? "", ownerId) as
            | (Parameters<typeof hasActiveLease>[0] & { action: string; params: string | null })
            | undefined;
          if (!message || isStandbyMessage(message.action, message.params) || !hasActiveLease(message, nowMs, managerJobTimeoutMs)) continue;
          recordActiveJob(rec, jobId);
          const ageMs = typeof job.startedAt === "number" ? nowMs - job.startedAt : 999_999;
          const isBrandNew = ageMs >= 0 && ageMs < 6_000;
          const snippet = cleanBubbleText(String(job.prompt || "Xử lý tác vụ"));
          setMuseActivity(rec, {
            liveStatus: isBrandNew ? "receiving" : "working",
            action: message.action,
            bubbleText: isBrandNew ? `📩 Nhận việc: ${snippet}` : `💻 ${snippet}`,
            bubbleKind: isBrandNew ? "receive" : "work",
            eventId: job.id ? `job-${job.id}` : null,
          });
        }
      }
      if (progress.pendingQa && typeof progress.pendingQa === "object") {
        for (const qa of Object.values(progress.pendingQa)) {
          const rec = typeof qa.recipient === "string" ? qa.recipient.trim().toLowerCase() : "";
          if (!rec) continue;
          const qaId = typeof qa.id === "string" && qa.id.trim() ? qa.id.trim() : undefined;
          recordActiveJob(rec, qaId);
          setMuseActivity(rec, {
            liveStatus: "presenting",
            bubbleText: "✅ Trình kết quả chờ duyệt",
            bubbleKind: "present",
            eventId: qa.id ? `qa-${qa.id}` : null,
          });
        }
      }
    } catch {
      // ignore malformed progress_json
    }
  }

  // 2. Inspect recent non-standby relay_messages
  // Priority: processing > pending > recent done > recent failed
  const receivingTargets: string[] = [];
  for (const msg of recentMsgs) {
    const rec = msg.recipient.trim().toLowerCase();
    if (
      !isStandbyMessage(msg.action, msg.params) &&
      msg.status === "processing" &&
      hasActiveLease(msg, nowMs, jobTimeoutByMessageId.get(msg.id))
    ) {
      recordActiveJob(rec, msg.id);
      const snippet = extractPromptSnippet(msg.params) || `Đang xử lý (${msg.action})`;
      setMuseActivity(rec, {
        liveStatus: "working",
        action: msg.action,
        bubbleText: `💻 ${snippet}`,
        bubbleKind: "work",
        eventId: `msg-${msg.id}`,
      });
    }
  }
  for (const msg of recentMsgs) {
    const rec = msg.recipient.trim().toLowerCase();
    if (
      !isStandbyMessage(msg.action, msg.params) &&
      msg.status === "pending" &&
      hasActiveLease(msg, nowMs, jobTimeoutByMessageId.get(msg.id))
    ) {
      recordActiveJob(rec, msg.id);
      const snippet = extractPromptSnippet(msg.params) || "Việc mới";
      const mName = museNameByRecipient.get(rec);
      if (mName && !receivingTargets.includes(mName)) receivingTargets.push(mName);
      setMuseActivity(rec, {
        liveStatus: "receiving",
        action: msg.action,
        bubbleText: `📩 Nhận việc: ${snippet}`,
        bubbleKind: "receive",
        eventId: `msg-${msg.id}`,
      });
    }
  }
  for (const msg of recentMsgs) {
    if (isStandbyMessage(msg.action, msg.params)) continue;
    const rec = msg.recipient.trim().toLowerCase();
    const resMs = msg.result_created_at
      ? Date.parse(msg.result_created_at)
      : Date.parse(msg.created_at);
    if (!Number.isFinite(resMs) || nowMs - resMs > RECENT_RESULT_WINDOW_MS) continue;
    if (msg.status === "done") {
      const parsedRes = parseLinkedResult(
        msg.result_status
          ? { status: msg.result_status, output: msg.result_output, error: msg.result_error }
          : undefined,
        ownerId,
      );
      const replySnippet =
        parsedRes.linked_result?.output?.text ||
        parsedRes.linked_result?.output?.notes ||
        (parsedRes.result_files.length > 0
          ? `Xong ${parsedRes.result_files.length} tệp`
          : "Hoàn thành!");
      setMuseActivity(rec, {
        liveStatus: "presenting",
        bubbleText: `✅ ${replySnippet}`,
        bubbleKind: "present",
        eventId: `done-${msg.id}`,
      });
    } else if (msg.status === "failed") {
      const errSnippet = msg.result_error || "Thất bại";
      setMuseActivity(rec, {
        liveStatus: "error",
        bubbleText: `⚠️ ${errSnippet}`,
        bubbleKind: "error",
        eventId: `err-${msg.id}`,
      });
    }
  }

  return { museActivity, receivingTargets, activeJobsCount };
}

/** Compute Director live activity and active agent name from recent OpenAI messages and assignments. */
function computeDirectorActivity(
  oaiMsgs: OpenAIMessageSummaryRow[],
  receivingTargets: string[],
  nowMs: number,
): { activity: MemberChatActivity; agentName: string | null } {
  let activity: MemberChatActivity = {
    bubbleText: null,
    bubbleKind: null,
    eventId: null,
  };
  let agentName: string | null = null;

  const pendingAgent = oaiMsgs.find((m) => m.role === "agent" && m.status === "pending");
  const latestAgent = oaiMsgs.find((m) => m.role === "agent" && m.status === "done");
  const latestOwner = oaiMsgs.find((m) => m.role === "owner");

  if (pendingAgent) {
    agentName = pendingAgent.agent_name;
    activity = {
      liveStatus: "thinking",
      bubbleText: "🤔 Đang soạn lệnh...",
      bubbleKind: "chat",
      eventId: `oai-pending-${pendingAgent.id}`,
    };
  } else if (latestAgent) {
    const ageMs = nowMs - Date.parse(latestAgent.created_at);
    if (Number.isFinite(ageMs) && ageMs <= RECENT_CHAT_WINDOW_MS) {
      const isAssignment =
        receivingTargets.length > 0 ||
        /@\S+|giao việc|→/i.test(latestAgent.content);
      const snippet = cleanBubbleText(latestAgent.content);
      agentName = latestAgent.agent_name;
      activity = {
        liveStatus: isAssignment ? "assigning" : "speaking",
        bubbleText: isAssignment ? `📋 ${snippet}` : `💬 ${snippet}`,
        bubbleKind: isAssignment ? "assign" : "chat",
        eventId: `oai-${latestAgent.id}`,
      };
    }
  }

  if (!activity.liveStatus && receivingTargets.length > 0) {
    agentName = latestAgent?.agent_name ?? "Director";
    activity = {
      liveStatus: "assigning",
      bubbleText: `📋 Giao việc → ${cleanBubbleText(receivingTargets.join(", "))}`,
      bubbleKind: "assign",
      eventId: `assign-${receivingTargets.join(",")}`,
    };
  } else if (!activity.liveStatus && latestOwner) {
    const ownerAge = nowMs - Date.parse(latestOwner.created_at);
    if (Number.isFinite(ownerAge) && ownerAge <= 10_000 && /@\S+/.test(latestOwner.content)) {
      agentName = latestAgent?.agent_name ?? "Director";
      activity = {
        liveStatus: "assigning",
        bubbleText: `📋 ${cleanBubbleText(latestOwner.content)}`,
        bubbleKind: "assign",
        eventId: `owner-assign-${latestOwner.id}`,
      };
    }
  }

  return { activity, agentName };
}

function computeActivityState(liveStatus: LiveStatus): ActivityState {
  if (liveStatus === "working") return "working";
  if (liveStatus === "receiving") return "receiving";
  if (liveStatus === "presenting") return "presenting";
  if (liveStatus === "sleeping") return "offline";
  return "idle";
}

/** Enrich a Muse member with live connection, sleep, task, and relay activity state. */
function enrichMusePresence(args: {
  muse: MuseInfoRow | undefined;
  recipientRef: string;
  museActivity: Map<string, MemberChatActivity>;
  activeJobsCount?: number;
  nowMs: number;
  memberTasks?: OfficeTaskRow[];
  briefingActive?: boolean;
}) {
  const {
    muse,
    recipientRef,
    museActivity,
    activeJobsCount = 0,
    nowMs,
    memberTasks = [],
    briefingActive = false,
  } = args;
  const recipientKey = (muse?.recipient || recipientRef || "").toLowerCase();
  const connection_state: ConnectionState = computeConnectionState(muse, nowMs);
  const muse_online = connection_state !== "offline";
  const setup_done = Boolean(muse?.setup_done);
  const last_claim_at = muse?.last_claim_at ?? null;
  const presentingTask = memberTasks.find((t) => t.status === "needs_approval");
  const workingTask = memberTasks.find((t) => t.status === "working");
  const activeTaskCount = memberTasks.filter(
    (t) => t.status === "working" || t.status === "needs_approval",
  ).length;
  const active_jobs_count = Math.max(0, activeJobsCount, activeTaskCount);
  const chatAct = museActivity.get(recipientKey);

  let live_status: LiveStatus;
  let bubble_text: string | null = chatAct?.bubbleText ?? null;
  let bubble_kind: BubbleKind | null = chatAct?.bubbleKind ?? null;
  let event_id: string | null = chatAct?.eventId ?? null;

  if (chatAct?.liveStatus) {
    live_status = chatAct.liveStatus;
  } else if (presentingTask) {
    live_status = "presenting";
    bubble_text = bubble_text ?? `✅ ${cleanBubbleText(presentingTask.title)}`;
    bubble_kind = bubble_kind ?? "present";
    event_id = event_id ?? `task-pres-${presentingTask.id}`;
  } else if (workingTask) {
    live_status = "working";
    bubble_text = bubble_text ?? `💻 ${cleanBubbleText(workingTask.title)}`;
    bubble_kind = bubble_kind ?? "work";
    event_id = event_id ?? `task-work-${workingTask.id}`;
  } else if (briefingActive) {
    live_status = "briefing";
  } else if (connection_state !== "live") {
    live_status = "sleeping";
  } else {
    live_status = "idle_awake";
  }

  return {
    connection_state,
    muse_online,
    setup_done,
    last_claim_at,
    live_status,
    activity_state: computeActivityState(live_status),
    active_jobs_count,
    active_action: chatAct?.liveStatus ? chatAct.action ?? null : workingTask?.task_type ?? null,
    bubble_text,
    bubble_kind,
    event_id,
  };
}

/** Build fleet-wide Director summary when recent/pending OpenAI or dispatch activity exists. */
function buildFleetDirector(
  ownerId: string,
  receivingTargets: string[],
  nowMs: number,
  manualBossName: string | null = null,
) {
  if (manualBossName) {
    if (receivingTargets.length === 0) {
      return null;
    }
    return {
      id: "__fleet_director__",
      project_id: "fleet",
      owner_id: ownerId,
      member_kind: "human" as const,
      member_ref: toHandle(manualBossName),
      display_name: manualBossName,
      agent_name: manualBossName,
      login_handle: toHandle(manualBossName),
      role_label: "Director",
      zone_id: "meeting",
      avatar_color: "#f59e0b",
      desk_slot: 0,
      bunk_slot: 0,
      mood_state: "neutral",
      mood_until: null,
      is_active: true,
      created_at: new Date(nowMs).toISOString(),
      connection_state: "live" as ConnectionState,
      muse_online: true,
      setup_done: true,
      last_claim_at: null,
      live_status: "assigning" as LiveStatus,
      activity_state: "idle" as ActivityState,
      bubble_text: `📋 Giao việc → ${cleanBubbleText(receivingTargets.join(", "))}`,
      bubble_kind: "assign" as BubbleKind,
      event_id: `assign-${receivingTargets.join(",")}`,
    };
  }

  const oaiMsgs = db
    .prepare(
      `SELECT id, role, agent_name, content, status, created_at
       FROM relay_openai_messages
       WHERE owner_id = ?
       ORDER BY created_at DESC
       LIMIT 8`,
    )
    .all(ownerId) as OpenAIMessageSummaryRow[];

  const { activity, agentName } = computeDirectorActivity(oaiMsgs, receivingTargets, nowMs);
  if (!activity.liveStatus || !agentName) {
    return null;
  }

  return {
    id: "__fleet_director__",
    project_id: "fleet",
    owner_id: ownerId,
    member_kind: "openai" as const,
    member_ref: toHandle(agentName),
    display_name: agentName,
    agent_name: agentName,
    login_handle: toHandle(agentName),
    role_label: "Director",
    zone_id: "meeting",
    avatar_color: "#f59e0b",
    desk_slot: 0,
    bunk_slot: 0,
    mood_state: "neutral",
    mood_until: null,
    is_active: true,
    created_at: new Date(nowMs).toISOString(),
    connection_state: "live" as ConnectionState,
    muse_online: true,
    setup_done: true,
    last_claim_at: null,
    live_status: activity.liveStatus,
    activity_state: computeActivityState(activity.liveStatus),
    bubble_text: activity.bubbleText,
    bubble_kind: activity.bubbleKind,
    event_id: activity.eventId,
  };
}

export interface OfficeFleetGuest {
  id: string;
  name: string;
  project_id: string | null;
}

interface FleetProjectContextRow {
  id: string;
  name: string;
  openai_agent_id: string | null;
  updated_at: string;
  created_at: string;
  manager_enabled: number;
  manager_status: string;
  primary_llm_name: string | null;
}

interface GroupGuestQueryRow {
  id: string;
  name: string;
  project_id: string | null;
}

function loadOwnerGroupGuests(ownerId: string): OfficeFleetGuest[] {
  const rows = db
    .prepare(
      `SELECT
         g.id,
         g.name,
         COALESCE(
           (SELECT cm.project_id
            FROM relay_cinema_managers cm
            WHERE cm.group_id = g.id AND cm.owner_id = g.owner_id
            LIMIT 1),
           (SELECT dpg.project_id
            FROM relay_desk_project_groups dpg
            WHERE dpg.group_id = g.id
            LIMIT 1),
           (SELECT c.project_id
            FROM relay_conversations c
            WHERE c.group_id = g.id AND c.owner_id = g.owner_id
            ORDER BY c.created_at ASC
            LIMIT 1)
         ) AS project_id
       FROM relay_groups g
       WHERE g.owner_id = ?
       ORDER BY g.created_at ASC, g.id ASC`,
    )
    .all(ownerId) as GroupGuestQueryRow[];

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    project_id: row.project_id ?? null,
  }));
}

function resolveFleetControlContext(ownerId: string): {
  projects: Array<{ id: string; name: string }>;
  controlMode: "manual" | "llm";
  bossName: string | null;
  secretaryName: string | null;
} {
  const rows = db
    .prepare(
      `SELECT tp.id, tp.name, tp.openai_agent_id, tp.updated_at, tp.created_at,
              COALESCE(cm.enabled, 0) AS manager_enabled,
              COALESCE(cm.status, 'idle') AS manager_status,
              oa.name AS primary_llm_name
       FROM relay_tool_projects tp
       LEFT JOIN relay_cinema_managers cm
         ON cm.project_id = tp.id AND cm.owner_id = tp.owner_id
       LEFT JOIN relay_agents_openai oa
         ON LOWER(oa.id) = LOWER(tp.openai_agent_id) AND oa.owner_id = tp.owner_id
       WHERE tp.owner_id = ? AND COALESCE(tp.status, 'active') != 'done'
       ORDER BY tp.created_at ASC`,
    )
    .all(ownerId) as FleetProjectContextRow[];

  const projects = rows.map((r) => ({ id: r.id, name: r.name }));
  const runningLlm = rows.some((r) => r.manager_enabled === 1 && r.manager_status === "running");
  const hasEnabledLlm = rows.some((r) => r.manager_enabled === 1);
  const byRecency = [...rows].sort((a, b) => {
    const updCmp = (b.updated_at || "").localeCompare(a.updated_at || "");
    return updCmp !== 0 ? updCmp : (b.created_at || "").localeCompare(a.created_at || "");
  });
  const latestProject = byRecency[0];
  const isManualControl =
    !runningLlm &&
    rows.length > 0 &&
    (!hasEnabledLlm || latestProject?.manager_enabled === 0);

  if (!isManualControl) {
    return {
      projects,
      controlMode: "llm",
      bossName: null,
      secretaryName: null,
    };
  }

  const manualWithLlm = byRecency.find(
    (r) => r.manager_enabled === 0 && typeof r.primary_llm_name === "string" && r.primary_llm_name.trim(),
  );
  const secretaryName = manualWithLlm?.primary_llm_name?.trim() || null;

  return {
    projects,
    controlMode: "manual",
    bossName: env.ownerDisplayName,
    secretaryName,
  };
}

function loadCompanionChatAndActivity(
  projectId: string,
  ownerId: string,
  room: OfficeRoomRow,
  museNameByRecipient: Map<string, string>,
  nowMs: number,
) {
  let manager: Manager | undefined;
  try {
    manager = ensureCinemaManagerConversation(projectId, ownerId, false);
  } catch {
    manager = undefined;
  }

  const conversationId = manager?.conversation_id ?? room.conversation_id ?? null;
  const groupId = manager?.group_id ?? null;

  if (manager?.conversation_id && room.conversation_id !== manager.conversation_id) {
    db.prepare(
      "UPDATE office_rooms SET conversation_id = ?, updated_at = ? WHERE project_id = ? AND owner_id = ?",
    ).run(manager.conversation_id, new Date().toISOString(), projectId, ownerId);
    room.conversation_id = manager.conversation_id;
  }

  let conversation: Record<string, unknown> | null = null;
  let chatProject: Record<string, unknown> | null = null;

  if (conversationId) {
    const convRow = db
      .prepare(
        `SELECT id, project_id, title, mode, group_id, participants, system_prompt, created_at
         FROM relay_conversations
         WHERE id = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(conversationId, ownerId) as
      | {
          id: string;
          project_id: string;
          title: string;
          mode: string;
          group_id: string | null;
          participants: string;
          system_prompt: string | null;
          created_at: string;
        }
      | undefined;

    if (convRow) {
      conversation = {
        id: convRow.id,
        project_id: convRow.project_id,
        title: convRow.title,
        mode: convRow.mode,
        group_id: convRow.group_id,
        participants: parseJsonArraySafe(convRow.participants),
        system_prompt:
          typeof convRow.system_prompt === "string" && convRow.system_prompt.length > 0
            ? convRow.system_prompt
            : null,
        created_at: convRow.created_at,
        is_production: Boolean(manager),
      };

      const projRow = db
        .prepare(
          "SELECT id, name, description, created_at FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1",
        )
        .get(convRow.project_id, ownerId) as
        | { id: string; name: string; description: string; created_at: string }
        | undefined;
      if (projRow) {
        chatProject = projRow;
      }
    }
  }

  const toolStateRow = db
    .prepare("SELECT state_json FROM relay_tool_projects WHERE id = ? AND owner_id = ? LIMIT 1")
    .get(projectId, ownerId) as { state_json: string | null } | undefined;

  const runningManagers: CinemaManagerProgressRow[] =
    manager?.status === "running" && manager.progress_json
      ? [{ progress_json: manager.progress_json, state_json: toolStateRow?.state_json ?? null }]
      : [];

  let recentMsgs: RecentRelayMessageRow[] = [];
  if (conversationId || groupId) {
    const threadNeedle = conversationId ? `%"thread_id":"${conversationId}"%` : "__never__";
    recentMsgs = db
      .prepare(
        `SELECT m.id, m.recipient, m.action, m.params, m.status, m.created_at,
                m.expires_at_unix, m.claim_expires_at,
                r.status AS result_status, r.output AS result_output, r.error AS result_error, r.created_at AS result_created_at
         FROM relay_messages m
         LEFT JOIN relay_group_posts gp ON gp.message_id = m.id
         LEFT JOIN relay_results r ON r.message_id = m.id
         WHERE m.owner_id = ?
           AND (
             (? IS NOT NULL AND gp.group_id = ?)
             OR m.params LIKE ?
           )
         ORDER BY m.created_at DESC
         LIMIT 50`,
      )
      .all(ownerId, groupId, groupId, threadNeedle) as RecentRelayMessageRow[];
  }

  const { museActivity, receivingTargets, activeJobsCount } = computeMuseActivity({
    ownerId,
    runningManagers,
    recentMsgs,
    museNameByRecipient,
    nowMs,
  });

  // Inspect Director (OpenAI) messages in the companion conversation
  let directorActivity: MemberChatActivity = {
    bubbleText: null,
    bubbleKind: null,
    eventId: null,
  };

  if (conversationId) {
    const oaiMsgs = db
      .prepare(
        `SELECT id, role, agent_name, content, status, created_at
         FROM relay_openai_messages
         WHERE conversation_id = ? AND owner_id = ?
         ORDER BY created_at DESC
         LIMIT 8`,
      )
      .all(conversationId, ownerId) as OpenAIMessageSummaryRow[];
    directorActivity = computeDirectorActivity(oaiMsgs, receivingTargets, nowMs).activity;
  }

  return {
    conversation,
    chatProject,
    museActivity,
    activeJobsCount,
    directorActivity,
  };
}

export function registerOfficeRoutes(app: Express): void {
  app.get("/api/office/fleet", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    if (!auth) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const nowMs = Date.now();
    const { muses, museNameByRecipient } = loadOwnerMuses(auth.userId);

    const runningManagers = db
      .prepare(
        `SELECT cm.progress_json, tp.state_json
         FROM relay_cinema_managers cm
         LEFT JOIN relay_tool_projects tp ON tp.id = cm.project_id AND tp.owner_id = cm.owner_id
         WHERE cm.owner_id = ? AND cm.status = 'running'`,
      )
      .all(auth.userId) as CinemaManagerProgressRow[];

    const recentMsgs = db
      .prepare(
        `SELECT m.id, m.recipient, m.action, m.params, m.status, m.created_at,
                m.expires_at_unix, m.claim_expires_at,
                r.status AS result_status, r.output AS result_output, r.error AS result_error, r.created_at AS result_created_at
         FROM relay_messages m
         LEFT JOIN relay_results r ON r.message_id = m.id
         WHERE m.owner_id = ?
         ORDER BY m.created_at DESC
         LIMIT 100`,
      )
      .all(auth.userId) as RecentRelayMessageRow[];

    const { museActivity, receivingTargets, activeJobsCount } = computeMuseActivity({
      ownerId: auth.userId,
      runningManagers,
      recentMsgs,
      museNameByRecipient,
      nowMs,
    });

    const fleetControl = resolveFleetControlContext(auth.userId);
    const projects = fleetControl.projects;
    const guests = loadOwnerGroupGuests(auth.userId);
    const director = buildFleetDirector(
      auth.userId,
      receivingTargets,
      nowMs,
      fleetControl.controlMode === "manual" ? fleetControl.bossName : null,
    );

    const enrichedMembers = muses.map((muse, idx) => ({
      id: muse.id,
      project_id: "fleet",
      owner_id: auth.userId,
      member_kind: "muse" as const,
      member_ref: muse.recipient.toLowerCase(),
      display_name: muse.name,
      login_handle: toHandle(muse.name),
      role_label: "Specialist",
      zone_id: "workroom",
      avatar_color: AVATAR_PALETTE[idx % AVATAR_PALETTE.length]!,
      desk_slot: idx,
      bunk_slot: idx,
      mood_state: "neutral",
      mood_until: null,
      is_active: true,
      created_at: muse.created_at,
      ...enrichMusePresence({
        muse,
        recipientRef: muse.recipient,
        museActivity,
        activeJobsCount: activeJobsCount.get(muse.recipient.toLowerCase()) ?? 0,
        nowMs,
      }),
    }));

    const activeProjectIds = new Set(projects.map((p) => p.id));
    const recentApprovals = getRecentOfficeApprovals(auth.userId, nowMs).filter(
      (ev) => !ev.project_id || activeProjectIds.has(ev.project_id),
    );

    res.json({
      room: {
        project_id: "fleet",
        owner_id: auth.userId,
        room_title: "Agent Office 3D",
        conversation_id: null,
        briefing_active: false,
        sound_enabled: true,
        approved_docs_count: 0,
        zones: DEFAULT_OFFICE_ZONES,
        updated_at: new Date(nowMs).toISOString(),
      },
      projects,
      guests,
      recentApprovals,
      control_mode: fleetControl.controlMode,
      boss_name: fleetControl.bossName,
      secretary_name: fleetControl.secretaryName,
      director,
      members: enrichedMembers,
      tasks: [],
      pendingApprovals: [],
      approvedDocsCount: 0,
      conversation: null,
      chatProject: null,
    });
  });

  app.get("/api/office/rooms/:projectId", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    if (!auth) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const projectId = String(req.params.projectId ?? "");
    const project = db
      .prepare(
        "SELECT id, owner_id, tool_id, name, openai_agent_id, muse_recipients_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?",
      )
      .get(projectId, auth.userId) as ToolProjectRow | undefined;

    if (!project) {
      res.status(404).json({ error: "project_not_found" });
      return;
    }

    const room = ensureProvisionedRoom(project, auth.userId);
    syncLinkedTasks(projectId, auth.userId);

    const members = db
      .prepare(
        "SELECT * FROM office_members WHERE project_id = ? AND owner_id = ? AND is_active = 1 ORDER BY desk_slot ASC, created_at ASC",
      )
      .all(projectId, auth.userId) as OfficeMemberRow[];

    const { museMap, museNameByRecipient } = loadOwnerMuses(auth.userId);

    const tasks = db
      .prepare(
        "SELECT * FROM office_tasks WHERE project_id = ? AND owner_id = ? ORDER BY urgent DESC, created_at DESC",
      )
      .all(projectId, auth.userId) as OfficeTaskRow[];

    const taskStatusesByMember = new Map<string, OfficeTaskRow[]>();
    for (const t of tasks) {
      if (!t.assignee_member_id) continue;
      let list = taskStatusesByMember.get(t.assignee_member_id);
      if (!list) {
        list = [];
        taskStatusesByMember.set(t.assignee_member_id, list);
      }
      list.push(t);
    }

    const nowMs = Date.now();
    const companion = loadCompanionChatAndActivity(
      projectId,
      auth.userId,
      room,
      museNameByRecipient,
      nowMs,
    );

    const enrichedMembers = members.map((m) => {
      const moodActive =
        m.mood_until && Date.parse(m.mood_until) > nowMs ? m.mood_state : "neutral";
      const memberTasks = taskStatusesByMember.get(m.id) ?? [];

      if (m.member_kind === "muse") {
        const muse = m.member_ref ? museMap.get(m.member_ref.toLowerCase()) : undefined;
        const recipientKey = (muse?.recipient || m.member_ref || "").toLowerCase();
        return {
          ...m,
          is_active: Boolean(m.is_active),
          mood_state: moodActive,
          ...enrichMusePresence({
            muse,
            recipientRef: m.member_ref,
            museActivity: companion.museActivity,
            activeJobsCount: companion.activeJobsCount.get(recipientKey) ?? 0,
            nowMs,
            memberTasks,
            briefingActive: Boolean(room.briefing_active),
          }),
        };
      }

      const presentingTask = memberTasks.find((t) => t.status === "needs_approval");
      const workingTask = memberTasks.find((t) => t.status === "working");
      const chatAct = m.member_kind === "openai" ? companion.directorActivity : undefined;

      let live_status: LiveStatus;
      let bubble_text: string | null = chatAct?.bubbleText ?? null;
      let bubble_kind: BubbleKind | null = chatAct?.bubbleKind ?? null;
      let event_id: string | null = chatAct?.eventId ?? null;

      if (m.member_kind === "openai") {
        live_status =
          chatAct?.liveStatus ?? (room.briefing_active ? "briefing" : "idle_awake");
      } else if (presentingTask) {
        live_status = "presenting";
        bubble_text = bubble_text ?? `✅ ${cleanBubbleText(presentingTask.title)}`;
        bubble_kind = bubble_kind ?? "present";
        event_id = event_id ?? `task-pres-${presentingTask.id}`;
      } else if (workingTask) {
        live_status = "working";
        bubble_text = bubble_text ?? `💻 ${cleanBubbleText(workingTask.title)}`;
        bubble_kind = bubble_kind ?? "work";
        event_id = event_id ?? `task-work-${workingTask.id}`;
      } else if (room.briefing_active) {
        live_status = "briefing";
      } else {
        live_status = "idle_awake";
      }

      return {
        ...m,
        is_active: Boolean(m.is_active),
        mood_state: moodActive,
        connection_state: "live" as ConnectionState,
        muse_online: true,
        setup_done: false,
        last_claim_at: null,
        live_status,
        activity_state: computeActivityState(live_status),
        bubble_text,
        bubble_kind,
        event_id,
      };
    });

    const rawDirector = enrichedMembers.find((m) => m.member_kind === "openai") ?? null;
    const roomMgr = db
      .prepare("SELECT enabled FROM relay_cinema_managers WHERE project_id = ? AND owner_id = ? LIMIT 1")
      .get(projectId, auth.userId) as { enabled: number } | undefined;
    const isRoomManual = !roomMgr || roomMgr.enabled !== 1;
    const primaryLlmRow = project.openai_agent_id
      ? (db
          .prepare("SELECT name FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1")
          .get(project.openai_agent_id.toLowerCase(), auth.userId) as { name: string } | undefined)
      : undefined;
    const roomBossName = isRoomManual ? env.ownerDisplayName : null;
    const roomSecretaryName = isRoomManual ? (primaryLlmRow?.name?.trim() || null) : null;
    const director =
      isRoomManual && rawDirector
        ? { ...rawDirector, member_kind: "human" as const, display_name: env.ownerDisplayName }
        : rawDirector;

    const findResult = db.prepare(
      "SELECT status, output, error, created_at FROM relay_results WHERE message_id = ? ORDER BY created_at DESC LIMIT 1",
    );
    const enrichedTasks = tasks.map((t) => {
      const r = t.linked_message_id
        ? (findResult.get(t.linked_message_id) as
            | { status: string; output: string | null; error: string | null; created_at: string }
            | undefined)
        : undefined;
      return {
        ...t,
        urgent: Boolean(t.urgent),
        ...parseLinkedResult(r, auth.userId),
      };
    });

    const pendingApprovals = enrichedTasks.filter((t) => t.status === "needs_approval");

    res.json({
      room: formatOfficeRoom(room),
      control_mode: isRoomManual ? "manual" : "llm",
      boss_name: roomBossName,
      secretary_name: roomSecretaryName,
      director,
      members: enrichedMembers,
      tasks: enrichedTasks,
      pendingApprovals,
      approvedDocsCount: room.approved_docs_count,
      conversation: companion.conversation,
      chatProject: companion.chatProject,
    });
  });

  app.patch(
    "/api/office/rooms/:projectId",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const projectId = String(req.params.projectId ?? "");
      const existing = db
        .prepare("SELECT * FROM office_rooms WHERE project_id = ? AND owner_id = ?")
        .get(projectId, auth.userId) as OfficeRoomRow | undefined;
      if (!existing) {
        res.status(404).json({ error: "room_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const roomTitle =
        typeof body.room_title === "string" && body.room_title.trim()
          ? body.room_title.trim()
          : existing.room_title;
      const soundEnabled =
        typeof body.sound_enabled === "boolean"
          ? body.sound_enabled
            ? 1
            : 0
          : typeof body.sound_enabled === "number"
            ? body.sound_enabled
              ? 1
              : 0
            : existing.sound_enabled;
      const briefingActive =
        typeof body.briefing_active === "boolean"
          ? body.briefing_active
            ? 1
            : 0
          : typeof body.briefing_active === "number"
            ? body.briefing_active
              ? 1
              : 0
            : existing.briefing_active;
      const zonesJson = Array.isArray(body.zones)
        ? JSON.stringify(body.zones)
        : typeof body.zones_json === "string"
          ? body.zones_json
          : existing.zones_json;
      const conversationId =
        body.conversation_id === null
          ? null
          : typeof body.conversation_id === "string"
            ? body.conversation_id
            : existing.conversation_id;

      const now = new Date().toISOString();
      db.prepare(
        `UPDATE office_rooms
         SET room_title = ?, sound_enabled = ?, briefing_active = ?, zones_json = ?, conversation_id = ?, updated_at = ?
         WHERE project_id = ? AND owner_id = ?`,
      ).run(
        roomTitle,
        soundEnabled,
        briefingActive,
        zonesJson,
        conversationId,
        now,
        projectId,
        auth.userId,
      );

      const updated = db
        .prepare("SELECT * FROM office_rooms WHERE project_id = ? AND owner_id = ?")
        .get(projectId, auth.userId) as OfficeRoomRow;
      res.json({ room: formatOfficeRoom(updated) });
    },
  );

  app.post(
    "/api/office/rooms/:projectId/members",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const projectId = String(req.params.projectId ?? "");
      const project = db
        .prepare("SELECT id FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
        .get(projectId, auth.userId) as { id: string } | undefined;
      if (!project) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const memberKind = body.member_kind;
      if (memberKind !== "muse" && memberKind !== "openai" && memberKind !== "human") {
        res.status(400).json({ error: "invalid_member_kind" });
        return;
      }
      const displayName =
        typeof body.display_name === "string" && body.display_name.trim()
          ? body.display_name.trim()
          : "";
      if (!displayName) {
        res.status(400).json({ error: "display_name_required" });
        return;
      }

      const activeSlots = db
        .prepare(
          "SELECT desk_slot, bunk_slot FROM office_members WHERE project_id = ? AND owner_id = ? AND is_active = 1",
        )
        .all(projectId, auth.userId) as Array<{ desk_slot: number; bunk_slot: number }>;
      const usedDesk = new Set(activeSlots.map((s) => s.desk_slot));
      const usedBunk = new Set(activeSlots.map((s) => s.bunk_slot));
      const defaultDeskSlot = nextAvailableSlot(usedDesk);
      const defaultBunkSlot = nextAvailableSlot(usedBunk);

      const rawMemberRef = typeof body.member_ref === "string" ? body.member_ref.trim() : "";
      const resolvedMuse =
        memberKind === "muse" && rawMemberRef
          ? resolveMuseByRef(rawMemberRef, auth.userId)
          : undefined;
      const memberRef = resolvedMuse ? resolvedMuse.recipient.toLowerCase() : rawMemberRef;

      const deskSlot =
        typeof body.desk_slot === "number" && Number.isFinite(body.desk_slot)
          ? Math.max(0, Math.floor(body.desk_slot))
          : defaultDeskSlot;
      const bunkSlot =
        typeof body.bunk_slot === "number" && Number.isFinite(body.bunk_slot)
          ? Math.max(0, Math.floor(body.bunk_slot))
          : defaultBunkSlot;

      const id = randomUUID();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO office_members
         (id, project_id, owner_id, member_kind, member_ref, display_name, login_handle, role_label, zone_id, avatar_color, desk_slot, bunk_slot, mood_state, mood_until, is_active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'neutral', NULL, 1, ?)`,
      ).run(
        id,
        projectId,
        auth.userId,
        memberKind,
        memberRef,
        displayName,
        typeof body.login_handle === "string" && body.login_handle.trim()
          ? body.login_handle.trim()
          : toHandle(displayName),
        typeof body.role_label === "string"
          ? body.role_label
          : memberKind === "openai"
            ? "Director"
            : "Specialist",
        typeof body.zone_id === "string"
          ? body.zone_id
          : memberKind === "openai"
            ? "meeting"
            : "workroom",
        typeof body.avatar_color === "string"
          ? body.avatar_color
          : AVATAR_PALETTE[deskSlot % AVATAR_PALETTE.length]!,
        deskSlot,
        bunkSlot,
        now,
      );

      const member = db
        .prepare("SELECT * FROM office_members WHERE id = ?")
        .get(id) as OfficeMemberRow;
      res.status(201).json({
        member: {
          ...member,
          is_active: Boolean(member.is_active),
        },
      });
    },
  );

  app.patch(
    "/api/office/members/:memberId",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const memberId = String(req.params.memberId ?? "");
      const existing = db
        .prepare("SELECT * FROM office_members WHERE id = ? AND owner_id = ?")
        .get(memberId, auth.userId) as OfficeMemberRow | undefined;
      if (!existing) {
        res.status(404).json({ error: "member_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      db.prepare(
        `UPDATE office_members
         SET display_name = ?, login_handle = ?, role_label = ?, zone_id = ?, avatar_color = ?,
             desk_slot = ?, bunk_slot = ?, is_active = ?
         WHERE id = ? AND owner_id = ?`,
      ).run(
        typeof body.display_name === "string" && body.display_name.trim()
          ? body.display_name.trim()
          : existing.display_name,
        typeof body.login_handle === "string" ? body.login_handle : existing.login_handle,
        typeof body.role_label === "string" ? body.role_label : existing.role_label,
        typeof body.zone_id === "string" ? body.zone_id : existing.zone_id,
        typeof body.avatar_color === "string" ? body.avatar_color : existing.avatar_color,
        typeof body.desk_slot === "number" ? body.desk_slot : existing.desk_slot,
        typeof body.bunk_slot === "number" ? body.bunk_slot : existing.bunk_slot,
        typeof body.is_active === "number"
          ? body.is_active
          : typeof body.is_active === "boolean"
            ? body.is_active
              ? 1
              : 0
            : existing.is_active,
        memberId,
        auth.userId,
      );

      const updated = db
        .prepare("SELECT * FROM office_members WHERE id = ?")
        .get(memberId) as OfficeMemberRow;
      res.json({
        member: {
          ...updated,
          is_active: Boolean(updated.is_active),
        },
      });
    },
  );

  app.delete("/api/office/members/:memberId", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    if (!auth) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const memberId = String(req.params.memberId ?? "");
    const existing = db
      .prepare("SELECT id FROM office_members WHERE id = ? AND owner_id = ?")
      .get(memberId, auth.userId);
    if (!existing) {
      res.status(404).json({ error: "member_not_found" });
      return;
    }

    if (req.query.hard === "1") {
      db.prepare("DELETE FROM office_members WHERE id = ? AND owner_id = ?").run(
        memberId,
        auth.userId,
      );
    } else {
      db.prepare("UPDATE office_members SET is_active = 0 WHERE id = ? AND owner_id = ?").run(
        memberId,
        auth.userId,
      );
    }
    res.json({ ok: true });
  });

  app.post(
    "/api/office/rooms/:projectId/tasks",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const projectId = String(req.params.projectId ?? "");
      const project = db
        .prepare("SELECT id FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
        .get(projectId, auth.userId) as { id: string } | undefined;
      if (!project) {
        res.status(404).json({ error: "project_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const title =
        typeof body.title === "string" && body.title.trim() ? body.title.trim() : "";
      const assigneeMemberId =
        typeof body.assignee_member_id === "string" ? body.assignee_member_id : "";

      if (!title || !assigneeMemberId) {
        res.status(400).json({ error: "title_and_assignee_required" });
        return;
      }

      const assignee = db
        .prepare("SELECT * FROM office_members WHERE id = ? AND project_id = ? AND owner_id = ?")
        .get(assigneeMemberId, projectId, auth.userId) as OfficeMemberRow | undefined;
      if (!assignee) {
        res.status(404).json({ error: "assignee_not_found" });
        return;
      }

      let linkedMessageId: string | null = null;
      const shouldDispatch =
        body.dispatch_to_muse === true || body.dispatch_to_agent === true;
      if (shouldDispatch && assignee.member_kind === "muse" && assignee.member_ref) {
        const muse = resolveMuseByRef(assignee.member_ref, auth.userId);
        const recipient = muse
          ? muse.recipient.toLowerCase()
          : assignee.member_ref.trim().toLowerCase();
        const action: "chat" | "image" | "video" =
          body.action === "image" || body.action === "video" || body.action === "chat"
            ? body.action
            : "chat";
        const result = await submitRelayMessage(auth.userId, {
          recipient,
          action,
          params: { prompt: title },
        });
        const msgId =
          typeof result.body.message_id === "string"
            ? result.body.message_id
            : typeof result.body.id === "string"
              ? result.body.id
              : null;
        if (result.status >= 200 && result.status < 300 && msgId) {
          linkedMessageId = msgId;
        }
      }

      const id = randomUUID();
      const now = new Date().toISOString();
      const totalCount =
        typeof body.total_count === "number" && body.total_count > 0
          ? Math.floor(body.total_count)
          : 1;

      db.prepare(
        `INSERT INTO office_tasks
         (id, project_id, owner_id, title, task_type, urgent, assigner_name, assignee_member_id, total_count, done_count, source_ref, dest_ref, deadline_at, completion_rule, status, review_note, linked_message_id, last_reminded_at, read_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'working', '', ?, NULL, NULL, ?, ?)`,
      ).run(
        id,
        projectId,
        auth.userId,
        title,
        typeof body.task_type === "string" ? body.task_type : "general",
        body.urgent ? 1 : 0,
        typeof body.assigner_name === "string" && body.assigner_name.trim()
          ? body.assigner_name.trim()
          : "Owner",
        assigneeMemberId,
        totalCount,
        typeof body.source_ref === "string" ? body.source_ref : "",
        typeof body.dest_ref === "string" ? body.dest_ref : "",
        typeof body.deadline_at === "string" ? body.deadline_at : null,
        typeof body.completion_rule === "string" ? body.completion_rule : "",
        linkedMessageId,
        now,
        now,
      );

      const task = db
        .prepare("SELECT * FROM office_tasks WHERE id = ?")
        .get(id) as OfficeTaskRow;
      res.status(201).json({
        task: {
          ...task,
          urgent: Boolean(task.urgent),
        },
      });
    },
  );

  app.post(
    "/api/office/tasks/:taskId/review",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const taskId = String(req.params.taskId ?? "");
      const task = db
        .prepare("SELECT * FROM office_tasks WHERE id = ? AND owner_id = ?")
        .get(taskId, auth.userId) as OfficeTaskRow | undefined;
      if (!task) {
        res.status(404).json({ error: "task_not_found" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const decision = body.decision;
      if (decision !== "approve" && decision !== "reject") {
        res.status(400).json({ error: "invalid_decision" });
        return;
      }
      const reviewNote = typeof body.review_note === "string" ? body.review_note : "";
      const now = new Date().toISOString();
      const moodUntil = new Date(Date.now() + 15_000).toISOString();

      if (decision === "approve") {
        db.prepare(
          `UPDATE office_tasks
           SET status = 'done', done_count = total_count, review_note = ?, updated_at = ?
           WHERE id = ?`,
        ).run(reviewNote, now, taskId);
        db.prepare(
          `UPDATE office_rooms
           SET approved_docs_count = approved_docs_count + 1, updated_at = ?
           WHERE project_id = ? AND owner_id = ?`,
        ).run(now, task.project_id, auth.userId);
        db.prepare(
          "UPDATE office_members SET mood_state = 'happy', mood_until = ? WHERE id = ?",
        ).run(moodUntil, task.assignee_member_id);
      } else {
        db.prepare(
          `UPDATE office_tasks
           SET status = 'rejected', review_note = ?, updated_at = ?
           WHERE id = ?`,
        ).run(reviewNote, now, taskId);
        db.prepare(
          "UPDATE office_members SET mood_state = 'sad', mood_until = ? WHERE id = ?",
        ).run(moodUntil, task.assignee_member_id);
      }

      const updatedTask = db
        .prepare("SELECT * FROM office_tasks WHERE id = ?")
        .get(taskId) as OfficeTaskRow;
      const room = db
        .prepare("SELECT approved_docs_count FROM office_rooms WHERE project_id = ?")
        .get(task.project_id) as { approved_docs_count: number } | undefined;

      res.json({
        task: {
          ...updatedTask,
          urgent: Boolean(updatedTask.urgent),
        },
        approvedDocsCount: room?.approved_docs_count ?? 0,
      });
    },
  );

  app.post(
    "/api/office/tasks/:taskId/llm-review",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const taskId = String(req.params.taskId ?? "");
      const task = db
        .prepare("SELECT * FROM office_tasks WHERE id = ? AND owner_id = ?")
        .get(taskId, auth.userId) as OfficeTaskRow | undefined;
      if (!task) {
        res.status(404).json({ error: "task_not_found" });
        return;
      }

      const project = db
        .prepare("SELECT openai_agent_id FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
        .get(task.project_id, auth.userId) as { openai_agent_id: string | null } | undefined;
      if (!project?.openai_agent_id) {
        res.status(400).json({ error: "no_director_agent_configured" });
        return;
      }

      const lookup = await fetchOpenAIAgentById(project.openai_agent_id, auth.userId);
      if (!lookup.row) {
        res.status(lookup.status).json({ error: "director_agent_not_found" });
        return;
      }

      let resultText = "(No linked relay result)";
      if (task.linked_message_id) {
        const r = db
          .prepare("SELECT output FROM relay_results WHERE message_id = ? ORDER BY created_at DESC LIMIT 1")
          .get(task.linked_message_id) as { output: string | null } | undefined;
        if (r?.output) resultText = r.output;
      }

      const baseUrl = String(lookup.row.base_url ?? "");
      const wireApi = normalizeOpenAIWireApi(lookup.row.wire_api);
      const targetUrl = normalizeChatCompletionsUrl(baseUrl, wireApi) ?? baseUrl;
      const llmRes = await fetchOpenAIChatStreamed({
        targetUrl,
        apiKey: String(lookup.row.api_key ?? ""),
        model: String(lookup.row.model ?? ""),
        wireApi,
        messages: [
          {
            role: "system",
            content:
              "You are the Office Director reviewing a specialist's task output. Reply with strict JSON: {\"decision\":\"approve\"|\"reject\",\"review_note\":\"...\"}.",
          },
          {
            role: "user",
            content: `Task: ${task.title}\nRule: ${task.completion_rule || "Complete accurately"}\nOutput:\n${resultText}`,
          },
        ],
      });

      if (!llmRes.ok) {
        res.status(502).json({ error: llmRes.error, message: llmRes.message });
        return;
      }

      let decision: "approve" | "reject" = "approve";
      let reviewNote = llmRes.content.trim();
      try {
        const cleaned = reviewNote.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
        const parsed = JSON.parse(cleaned) as { decision?: string; review_note?: string };
        if (parsed.decision === "reject") decision = "reject";
        if (typeof parsed.review_note === "string") reviewNote = parsed.review_note;
      } catch {
        // fallback to raw text
      }

      res.json({
        decision,
        review_note: reviewNote,
        suggestion: `${decision.toUpperCase()}: ${reviewNote}`,
      });
    },
  );

  app.post(
    "/api/office/tasks/:taskId/remind",
    requireOwnerAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      if (!auth) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const taskId = String(req.params.taskId ?? "");
      const task = db
        .prepare("SELECT * FROM office_tasks WHERE id = ? AND owner_id = ?")
        .get(taskId, auth.userId) as OfficeTaskRow | undefined;
      if (!task) {
        res.status(404).json({ error: "task_not_found" });
        return;
      }

      const now = new Date().toISOString();
      db.prepare("UPDATE office_tasks SET last_reminded_at = ?, updated_at = ? WHERE id = ?").run(
        now,
        now,
        taskId,
      );

      const room = db
        .prepare("SELECT conversation_id FROM office_rooms WHERE project_id = ? AND owner_id = ?")
        .get(task.project_id, auth.userId) as { conversation_id: string | null } | undefined;
      const member = db
        .prepare("SELECT login_handle, display_name FROM office_members WHERE id = ?")
        .get(task.assignee_member_id) as { login_handle: string; display_name: string } | undefined;

      if (room?.conversation_id && member) {
        const handle = member.login_handle || toHandle(member.display_name);
        try {
          db.prepare(
            `INSERT INTO relay_conversation_messages (id, conversation_id, owner_id, sender_role, sender_name, content, created_at)
             VALUES (?, ?, ?, 'owner', 'Owner', ?, ?)`,
          ).run(
            randomUUID(),
            room.conversation_id,
            auth.userId,
            `@${handle} Reminder: please check task "${task.title}"`,
            now,
          );
        } catch {
          // conversation table/row optional
        }
      }

      res.json({ ok: true, last_reminded_at: now });
    },
  );
}
