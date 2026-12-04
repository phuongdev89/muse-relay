import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { ensureCinemaManagerConversation, type Manager } from "./cinemaManager.js";
import { db } from "./db.js";
import {
  buildGatewayApiProxyUrl,
  getGatewayFileForOwner,
  parseGatewayFilePath,
} from "./files.js";
import {
  fetchOpenAIAgentById,
  fetchOpenAIChatStreamed,
  normalizeChatCompletionsUrl,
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

const LIVE_THRESHOLD_MS = 3 * 60 * 1000;
const STANDBY_THRESHOLD_MS = 15 * 60 * 1000;
const RECENT_RESULT_WINDOW_MS = 25_000;
const RECENT_CHAT_WINDOW_MS = 18_000;
const IDLE_SLEEP_AFTER_MS = 10 * 60_000;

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

function hasActiveLease(
  message: { status: string; created_at: string; expires_at_unix: number; claim_expires_at: string | null; result_status?: string | null },
  nowMs: number,
): boolean {
  if (message.result_status || !["pending", "processing"].includes(message.status)) return false;
  if (nowMs - Date.parse(message.created_at) >= getRuntimeSetting("JOB_WAIT_TIMEOUT_MS")) return false;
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

interface MuseInfoRow {
  id: string;
  recipient: string;
  name: string;
  last_claim_at: string | null;
  setup_done: number;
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
  if (!muse || !muse.setup_done || !muse.last_claim_at) return "offline";
  const lastMs = Date.parse(muse.last_claim_at);
  if (!Number.isFinite(lastMs)) return "offline";
  const age = nowMs - lastMs;
  if (age <= LIVE_THRESHOLD_MS) return "live";
  if (age <= STANDBY_THRESHOLD_MS) return "standby";
  return "offline";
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
    const defaultZones = JSON.stringify([
      { id: "workroom", name: "Main Workroom" },
      { id: "meeting", name: "Meeting Room" },
      { id: "dorm", name: "Dormitory" },
    ]);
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

  const museActivity = new Map<string, MemberChatActivity>();
  const setMuseActivity = (recipientLower: string, next: MemberChatActivity) => {
    if (!museActivity.has(recipientLower)) {
      museActivity.set(recipientLower, next);
    }
  };

  // 1. Inspect CinemaManager active jobs & pending QA (if any)
  if (manager?.status === "running" && manager.progress_json) {
    try {
      const progress = JSON.parse(manager.progress_json) as {
        jobs?: Record<string, { id?: string; recipient?: string; prompt?: string; startedAt?: number }>;
        pendingQa?: Record<string, { id?: string; recipient?: string; prompt?: string }>;
      };
      if (progress.jobs && typeof progress.jobs === "object") {
        for (const job of Object.values(progress.jobs)) {
          const rec = typeof job.recipient === "string" ? job.recipient.trim().toLowerCase() : "";
          if (!rec) continue;
          const message = db.prepare(`SELECT m.status, m.created_at, m.expires_at_unix,
            m.claim_expires_at, r.status AS result_status
            FROM relay_messages m LEFT JOIN relay_results r ON r.message_id = m.id
            WHERE m.id = ? AND m.owner_id = ?`).get(job.id ?? "", ownerId) as
            Parameters<typeof hasActiveLease>[0] | undefined;
          if (!message || !hasActiveLease(message, nowMs)) continue;
          const ageMs = typeof job.startedAt === "number" ? nowMs - job.startedAt : 999_999;
          const isBrandNew = ageMs >= 0 && ageMs < 6_000;
          const snippet = cleanBubbleText(String(job.prompt || "Xử lý tác vụ"));
          setMuseActivity(rec, {
            liveStatus: isBrandNew ? "receiving" : "working",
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

  // 2. Inspect companion chat relay_messages (group posts + thread_id messages)
  const receivingTargets: string[] = [];
  if (conversationId || groupId) {
    const threadNeedle = conversationId ? `%"thread_id":"${conversationId}"%` : "__never__";
    const recentMsgs = db
      .prepare(
        `SELECT m.id, m.recipient, m.action, m.params, m.status, m.created_at,
                m.expires_at_unix, m.claim_expires_at,
                gp.from_kind, gp.from_name,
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
      .all(ownerId, groupId, groupId, threadNeedle) as Array<{
      id: string;
      recipient: string;
      action: string;
      params: string | null;
      status: string;
      created_at: string;
      expires_at_unix: number;
      claim_expires_at: string | null;
      from_kind: string | null;
      from_name: string | null;
      result_status: string | null;
      result_output: string | null;
      result_error: string | null;
      result_created_at: string | null;
    }>;

    // Priority: processing > pending > recent done > recent failed
    for (const msg of recentMsgs) {
      const rec = msg.recipient.trim().toLowerCase();
      if (!isStandbyMessage(msg.action, msg.params) && msg.status === "processing" && hasActiveLease(msg, nowMs)) {
        const snippet = extractPromptSnippet(msg.params) || `Đang xử lý (${msg.action})`;
        setMuseActivity(rec, {
          liveStatus: "working",
          bubbleText: `💻 ${snippet}`,
          bubbleKind: "work",
          eventId: `msg-${msg.id}`,
        });
      }
    }
    for (const msg of recentMsgs) {
      const rec = msg.recipient.trim().toLowerCase();
      if (!isStandbyMessage(msg.action, msg.params) && msg.status === "pending" && hasActiveLease(msg, nowMs)) {
        const snippet = extractPromptSnippet(msg.params) || "Việc mới";
        const mName = museNameByRecipient.get(rec);
        if (mName) receivingTargets.push(mName);
        setMuseActivity(rec, {
          liveStatus: "receiving",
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
        const replySnippet = (
          parsedRes.linked_result?.output?.text ||
            parsedRes.linked_result?.output?.notes ||
            (parsedRes.result_files.length > 0
              ? `Xong ${parsedRes.result_files.length} tệp`
              : "Hoàn thành!")
        );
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
  }

  // 3. Inspect Director (OpenAI) messages in the companion conversation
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
      .all(conversationId, ownerId) as Array<{
      id: string;
      role: string;
      agent_name: string;
      content: string;
      status: string;
      created_at: string;
    }>;

    const pendingAgent = oaiMsgs.find((m) => m.role === "agent" && m.status === "pending");
    const latestAgent = oaiMsgs.find((m) => m.role === "agent" && m.status === "done");
    const latestOwner = oaiMsgs.find((m) => m.role === "owner");

    if (pendingAgent) {
      directorActivity = {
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
        directorActivity = {
          liveStatus: isAssignment ? "assigning" : "speaking",
          bubbleText: isAssignment ? `📋 ${snippet}` : `💬 ${snippet}`,
          bubbleKind: isAssignment ? "assign" : "chat",
          eventId: `oai-${latestAgent.id}`,
        };
      }
    }

    if (!directorActivity.liveStatus && receivingTargets.length > 0) {
      directorActivity = {
        liveStatus: "assigning",
        bubbleText: `📋 Giao việc → ${cleanBubbleText(receivingTargets.join(", "))}`,
        bubbleKind: "assign",
        eventId: `assign-${receivingTargets.join(",")}`,
      };
    } else if (!directorActivity.liveStatus && latestOwner) {
      const ownerAge = nowMs - Date.parse(latestOwner.created_at);
      if (Number.isFinite(ownerAge) && ownerAge <= 10_000 && /@\S+/.test(latestOwner.content)) {
        directorActivity = {
          liveStatus: "assigning",
          bubbleText: `📋 ${cleanBubbleText(latestOwner.content)}`,
          bubbleKind: "assign",
          eventId: `owner-assign-${latestOwner.id}`,
        };
      }
    }
  }

  return {
    conversation,
    chatProject,
    museActivity,
    directorActivity,
  };
}

export function registerOfficeRoutes(app: Express): void {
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

    const muses = db
      .prepare(
        "SELECT id, recipient, name, last_claim_at, setup_done FROM relay_muses WHERE owner_id = ?",
      )
      .all(auth.userId) as MuseInfoRow[];
    const museMap = new Map<string, MuseInfoRow>();
    const museNameByRecipient = new Map<string, string>();
    for (const m of muses) {
      museMap.set(m.recipient.toLowerCase(), m);
      museMap.set(m.id.toLowerCase(), m);
      museNameByRecipient.set(m.recipient.toLowerCase(), m.name);
    }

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
    // Polling proves connectivity, not work. Only task/message activity resets sleep.
    const recentWork = db.prepare(`SELECT m.recipient, m.action, m.params,
        m.created_at, m.completed_at, r.created_at AS result_created_at
      FROM relay_messages m LEFT JOIN relay_results r ON r.message_id = m.id
      WHERE m.owner_id = ? AND
        (m.created_at >= ? OR m.completed_at >= ? OR r.created_at >= ?)`)
      .all(auth.userId, new Date(nowMs - IDLE_SLEEP_AFTER_MS).toISOString(),
        new Date(nowMs - IDLE_SLEEP_AFTER_MS).toISOString(),
        new Date(nowMs - IDLE_SLEEP_AFTER_MS).toISOString()) as Array<{
          recipient: string; action: string; params: string | null;
          created_at: string; completed_at: string | null; result_created_at: string | null;
        }>;
    const awakeRecipients = new Set(recentWork
      .filter((message) => !isStandbyMessage(message.action, message.params))
      .map((message) => message.recipient.toLowerCase()));

    const enrichedMembers = members.map((m) => {
      const moodActive =
        m.mood_until && Date.parse(m.mood_until) > nowMs ? m.mood_state : "neutral";
      const muse =
        m.member_kind === "muse" && m.member_ref
          ? museMap.get(m.member_ref.toLowerCase())
          : undefined;
      const connection_state: ConnectionState =
        m.member_kind === "muse" ? computeConnectionState(muse, nowMs) : "live";
      const muse_online = m.member_kind === "muse" ? connection_state !== "offline" : true;
      const setup_done = Boolean(muse?.setup_done);
      const last_claim_at = muse?.last_claim_at ?? null;
      const memberTasks = taskStatusesByMember.get(m.id) ?? [];
      const presentingTask = memberTasks.find((t) => t.status === "needs_approval");
      const workingTask = memberTasks.find((t) => t.status === "working");

      const chatAct =
        m.member_kind === "openai"
          ? companion.directorActivity
          : companion.museActivity.get((muse?.recipient || m.member_ref || "").toLowerCase());

      let live_status: LiveStatus;
      let bubble_text: string | null = chatAct?.bubbleText ?? null;
      let bubble_kind: BubbleKind | null = chatAct?.bubbleKind ?? null;
      let event_id: string | null = chatAct?.eventId ?? null;

      if (m.member_kind === "openai") {
        live_status =
          chatAct?.liveStatus ?? (room.briefing_active ? "briefing" : "idle_awake");
      } else if (chatAct?.liveStatus) {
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
      } else if (room.briefing_active) {
        live_status = "briefing";
      } else if (connection_state === "offline") {
        live_status = "sleeping";
      } else if (m.member_kind === "muse" &&
        !awakeRecipients.has((muse?.recipient || m.member_ref).toLowerCase())) {
        live_status = "sleeping";
      } else {
        live_status = "idle_awake";
      }

      const activity_state: ActivityState =
        live_status === "working"
          ? "working"
          : live_status === "receiving"
            ? "receiving"
            : live_status === "presenting"
              ? "presenting"
              : live_status === "sleeping"
                ? "offline"
                : "idle";

      return {
        ...m,
        is_active: Boolean(m.is_active),
        mood_state: moodActive,
        connection_state,
        muse_online,
        setup_done,
        last_claim_at,
        live_status,
        activity_state,
        bubble_text,
        bubble_kind,
        event_id,
      };
    });

    const director = enrichedMembers.find((m) => m.member_kind === "openai") ?? null;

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
      const targetUrl = normalizeChatCompletionsUrl(baseUrl) ?? baseUrl;
      const llmRes = await fetchOpenAIChatStreamed({
        targetUrl,
        apiKey: String(lookup.row.api_key ?? ""),
        model: String(lookup.row.model ?? ""),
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
