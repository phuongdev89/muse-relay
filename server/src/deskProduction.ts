import { randomUUID } from "node:crypto";
import { db } from "./db.js";

const LEASE_MS = 30_000;
const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class DeskProductionError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

type Action = "pause" | "resume" | "stop";
type State = "active" | "paused" | "stop_pending" | "stopped";
type Status = State | "idle" | "disconnected" | "resume_pending";

type Session = {
  project_id: string;
  id: string;
  launch_id: string;
  credential_id: string;
  agent_name: string;
  group_id: string | null;
  state: State;
  expires_ms: number;
  challenge: string | null;
  previous_challenge: string | null;
  command_sequence: number;
};

type Command = { sequence: number; action: Action; requested_ms: number };
type OwnerMessage = { id: string; group_id: string; text: string; created_at: string; can_produce: number };
function ownerMessageDto(message: OwnerMessage) {
  return { ...message, can_produce: message.can_produce === 1 };
}

export type DeskProduction = {
  status: Status;
  connected: boolean;
  expires_at: string | null;
  command_sequence: number;
  group_id: string | null;
  session_id: string | null;
  conversation_id: string | null;
  chat_project_id: string | null;
};

const sessionQuery = db.prepare("SELECT * FROM relay_desk_production_sessions WHERE project_id = ?");
const pendingQuery = db.prepare(`
  SELECT sequence, action, requested_ms FROM relay_desk_production_commands
  WHERE project_id = ? AND session_id = ? AND resolved_ms IS NULL ORDER BY sequence LIMIT 1
`);
const groupConversationQuery = db.prepare(`
  SELECT id, project_id FROM relay_conversations WHERE group_id = ? ORDER BY created_at, id LIMIT 1
`);

function sessionFor(projectId: string): Session | undefined {
  return sessionQuery.get(projectId) as Session | undefined;
}

function pendingCommand(session: Session, now: number): Command | undefined {
  const command = pendingQuery.get(session.project_id, session.id) as Command | undefined;
  if (command?.action === "resume" && command.requested_ms + RESUME_WINDOW_MS <= now) return undefined;
  return command;
}

function productionDto(session: Session | undefined, now: number): DeskProduction {
  const connected = Boolean(session && session.state !== "stopped" && session.expires_ms > now);
  let status: Status = session?.state ?? "idle";
  if (session && (status === "active" || status === "paused")) {
    if (pendingCommand(session, now)?.action === "resume") status = "resume_pending";
    else if (!connected) status = "disconnected";
  }
  const conversation = session?.group_id
    ? groupConversationQuery.get(session.group_id) as { id: string; project_id: string } | undefined
    : undefined;
  return {
    status,
    connected,
    expires_at: session && status !== "stopped" ? new Date(session.expires_ms).toISOString() : null,
    command_sequence: session?.command_sequence ?? 0,
    group_id: session?.group_id ?? null,
    session_id: session?.id ?? null,
    conversation_id: conversation?.id ?? null,
    chat_project_id: conversation?.project_id ?? null,
  };
}

export function readDeskProduction(projectId: string): DeskProduction {
  return productionDto(sessionFor(projectId), Date.now());
}

export function deskProductionLocksOwner(projectId: string): boolean {
  const session = sessionFor(projectId);
  return session?.state === "active" && session.expires_ms > Date.now();
}

function projectFor(projectId: string, ownerId: string) {
  const row = db.prepare(`
    SELECT p.state_revision, p.orchestrator, m.group_id, m.status AS manager_status
    FROM relay_tool_projects p LEFT JOIN relay_cinema_managers m ON m.project_id = p.id
    WHERE p.id = ? AND p.owner_id = ?
  `).get(projectId, ownerId) as {
    state_revision: number; orchestrator: string; group_id: string | null; manager_status: string | null;
  } | undefined;
  if (!row) throw new DeskProductionError(404, "project_not_found");
  return row;
}

function assertDeskOrchestrator(project: ReturnType<typeof projectFor>): void {
  if (project.orchestrator !== "desk" || project.manager_status === "running") {
    throw new DeskProductionError(409, "cinema_manager_controls_production");
  }
}

function matchedSession(projectId: string, credentialId: string, sessionId: unknown): Session {
  const session = sessionFor(projectId);
  if (!sessionId || !session || session.id !== sessionId || session.credential_id !== credentialId) {
    throw new DeskProductionError(409, "desk_session_invalid");
  }
  return session;
}

