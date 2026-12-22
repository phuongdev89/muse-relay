import { randomUUID } from "node:crypto";
import { db } from "../db.js";
import { prependReplyQuote } from "../relay/validation.js";
import {
  isGatewayFileOwnedBy,
  linkGatewayFilesToConversation,
  MAX_GATEWAY_FILE_BYTES,
  readGatewayFileBuffer,
  saveGatewayFile,
} from "../files.js";
import {
  createMuse4aiChat,
  downloadMuse4aiAsset,
  ensureFilenameExtension,
  getMuse4aiJob,
  muse4aiAccountFor,
  muse4aiConfigured,
  muse4aiConnectionId,
  muse4aiJobMatchesAccount,
  Muse4aiApiError,
  uploadMuse4aiReference,
  type Muse4aiJob,
} from "./client.js";

const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const POLL_MS = 4_000;
const RETRY_MS = 60_000;
const privateChatEnabled = process.env.MUSE4AI_PRIVATE_CHAT_ENABLED === "true";

interface PrivateTurn {
  id: string;
  owner_id: string;
  thread_id: string | null;
  recipient: string;
  account: string;
  connection_id: string;
  params: string;
  attachment_ids: string | null;
  remote_job_id: string | null;
  remote_conversation_id: string | null;
  status: "pending" | "claimed" | "done" | "failed";
  completed_at: string | null;
  output: string | null;
  error: string | null;
}

interface PrivateParams {
  prompt: string;
  thread_id: string | null;
  reference_file_paths: string[];
  reply_to?: { message_id: string; sender: string; excerpt: string };
}

interface PrivateSubmitResult {
  status: number;
  body: Record<string, string>;
}

