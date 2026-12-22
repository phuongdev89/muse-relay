import { relayEvents } from "../events.js";
import { openSseStream } from "../sse.js";
import { randomUUID } from "node:crypto";
import type { Express, RequestHandler } from "express";
import { getOwnerAuth, requireOwnerAuth } from "../auth.js";
import { db } from "../db.js";
import { isDeskProductionGroup, recordTrustedDeskOwnerMessage } from "../deskProduction.js";
import { readMuse4aiProjectRoster } from "../db/muse4aiProjectAgents.js";
import { getEffectiveMuse4aiModes } from "./accountModes.js";
import { studioAccountIds } from "./production.js";
import { isSubmitFrozen } from "../env.js";
import { getGatewayFileForOwner } from "../files.js";
import { parseMentionTargets, resolveGroupReplyMuse } from "../relay/groups.js";
import { listMuse4aiAccounts, Muse4aiApiError, type Muse4aiAccount } from "./client.js";
import { prependReplyQuote } from "../relay/validation.js";
import { submitMuse4aiRoomPost } from "./rooms.js";
import { getMuse4aiConnection } from "./settingsStore.js";

export type NativeRoomAccount = Pick<Muse4aiAccount, "id" | "alias">;

export class NativeRoomError extends Error {
  constructor(readonly status: number, code: string) {
    super(code);
  }
}

export function isNativeM4aGroup(groupId: string | null): boolean {
  return groupId !== null && Boolean(db.prepare(
    "SELECT 1 FROM relay_m4a_rooms WHERE group_id = ?",
  ).get(groupId));
}

export function loadNativeM4aGroupMembers(groupId: string, ownerId: string): NativeRoomAccount[] {
  return db.prepare(`
    SELECT m.account_id AS id, m.name AS alias FROM relay_m4a_room_members m
    JOIN relay_groups g ON g.id = m.group_id
    WHERE g.id = ? AND g.owner_id = ? ORDER BY m.rowid
  `).all(groupId, ownerId) as NativeRoomAccount[];
}

export function setNativeM4aGroupMembers(groupId: string, ownerId: string, accounts: NativeRoomAccount[]): void {
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM relay_groups WHERE id = ? AND owner_id = ?").get(groupId, ownerId)) {
      throw new NativeRoomError(404, "group_not_found");
    }
    db.prepare("INSERT OR IGNORE INTO relay_m4a_rooms (group_id) VALUES (?)").run(groupId);
    db.prepare("DELETE FROM relay_m4a_room_members WHERE group_id = ?").run(groupId);
    const insert = db.prepare("INSERT INTO relay_m4a_room_members (group_id, account_id, name) VALUES (?, ?, ?)");
    for (const account of accounts) insert.run(groupId, account.id, account.alias);
    const keep = new Set(accounts.map(({ id }) => id));
    const pending = db.prepare(`
      SELECT id, recipient FROM relay_v3_room_deliveries WHERE group_id = ? AND owner_id = ?
      AND native = 1 AND status = 'pending' AND job_id IS NULL AND lease_token IS NULL
    `).all(groupId, ownerId) as { id: string; recipient: string }[];
    const fail = db.prepare(`
      UPDATE relay_v3_room_deliveries SET status = 'failed', error = 'muse4ai_room_member_removed', finished_at = ?
      WHERE id = ?
    `);
    for (const delivery of pending) if (!keep.has(delivery.recipient)) fail.run(new Date().toISOString(), delivery.id);
  }).immediate();
}

export function createNativeM4aGroup(
  ownerId: string,
  name: string,
  rules: string | null,
  accounts: NativeRoomAccount[],
): string {
  const id = randomUUID();
  db.transaction(() => {
    db.prepare("INSERT INTO relay_groups (id, owner_id, name, rules) VALUES (?, ?, ?, ?)")
      .run(id, ownerId, name, rules);
    setNativeM4aGroupMembers(id, ownerId, accounts);
  }).immediate();
  return id;
}

export async function loadProjectM4aAccounts(projectId: string, ownerId: string): Promise<NativeRoomAccount[]> {
  const connection = getMuse4aiConnection(ownerId);
  if (!connection) throw new NativeRoomError(503, "muse4ai_unconfigured");
  const assigned = readMuse4aiProjectRoster(db, projectId);
  try {
    return (await listMuse4aiAccounts(connection)).filter(({ id }) => assigned === null || assigned.has(id));
  } catch {
    throw new NativeRoomError(502, "muse4ai_connection_failed");
  }
}