export function checkDeskProductionWrite(projectId: string, credentialId: string, sessionId: unknown, messageId?: string): number | null {
  const current = sessionFor(projectId);
  // Preserve the original Desk API for projects still using the original workflow.
  if (!current && !sessionId) return null;
  const session = matchedSession(projectId, credentialId, sessionId);
  if (session.state !== "active" || session.expires_ms <= Date.now()) {
    throw new DeskProductionError(409, "desk_production_inactive");
  }
  if (messageId) {
    const message = checkClaimedMessage(session, messageId);
    if (message.completed_ms !== null || !message.can_produce || message.authorized_sequence !== session.command_sequence) {
      throw new DeskProductionError(409, "owner_message_unavailable");
    }
  }
  return session.command_sequence;
}

function linkedGroup(projectId: string, ownerId: string, groupId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM relay_groups g WHERE g.id = ? AND g.owner_id = ? AND (
      EXISTS (SELECT 1 FROM relay_desk_project_groups d WHERE d.project_id = ? AND d.group_id = g.id)
      OR EXISTS (SELECT 1 FROM relay_cinema_managers m WHERE m.project_id = ? AND m.owner_id = g.owner_id AND m.group_id = g.id)
    )
  `).get(groupId, ownerId, projectId, projectId));
}

function wire(session: Session, now: number) {
  const pending = pendingCommand(session, now);
  const messages = session.state === "active" || session.state === "paused"
    ? db.prepare(`
        SELECT id, group_id, text, created_at, can_produce FROM relay_desk_production_inbox
        WHERE session_id = ? AND group_id = ? AND claimed_ms IS NULL ORDER BY created_at, rowid LIMIT 25
      `).all(session.id, session.group_id) as OwnerMessage[]
    : [];
  return {
    production: productionDto(session, now),
    session_id: session.id,
    challenge: session.challenge,
    commands: pending ? [{ sequence: pending.sequence, action: pending.action }] : [],
    messages: messages.map(ownerMessageDto),
  };
}

export const startDeskProduction = db.transaction((input: {
  projectId: string; ownerId: string; credentialId: string; agentName: string;
  launchId: unknown; groupId: unknown;
}, now = Date.now()) => {
  const project = projectFor(input.projectId, input.ownerId);
  assertDeskOrchestrator(project);
  if (typeof input.launchId !== "string" || !UUID.test(input.launchId)) {
    throw new DeskProductionError(400, "invalid_launch_id");
  }
  const existing = sessionFor(input.projectId);
  if (existing?.launch_id === input.launchId && existing.credential_id === input.credentialId) {
    if (input.groupId !== undefined && input.groupId !== existing.group_id) {
      throw new DeskProductionError(409, "desk_launch_conflict");
    }
    return wire(existing, now);
  }
  if (existing && existing.state !== "stopped") {
    throw new DeskProductionError(409, "desk_session_exists");
  }
  const groupId = input.groupId === undefined ? project.group_id : input.groupId;
  if (typeof groupId !== "string" || !UUID.test(groupId) || !linkedGroup(input.projectId, input.ownerId, groupId)) {
    throw new DeskProductionError(404, "group_not_found");
  }
  const launch = db.prepare("INSERT OR IGNORE INTO relay_desk_production_launches (project_id, launch_id) VALUES (?, ?)")
    .run(input.projectId, input.launchId);
  if (launch.changes !== 1) throw new DeskProductionError(409, "desk_launch_conflict");
  db.prepare(`
    INSERT INTO relay_desk_production_sessions
      (project_id, id, launch_id, credential_id, agent_name, group_id, state, expires_ms, challenge)
    VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET
      id = excluded.id, launch_id = excluded.launch_id, credential_id = excluded.credential_id,
      agent_name = excluded.agent_name, group_id = excluded.group_id, state = excluded.state,
      expires_ms = excluded.expires_ms, challenge = excluded.challenge, previous_challenge = NULL,
      command_sequence = 0
  `).run(input.projectId, randomUUID(), input.launchId, input.credentialId,
    input.agentName.slice(0, 64), groupId, now + LEASE_MS, randomUUID());
  return wire(sessionFor(input.projectId)!, now);
});

function setCommand(session: Session, action: Action, now: number): void {
  const sequence = session.command_sequence + 1;
  db.prepare(`
    UPDATE relay_desk_production_commands SET resolved_ms = ?
    WHERE project_id = ? AND session_id = ? AND resolved_ms IS NULL
  `).run(now, session.project_id, session.id);
  db.prepare(`
    INSERT INTO relay_desk_production_commands (project_id, session_id, sequence, action, requested_ms)
    VALUES (?, ?, ?, ?, ?)
  `).run(session.project_id, session.id, sequence, action, now);
  db.prepare("UPDATE relay_desk_production_sessions SET command_sequence = ?, state = ? WHERE project_id = ?")
    .run(sequence, action === "stop" ? "stop_pending" : "paused", session.project_id);
}

export const requestDeskProductionControl = db.transaction((input: {
  projectId: string; ownerId: string; sessionId: unknown; sequence: unknown; action: unknown;
}, now = Date.now()) => {
  const project = projectFor(input.projectId, input.ownerId);
  if (input.action === "resume") assertDeskOrchestrator(project);
  const session = sessionFor(input.projectId);
  if (!session || session.id !== input.sessionId || session.command_sequence !== input.sequence) {
    throw new DeskProductionError(409, "desk_production_changed");
  }
  const action = input.action;
  if (action !== "pause" && action !== "resume" && action !== "stop") {
    throw new DeskProductionError(400, "invalid_production_action");
  }
  if (session.state === "stop_pending" || session.state === "stopped") {
    if (action === "stop") return productionDto(session, now);
    throw new DeskProductionError(409, "desk_production_changed");
  }
  const active = session.state === "active" && session.expires_ms > now;
  if (action === "resume" && active) throw new DeskProductionError(409, "desk_production_changed");
  setCommand(session, action, now);
  return productionDto(sessionFor(input.projectId)!, now);
});

export const heartbeatDeskProduction = db.transaction((input: {
  projectId: string; ownerId: string; credentialId: string; sessionId: unknown;
  challenge: unknown; ackCommand: unknown; resumeRevision: unknown;
}, now = Date.now()) => {
  const project = projectFor(input.projectId, input.ownerId);
  const session = matchedSession(input.projectId, input.credentialId, input.sessionId);
  if (input.challenge === undefined && input.ackCommand === undefined) return wire(session, now);
  // A response can be lost in transit. Return the current challenge without
  // reapplying the previous request or extending its lease a second time.
  if (typeof input.challenge === "string" && input.challenge === session.previous_challenge) {
    return wire(session, now);
  }
  if (typeof input.challenge !== "string" || input.challenge !== session.challenge || session.state === "stopped") {
    throw new DeskProductionError(409, "desk_challenge_invalid");
  }

  let state: State = session.state;
  if (state === "active" && (session.expires_ms <= now || project.orchestrator !== "desk")) {
    state = "paused";
  }
  if (input.ackCommand !== undefined) {
    const command = pendingCommand(session, now);
    if (!command || command.sequence !== input.ackCommand) {
      throw new DeskProductionError(409, "desk_command_changed");
    }
    if (command.action === "resume") {
      assertDeskOrchestrator(project);
      if (input.resumeRevision !== project.state_revision) {
        throw new DeskProductionError(409, "desk_resume_revision_changed");
      }
    }
    state = command.action === "resume" ? "active" : command.action === "stop" ? "stopped" : "paused";
    db.prepare(`
      UPDATE relay_desk_production_commands SET resolved_ms = ?
      WHERE project_id = ? AND session_id = ? AND sequence = ?
    `).run(now, input.projectId, session.id, command.sequence);
  }
  db.prepare(`
    UPDATE relay_desk_production_sessions
    SET state = ?, expires_ms = ?, challenge = ?, previous_challenge = ? WHERE project_id = ?
  `).run(state, now + LEASE_MS, state === "stopped" ? null : randomUUID(), session.challenge, input.projectId);
  return wire(sessionFor(input.projectId)!, now);
});

function checkClaimedMessage(session: Session, messageId: string) {
  const message = db.prepare(`
    SELECT id, group_id, text, created_at, can_produce, authorized_sequence, completed_ms, paused_ms FROM relay_desk_production_inbox
    WHERE id = ? AND session_id = ? AND group_id = ? AND claimed_ms IS NOT NULL
  `).get(messageId, session.id, session.group_id) as (OwnerMessage & {
    authorized_sequence: number; completed_ms: number | null; paused_ms: number | null;
  }) | undefined;
  if (!message) throw new DeskProductionError(409, "owner_message_unavailable");
  return message;
}

function connectedSession(projectId: string, credentialId: string, sessionId: unknown): Session {
  const session = matchedSession(projectId, credentialId, sessionId);
  if (session.expires_ms <= Date.now() || session.state === "stop_pending" || session.state === "stopped") {
    throw new DeskProductionError(409, "desk_production_inactive");
  }
  return session;
}

export const claimDeskOwnerMessage = db.transaction((projectId: string, credentialId: string, sessionId: unknown, messageId: string) => {
  const session = connectedSession(projectId, credentialId, sessionId);
  const item = db.prepare(`
    SELECT id, group_id, text, created_at, can_produce FROM relay_desk_production_inbox
    WHERE session_id = ? AND group_id = ? AND claimed_ms IS NULL ORDER BY created_at, rowid LIMIT 1
  `).get(session.id, session.group_id) as OwnerMessage | undefined;
  if (!item || item.id !== messageId) throw new DeskProductionError(409, "owner_message_unavailable");
  db.prepare("UPDATE relay_desk_production_inbox SET claimed_ms = ? WHERE id = ?").run(Date.now(), item.id);
  return ownerMessageDto(item);
});

export const pauseFromDeskOwnerMessage = db.transaction((projectId: string, credentialId: string, sessionId: unknown, messageId: unknown) => {
  const session = connectedSession(projectId, credentialId, sessionId);
  if (typeof messageId !== "string") throw new DeskProductionError(400, "invalid_owner_message");
  const message = checkClaimedMessage(session, messageId);
  if (message.completed_ms !== null) throw new DeskProductionError(409, "owner_message_unavailable");
  if (message.paused_ms === null) {
    const now = Date.now();
    setCommand(session, "pause", now);
    db.prepare("UPDATE relay_desk_production_inbox SET paused_ms = ? WHERE id = ?").run(now, messageId);
  }
  return readDeskProduction(projectId);
});

export const completeDeskOwnerMessage = db.transaction((input: {
  projectId: string; credentialId: string; sessionId: unknown; messageId: string;
  reply: (groupId: string, agentName: string, text: string) => void; text?: unknown;
}) => {
  const session = connectedSession(input.projectId, input.credentialId, input.sessionId);
  const message = checkClaimedMessage(session, input.messageId);
  if (message.completed_ms !== null) return;
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || !input.text.trim() || input.text.length > 6000) {
      throw new DeskProductionError(400, "invalid_group_message");
    }
    input.reply(message.group_id, session.agent_name, input.text.trim());
  }
  db.prepare("UPDATE relay_desk_production_inbox SET completed_ms = ? WHERE id = ?")
    .run(Date.now(), input.messageId);
});

export function isDeskProductionGroup(ownerId: string, groupId: string): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM relay_desk_production_sessions s JOIN relay_tool_projects t ON t.id = s.project_id
    WHERE s.group_id = ? AND t.owner_id = ? AND t.orchestrator = 'desk'
  `).get(groupId, ownerId));
}