/** Returns null for operations outside the private chat cutover. */
export function tryEnqueueMuse4aiPrivateChat(
  ownerId: string,
  payload: {
    action?: unknown;
    group_id?: unknown;
    recipient?: unknown;
    speaker?: unknown;
    owner_approve?: unknown;
    client_request_id?: unknown;
    params?: Record<string, unknown>;
  } | null,
): PrivateSubmitResult | null {
  const params = payload?.params;
  if (payload?.action !== "chat" || payload.group_id !== undefined || payload.speaker !== undefined ||
      payload.owner_approve !== undefined || typeof payload.recipient !== "string" || !params) {
    return null;
  }
  if (params.thread_id != null && typeof params.thread_id !== "string") return null;
  const threadId = params.thread_id ?? null;
  const recipient = payload.recipient.trim().toLowerCase();
  const account = muse4aiAccountFor(recipient);
  const current = db.prepare(`
    SELECT account, connection_id FROM relay_muse4ai_private_turns
    WHERE owner_id = ? AND thread_id IS ? AND recipient = ? LIMIT 1
  `).get(ownerId, threadId, recipient) as { account: string; connection_id: string } | undefined;
  if ((!privateChatEnabled || !account) && !current) return null;

  const ownerAllowlist = process.env.RELAY_OWNER_ID?.trim();
  if (ownerAllowlist && ownerAllowlist !== ownerId) {
    return { status: 403, body: { error: "forbidden" } };
  }
  const ownsAgent = db.prepare(`
    SELECT 1 FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ? AND cap_chat = 1
  `).get(recipient, ownerId);
  if (!ownsAgent) return { status: 404, body: { error: "agent_not_found" } };
  if (threadId !== null) {
    const conversation = db.prepare(`
      SELECT mode, group_id, participants FROM relay_conversations WHERE id = ? AND owner_id = ?
    `).get(threadId, ownerId) as { mode: string; group_id: string | null; participants: string } | undefined;
    if (!conversation) return { status: 404, body: { error: "conversation_not_found" } };
    if (conversation.group_id !== null || conversation.mode !== "muse_single") return null;
    const participants = JSON.parse(conversation.participants) as Array<{ kind: string; ref: string }>;
    if (participants.length !== 1 || participants[0]?.kind !== "muse" ||
        participants[0].ref.toLowerCase() !== recipient) {
      return { status: 404, body: { error: "conversation_not_found" } };
    }
  }
  if (!privateChatEnabled || !muse4aiConnectionId || !account ||
      (current && (current.account !== account || current.connection_id !== muse4aiConnectionId))) {
    return { status: 503, body: { error: "muse4ai_account_unavailable" } };
  }

  const requestId = payload.client_request_id;
  if (typeof requestId !== "string" || !ID_RE.test(requestId)) {
    return { status: 400, body: { error: "invalid_client_request_id" } };
  }
  const prompt = typeof params.prompt === "string" ? params.prompt : "";
  if (!prompt.trim() || [...prompt].length > 32_000) {
    return { status: 400, body: { error: "invalid_prompt" } };
  }
  const paths = params.reference_file_paths ?? [];
  if (!Array.isArray(paths) || paths.length > 10 || paths.some(
    (path) => typeof path !== "string" || !isGatewayFileOwnedBy(path, ownerId),
  )) {
    return { status: 400, body: { error: "invalid_reference_files" } };
  }
  const data: PrivateParams = { prompt, thread_id: threadId, reference_file_paths: paths };
  const reply = params.reply_to;
  if (reply && typeof reply === "object" && "message_id" in reply &&
      typeof reply.message_id === "string" && "sender" in reply && typeof reply.sender === "string" &&
      "excerpt" in reply && typeof reply.excerpt === "string") {
    data.reply_to = {
      message_id: reply.message_id.slice(0, 64),
      sender: reply.sender.slice(0, 64),
      excerpt: reply.excerpt.slice(0, 500),
    };
  }
  const stored = JSON.stringify(data);

  return db.transaction((): PrivateSubmitResult => {
    const existing = db.prepare(`
      SELECT id, params, recipient FROM relay_muse4ai_private_turns
      WHERE owner_id = ? AND thread_id IS ? AND recipient = ? AND client_request_id = ?
    `).get(ownerId, threadId, recipient, requestId) as { id: string; params: string } | undefined;
    if (existing) {
      return existing.params === stored
        ? { status: 201, body: { message_id: existing.id, status: "pending" } }
        : { status: 409, body: { error: "idempotency_conflict" } };
    }
    const pending = db.prepare(`
      SELECT 1 FROM relay_muse4ai_private_turns
      WHERE owner_id = ? AND thread_id IS ? AND recipient = ? AND status IN ('pending', 'claimed')
    `).get(ownerId, threadId, recipient);
    if (pending) return { status: 409, body: { error: "conversation_busy" } };

    const previous = db.prepare(`
      SELECT remote_conversation_id FROM relay_muse4ai_private_turns
      WHERE owner_id = ? AND thread_id IS ? AND recipient = ? AND remote_conversation_id IS NOT NULL
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(ownerId, threadId, recipient) as { remote_conversation_id: string } | undefined;
    const id = randomUUID();
    db.prepare(`
      INSERT INTO relay_muse4ai_private_turns
        (id, owner_id, thread_id, recipient, account, connection_id, client_request_id, params, remote_conversation_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(id, ownerId, threadId, recipient, account, muse4aiConnectionId, requestId, stored,
      previous?.remote_conversation_id ?? null, new Date().toISOString());
    if (threadId) linkGatewayFilesToConversation(ownerId, threadId, paths);
    return { status: 201, body: { message_id: id, status: "pending" } };
  }).immediate();
}

export function getMuse4aiPrivateResults(ownerId: string, ids: string[]) {
  if (!ids.length) return [];
  return (db.prepare(`
    SELECT id, status, output, error, completed_at FROM relay_muse4ai_private_turns
    WHERE owner_id = ? AND completed_at IS NOT NULL AND id IN (${ids.map(() => "?").join(",")})
  `).all(ownerId, ...ids) as PrivateTurn[]).map((row) => ({
    message_id: row.id,
    status: row.status,
    output: row.output || "{}",
    error: row.error,
    created_at: row.completed_at!,
    worker_chat_id: null,
    runner_id: null,
    muse_id: null,
  }));
}

async function uploadAttachments(turn: PrivateTurn, params: PrivateParams): Promise<string[]> {
  if (turn.attachment_ids !== null) return JSON.parse(turn.attachment_ids) as string[];
  const ids: string[] = [];
  for (const path of params.reference_file_paths) {
    if (!isGatewayFileOwnedBy(path, turn.owner_id)) throw new Muse4aiApiError(400, "invalid_reference_files");
    let file: ReturnType<typeof readGatewayFileBuffer>;
    try {
      file = readGatewayFileBuffer(path, MAX_REFERENCE_BYTES);
    } catch {
      throw new Muse4aiApiError(400, "invalid_reference_files");
    }
    ids.push(await uploadMuse4aiReference(file.buffer, file.name));
  }
  db.prepare("UPDATE relay_muse4ai_private_turns SET attachment_ids = ? WHERE id = ?")
    .run(JSON.stringify(ids), turn.id);
  return ids;
}

async function cacheOutputFiles(turn: PrivateTurn, job: Muse4aiJob): Promise<{ paths: string[]; errors: string[] }> {
  const paths: string[] = [];
  const errors: string[] = [];
  for (const output of job.outputs) {
    const filename = ensureFilenameExtension(output.filename || output.asset_id, output.mime);
    if (!output.available || output.bytes > MAX_GATEWAY_FILE_BYTES) {
      errors.push(filename);
      continue;
    }
    try {
      const response = await downloadMuse4aiAsset(output.asset_id);
      if (!response.body) throw new Muse4aiApiError(410, "missing_asset");
      const reader = response.body.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > MAX_GATEWAY_FILE_BYTES) throw new Muse4aiApiError(410, "asset_too_large");
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      if (size !== output.bytes) throw new Muse4aiApiError(410, "invalid_asset_size");
      if (!db.prepare("SELECT 1 FROM relay_muse4ai_private_turns WHERE id = ?").get(turn.id)) break;
      const saved = saveGatewayFile({
        ownerId: turn.owner_id,
        uploaderKind: "api",
        recipient: turn.recipient,
        threadId: turn.thread_id,
        filename,
        mimeType: output.mime,
        expectedSha256: output.sha256,
        buffer: Buffer.concat(chunks),
      });
      if (turn.thread_id) linkGatewayFilesToConversation(turn.owner_id, turn.thread_id, saved.id);
      paths.push(saved.gwPath);
    } catch (error) {
      const invalidFile = error instanceof Error && ["sha256_mismatch", "empty_file"].includes(error.message);
      if (!invalidFile && !(error instanceof Muse4aiApiError && [404, 410].includes(error.status))) throw error;
      errors.push(filename);
    }
  }
  return { paths, errors };
}

function finish(turn: PrivateTurn, status: "done" | "failed", output: string | null, error: string | null): void {
  db.prepare(`
    UPDATE relay_muse4ai_private_turns SET status = ?, output = ?, error = ?, completed_at = ?
    WHERE id = ? AND status IN ('pending', 'claimed')
  `).run(status, output, error, new Date().toISOString(), turn.id);
}

async function processTurn(turn: PrivateTurn): Promise<void> {
  if (turn.connection_id !== muse4aiConnectionId || turn.account !== muse4aiAccountFor(turn.recipient)) {
    db.prepare("UPDATE relay_muse4ai_private_turns SET next_poll_ms = ?, error = ? WHERE id = ?")
      .run(Date.now() + RETRY_MS, "muse4ai_account_unavailable", turn.id);
    return;
  }
  try {
    let job: Muse4aiJob;
    if (turn.remote_job_id) {
      job = await getMuse4aiJob(turn.remote_job_id);
    } else {
      const params = JSON.parse(turn.params) as PrivateParams;
      const attachments = await uploadAttachments(turn, params);
      const canSend = db.prepare(`
        SELECT 1 FROM relay_muse4ai_private_turns t
        JOIN relay_muses m ON m.owner_id = t.owner_id AND LOWER(m.recipient) = t.recipient AND m.cap_chat = 1
        WHERE t.id = ?
      `).get(turn.id);
      if (!canSend) {
        finish(turn, "failed", null, "agent_not_found");
        return;
      }
      job = await createMuse4aiChat({
        prompt: prependReplyQuote(params.prompt, params.reply_to),
        conversationId: turn.remote_conversation_id ?? undefined,
        account: turn.account,
        attachments,
        idempotencyKey: `relay-private-${turn.id}`,
      });
      db.prepare("UPDATE relay_muse4ai_private_turns SET remote_job_id = ? WHERE id = ?")
        .run(job.id, turn.id);
    }
    if (!muse4aiJobMatchesAccount(job, turn.account)) {
      finish(turn, "failed", null, "muse4ai_account_mismatch");
      return;
    }
    if (job.kind !== "chat" ||
        (turn.remote_conversation_id && job.conversation_id && turn.remote_conversation_id !== job.conversation_id) ||
        (job.status === "succeeded" && !job.conversation_id && !turn.remote_conversation_id)) {
      finish(turn, "failed", null, "muse4ai_conversation_mismatch");
      return;
    }
    db.prepare(`
      UPDATE relay_muse4ai_private_turns
      SET remote_conversation_id = COALESCE(?, remote_conversation_id),
          status = ?, next_poll_ms = ?, error = NULL
      WHERE id = ? AND status IN ('pending', 'claimed')
    `).run(job.conversation_id, job.status === "queued" ? "pending" : "claimed",
      Date.now() + POLL_MS, turn.id);

    if (job.status === "succeeded") {
      const { paths, errors } = await cacheOutputFiles(turn, job);
      finish(turn, "done", JSON.stringify({
        text: job.result?.text ?? "",
        file_paths: paths,
        notes: errors.length ? `Muse4AI files unavailable: ${errors.join(", ")}` : null,
      }), null);
    } else if (job.status === "failed" || job.status === "cancelled") {
      finish(turn, "failed", null, job.error?.message || job.note || `muse4ai_${job.status}`);
    } else if (job.status === "needs_review") {
      db.prepare("UPDATE relay_muse4ai_private_turns SET error = ? WHERE id = ?")
        .run(job.note || "muse4ai_needs_review", turn.id);
    }
  } catch (error) {
    if (error instanceof Muse4aiApiError && error.status < 500 &&
        ![401, 403, 408, 409, 429].includes(error.status)) {
      finish(turn, "failed", null, error.code);
      return;
    }
    db.prepare("UPDATE relay_muse4ai_private_turns SET next_poll_ms = ? WHERE id = ?")
      .run(Date.now() + RETRY_MS, turn.id);
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
let currentTick: Promise<void> | undefined;

export function runMuse4aiPrivateChatTick(): Promise<void> {
  if (currentTick) return currentTick;
  currentTick = (async () => {
    if (!muse4aiConfigured()) return;
    const turn = db.prepare(`
      SELECT * FROM relay_muse4ai_private_turns
      WHERE status IN ('pending', 'claimed') AND next_poll_ms <= ?
      ORDER BY next_poll_ms, created_at, id LIMIT 1
    `).get(Date.now()) as PrivateTurn | undefined;
    if (turn) await processTurn(turn);
  })().finally(() => { currentTick = undefined; });
  return currentTick;
}

export function startMuse4aiPrivateChat(): void {
  if (timer || !muse4aiConfigured()) return;
  timer = setInterval(() => {
    void runMuse4aiPrivateChatTick().catch((error: unknown) => {
      console.error("[muse4ai] private chat queue tick failed", error instanceof Error ? error.name : "unknown");
    });
  }, 1_000);
  timer.unref();
}

export async function stopMuse4aiPrivateChat(): Promise<void> {
  clearInterval(timer);
  timer = undefined;
  await currentTick;
}