export async function loadStudioM4aChatAccounts(projectId: string, ownerId: string) {
  const project = db.prepare("SELECT m4a_account_ids_json, muse_recipients_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
    .get(projectId, ownerId) as { m4a_account_ids_json: string | null; muse_recipients_json: string } | undefined;
  if (!project) throw new NativeRoomError(404, "project_not_found");
  const assigned = studioAccountIds(project.m4a_account_ids_json);
  if (!assigned && studioAccountIds(project.muse_recipients_json)?.size) {
    throw new NativeRoomError(409, "m4a_roster_required");
  }
  const connection = getMuse4aiConnection(ownerId);
  if (!connection) throw new NativeRoomError(503, "muse4ai_unconfigured");
  const accounts = (await listMuse4aiAccounts(connection)).filter(account =>
    (!assigned || assigned.has(account.id)) && !["all", "auto"].includes(account.alias.toLowerCase()) &&
    getEffectiveMuse4aiModes(ownerId, connection, account).chat);
  if (getMuse4aiConnection(ownerId)?.id !== connection.id) {
    throw new NativeRoomError(409, "muse4ai_connection_changed");
  }
  return { connection, accounts, roster: project.m4a_account_ids_json };
}

export async function syncStudioM4aGroup(
  projectId: string, ownerId: string, groupId: string, conversationId: string,
): Promise<void> {
  const connection = getMuse4aiConnection(ownerId);
  if (!connection) return;
  const accounts = await listMuse4aiAccounts(connection);
  if (getMuse4aiConnection(ownerId)?.id !== connection.id) return;
  db.transaction(() => {
    const project = db.prepare(`
      SELECT m4a_account_ids_json, muse_recipients_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?
      AND (
        EXISTS (SELECT 1 FROM relay_cinema_managers m WHERE m.project_id = ? AND m.owner_id = ?
          AND m.group_id = ? AND m.conversation_id = ?)
        OR EXISTS (SELECT 1 FROM relay_desk_production_sessions s WHERE s.project_id = ?
          AND s.group_id = ?)
      )
    `).get(projectId, ownerId, projectId, ownerId, groupId, conversationId,
      projectId, groupId) as { m4a_account_ids_json: string | null; muse_recipients_json: string } | undefined;
    const row = db.prepare("SELECT participants FROM relay_conversations WHERE id = ? AND owner_id = ? AND group_id = ?")
      .get(conversationId, ownerId, groupId) as { participants: string } | undefined;
    if (!project || !row) return;
    const assigned = studioAccountIds(project.m4a_account_ids_json);
    const requiresConfirmation = !assigned && Boolean(studioAccountIds(project.muse_recipients_json)?.size);
    const members = accounts.filter(account => !requiresConfirmation && (!assigned || assigned.has(account.id)) &&
      account.alias.toLowerCase() !== "all" && getEffectiveMuse4aiModes(ownerId, connection, account).chat)
      .map(({ id, alias }) => ({ id, alias }));
    const previous = loadNativeM4aGroupMembers(groupId, ownerId);
    if (db.prepare("SELECT 1 FROM relay_desk_project_groups WHERE project_id = ? AND group_id = ?")
      .get(projectId, groupId) && isNativeM4aGroup(groupId)) return;
    if (!isNativeM4aGroup(groupId) || JSON.stringify(members) !== JSON.stringify(previous)) {
      setNativeM4aGroupMembers(groupId, ownerId, members);
    }
    const others = (JSON.parse(row.participants) as Array<{ kind: string }>).filter(person => person.kind !== "muse");
    const participants = JSON.stringify([...others, ...members.map(({ id, alias }) => ({ kind: "muse", ref: id, name: alias }))]);
    const mode = others.length > 0 ? (members.length > 0 ? "mixed" : "openai") : "muse_group";
    db.prepare("UPDATE relay_conversations SET participants = ?, mode = ? WHERE id = ? AND owner_id = ? AND (participants <> ? OR mode <> ?)")
      .run(participants, mode, conversationId, ownerId, participants, mode);
  }).immediate();
}

export function selectNativeRoomAccounts(ids: unknown, available: NativeRoomAccount[]): NativeRoomAccount[] {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 64 ||
    ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 128) ||
    new Set(ids.map((id: string) => id.toLowerCase())).size !== ids.length) {
    throw new NativeRoomError(400, "invalid_m4a_group_members");
  }
  const byId = new Map(available.map((account) => [account.id, account]));
  const selected = ids.map((id) => byId.get(id));
  if (selected.some((account) => !account)) throw new NativeRoomError(400, "m4a_group_account_not_in_project");
  const accounts = selected as NativeRoomAccount[];
  if (accounts.some(({ alias }) => alias.length > 64 || !alias.trim() || alias.trim().toLowerCase() === "all") ||
      new Set(accounts.map(({ alias }) => alias.trim().toLowerCase())).size !== accounts.length) {
    throw new NativeRoomError(400, "m4a_group_ambiguous_account_names");
  }
  return accounts;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mountNativeM4aRoomMessages(app: Express, jsonParser: RequestHandler): void {
  app.get("/api/m4a/groups/:id/events", requireOwnerAuth, (req, res) => {
    const { userId } = getOwnerAuth(req);
    const groupId = String(req.params.id);
    const room = db.prepare(`
      SELECT 1 FROM relay_groups g JOIN relay_m4a_rooms r ON r.group_id = g.id
      WHERE g.id = ? AND g.owner_id = ?
    `).get(groupId, userId);
    if (!room) {
      res.status(404).json({ error: "group_not_found" });
      return;
    }

    const stream = openSseStream(res, { onClientDisconnect: () => cleanup() });
    const notify = () => stream.writeEvent("update", {});
    const unsubscribe = relayEvents.onMuse4aiRoomUpdated(userId, groupId, notify);
    const unsubscribeShutdown = relayEvents.onRelayShutdown(() => {
      cleanup();
      stream.close();
    });
    function cleanup() {
      unsubscribe();
      unsubscribeShutdown();
    }
    notify();
  });

  app.post("/api/m4a/groups/:id/messages", requireOwnerAuth, jsonParser, async (req, res) => {
    const auth = getOwnerAuth(req);
    if (isSubmitFrozen()) {
      res.status(503).json({ error: "submit_frozen" });
      return;
    }
    const groupId = String(req.params.id);
    if (!UUID.test(groupId)) {
      res.status(400).json({ error: "invalid_group_id" });
      return;
    }
    const {
      prompt, reference_file_paths: paths = [], reply_to: replyTo,
      record_only: recordOnly, request_id: requestId,
    } = req.body ?? {};
    if (typeof prompt !== "string" || prompt.length > 28_000 || !Array.isArray(paths) ||
      paths.length > 4 || paths.some((path) => typeof path !== "string" || !getGatewayFileForOwner(path, auth.userId)) ||
      (!prompt.trim() && paths.length === 0) || (recordOnly !== undefined && typeof recordOnly !== "boolean") ||
      (requestId !== undefined && (typeof requestId !== "string" || !UUID.test(requestId)))) {
      res.status(400).json({ error: "invalid_m4a_group_message" });
      return;
    }
    const bound = db.prepare(`
      SELECT c.project_id, t.id AS studio_id
      FROM relay_conversations c
      LEFT JOIN relay_tool_projects t ON t.owner_id = c.owner_id AND t.id = COALESCE(
        (SELECT m.project_id FROM relay_cinema_managers m WHERE m.conversation_id = c.id AND m.owner_id = c.owner_id),
        (SELECT s.project_id FROM relay_desk_production_sessions s WHERE s.group_id = c.group_id),
        (SELECT g.project_id FROM relay_desk_project_groups g WHERE g.group_id = c.group_id)
      )
      JOIN relay_m4a_rooms r ON r.group_id = c.group_id
      WHERE c.group_id = ? AND c.owner_id = ? LIMIT 1
    `).get(groupId, auth.userId) as { project_id: string; studio_id: string | null } | undefined;
    if (!bound) {
      res.status(404).json({ error: "group_not_found" });
      return;
    }

    try {
      const connection = getMuse4aiConnection(auth.userId);
      if (!connection) throw new NativeRoomError(503, "muse4ai_unconfigured");
      // Route mentions against the saved display names, then confirm the same
      // stable IDs still belong to this project and directory.
      const members = loadNativeM4aGroupMembers(groupId, auth.userId);
      const roster = members.map(({ id, alias }) => ({ muse_recipient: id, name: alias }));
      const shortNames = members.map(({ alias }) => alias.replace(/(?<=\S)@[^\s@]+\.[^\s@]+$/, ""));
      for (const [index, member] of members.entries()) {
        const short = shortNames[index]!;
        const key = short.toLowerCase();
        if (short !== member.alias && key !== "all" &&
            shortNames.filter(name => name.toLowerCase() === key).length === 1) {
          roster.push({ muse_recipient: member.id, name: short });
        }
      }
      const names = ["all", ...roster.map(({ name }) => name)]
        .sort((a, b) => b.length - a.length)
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const routing = new RegExp(`(^|[^\\p{L}\\p{N}_@])(@(?:${names.join("|")})(?![\\p{L}\\p{N}_]))`, "giu");
      const mentions = [...prompt.matchAll(routing)].map((match) => match[2]).join(" ");
      const named = parseMentionTargets(mentions, roster, null).map(({ recipient }) => recipient);
      const privatePrompt = prompt.replace(routing, "$1").trim();
      const replyId = typeof replyTo?.message_id === "string" && replyTo.message_id.length <= 128
        ? replyTo.message_id : undefined;
      const replyRecipient = resolveGroupReplyMuse(auth.userId, groupId, replyId);
      const defaultToRoom = !replyId && mentions.length === 0 && (members.length === 1 || bound.studio_id !== null);
      const deskGroup = isDeskProductionGroup(auth.userId, groupId);
      const matches = recordOnly || deskGroup ? [] : members.filter(({ id }) =>
        defaultToRoom || id.toLowerCase() === replyRecipient || named.includes(id.toLowerCase()),
      );
      const nativeAccounts = new Map<string, string>();
      if (matches.length > 0) {
        if (!privatePrompt && paths.length === 0) throw new NativeRoomError(400, "invalid_m4a_group_message");
        const studio = bound.studio_id ? db.prepare("SELECT m4a_account_ids_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
          .get(bound.studio_id, auth.userId) as { m4a_account_ids_json: string | null } | undefined : undefined;
        const assigned = studioAccountIds(studio?.m4a_account_ids_json);
        const accounts = studio
          ? (await listMuse4aiAccounts(connection)).filter(account => (!assigned || assigned.has(account.id)) &&
            getEffectiveMuse4aiModes(auth.userId, connection, account).chat)
          : await loadProjectM4aAccounts(bound.project_id, auth.userId);
        const current = new Map(accounts.map(({ id, alias }) => [id, alias]));
        for (const member of matches) {
          const alias = current.get(member.id);
          if (!alias) throw new NativeRoomError(409, "m4a_group_account_not_in_project");
          nativeAccounts.set(member.id, alias);
        }
        if (getMuse4aiConnection(auth.userId)?.id !== connection.id) {
          throw new NativeRoomError(409, "muse4ai_room_connection_changed");
        }
        const latest = new Map(loadNativeM4aGroupMembers(groupId, auth.userId).map(({ id, alias }) => [id, alias]));
        if (matches.some(({ id, alias }) => latest.get(id) !== alias)) {
          throw new NativeRoomError(409, "muse4ai_room_roster_changed");
        }
      }
      const params: Record<string, unknown> = { thread_id: groupId, reference_file_paths: paths };
      const quote = replyTo && typeof replyTo.sender === "string" && typeof replyTo.excerpt === "string"
        ? { sender: replyTo.sender.slice(0, 100), excerpt: replyTo.excerpt.slice(0, 500), ...(replyId ? { message_id: replyId } : {}) }
        : undefined;
      if (quote) params.reply_to = quote;
      const result = db.transaction(() => {
        const result = submitMuse4aiRoomPost({
          groupId, ownerId: auth.userId, ownerName: auth.displayName, text: prompt,
          params,
          targets: matches.map(({ id, alias }) => ({ kind: "muse", recipient: id, name: alias })),
          referencesByRecipient: Object.fromEntries(matches.map(({ id }) => [id, paths])),
          dispatchKey: requestId,
          native: { connectionId: connection.id, accounts: nativeAccounts, prompt: prependReplyQuote(privatePrompt, quote) },
        });
        if (deskGroup && auth.actorId === auth.userId && typeof result.body.id === "string" && prompt.trim()) {
          recordTrustedDeskOwnerMessage(auth.userId, groupId, result.body.id, prompt.trim());
        }
        return result;
      }).immediate();
      if (result.status === 201 && deskGroup) relayEvents.emitMuse4aiRoomUpdated(auth.userId, groupId);
      res.status(result.status).json(result.body);
    } catch (error) {
      if (!(error instanceof NativeRoomError || error instanceof Muse4aiApiError)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
}