/** Called only with a message sent by the authenticated workspace owner. */
export function recordTrustedDeskOwnerMessage(ownerId: string, groupId: string, id: string, text: string): void {
  db.prepare(`
    INSERT OR IGNORE INTO relay_desk_production_inbox (id, project_id, session_id, group_id, text, can_produce, authorized_sequence, created_at)
    SELECT p.message_id, s.project_id, s.id, p.group_id, ?, (s.state = 'active' AND s.expires_ms > ?), s.command_sequence, p.created_at
    FROM (
      SELECT message_id, group_id, owner_id, from_kind, created_at FROM relay_group_posts WHERE message_id = ?
      UNION ALL
      SELECT id, group_id, owner_id, sender_kind, created_at FROM relay_v3_room_posts
        WHERE id = ? AND json_extract(params, '$.desk_agent_delivery') IS NOT 1
    ) p
    JOIN relay_desk_production_sessions s ON s.group_id = p.group_id
    JOIN relay_tool_projects t ON t.id = s.project_id AND t.owner_id = p.owner_id
    WHERE p.message_id = ? AND p.owner_id = ? AND p.group_id = ?
      AND p.from_kind = 'owner' AND t.orchestrator = 'desk' AND s.state IN ('active', 'paused')
  `).run(text, Date.now(), id, id, id, ownerId, groupId);
}

export function reserveDeskMessageEffect(messageId: string, requestHash: string): void {
  const result = db.prepare("INSERT OR IGNORE INTO relay_desk_production_message_effects (message_id, request_hash) VALUES (?, ?)")
    .run(messageId, requestHash);
  if (result.changes !== 1) throw new DeskProductionError(409, "owner_message_effect_already_attempted");
}

export function deskGroupAuthor(projectId: string, credentialId: string, sessionId: unknown, groupId: string, messageId?: string) {
  if (!sessionFor(projectId) && !sessionId) return null;
  const session = connectedSession(projectId, credentialId, sessionId);
  if (session.group_id !== groupId) throw new DeskProductionError(404, "group_not_found");
  let dispatch = session.state === "active";
  if (messageId) {
    const message = checkClaimedMessage(session, messageId);
    if (message.completed_ms !== null) throw new DeskProductionError(409, "owner_message_unavailable");
    dispatch = dispatch && message.can_produce === 1 && message.authorized_sequence === session.command_sequence;
  }
  return { agentName: session.agent_name, dispatch };
}
