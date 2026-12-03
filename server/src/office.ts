import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import {
  fetchOpenAIAgentById,
  fetchOpenAIChatStreamed,
  normalizeChatCompletionsUrl,
} from "./openai.js";
import { submitRelayMessage } from "./relay/index.js";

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

interface ToolProjectRow {
  id: string;
  owner_id: string;
  tool_id: string;
  title: string;
  openai_agent_id: string | null;
  muse_recipients: string | null;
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
  name: string;
  last_claim_at: string | null;
  setup_done: number;
}

type ConnectionState = "live" | "standby" | "offline";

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

function toHandle(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "agent";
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
    ).run(project.id, ownerId, project.title || "Agent Office 3D", defaultZones, now);

    room = db
      .prepare("SELECT * FROM office_rooms WHERE project_id = ? AND owner_id = ?")
      .get(project.id, ownerId) as OfficeRoomRow;
  }

  const existingMembers = db
    .prepare("SELECT * FROM office_members WHERE project_id = ? AND owner_id = ?")
    .all(project.id, ownerId) as OfficeMemberRow[];

  if (existingMembers.length === 0) {
    const insertMember = db.prepare(
      `INSERT INTO office_members
       (id, project_id, owner_id, member_kind, member_ref, display_name, login_handle, role_label, zone_id, avatar_color, desk_slot, bunk_slot, mood_state, mood_until, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'neutral', NULL, 1, ?)`,
    );

    if (project.openai_agent_id) {
      const oa = db
        .prepare("SELECT id, name FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ?")
        .get(project.openai_agent_id.toLowerCase(), ownerId) as { id: string; name: string } | undefined;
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
          0,
          0,
          now,
        );
      }
    }

    const recipients = parseRecipients(project.muse_recipients);
    recipients.forEach((museId, idx) => {
      const muse = db
        .prepare("SELECT id, name FROM relay_muses WHERE id = ? AND owner_id = ?")
        .get(museId, ownerId) as { id: string; name: string } | undefined;
      const displayName = muse?.name ?? `Agent ${idx + 1}`;
      insertMember.run(
        randomUUID(),
        project.id,
        ownerId,
        "muse",
        museId,
        displayName,
        toHandle(displayName),
        "Specialist",
        "workroom",
        AVATAR_PALETTE[idx % AVATAR_PALETTE.length]!,
        idx,
        idx,
        now,
      );
    });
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
        "SELECT id, owner_id, tool_id, title, openai_agent_id, muse_recipients FROM relay_tool_projects WHERE id = ? AND owner_id = ?",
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
      .prepare("SELECT id, name, last_claim_at, setup_done FROM relay_muses WHERE owner_id = ?")
      .all(auth.userId) as MuseInfoRow[];
    const museMap = new Map(muses.map((m) => [m.id, m]));

    const nowMs = Date.now();
    const enrichedMembers = members.map((m) => {
      const moodActive =
        m.mood_until && Date.parse(m.mood_until) > nowMs ? m.mood_state : "neutral";
      const muse = m.member_kind === "muse" ? museMap.get(m.member_ref) : undefined;
      const connection_state: ConnectionState =
        m.member_kind === "muse" ? computeConnectionState(muse, nowMs) : "live";
      return {
        ...m,
        mood_state: moodActive,
        connection_state,
      };
    });

    const director = enrichedMembers.find((m) => m.member_kind === "openai") ?? null;

    const tasks = db
      .prepare(
        "SELECT * FROM office_tasks WHERE project_id = ? AND owner_id = ? ORDER BY urgent DESC, created_at DESC",
      )
      .all(projectId, auth.userId) as OfficeTaskRow[];

    const findResult = db.prepare(
      "SELECT output, files, created_at FROM relay_results WHERE message_id = ? ORDER BY created_at DESC LIMIT 1",
    );
    const enrichedTasks = tasks.map((t) => {
      if (!t.linked_message_id) return { ...t, result_output: null, result_files: [] };
      const r = findResult.get(t.linked_message_id) as
        | { output: string | null; files: string | null }
        | undefined;
      let files: unknown[] = [];
      if (r?.files) {
        try {
          const parsed = JSON.parse(r.files) as unknown;
          if (Array.isArray(parsed)) files = parsed;
        } catch {
          // ignore
        }
      }
      return {
        ...t,
        result_output: r?.output ?? null,
        result_files: files,
      };
    });

    const pendingApprovals = enrichedTasks.filter((t) => t.status === "needs_approval");

    res.json({
      room,
      director,
      members: enrichedMembers,
      tasks: enrichedTasks,
      pendingApprovals,
      approvedDocsCount: room.approved_docs_count,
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
      const zonesJson =
        typeof body.zones_json === "string" ? body.zones_json : existing.zones_json;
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
        .get(projectId, auth.userId);
      res.json({ room: updated });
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

      const countRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM office_members WHERE project_id = ? AND owner_id = ?")
        .get(projectId, auth.userId) as { cnt: number };
      const slot = countRow.cnt;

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
        typeof body.member_ref === "string" ? body.member_ref : "",
        displayName,
        typeof body.login_handle === "string" && body.login_handle.trim()
          ? body.login_handle.trim()
          : toHandle(displayName),
        typeof body.role_label === "string" ? body.role_label : "Specialist",
        typeof body.zone_id === "string" ? body.zone_id : "workroom",
        typeof body.avatar_color === "string"
          ? body.avatar_color
          : AVATAR_PALETTE[slot % AVATAR_PALETTE.length]!,
        typeof body.desk_slot === "number" ? body.desk_slot : slot,
        typeof body.bunk_slot === "number" ? body.bunk_slot : slot,
        now,
      );

      const member = db.prepare("SELECT * FROM office_members WHERE id = ?").get(id);
      res.status(201).json({ member });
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

      const updated = db.prepare("SELECT * FROM office_members WHERE id = ?").get(memberId);
      res.json({ member: updated });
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
      if (body.dispatch_to_agent === true && assignee.member_kind === "muse" && assignee.member_ref) {
        const result = await submitRelayMessage(auth.userId, {
          muse_id: assignee.member_ref,
          content: title,
          type: typeof body.task_type === "string" ? body.task_type : "chat",
        });
        if (result.status >= 200 && result.status < 300 && typeof result.body.id === "string") {
          linkedMessageId = result.body.id;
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

      const task = db.prepare("SELECT * FROM office_tasks WHERE id = ?").get(id);
      res.status(201).json({ task });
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

      const updatedTask = db.prepare("SELECT * FROM office_tasks WHERE id = ?").get(taskId);
      const room = db
        .prepare("SELECT approved_docs_count FROM office_rooms WHERE project_id = ?")
        .get(task.project_id) as { approved_docs_count: number } | undefined;

      res.json({
        task: updatedTask,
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

      res.json({ decision, review_note: reviewNote });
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
