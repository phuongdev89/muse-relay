import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { signMessage } from "./relay/crypto.js";
import { fanoutGroupMessage, GROUP_TURN_LIMIT, loadGroupRoster, parseMentionTargets, truncateUtterance } from "./relay/groups.js";

export function storeDeskGroupMessage(input: {
  groupId: string;
  ownerId: string;
  credentialId: string;
  agentName: string;
  text: string;
  paths: string[];
  dispatch: boolean;
  onMessageQueued?: (recipient: string, id: string) => void;
}) {
  const id = randomUUID();
  const nonce = randomUUID();
  const now = new Date();
  const expiresAtUnix = Math.floor(now.getTime() / 1000) + 30 * 60;
  const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
  const params = {
    prompt: `[${input.agentName}]: ${input.text}`,
    thread_id: input.groupId,
    desk_agent: true,
    ...(input.paths.length ? { reference_file_paths: input.paths } : {}),
  };
  const signature = signMessage({
    id, owner_id: input.ownerId, recipient: input.credentialId, action: "chat", params,
    nonce, expires_at_unix: expiresAtUnix,
  });
  const latest = db.prepare(`
    SELECT MAX(turn) AS turn FROM relay_group_posts WHERE group_id = ? AND owner_id = ?
      AND rowid > COALESCE((SELECT MAX(rowid) FROM relay_group_posts
        WHERE group_id = ? AND owner_id = ? AND from_kind = 'owner'), 0)
  `).get(input.groupId, input.ownerId, input.groupId, input.ownerId) as { turn: number | null };
  const turn = Math.min(GROUP_TURN_LIMIT, (latest.turn ?? 1) + 1);
  const targets = !input.dispatch || (latest.turn ?? 0) >= GROUP_TURN_LIMIT ? []
    : parseMentionTargets(input.text, loadGroupRoster({ groupId: input.groupId, ownerId: input.ownerId }), input.credentialId);

  const dispatched = fanoutGroupMessage({
    ownerId: input.ownerId, groupId: input.groupId, fromKind: "openai", fromName: input.agentName,
    turn, targets, utterance: truncateUtterance(input.text), referenceFilePaths: input.paths,
    onMessageQueued: input.onMessageQueued,
  });
  db.prepare(`
    INSERT INTO relay_messages
      (id, owner_id, recipient, action, params, status, completed_at, nonce, expires_at, expires_at_unix, signature, created_at)
    VALUES (?, ?, ?, 'chat', ?, 'done', ?, ?, ?, ?, ?, ?)
  `).run(id, input.ownerId, input.credentialId, JSON.stringify(params), now.toISOString(),
    nonce, expiresAt, expiresAtUnix, signature, now.toISOString());
  db.prepare(`
    INSERT INTO relay_group_posts (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id, created_at)
    VALUES (?, ?, ?, 'openai', ?, ?, ?, ?)
  `).run(id, input.groupId, input.ownerId, input.agentName, turn, dispatched.batchId, now.toISOString());
  db.prepare(`
    INSERT INTO relay_results (id, message_id, owner_id, status, output, created_at)
    VALUES (?, ?, ?, 'done', ?, ?)
  `).run(randomUUID(), id, input.ownerId, JSON.stringify({ text: input.text, file_paths: input.paths }), now.toISOString());

  return {
    id, group_id: input.groupId, sender_name: input.agentName, from_kind: "openai",
    message_ids: dispatched.messageIds.length ? dispatched.messageIds : [id],
    status: dispatched.messageIds.length ? "pending" : "done", expires_at: expiresAt,
  };
}
