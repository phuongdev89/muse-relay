import { isDeskProductionGroup } from "../deskProduction.js";
import {
  muse4aiRoomConnectionChanged,
  muse4aiRoomHasPosts,
  muse4aiRoomRosterEligible,
  muse4aiRoomsEnabled,
  submitMuse4aiRoomPost,
} from "../muse4ai/rooms.js";
import { randomUUID } from "node:crypto";
import { db } from "../db.js";
import { env, isSubmitFrozen } from "../env.js";
import { relayEvents } from "../events.js";
import {
  isRetryableWorkerError,
  recordWorkerInfraFailure,
  recordWorkerSuccess,
} from "../productionQuota.js";
import {
  buildGatewayMuseSignedUrl,
  getGatewayFileById,
  isGatewayFileOwnedBy,
  isGatewayFilePath,
  linkGatewayFilesToConversation,
  parseGatewayFilePath,
  resolveConversationIdByThread,
  verifyMuseOutputGatewayFile,
} from "../files.js";
import {
  sha256Hex,
  signMessage,
  stableStringify,
  verifyMessageSignature,
} from "./crypto.js";
import {
  CINEMAFLOW_BAN_RE,
  GROUP_TURN_LIMIT,
  buildGroupContext,
  buildGroupRules,
  fanoutGroupMessage,
  loadGroupRoster,
  parseMentionTargets,
  resolveGroupReplyMuse,
  truncateUtterance,
  validateStructuredGroupPayload,
  type GroupFanoutTarget,
  type GroupMemberLike,
} from "./groups.js";
import { findCinemaProjectByGroup } from "../studioWorkspace.js";
import {
  markSatisfiedPatchReconciled,
  reconcileSatisfiedPendingPatchesForMuse,
} from "./patches.js";
import {
  isVersionAlreadySatisfied,
  normalizeResultMetaValue,
  parseMuseIdHeader,
  parseReferenceFilePathsByRecipient,
  prependReplyQuote,
  validateParams,
  validateResultBody,
  type PatchDirection,
  type ReplyToMeta,
  type ValidatedResultBody,
} from "./validation.js";
import { getRuntimeSetting } from "../runtimeSettings.js";
import { recordProductionMessageExchange } from "../productionVerbose.js";
import {
  reconcileGenerationAgentSubmit,
  reconcileGenerationSystemTermination,
  recordGenerationAttemptClaim,
} from "./generationCounters.js";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ResolvedMuse {
  id: string;
  ownerId: string;
  recipient: string;
  name: string;
  setupDone: boolean;
  lastClaimAt: string | null;
  relayVersion: string | null;
  patchSeq: number | null;
  lastMuseId: string | null;
}

const PROGRESS_LEASE_SECONDS = 1800;
const NOTIFY_DEDUP_WINDOW_MS = 7 * 86_400_000;

const lastHeartbeatWriteMs = new Map<string, number>();
let leaseSweeperTimer: ReturnType<typeof setInterval> | null = null;

function getAllowedOwnerId(): string | null {
  void env.relayOwnerId;
  return process.env.RELAY_OWNER_ID?.trim() || null;
}

function safeJsonParseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // malformed JSON
  }
  return null;
}

/**
 * Resolves a Muse from its `x-relay-token` via SHA-256 hash lookup in
 * `relay_muses`. Fail-closed: missing/unknown tokens return `null` with 0 DB
 * writes.
 */
export function resolveMuse(token: string | undefined | null): ResolvedMuse | null {
  if (!token) return null;
  const tokenHash = sha256Hex(token);
  const row = db
    .prepare(
      `SELECT id, owner_id, recipient, name, setup_done, last_claim_at, relay_version, patch_seq, last_muse_id
       FROM relay_muses
       WHERE token_hash = ?
       LIMIT 1`,
    )
    .get(tokenHash) as
    | {
        id: string;
        owner_id: string;
        recipient: string;
        name: string;
        setup_done: number;
        last_claim_at: string | null;
        relay_version: string | null;
        patch_seq: number | null;
        last_muse_id: string | null;
      }
    | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    recipient: String(row.recipient).toLowerCase(),
    name: String(row.name),
    setupDone: Number(row.setup_done) === 1,
    lastClaimAt: typeof row.last_claim_at === "string" ? row.last_claim_at : null,
    relayVersion: typeof row.relay_version === "string" ? row.relay_version : null,
    patchSeq:
      typeof row.patch_seq === "number" && Number.isInteger(row.patch_seq)
        ? row.patch_seq
        : null,
    lastMuseId: typeof row.last_muse_id === "string" ? row.last_muse_id : null,
  };
}

/**
 * Best-effort update of `relay_muses.last_muse_id` when an authenticated
 * request or WebSocket handshake carries a valid `X-Muse-Id`.
 */
export function recordMuseClientId(
  museRowId: string,
  clientMuseId: string | null | undefined,
): void {
  if (!clientMuseId) return;
  try {
    db.prepare(
      `UPDATE relay_muses
       SET last_muse_id = ?
       WHERE id = ? AND (last_muse_id IS NULL OR last_muse_id != ?)`,
    ).run(clientMuseId, museRowId, clientMuseId);
  } catch (err) {
    console.error("[relay] last_muse_id update failed:", err);
  }
}

/** Returns true when `recipient` corresponds to a registered Muse in `relay_muses`. */
export function isRegisteredRecipient(recipient: string): boolean {
  const row = db
    .prepare(
      `SELECT 1
       FROM relay_muses
       WHERE LOWER(recipient) = ?
       LIMIT 1`,
    )
    .get(recipient.toLowerCase());
  return Boolean(row);
}

/**
 * Best-effort heartbeat stamp on `relay_muses`. Throttled to at most once per
 * 60 seconds per Muse on empty polls, except when `forceWrite` is true (a
 * message was claimed), `setup_done === 0`, `last_claim_at === null`, or
 * `X-Relay-Version` / `X-Patch-Seq` headers differ from DB.
 */
import { insertMuseJobSync } from "../gateway.js";

const initialUsageConfirmedMuses = new Set<string>();
const initialUsageInFlightMuses = new Set<string>();

export function ensureInitialUsageRequest(muse: {
  ownerId: string;
  recipient: string;
}): boolean {
  const key = `${muse.ownerId}:${muse.recipient.toLowerCase()}`;
  if (initialUsageConfirmedMuses.has(key) || initialUsageInFlightMuses.has(key)) {
    return false;
  }
  initialUsageInFlightMuses.add(key);
  try {
    const existing = db
      .prepare(
        `SELECT 1 FROM relay_messages
         WHERE owner_id = ?
           AND LOWER(recipient) = ?
           AND action = 'command'
           AND json_extract(params, '$.command') = 'usage'
         LIMIT 1`,
      )
      .get(muse.ownerId, muse.recipient.toLowerCase());
    if (existing) {
      initialUsageConfirmedMuses.add(key);
      return false;
    }

    const inserted = insertMuseJobSync({
      ownerId: muse.ownerId,
      recipient: muse.recipient,
      action: "command",
      params: { command: "usage", prompt: "/usage" },
    });
    if (!inserted || !inserted.id) {
      return false;
    }
    initialUsageConfirmedMuses.add(key);
    return true;
  } catch (err) {
    console.error("[relay] initial /usage request failed:", err);
    return false;
  } finally {
    initialUsageInFlightMuses.delete(key);
  }
}

export function recordClaimHeartbeat(
  muse: ResolvedMuse,
  headerVersion: string | null,
  headerPatchSeq: number | null,
  forceWrite: boolean,
  headerMuseId: string | null = null,
): void {
  const nowMs = Date.now();
  const versionChanged =
    headerVersion !== null && headerVersion !== muse.relayVersion;
  const seqChanged =
    headerPatchSeq !== null && headerPatchSeq !== muse.patchSeq;
  const museIdChanged =
    headerMuseId !== null && headerMuseId !== muse.lastMuseId;
  const mustWriteNow =
    forceWrite ||
    !muse.setupDone ||
    muse.lastClaimAt === null ||
    versionChanged ||
    seqChanged ||
    museIdChanged;
  const lastWritten = lastHeartbeatWriteMs.get(muse.id) ?? 0;

  if (!mustWriteNow && nowMs - lastWritten < getRuntimeSetting("HEARTBEAT_THROTTLE_MS")) {
    return;
  }

  try {
    const nowIso = new Date(nowMs).toISOString();
    const sets = ["last_claim_at = ?", "setup_done = 1"];
    const args: unknown[] = [nowIso];

    if (versionChanged) {
      sets.push("relay_version = ?", "version_checked_at = ?");
      args.push(headerVersion, nowIso);
    }
    if (seqChanged) {
      sets.push("patch_seq = ?");
      args.push(headerPatchSeq);
      if (!versionChanged) {
        sets.push("version_checked_at = ?");
        args.push(nowIso);
      }
    }
    if (headerMuseId !== null) {
      sets.push("last_muse_id = ?");
      args.push(headerMuseId);
    }

    args.push(muse.id);
    db.prepare(`UPDATE relay_muses SET ${sets.join(", ")} WHERE id = ?`).run(
      ...args,
    );
    if (headerMuseId !== null) {
      muse.lastMuseId = headerMuseId;
    }
    lastHeartbeatWriteMs.set(muse.id, nowMs);

    if (versionChanged && headerVersion !== null) {
      reconcileSatisfiedPendingPatchesForMuse(
        muse.recipient,
        headerVersion,
        muse.ownerId,
      );
    }
    ensureInitialUsageRequest(muse);
  } catch (err) {
    console.error("[relay] heartbeat update failed:", err);
  }
}

interface CandidateMessageRow {
  id: string;
  owner_id: string;
  recipient: string;
  action: string;
  params: string;
  nonce: string;
  expires_at_unix: number;
  signature: string;
  attempts: number;
  created_at: string;
}

function buildReferenceSignedUrls(
  params: Record<string, unknown>,
  ownerId: string,
  baseUrl?: string,
): { path: string; signed_url: string }[] {
  const effectiveBaseUrl = baseUrl ?? env.publicBaseUrl;
  const seen = new Set<string>();
  const out: { path: string; signed_url: string }[] = [];

  const list = params["reference_file_paths"];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item !== "string" || !item.startsWith("gw://")) continue;
      if (seen.has(item)) continue;
      seen.add(item);

      const parsed = parseGatewayFilePath(item);
      if (!parsed) continue;

      const record = getGatewayFileById(parsed.fileId);
      if (!record || record.owner_id.toLowerCase() !== ownerId.toLowerCase()) {
        continue;
      }

      const signedUrl = buildGatewayMuseSignedUrl(
        parsed.fileId,
        effectiveBaseUrl,
      );
      if (signedUrl) {
        out.push({ path: item, signed_url: signedUrl });
      }
    }
  }

  return out;
}

/**
 * Lists IDs of unexpired `pending` messages for `recipient` in FIFO order
 * without claiming or mutating any rows.
 */
export function listPendingMessageIdsForRecipient(recipient: string): string[] {
  const normRecipient = recipient.trim().toLowerCase();
  if (!normRecipient) return [];
  const ownerAllowlist = getAllowedOwnerId();
  const nowUnix = Math.floor(Date.now() / 1000);
  const sql = ownerAllowlist
    ? `SELECT id
       FROM relay_messages
       WHERE LOWER(recipient) = ? AND status = 'pending' AND expires_at_unix > ? AND owner_id = ?
       ORDER BY created_at ASC`
    : `SELECT id
       FROM relay_messages
       WHERE LOWER(recipient) = ? AND status = 'pending' AND expires_at_unix > ?
       ORDER BY created_at ASC`;
  const rows = (
    ownerAllowlist
      ? db.prepare(sql).all(normRecipient, nowUnix, ownerAllowlist)
      : db.prepare(sql).all(normRecipient, nowUnix)
  ) as Array<{ id: string }>;
  return rows.map((r) => String(r.id));
}

/**
 * Atomically claims the oldest valid pending message for `muse` inside
 * `BEGIN IMMEDIATE`, verifying HMAC-SHA256 signatures and attaching best-effort
 * group context.
 */
export function claimMessage(
  muse: ResolvedMuse,
  headers: {
    relayVersion: string | null;
    patchSeq: number | null;
    museId?: string | null;
  },
  baseUrl?: string,
): Record<string, unknown> {
  const ownerAllowlist = getAllowedOwnerId();
  const nowUnix = Math.floor(Date.now() / 1000);
  const claimMuseId = headers.museId ?? null;

  const claimTx = db.transaction(() => {
    const sql = ownerAllowlist
      ? `SELECT id, owner_id, recipient, action, params, nonce, expires_at_unix, signature, attempts, created_at
         FROM relay_messages
         WHERE LOWER(recipient) = ? AND status = 'pending' AND claim_id IS NULL AND expires_at_unix > ? AND owner_id = ?
           AND NOT EXISTS (SELECT 1 FROM relay_results r WHERE r.message_id = relay_messages.id)
         ORDER BY created_at ASC
         LIMIT ?`
      : `SELECT id, owner_id, recipient, action, params, nonce, expires_at_unix, signature, attempts, created_at
         FROM relay_messages
         WHERE LOWER(recipient) = ? AND status = 'pending' AND claim_id IS NULL AND expires_at_unix > ?
           AND NOT EXISTS (SELECT 1 FROM relay_results r WHERE r.message_id = relay_messages.id)
         ORDER BY created_at ASC
         LIMIT ?`;

    const candidates = (
      ownerAllowlist
        ? db.prepare(sql).all(muse.recipient, nowUnix, ownerAllowlist, getRuntimeSetting("CANDIDATE_LIMIT"))
        : db.prepare(sql).all(muse.recipient, nowUnix, getRuntimeSetting("CANDIDATE_LIMIT"))
    ) as CandidateMessageRow[];

    for (const candidate of candidates) {
      const parsedParams = safeJsonParseObject(candidate.params);
      const signatureOk =
        parsedParams !== null &&
        verifyMessageSignature(
          {
            id: candidate.id,
            owner_id: candidate.owner_id,
            recipient: candidate.recipient,
            action: candidate.action,
            params: parsedParams,
            nonce: candidate.nonce,
            expires_at_unix: candidate.expires_at_unix,
          },
          candidate.signature,
        );

      if (!signatureOk) {
        const failedAt = new Date().toISOString();
        const upd = db
          .prepare(
            `UPDATE relay_messages
             SET status = 'failed', completed_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(failedAt, candidate.id);
        if (upd.changes > 0) {
          db.prepare(
            `INSERT OR IGNORE INTO relay_results
               (id, message_id, owner_id, status, output, error)
             VALUES (?, ?, ?, 'failed', '{"file_paths":[],"notes":null,"text":null}', 'invalid_signature')`,
          ).run(randomUUID(), candidate.id, candidate.owner_id);
        }
        continue;
      }

      const claimId = randomUUID();
      const claimExpiresAt = new Date(
        (nowUnix + getRuntimeSetting(
          candidate.action === "chat" ? "CHAT_CLAIM_LEASE_SECONDS" : "CLAIM_LEASE_SECONDS",
        )) * 1000,
      ).toISOString();
      const claimedAt = new Date().toISOString();

      const upd = db
        .prepare(
          `UPDATE relay_messages
           SET status = 'processing',
               claim_id = ?,
               claim_expires_at = ?,
               claimed_at = ?,
               claim_muse_id = ?,
               attempts = attempts + 1
           WHERE id = ? AND status = 'pending' AND claim_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM relay_results r WHERE r.message_id = relay_messages.id)`,
        )
        .run(claimId, claimExpiresAt, claimedAt, claimMuseId, candidate.id);

      if (upd.changes === 0) continue;

      recordGenerationAttemptClaim(db, {
        messageId: candidate.id,
        claimId,
        ownerId: candidate.owner_id,
        recipient: candidate.recipient,
        action: candidate.action,
        nowIso: claimedAt,
        paramsJson: candidate.params,
        messageCreatedAt: candidate.created_at,
      });

      return {
        ownerId: candidate.owner_id,
        message: {
          id: candidate.id,
          claim_id: claimId,
          recipient: candidate.recipient,
          action: candidate.action,
          params: parsedParams,
          reference_signed_urls: [] as { path: string; signed_url: string }[],
          claim_expires_at: claimExpiresAt,
        },
      };
    }

    return null;
  });

  const claimed = claimTx.immediate();

  recordClaimHeartbeat(
    muse,
    headers.relayVersion,
    headers.patchSeq,
    claimed !== null,
    claimMuseId,
  );

  if (!claimed) {
    return { message: null };
  }

  claimed.message.reference_signed_urls = buildReferenceSignedUrls(
    claimed.message.params,
    claimed.ownerId,
    baseUrl,
  );

  let groupContext: {
    system_prompt: string | null;
    history: {
      kind: "owner" | "muse";
      from: string;
      text: string;
      created_at: string;
    }[];
  } | null = null;

  try {
    const ctx = buildGroupContext({
      messageId: claimed.message.id,
      museRecipient: muse.recipient,
    });
    if (ctx.isGroup) {
      groupContext = {
        system_prompt: ctx.systemPrompt,
        history: ctx.history,
      };
    }
  } catch (contextError) {
    console.error("[relay] group context failed:", contextError);
  }

  const response = {
    message: claimed.message,
    ...(groupContext ? { group: groupContext } : {}),
  };
  recordProductionMessageExchange(
    claimed.message.id,
    claimed.ownerId,
    "claim_response",
    claimMuseId ? { ...response, muse_id: claimMuseId } : response,
  );
  return response;
}

/**
 * Verifies that `muse` holds an active, unexpired `processing` claim on
 * `(messageId, claimId)` before allowing claim-bound gateway uploads.
 */
export function verifyActiveMessageClaim(
  muse: ResolvedMuse,
  messageId: string,
  claimId: string,
):
  | { ok: true; ownerId: string; recipient: string }
  | { ok: false; status: number; error: string } {
  const cleanMessageId = messageId.trim().toLowerCase();
  const cleanClaimId = claimId.trim().toLowerCase();
  const message = db
    .prepare(
      `SELECT id, owner_id, recipient, status, claim_id, claim_expires_at
       FROM relay_messages
       WHERE id = ?
       LIMIT 1`,
    )
    .get(cleanMessageId) as
    | {
        id: string;
        owner_id: string;
        recipient: string;
        status: string;
        claim_id: string | null;
        claim_expires_at: string | null;
      }
    | undefined;

  if (!message) {
    return { ok: false, status: 404, error: "message_not_found" };
  }
  if (String(message.recipient).toLowerCase() !== muse.recipient) {
    return { ok: false, status: 403, error: "recipient_mismatch" };
  }
  if (
    message.status !== "processing" ||
    (message.claim_id ?? "").toLowerCase() !== cleanClaimId
  ) {
    return { ok: false, status: 409, error: "claim_mismatch" };
  }
  if (
    message.claim_expires_at &&
    Date.parse(message.claim_expires_at) < Date.now()
  ) {
    return { ok: false, status: 409, error: "claim_expired" };
  }
  return {
    ok: true,
    ownerId: String(message.owner_id),
    recipient: String(message.recipient).toLowerCase(),
  };
}

export interface SubmitResultMeta {
  workerChatId?: string | null;
  runnerId?: string | null;
  museId?: string | null;
}

function validateOutputGatewayFiles(
  output: Record<string, unknown>,
  expected: {
    ownerId: string;
    recipient: string;
    messageId: string;
    claimId: string;
  },
): { status: number; body: Record<string, unknown> } | null {
  const outPaths = output["file_paths"];
  if (!Array.isArray(outPaths)) return null;
  for (const p of outPaths) {
    if (typeof p !== "string") continue;
    const check = verifyMuseOutputGatewayFile(p, expected);
    if (!check.ok) {
      const status =
        check.code === "invalid_path" || check.code === "file_not_found"
          ? 400
          : 403;
      return {
        status,
        body: { error: check.code, message: check.message },
      };
    }
  }
  return null;
}

function submitMessageProgress(
  muse: ResolvedMuse,
  result: Extract<ValidatedResultBody, { status: "progress" }>,
  meta: {
    workerChatId: string | null;
    runnerId: string | null;
    museId: string | null;
  },
): { status: number; body: Record<string, unknown> } {
  const payloadSha256 = sha256Hex(
    stableStringify({
      message_id: result.message_id,
      claim_id: result.claim_id,
      status: "progress",
      seq: result.seq,
      need_extend_lease: result.need_extend_lease,
      output: result.output,
    }),
  );

  const tx = db.transaction((): { status: number; body: Record<string, unknown> } => {
    const receivedAtMs = Date.now();
    const receivedAtIso = new Date(receivedAtMs).toISOString();

    const message = db
      .prepare(
        `SELECT id, owner_id, recipient, params, status, claim_id, claim_expires_at, claim_muse_id
         FROM relay_messages
         WHERE id = ?`,
      )
      .get(result.message_id) as
      | {
          id: string;
          owner_id: string;
          recipient: string;
          params: string;
          status: string;
          claim_id: string | null;
          claim_expires_at: string | null;
          claim_muse_id: string | null;
        }
      | undefined;

    if (!message) {
      return {
        status: 404,
        body: { error: "message_not_found" } as Record<string, unknown>,
      };
    }
    if (String(message.recipient).toLowerCase() !== muse.recipient) {
      return { status: 403, body: { error: "recipient_mismatch" } };
    }

    const existingResult = db
      .prepare("SELECT 1 FROM relay_results WHERE message_id = ? LIMIT 1")
      .get(result.message_id);
    if (existingResult) {
      return { status: 409, body: { error: "result_already_exists" } };
    }

    if (
      message.status !== "processing" ||
      (message.claim_id ?? "").toLowerCase() !== result.claim_id
    ) {
      return { status: 409, body: { error: "claim_mismatch" } };
    }

    const claimedMuseId =
      typeof message.claim_muse_id === "string" && message.claim_muse_id.trim()
        ? message.claim_muse_id.trim().toLowerCase()
        : null;
    if (claimedMuseId !== (meta.museId ?? null)) {
      return { status: 403, body: { error: "muse_id_mismatch" } };
    }

    const expMs = message.claim_expires_at
      ? Date.parse(message.claim_expires_at)
      : NaN;
    if (Number.isFinite(expMs) && expMs < receivedAtMs) {
      return { status: 409, body: { error: "claim_expired" } };
    }

    const secErr = validateOutputGatewayFiles(result.output, {
      ownerId: message.owner_id,
      recipient: muse.recipient,
      messageId: result.message_id,
      claimId: result.claim_id,
    });
    if (secErr) return secErr;

    const existingSeq = db
      .prepare(
        `SELECT id
         FROM relay_message_progress
         WHERE message_id = ? AND claim_id = ? AND seq = ?
         LIMIT 1`,
      )
      .get(result.message_id, result.claim_id, result.seq) as
      | { id: string }
      | undefined;

    if (existingSeq) {
      if (meta.museId) {
        recordMuseClientId(muse.id, meta.museId);
      }
      return {
        status: 200,
        body: {
          ok: true,
          message_id: result.message_id,
          claim_id: result.claim_id,
          status: "progress",
          seq: result.seq,
          duplicate: true,
          claim_expires_at: message.claim_expires_at ?? null,
        },
      };
    }

    const nextClaimExpiresAt = result.need_extend_lease
      ? new Date(receivedAtMs + PROGRESS_LEASE_SECONDS * 1000).toISOString()
      : (message.claim_expires_at ?? null);

    if (result.need_extend_lease) {
      db.prepare(
        `UPDATE relay_messages
         SET claim_expires_at = ?
         WHERE id = ? AND claim_id = ? AND status = 'processing'`,
      ).run(nextClaimExpiresAt, result.message_id, result.claim_id);
    }

    db.prepare(
      `UPDATE relay_claim_progress
       SET at = ?
       WHERE message_id = ? AND claim_id = ?`,
    ).run(receivedAtIso, result.message_id, result.claim_id);

    db.prepare(
      `INSERT INTO relay_message_progress
         (id, message_id, claim_id, owner_id, recipient, seq, output, need_extend_lease, payload_sha256, muse_id, worker_chat_id, runner_id, claim_expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      result.message_id,
      result.claim_id,
      message.owner_id,
      muse.recipient,
      result.seq,
      JSON.stringify(result.output),
      result.need_extend_lease ? 1 : 0,
      payloadSha256,
      meta.museId,
      meta.workerChatId,
      meta.runnerId,
      nextClaimExpiresAt,
      receivedAtIso,
    );

    if (meta.museId) {
      recordMuseClientId(muse.id, meta.museId);
    }

    try {
      const msgParams = safeJsonParseObject(message.params);
      let threadId =
        typeof msgParams?.thread_id === "string" && msgParams.thread_id.trim()
          ? msgParams.thread_id.trim()
          : null;
      if (!threadId) {
        const gp = db
          .prepare(
            "SELECT group_id FROM relay_group_posts WHERE message_id = ? AND owner_id = ? LIMIT 1",
          )
          .get(result.message_id, message.owner_id) as
          | { group_id: string }
          | undefined;
        if (gp?.group_id) threadId = gp.group_id;
      }
      const convId = resolveConversationIdByThread(message.owner_id, threadId);
      if (convId) {
        linkGatewayFilesToConversation(message.owner_id, convId, result.output);
      }
    } catch {
      // Best-effort conversation file linking; never break progress submit.
    }

    return {
      status: 200,
      body: {
        ok: true,
        message_id: result.message_id,
        claim_id: result.claim_id,
        status: "progress",
        seq: result.seq,
        claim_expires_at: nextClaimExpiresAt,
      },
    };
  });

  const outcome = tx.immediate();
  recordProductionMessageExchange(
    result.message_id,
    muse.ownerId,
    "submit_progress_exchange",
    {
      request: result,
      meta,
      response: outcome,
    },
  );
  return outcome;
}

function isMuseThreadMember(
  ownerId: string,
  recipient: string,
  threadId: string,
): boolean {
  const normOwner = ownerId.trim().toLowerCase();
  const normRecipient = recipient.trim().toLowerCase();

  const groupRow = db
    .prepare("SELECT id, owner_id FROM relay_groups WHERE id = ? LIMIT 1")
    .get(threadId) as { id: string; owner_id: string } | undefined;
  if (groupRow) {
    if (String(groupRow.owner_id).toLowerCase() !== normOwner) {
      return false;
    }
    const member = db
      .prepare(
        `SELECT 1
         FROM relay_group_members
         WHERE group_id = ? AND LOWER(muse_recipient) = ?
         LIMIT 1`,
      )
      .get(groupRow.id, normRecipient);
    return Boolean(member);
  }

  const convRow = db
    .prepare(
      `SELECT id, owner_id, group_id, participants
       FROM relay_conversations
       WHERE id = ?
       LIMIT 1`,
    )
    .get(threadId) as
    | {
        id: string;
        owner_id: string;
        group_id: string | null;
        participants: string;
      }
    | undefined;
  if (convRow) {
    if (String(convRow.owner_id).toLowerCase() !== normOwner) {
      return false;
    }
    let participantMatch = false;
    try {
      const parsed = JSON.parse(convRow.participants) as unknown;
      if (Array.isArray(parsed)) {
        participantMatch = parsed.some(
          (p) =>
            typeof p === "object" &&
            p !== null &&
            (p as { kind?: unknown }).kind === "muse" &&
            typeof (p as { ref?: unknown }).ref === "string" &&
            (p as { ref: string }).ref.trim().toLowerCase() === normRecipient,
        );
      }
    } catch {
      // ignore malformed participants JSON
    }
    if (participantMatch) return true;
    if (convRow.group_id) {
      const groupMember = db
        .prepare(
          `SELECT 1
           FROM relay_group_members
           WHERE group_id = ? AND LOWER(muse_recipient) = ?
           LIMIT 1`,
        )
        .get(convRow.group_id, normRecipient);
      return Boolean(groupMember);
    }
    return false;
  }

  return true;
}

function submitMuseNotify(
  muse: ResolvedMuse,
  result: Extract<ValidatedResultBody, { status: "notify" }>,
  meta: {
    workerChatId: string | null;
    runnerId: string | null;
    museId: string | null;
  },
): { status: number; body: Record<string, unknown> } {
  const tx = db.transaction((): { status: number; body: Record<string, unknown> } => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (result.recipient.toLowerCase() !== muse.recipient) {
      return {
        status: 403,
        body: { error: "recipient_mismatch" } as Record<string, unknown>,
      };
    }

    if (
      result.thread_id !== null &&
      !isMuseThreadMember(muse.ownerId, muse.recipient, result.thread_id)
    ) {
      return { status: 403, body: { error: "thread_forbidden" } };
    }

    const existingById = db
      .prepare(
        `SELECT id, owner_id, recipient, dedup_key
         FROM relay_muse_notifications
         WHERE id = ?
         LIMIT 1`,
      )
      .get(result.message_id) as
      | {
          id: string;
          owner_id: string;
          recipient: string;
          dedup_key: string;
        }
      | undefined;

    if (existingById) {
      if (
        String(existingById.owner_id).toLowerCase() ===
          muse.ownerId.toLowerCase() &&
        String(existingById.recipient).toLowerCase() === muse.recipient &&
        existingById.dedup_key === result.dedup_key
      ) {
        if (meta.museId) recordMuseClientId(muse.id, meta.museId);
        return {
          status: 200,
          body: {
            ok: true,
            message_id: existingById.id,
            status: "notify",
            duplicate: true,
          },
        };
      }
      return { status: 409, body: { error: "message_id_already_exists" } };
    }

    const cutoffMs = nowMs - NOTIFY_DEDUP_WINDOW_MS;
    const existingDedup = db
      .prepare(
        `SELECT id
         FROM relay_muse_notifications
         WHERE owner_id = ? AND LOWER(recipient) = ? AND dedup_key = ? AND created_at_ms > ?
         ORDER BY created_at_ms DESC
         LIMIT 1`,
      )
      .get(muse.ownerId, muse.recipient, result.dedup_key, cutoffMs) as
      | { id: string }
      | undefined;

    if (existingDedup) {
      if (meta.museId) recordMuseClientId(muse.id, meta.museId);
      return {
        status: 200,
        body: {
          ok: true,
          message_id: existingDedup.id,
          status: "notify",
          duplicate: true,
        },
      };
    }

    db.prepare(
      `INSERT INTO relay_muse_notifications
         (id, owner_id, recipient, thread_id, kind, text, dedup_key, muse_id, worker_chat_id, runner_id, created_at, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      result.message_id,
      muse.ownerId,
      muse.recipient,
      result.thread_id,
      result.kind,
      result.text,
      result.dedup_key,
      meta.museId,
      meta.workerChatId,
      meta.runnerId,
      nowIso,
      nowMs,
    );

    if (meta.museId) {
      recordMuseClientId(muse.id, meta.museId);
    }

    return {
      status: 200,
      body: {
        ok: true,
        message_id: result.message_id,
        status: "notify",
        duplicate: false,
      },
    };
  });

  return tx.immediate();
}

/**
 * Records a Muse's `submit_result` atomically with idempotent replay support,
 * multi-submit `progress`, proactive `notify`, wakes SSE/sync waiters via
 * `relayEvents`, and triggers best-effort group mention routing + Gateway
 * resource bridge.
 */
export async function submitResult(
  muse: ResolvedMuse,
  body: unknown,
  meta?: SubmitResultMeta,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = validateResultBody(body);
  const parsedMuseId = parseMuseIdHeader(meta?.museId);
  if (!parsedMuseId.ok) {
    throw new Error("muse_id must be a valid UUID");
  }
  const museId = parsedMuseId.museId;
  const workerChatId = normalizeResultMetaValue(meta?.workerChatId);
  const runnerId = normalizeResultMetaValue(meta?.runnerId);

  if (result.status === "progress") {
    return submitMessageProgress(muse, result, {
      workerChatId,
      runnerId,
      museId,
    });
  }

  if (result.status === "notify") {
    return submitMuseNotify(muse, result, {
      workerChatId,
      runnerId,
      museId,
    });
  }

  const payloadSha256 = sha256Hex(
    stableStringify({
      message_id: result.message_id,
      claim_id: result.claim_id,
      status: result.status,
      output: result.output,
      error: result.error,
    }),
  );

  const outputFilePaths = Array.isArray(result.output["file_paths"])
    ? result.output["file_paths"].filter((p): p is string => typeof p === "string")
    : [];

  type SubmitFinalOutcome =
    | {
        status: number;
        body: Record<string, unknown>;
        idempotentReplay?: true;
      }
    | {
        status: 200;
        body: Record<string, unknown>;
        idempotentReplay: false;
        messageAction: string;
        messageOwnerId: string;
        reportedVersion: string | null;
      };

  const tx = db.transaction((): SubmitFinalOutcome => {
    const message = db
      .prepare(
        `SELECT id, owner_id, recipient, action, params, status, claim_id, claim_expires_at, claimed_at
         FROM relay_messages
         WHERE id = ?`,
      )
      .get(result.message_id) as
      | {
          id: string;
          owner_id: string;
          recipient: string;
          action: string;
          params: string;
          status: string;
          claim_id: string | null;
          claim_expires_at: string | null;
          claimed_at: string | null;
        }
      | undefined;

    if (!message) {
      return { status: 404, body: { error: "message_not_found" } as Record<string, unknown> };
    }
    if (String(message.recipient).toLowerCase() !== muse.recipient) {
      return { status: 403, body: { error: "recipient_mismatch" } };
    }

    const existingResult = db
      .prepare(
        `SELECT status, claim_id, payload_sha256
         FROM relay_results
         WHERE message_id = ?`,
      )
      .get(result.message_id) as
      | {
          status: string;
          claim_id: string | null;
          payload_sha256: string | null;
        }
      | undefined;

    const nowIso = new Date().toISOString();
    const hasExactAgentReplay =
      existingResult !== undefined &&
      (existingResult.claim_id ?? "").toLowerCase() === result.claim_id &&
      existingResult.payload_sha256 === payloadSha256;

    if (hasExactAgentReplay) {
      if (museId) {
        recordMuseClientId(muse.id, museId);
      }
      reconcileGenerationAgentSubmit(db, {
        messageId: result.message_id,
        claimId: result.claim_id,
        ownerId: message.owner_id,
        recipient: muse.recipient,
        status: result.status,
        payloadSha256,
        nowIso,
        messageAction: message.action,
        messageParamsJson: message.params,
        messageClaimedAt: message.claimed_at,
        outputFilePaths,
      });
      return {
        status: 200,
        body: {
          ok: true,
          message_id: result.message_id,
          status: existingResult.status,
        },
        idempotentReplay: true,
      };
    }

    const validateOutputsSecurity = () =>
      validateOutputGatewayFiles(result.output, {
        ownerId: message.owner_id,
        recipient: muse.recipient,
        messageId: result.message_id,
        claimId: result.claim_id,
      });

    const validateRequiredOutputs = (): {
      status: number;
      body: Record<string, unknown>;
    } | null => {
      if (result.status === "done" && message.action === "chat") {
        const text = result.output["text"];
        if (typeof text !== "string" || text.trim().length < 1) {
          return { status: 400, body: { error: "chat result text is required" } };
        }
      }
      if (result.status === "done" && message.action === "command") {
        const text =
          typeof result.output["text"] === "string"
            ? result.output["text"].trim()
            : "";
        const notes =
          typeof result.output["notes"] === "string"
            ? result.output["notes"].trim()
            : "";
        if (!text && !notes) {
          return {
            status: 400,
            body: { error: "command result output text or notes is required" },
          };
        }
      }
      if (
        result.status === "done" &&
        (message.action === "image" || message.action === "video")
      ) {
        const paths = result.output["file_paths"];
        if (!Array.isArray(paths) || paths.length < 1) {
          return {
            status: 400,
            body: { error: "media result file_paths is required" },
          };
        }
      }
      return null;
    };

    const tryLateReconcile = (): void => {
      if (validateOutputsSecurity() !== null) return;
      if (validateRequiredOutputs() !== null) return;
      reconcileGenerationAgentSubmit(db, {
        messageId: result.message_id,
        claimId: result.claim_id,
        ownerId: message.owner_id,
        recipient: muse.recipient,
        status: result.status,
        payloadSha256,
        nowIso,
        messageAction: message.action,
        messageParamsJson: message.params,
        messageClaimedAt: message.claimed_at,
        outputFilePaths,
      });
    };

    if (existingResult) {
      tryLateReconcile();
      return { status: 409, body: { error: "result_already_exists" } };
    }

    const secErr = validateOutputsSecurity();
    if (secErr) return secErr;

    if (
      message.status !== "processing" ||
      (message.claim_id ?? "").toLowerCase() !== result.claim_id
    ) {
      tryLateReconcile();
      return { status: 409, body: { error: "claim_mismatch" } };
    }
    if (
      message.claim_expires_at &&
      Date.parse(message.claim_expires_at) < Date.now()
    ) {
      tryLateReconcile();
      return { status: 409, body: { error: "claim_expired" } };
    }

    const reqErr = validateRequiredOutputs();
    if (reqErr) return reqErr;

    db.prepare(
      `INSERT INTO relay_results
         (id, message_id, owner_id, status, output, error, claim_id, payload_sha256, worker_chat_id, runner_id, muse_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      result.message_id,
      message.owner_id,
      result.status,
      JSON.stringify(result.output),
      result.error,
      result.claim_id,
      payloadSha256,
      workerChatId,
      runnerId,
      museId,
    );

    db.prepare(
      `UPDATE relay_messages
       SET status = ?, completed_at = ?, claim_expires_at = NULL
       WHERE id = ? AND claim_id = ? AND status = 'processing'`,
    ).run(result.status, nowIso, result.message_id, result.claim_id);

    reconcileGenerationAgentSubmit(db, {
      messageId: result.message_id,
      claimId: result.claim_id,
      ownerId: message.owner_id,
      recipient: muse.recipient,
      status: result.status,
      payloadSha256,
      nowIso,
      messageAction: message.action,
      messageParamsJson: message.params,
      messageClaimedAt: message.claimed_at,
      outputFilePaths,
    });

    // Best-effort telemetry update on relay_muses.
    let reportedVersion: string | null = null;
    try {
      const msgParams = safeJsonParseObject(message.params) ?? {};
      const isConnectionCheck = message.action === "command" &&
        (msgParams["command"] === "version" ||
          msgParams["command"] === "usage" ||
          msgParams["command"] === "watcher" ||
          msgParams["command"] === "progress");
      const sets = [isConnectionCheck
        ? "last_claim_at = MAX(COALESCE(last_claim_at, ?), ?)"
        : "last_result_at = ?"];
      const args: unknown[] = [nowIso];
      if (isConnectionCheck) args.push(nowIso);
      if (museId) {
        sets.push("last_muse_id = ?");
        args.push(museId);
      }

      if (
        result.status === "done" &&
        message.action === "command" &&
        msgParams["command"] === "version"
      ) {
        try {
          const rawJson =
            typeof result.output["text"] === "string" &&
            result.output["text"].trim()
              ? result.output["text"].trim()
              : typeof result.output["notes"] === "string"
                ? result.output["notes"].trim()
                : "";
          const parsed = rawJson
            ? (JSON.parse(rawJson) as Record<string, unknown>)
            : null;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const verRaw =
              parsed["semver"] ?? parsed["relay_version"] ?? parsed["version"];
            if (
              typeof verRaw === "string" &&
              /^[0-9A-Za-z._+-]{1,64}$/.test(verRaw.trim())
            ) {
              reportedVersion = verRaw.trim();
              sets.push("relay_version = ?");
              args.push(reportedVersion);
            }
            const seqRaw = parsed["patch_seq"];
            if (
              typeof seqRaw === "number" &&
              Number.isInteger(seqRaw) &&
              seqRaw >= 0
            ) {
              sets.push("patch_seq = ?");
              args.push(seqRaw);
            }
            if (
              parsed["features"] !== undefined &&
              parsed["features"] !== null &&
              typeof parsed["features"] === "object"
            ) {
              sets.push("relay_features = ?");
              args.push(JSON.stringify(parsed["features"]));
            }
            const shaRaw = parsed["code_sha256"] ?? parsed["sha256"];
            if (
              typeof shaRaw === "string" &&
              /^[0-9a-f]{16,128}$/i.test(shaRaw.trim())
            ) {
              sets.push("relay_code_sha256 = ?");
              args.push(shaRaw.trim().toLowerCase());
            }
            const checkedRaw = parsed["checked_at"];
            const checkedAt =
              typeof checkedRaw === "string" &&
              !Number.isNaN(Date.parse(checkedRaw))
                ? checkedRaw
                : nowIso;
            sets.push("version_checked_at = ?");
            args.push(checkedAt);
          }
        } catch {
          // A malformed version reply still counts as connection activity.
        }
      }

      args.push(muse.id);
      db.prepare(`UPDATE relay_muses SET ${sets.join(", ")} WHERE id = ?`).run(
        ...args,
      );
    } catch (museErr) {
      console.error("[relay] muse telemetry update failed:", museErr);
    }

    try {
      const msgParams = safeJsonParseObject(message.params);
      let threadId =
        typeof msgParams?.thread_id === "string" && msgParams.thread_id.trim()
          ? msgParams.thread_id.trim()
          : null;
      if (!threadId) {
        const gp = db
          .prepare(
            "SELECT group_id FROM relay_group_posts WHERE message_id = ? AND owner_id = ? LIMIT 1",
          )
          .get(result.message_id, message.owner_id) as
          | { group_id: string }
          | undefined;
        if (gp?.group_id) threadId = gp.group_id;
      }
      const convId = resolveConversationIdByThread(message.owner_id, threadId);
      if (convId) {
        linkGatewayFilesToConversation(message.owner_id, convId, [
          result.output,
          msgParams,
        ]);
      }
    } catch {
      // Best-effort conversation file linking; never break submit_result.
    }

    return {
      status: 200,
      body: {
        ok: true,
        message_id: result.message_id,
        status: result.status,
      },
      idempotentReplay: false,
      messageAction: message.action,
      messageOwnerId: message.owner_id,
      reportedVersion,
    };
  });

  const outcome = tx.immediate();
  recordProductionMessageExchange(result.message_id, muse.ownerId, "submit_result_exchange", {
    request: result, meta: { workerChatId, runnerId, museId },
    response: { status: outcome.status, body: outcome.body },
  });
  if (outcome.status !== 200 || outcome.idempotentReplay !== false) {
    return { status: outcome.status, body: outcome.body };
  }

  if (outcome.reportedVersion) {
    try {
      reconcileSatisfiedPendingPatchesForMuse(
        muse.recipient,
        outcome.reportedVersion,
        outcome.messageOwnerId,
      );
    } catch {
      // Best-effort reconciliation; never fail submit_result.
    }
  }

  let putWorkerInCooldown = false;
  if (outcome.messageAction === "image" || outcome.messageAction === "video") {
    if (result.status === "done") {
      recordWorkerSuccess(outcome.messageOwnerId, muse.recipient);
    } else if (isRetryableWorkerError(result.error)) {
      recordWorkerInfraFailure(
        outcome.messageOwnerId,
        muse.recipient,
        Date.now(),
        undefined,
        result.message_id,
      );
      putWorkerInCooldown = true;
    }
  }
  relayEvents.emitMessageResult(result.message_id);
  if (!putWorkerInCooldown && (outcome.messageAction === "image" || outcome.messageAction === "video")) {
    relayEvents.emitProductionSlotReleased(outcome.messageOwnerId);
  }

  // Best-effort group mention routing + Gateway resource bridge.
  if (result.status === "done" && outcome.messageAction === "chat") {
    try {
      const replyText = result.output["text"];
      if (typeof replyText === "string" && replyText.trim().length > 0) {
        const post = db
          .prepare(
            `SELECT group_id, turn
             FROM relay_group_posts
             WHERE message_id = ?`,
          )
          .get(result.message_id) as
          | { group_id: string; turn: number }
          | undefined;

        if (post && post.turn < GROUP_TURN_LIMIT) {
          const members = db
            .prepare(
              `SELECT muse_recipient, name
               FROM relay_group_members
               WHERE group_id = ?`,
            )
            .all(post.group_id) as Array<{
            muse_recipient: string;
            name: string;
          }>;

          const convRow = db
            .prepare(
              `SELECT id, participants
               FROM relay_conversations
               WHERE group_id = ?
               LIMIT 1`,
            )
            .get(post.group_id) as
            | { id: string; participants: string }
            | undefined;

          let parsedParticipants: unknown[] = [];
          if (convRow?.participants) {
            try {
              const p = JSON.parse(convRow.participants) as unknown;
              if (Array.isArray(p)) parsedParticipants = p;
            } catch {
              // ignore malformed participants JSON
            }
          }

          const openaiMembers: GroupMemberLike[] = parsedParticipants
            .filter(
              (
                p,
              ): p is { kind: unknown; ref: unknown; name: unknown } =>
                typeof p === "object" &&
                p !== null &&
                (p as { kind?: unknown }).kind === "openai" &&
                typeof (p as { ref?: unknown }).ref === "string" &&
                (p as { ref: string }).ref.length > 0 &&
                typeof (p as { name?: unknown }).name === "string" &&
                (p as { name: string }).name.trim().length > 0,
            )
            .map((p) => ({
              muse_recipient: String(p.ref),
              name: String(p.name).trim().slice(0, 64),
              kind: "openai" as const,
            }));

          const targets = parseMentionTargets(
            replyText,
            [...members, ...openaiMembers],
            muse.recipient,
          );
          const museTargets = targets.filter((t) => t.kind !== "openai");
          const openaiTargets = targets.filter((t) => t.kind === "openai");

          if (museTargets.length > 0 || openaiTargets.length > 0) {
            const referenceFilePaths: string[] = [];
            const rawPaths = result.output["file_paths"];
            if (
              targets.length === 1 &&
              Array.isArray(rawPaths) &&
              rawPaths.length > 0
            ) {
              const candidates = rawPaths
                .filter((p): p is string => typeof p === "string")
                .slice(0, 4);
              for (const fromPath of candidates) {
                if (
                  isGatewayFilePath(fromPath) &&
                  outcome.messageOwnerId &&
                  isGatewayFileOwnedBy(fromPath, outcome.messageOwnerId)
                ) {
                  referenceFilePaths.push(fromPath);
                }
              }
            }

            fanoutGroupMessage({
              groupId: post.group_id,
              ownerId: outcome.messageOwnerId!,
              fromKind: "muse",
              fromName: muse.name.slice(0, 64),
              turn: post.turn + 1,
              utterance: truncateUtterance(replyText.trim()),
              targets: [...museTargets, ...openaiTargets],
              ...(referenceFilePaths.length > 0
                ? { referenceFilePaths }
                : {}),
              ...(convRow?.id ? { conversationId: convRow.id } : {}),
            });
          }
        }
      }
    } catch (chainError) {
      console.error("[relay] group chain failed:", chainError);
    }
  }

  return { status: outcome.status, body: outcome.body };
}

/**
 * Core handler for owner message submission (`POST /api/messages/submit`),
 * preserving exact `submit_message` Edge Function behavior for both direct
 * and group (owner / OpenAI speaker / record-only) paths.
 */
export async function submitRelayMessage(
  ownerId: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return submitRelayMessageSync(ownerId, body);
}

export function submitRelayMessageSync(
  ownerId: string,
  body: unknown,
  deferQueuedEvent?: (recipient: string, id: string) => void,
  recordGroupOnly = false,
): { status: number; body: Record<string, unknown> } {
  if (isSubmitFrozen()) {
    return { status: 503, body: { error: "submit_frozen" } };
  }

  const ownerAllowlist = getAllowedOwnerId();
  if (ownerAllowlist && ownerId !== ownerAllowlist) {
    return { status: 403, body: { error: "forbidden" } };
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "invalid_json" } };
  }

  const reqBody = body as {
    recipient?: unknown;
    action?: unknown;
    params?: unknown;
    group_id?: unknown;
    owner_name?: unknown;
    speaker?: unknown;
    structured_messages?: unknown;
    reference_file_paths_by_recipient?: unknown;
  };

  try {
    if (reqBody.group_id !== undefined) {
      if (
        typeof reqBody.group_id !== "string" ||
        !UUID_RE.test(reqBody.group_id)
      ) {
        return { status: 400, body: { error: "group_id must be a UUID" } };
      }
      if (reqBody.action !== "chat") {
        return {
          status: 400,
          body: { error: "group messages must use action 'chat'" },
        };
      }

      const group = db
        .prepare(
          `SELECT id, name, rules
           FROM relay_groups
           WHERE id = ? AND owner_id = ?`,
        )
        .get(reqBody.group_id, ownerId) as
        | { id: string; name: string; rules: string | null }
        | undefined;
      if (!group) {
        return { status: 404, body: { error: "group_not_found" } };
      }
      const groupId = String(group.id);
      if (db.prepare("SELECT 1 FROM relay_m4a_rooms WHERE group_id = ?").get(groupId)) {
        return { status: 409, body: { error: "muse4ai_room_requires_native_transport" } };
      }

      let ownerName = "Owner";
      if (reqBody.owner_name !== undefined) {
        if (
          typeof reqBody.owner_name !== "string" ||
          reqBody.owner_name.trim().length < 1 ||
          reqBody.owner_name.trim().length > 64
        ) {
          return {
            status: 400,
            body: { error: "owner_name must be a string of 1-64 characters" },
          };
        }
        ownerName = reqBody.owner_name.trim();
      }

      let speaker: {
        ref: string;
        name: string;
        turn: number;
        convId: string;
        pendingMessageId?: string;
        dispatchKey?: string;
      } | null = null;
      if (reqBody.speaker !== undefined) {
        const raw = reqBody.speaker;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return { status: 400, body: { error: "speaker must be an object" } };
        }
        const rec = raw as Record<string, unknown>;
        if (rec["kind"] !== "openai") {
          return {
            status: 400,
            body: { error: "speaker.kind must be 'openai'" },
          };
        }
        const ref = typeof rec["ref"] === "string" ? rec["ref"].trim() : "";
        if (!UUID_RE.test(ref)) {
          return {
            status: 400,
            body: { error: "speaker.ref must be an agent UUID" },
          };
        }

        let dispatchKey: string | undefined;
        if (rec["dispatch_key"] !== undefined && rec["dispatch_key"] !== null) {
          if (
            typeof rec["dispatch_key"] !== "string" ||
            rec["dispatch_key"].trim().length < 1 ||
            rec["dispatch_key"].trim().length > 128
          ) {
            return {
              status: 400,
              body: {
                error: "speaker.dispatch_key must be a string of 1-128 characters",
              },
            };
          }
          dispatchKey = rec["dispatch_key"].trim();
        }

        const rawPendingId = rec["pending_message_id"];
        let pendingRow: {
          id: string;
          role: string;
          agent_ref: string | null;
          status: string;
          turn: number | null;
          conversation_id: string;
          execution_kind: string;
          image_job_id: string | null;
          fanout_dispatched_at: string | null;
        } | null = null;
        if (rawPendingId !== undefined && rawPendingId !== null) {
          const pendingId =
            typeof rawPendingId === "string" ? rawPendingId.trim() : "";
          if (!UUID_RE.test(pendingId)) {
            return {
              status: 400,
              body: {
                error: "speaker.pending_message_id must be a message UUID",
              },
            };
          }
          const data = db
            .prepare(
              `SELECT id, role, agent_ref, status, turn, conversation_id, execution_kind, image_job_id, fanout_dispatched_at
               FROM relay_openai_messages
               WHERE id = ? AND owner_id = ?`,
            )
            .get(pendingId, ownerId) as
            | {
                id: string;
                role: string;
                agent_ref: string | null;
                status: string;
                turn: number | null;
                conversation_id: string;
                execution_kind: string;
                image_job_id: string | null;
                fanout_dispatched_at: string | null;
              }
            | undefined;
          if (
            !data ||
            data.role !== "agent" ||
            data.execution_kind !== "chat" ||
            data.image_job_id !== null ||
            (data.status !== "pending" && data.status !== "done") ||
            (data.agent_ref !== null &&
              data.agent_ref.toLowerCase() !== ref.toLowerCase())
          ) {
            return { status: 403, body: { error: "speaker_not_allowed" } };
          }
          if (data.fanout_dispatched_at !== null) {
            return { status: 409, body: { error: "duplicate_fanout" } };
          }
          pendingRow = data;
        }

        const rawTurn = rec["turn"] ?? 1;
        if (
          typeof rawTurn !== "number" ||
          !Number.isInteger(rawTurn) ||
          rawTurn < 1 ||
          rawTurn > GROUP_TURN_LIMIT
        ) {
          return {
            status: 400,
            body: {
              error: `speaker.turn must be an integer 1-${GROUP_TURN_LIMIT}`,
            },
          };
        }
        if (pendingRow === null && rawTurn !== 1) {
          return { status: 400, body: { error: "speaker.turn must be 1" } };
        }

        const agentRow = db
          .prepare(
            `SELECT id, name
             FROM relay_agents_openai
             WHERE id = ? AND owner_id = ?`,
          )
          .get(ref, ownerId) as { id: string; name: string } | undefined;
        if (!agentRow) {
          return { status: 403, body: { error: "speaker_not_allowed" } };
        }

        const convRow = db
          .prepare(
            `SELECT id, participants
             FROM relay_conversations
             WHERE group_id = ? AND owner_id = ?
             LIMIT 1`,
          )
          .get(groupId, ownerId) as
          | { id: string; participants: string }
          | undefined;

        let participants: unknown[] = [];
        if (convRow?.participants) {
          try {
            const p = JSON.parse(convRow.participants) as unknown;
            if (Array.isArray(p)) participants = p;
          } catch {
            // ignore
          }
        }
        const participating = participants.some(
          (p) =>
            typeof p === "object" &&
            p !== null &&
            (p as { kind?: unknown }).kind === "openai" &&
            typeof (p as { ref?: unknown }).ref === "string" &&
            (p as { ref: string }).ref === ref,
        );
        if (!convRow || !participating) {
          return { status: 403, body: { error: "speaker_not_allowed" } };
        }

        const speakerName = String(agentRow.name).trim();
        if (pendingRow !== null) {
          if (String(pendingRow.conversation_id) !== String(convRow.id)) {
            return { status: 403, body: { error: "speaker_not_allowed" } };
          }
        }

        speaker = {
          ref,
          name: speakerName,
          turn:
            pendingRow !== null &&
            typeof pendingRow.turn === "number" &&
            Number.isInteger(pendingRow.turn) &&
            pendingRow.turn >= 1
              ? pendingRow.turn
              : 1,
          convId: String(convRow.id),
          ...(pendingRow !== null ? { pendingMessageId: pendingRow.id } : {}),
          ...(dispatchKey !== undefined ? { dispatchKey } : {}),
        };
      }

      const cinemaProj = findCinemaProjectByGroup(groupId, ownerId);
      const isNonCanvasOpenAISpeaker = Boolean(speaker && !cinemaProj);
      const fullRoster = loadGroupRoster({
        groupId,
        ownerId,
        ...(speaker?.convId ? { conversationId: speaker.convId } : {}),
      });

      let structuredValidation: ReturnType<typeof validateStructuredGroupPayload> | null =
        null;
      let paramsInput = reqBody.params;
      if (isNonCanvasOpenAISpeaker && reqBody.structured_messages !== undefined) {
        if (
          !reqBody.structured_messages ||
          typeof reqBody.structured_messages !== "object" ||
          Array.isArray(reqBody.structured_messages)
        ) {
          return { status: 400, body: { error: "invalid_structured_json" } };
        }
        structuredValidation = validateStructuredGroupPayload({
          raw: reqBody.structured_messages,
          roster: fullRoster,
          selfId: speaker!.ref,
          selfName: speaker!.name,
          forbiddenOwnerNames: [ownerName, env.ownerDisplayName],
        });
        if (!structuredValidation.ok) {
          return { status: 400, body: { error: structuredValidation.error } };
        }
        const rawParamsObj =
          reqBody.params && typeof reqBody.params === "object" && !Array.isArray(reqBody.params)
            ? (reqBody.params as Record<string, unknown>)
            : null;
        if (!rawParamsObj || rawParamsObj["prompt"] === undefined) {
          paramsInput = {
            ...(rawParamsObj ?? {}),
            prompt: structuredValidation.combinedContent.slice(0, 6000),
          };
        }
      }

      const validated = validateParams("chat", paramsInput);
      const byRecipientMap = parseReferenceFilePathsByRecipient(
        reqBody.reference_file_paths_by_recipient,
      );
      const checkGatewayRefs = (paths: unknown) => {
        if (!Array.isArray(paths)) return;
        for (const p of paths) {
          if (
            typeof p !== "string" ||
            !isGatewayFilePath(p) ||
            !isGatewayFileOwnedBy(p, ownerId)
          ) {
            throw new Error(
              "reference_file_paths must be gw:// files owned by the sender",
            );
          }
        }
      };
      checkGatewayRefs(validated.params["reference_file_paths"]);
      if (byRecipientMap) {
        for (const paths of Object.values(byRecipientMap)) {
          checkGatewayRefs(paths);
        }
      }
      const rawUtterance = String(validated.params["prompt"]);
      if (CINEMAFLOW_BAN_RE.test(rawUtterance)) {
        return { status: 400, body: { error: "cinemaflow_forbidden_in_group" } };
      }

      if (
        isNonCanvasOpenAISpeaker &&
        structuredValidation === null &&
        rawUtterance.trim().startsWith("{")
      ) {
        structuredValidation = validateStructuredGroupPayload({
          raw: rawUtterance,
          roster: fullRoster,
          selfId: speaker!.ref,
          selfName: speaker!.name,
          forbiddenOwnerNames: [ownerName, env.ownerDisplayName],
        });
        if (!structuredValidation.ok) {
          return { status: 400, body: { error: structuredValidation.error } };
        }
      }

      const members = fullRoster.filter((m) => m.kind !== "openai");
      if (fullRoster.length < 1 && !recordGroupOnly) {
        return { status: 400, body: { error: "group_has_no_members" } };
      }

      if (typeof group.rules !== "string" || group.rules.length < 1) {
        try {
          const convRow = db
            .prepare(
              `SELECT participants
               FROM relay_conversations
               WHERE group_id = ?
               LIMIT 1`,
            )
            .get(groupId) as { participants: string } | undefined;
          let rawParticipants: unknown[] = [];
          if (convRow?.participants) {
            try {
              const p = JSON.parse(convRow.participants) as unknown;
              if (Array.isArray(p)) rawParticipants = p;
            } catch {
              // ignore
            }
          }
          const externalAgents = rawParticipants
            .filter(
              (p): p is { kind?: unknown; name?: unknown } =>
                typeof p === "object" &&
                p !== null &&
                (p as { kind?: unknown }).kind === "openai" &&
                typeof (p as { name?: unknown }).name === "string" &&
                (p as { name: string }).name.trim().length > 0,
            )
            .map((p) => ({ name: String(p.name).trim() }));

          const rules = buildGroupRules(
            String(group.name),
            members,
            externalAgents,
          );
          db.prepare(
            `UPDATE relay_groups
             SET rules = ?
             WHERE id = ? AND (rules IS NULL OR rules = '')`,
          ).run(rules, groupId);
        } catch (rulesError) {
          console.error("[relay] group rules generation failed:", rulesError);
        }
      }

      const roomEnabled = muse4aiRoomsEnabled();
      const useMuse4aiRoom = roomEnabled && !speaker && !cinemaProj && !recordGroupOnly &&
        !isDeskProductionGroup(ownerId, groupId) && muse4aiRoomRosterEligible(fullRoster);
      if (muse4aiRoomHasPosts(groupId, ownerId)) {
        if (!roomEnabled) return { status: 503, body: { error: "muse4ai_room_disabled" } };
        if (!useMuse4aiRoom) return { status: 409, body: { error: "muse4ai_room_roster_changed" } };
        if (muse4aiRoomConnectionChanged(groupId, ownerId)) {
          return { status: 409, body: { error: "muse4ai_room_connection_changed" } };
        }
      }

      if (speaker) {
        const dispatches: Array<{ target: GroupFanoutTarget; utterance: string }> =
          structuredValidation && structuredValidation.ok
            ? structuredValidation.messages
                .filter(
                  (
                    item,
                  ): item is {
                    recipient: string;
                    recipient_kind: "muse" | "openai";
                    recipient_ref: string;
                    content: string;
                  } =>
                    item.recipient !== null &&
                    item.recipient_kind !== null &&
                    item.recipient_ref !== null,
                )
                .map((item) => ({
                  target: {
                    kind: item.recipient_kind,
                    recipient: item.recipient_ref,
                    name: item.recipient,
                  },
                  utterance: truncateUtterance(item.content),
                }))
            : parseMentionTargets(rawUtterance, fullRoster, speaker.ref).map(
                (target) => ({
                  target,
                  utterance: truncateUtterance(rawUtterance),
                }),
              );

        const effectiveDispatches =
          speaker.turn >= GROUP_TURN_LIMIT ? [] : dispatches;
        const fanout = fanoutGroupMessage({
          groupId,
          ownerId,
          fromKind: "openai",
          fromName: speaker.name,
          turn: speaker.turn + 1,
          utterance: truncateUtterance(rawUtterance),
          targets: effectiveDispatches.map((d) => d.target),
          dispatches: effectiveDispatches,
          conversationId: speaker.convId,
          ...(speaker.pendingMessageId
            ? { consumePendingMessageId: speaker.pendingMessageId }
            : {}),
          ...(speaker.dispatchKey ? { dispatchKey: speaker.dispatchKey } : {}),
        });
        if (fanout.duplicate) {
          return { status: 409, body: { error: "duplicate_fanout" } };
        }
        if (effectiveDispatches.length === 0) {
          return {
            status: 201,
            body: { group_id: groupId, message_ids: [], status: "recorded" },
          };
        }
        return {
          status: 201,
          body: {
            group_id: groupId,
            message_ids: fanout.messageIds,
            ...(fanout.openaiMessageIds.length > 0
              ? { openai_message_ids: fanout.openaiMessageIds }
              : {}),
            status: "pending",
            expires_at: fanout.expiresAt,
          },
        };
      }

      const targets = recordGroupOnly ? [] : parseMentionTargets(rawUtterance, members, null);
      const replyTo = validated.params["reply_to"] as ReplyToMeta | undefined;
      if (!recordGroupOnly && replyTo?.message_id) {
        const recipient = resolveGroupReplyMuse(ownerId, groupId, replyTo.message_id);
        const member = recipient && members.find(match => match.kind !== "openai" && match.muse_recipient.toLowerCase() === recipient);
        if (member && !targets.some(target => target.kind === "muse" && target.recipient === recipient)) {
          targets.push({ kind: "muse", recipient: member.muse_recipient.toLowerCase(), name: member.name });
        }
      }
      const formattedUtterance = prependReplyQuote(rawUtterance, replyTo);

      if (useMuse4aiRoom) {
        const legacyInFlight = db.prepare(`
          SELECT 1 FROM relay_group_posts p JOIN relay_messages m ON m.id = p.message_id
           WHERE p.group_id = ? AND p.owner_id = ? AND m.status IN ('pending', 'processing') LIMIT 1
        `).get(groupId, ownerId);
        if (legacyInFlight) {
          return { status: 409, body: { error: "muse4ai_room_legacy_jobs_pending" } };
        }
        return submitMuse4aiRoomPost({
          ownerId,
          groupId,
          ownerName,
          text: formattedUtterance,
          params: validated.params,
          targets,
          referencesByRecipient: Object.fromEntries(targets.map((target) => [
            target.recipient,
            byRecipientMap?.[target.recipient] ??
              (byRecipientMap === undefined && targets.length === 1
                ? (validated.params["reference_file_paths"] as string[] | undefined) ?? []
                : []),
          ])),
        });
      }

      if (targets.length > 0) {
        const globalRefs = Array.isArray(
          validated.params["reference_file_paths"],
        )
          ? (validated.params["reference_file_paths"] as string[])
          : undefined;
        const resolvedByRecipient: Record<string, string[]> = {};
        for (const target of targets) {
          const recLower = target.recipient.toLowerCase();
          const pathsForTarget =
            byRecipientMap?.[recLower] ??
            (byRecipientMap === undefined && targets.length === 1
              ? globalRefs
              : undefined);
          if (pathsForTarget && pathsForTarget.length > 0) {
            for (const p of pathsForTarget) {
              if (!isGatewayFilePath(p) || !isGatewayFileOwnedBy(p, ownerId)) {
                throw new Error(
                  "reference_file_paths must be gw:// files owned by the sender",
                );
              }
            }
            resolvedByRecipient[recLower] = pathsForTarget;
          }
        }

        const fanout = fanoutGroupMessage({
          groupId,
          ownerId,
          fromKind: "owner",
          fromName: ownerName,
          turn: 1,
          utterance: truncateUtterance(formattedUtterance),
          targets,
          command:
            typeof validated.params["command"] === "string"
              ? validated.params["command"]
              : undefined,
          ...(Object.keys(resolvedByRecipient).length > 0
            ? { referenceFilePathsByRecipient: resolvedByRecipient }
            : {}),
          ...(replyTo ? { replyTo } : {}),
          onMessageQueued: deferQueuedEvent,
        });
        return {
          status: 201,
          body: {
            group_id: groupId,
            message_ids: fanout.messageIds,
            status: "pending",
            expires_at: fanout.expiresAt,
          },
        };
      }

      // No valid mention: record-only `done` utterance addressed to ownerId.
      const id = randomUUID();
      const nonce = randomUUID();
      const expiresAtUnix = Math.floor(Date.now() / 1000) + getRuntimeSetting("CLAIM_LEASE_SECONDS");
      const expiresAt = new Date(expiresAtUnix * 1000).toISOString();
      const recordRefs = Array.isArray(
        validated.params["reference_file_paths"],
      )
        ? (validated.params["reference_file_paths"] as string[])
        : [];
      const params: Record<string, unknown> = {
        prompt: `[${ownerName}]: ${truncateUtterance(formattedUtterance)}`,
        thread_id: groupId,
        ...(recordRefs.length > 0
          ? { reference_file_paths: recordRefs }
          : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
      };
      const recordRecipient = ownerId.toLowerCase();
      const signature = signMessage({
        id,
        owner_id: ownerId,
        recipient: recordRecipient,
        action: "chat",
        params,
        nonce,
        expires_at_unix: expiresAtUnix,
      });

      const recordTx = db.transaction(() => {
        db.prepare(
          `INSERT INTO relay_messages
             (id, owner_id, recipient, action, params, status, completed_at, nonce, expires_at, expires_at_unix, signature)
           VALUES (?, ?, ?, 'chat', ?, 'done', ?, ?, ?, ?, ?)`,
        ).run(
          id,
          ownerId,
          recordRecipient,
          JSON.stringify(params),
          new Date().toISOString(),
          nonce,
          expiresAt,
          expiresAtUnix,
          signature,
        );
        db.prepare(
          `INSERT INTO relay_group_posts
             (message_id, group_id, owner_id, from_kind, from_name, turn, batch_id)
           VALUES (?, ?, ?, 'owner', ?, 1, ?)`,
        ).run(id, groupId, ownerId, ownerName, randomUUID());
        try {
          const convId = resolveConversationIdByThread(ownerId, groupId);
          if (convId) {
            linkGatewayFilesToConversation(ownerId, convId, params);
          }
        } catch {
          // best-effort
        }
      });
      recordTx.immediate();

      return {
        status: 201,
        body: {
          group_id: groupId,
          message_ids: [id],
          status: "done",
          expires_at: expiresAt,
        },
      };
    }

    // Direct single-recipient path.
    if (
      typeof reqBody.recipient !== "string" ||
      reqBody.recipient.trim().length < 1
    ) {
      return { status: 400, body: { error: "recipient is required" } };
    }
    const recipient = reqBody.recipient.trim().toLowerCase();
    if (!isRegisteredRecipient(recipient)) {
      return { status: 403, body: { error: "recipient_mismatch" } };
    }

    const validated = validateParams(reqBody.action, reqBody.params);
    const refFilePaths = validated.params["reference_file_paths"];
    if (Array.isArray(refFilePaths)) {
      for (const p of refFilePaths) {
        if (
          typeof p !== "string" ||
          !isGatewayFilePath(p) ||
          !isGatewayFileOwnedBy(p, ownerId)
        ) {
          throw new Error(
            "reference_file_paths must be gw:// files owned by the sender",
          );
        }
      }
    }

    const singleReplyTo = validated.params["reply_to"] as
      | ReplyToMeta
      | undefined;
    if (singleReplyTo) {
      const quoted = prependReplyQuote(
        String(validated.params["prompt"]),
        singleReplyTo,
      );
      validated.params["prompt"] =
        quoted.length > 6000 ? `${quoted.slice(0, 5999)}…` : quoted;
    }

    const id = randomUUID();
    const nonce = randomUUID();
    const expiresAtUnix = Math.floor(Date.now() / 1000) + getRuntimeSetting("CLAIM_LEASE_SECONDS");
    const expiresAt = new Date(expiresAtUnix * 1000).toISOString();

    const signature = signMessage({
      id,
      owner_id: ownerId,
      recipient,
      action: validated.action,
      params: validated.params,
      nonce,
      expires_at_unix: expiresAtUnix,
    });

    db.prepare(
      `INSERT INTO relay_messages
         (id, owner_id, recipient, action, params, status, nonce, expires_at, expires_at_unix, signature)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    ).run(
      id,
      ownerId,
      recipient,
      validated.action,
      JSON.stringify(validated.params),
      nonce,
      expiresAt,
      expiresAtUnix,
      signature,
    );

    try {
      const threadId =
        typeof validated.params["thread_id"] === "string"
          ? validated.params["thread_id"]
          : null;
      const convId = resolveConversationIdByThread(ownerId, threadId);
      if (convId) {
        linkGatewayFilesToConversation(ownerId, convId, validated.params);
      }
    } catch {
      // best-effort
    }

    relayEvents.emitMessageQueued(recipient, id);

    return {
      status: 201,
      body: { message_id: id, status: "pending", expires_at: expiresAt },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "internal_error";
    const status =
      message.startsWith("Unknown param") ||
      message.includes("must be") ||
      message.includes("must stay")
        ? 400
        : 500;
    return { status, body: { error: message } };
  }
}

/**
 * Transitions expired `processing` leases and expired `pending` patches
 * inside SQLite (`BEGIN IMMEDIATE`), emitting `relayEvents.emitMessageResult`
 * for expired messages. Never auto-retries!
 */
export function sweepExpiredLeases(): {
  expiredMessages: number;
  expiredPatches: number;
} {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiredMessageIds: string[] = [];
  const expiredProductionWorkers: Array<{ ownerId: string; recipient: string; messageId: string }> = [];
  const reclaimed: Array<{ id: string; recipient: string }> = [];

  const counts = db.transaction(() => {
    let expiredMessages = 0;
    let expiredPatches = 0;

    // Progress-enabled clients may recover a local stuck claim until reports
    // stop for five minutes. Never apply this policy to legacy silent clients
    // or messages that already recorded a terminal result.
    const silent = db.prepare(`
      SELECT m.id, m.owner_id, m.recipient, m.action, m.params, m.nonce, m.expires_at_unix, m.claim_id
      FROM relay_messages m
      JOIN relay_claim_progress p ON p.message_id=m.id AND p.claim_id=m.claim_id
      WHERE m.status='processing' AND p.at < ?
        AND NOT EXISTS (SELECT 1 FROM relay_results r WHERE r.message_id = m.id)
    `).all(new Date(nowMs - 5 * 60_000).toISOString()) as Array<{
      id: string; owner_id: string; recipient: string; action: string;
      params: string; nonce: string; expires_at_unix: number; claim_id: string | null;
    }>;
    for (const row of silent) {
      if (row.claim_id) {
        reconcileGenerationSystemTermination(db, {
          messageId: row.id,
          claimId: row.claim_id,
          ownerId: row.owner_id,
          outcome: "timeout",
          nowIso,
        });
      }
      // A long-running job may have outlived its original queue envelope.
      // Re-sign a fresh pending window so recovery is actually claimable.
      if (row.expires_at_unix <= Math.floor(nowMs / 1000)) {
        const expiresAtUnix = Math.floor(nowMs / 1000) + getRuntimeSetting("CLAIM_LEASE_SECONDS");
        const signature = signMessage({
          id: row.id, owner_id: row.owner_id, recipient: row.recipient,
          action: row.action, params: JSON.parse(row.params), nonce: row.nonce,
          expires_at_unix: expiresAtUnix,
        });
        db.prepare(`
          UPDATE relay_messages SET expires_at=?, expires_at_unix=?, signature=? WHERE id=?
        `).run(new Date(expiresAtUnix * 1000).toISOString(), expiresAtUnix, signature, row.id);
      }
      db.prepare(`
        UPDATE relay_messages SET status='pending', claim_id=NULL,
          claim_expires_at=NULL, claimed_at=NULL, claim_muse_id=NULL WHERE id=? AND status='processing'
      `).run(row.id);
      db.prepare("DELETE FROM relay_claim_progress WHERE message_id=?").run(row.id);
      reclaimed.push(row);
    }

    // 1. Expired processing message leases (legacy expiry behavior).
    const processingMessages = db
      .prepare(
        `SELECT id, owner_id, recipient, action, claim_expires_at
         FROM relay_messages
         WHERE status = 'processing' AND claim_expires_at IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM relay_claim_progress p
             WHERE p.message_id=relay_messages.id AND p.claim_id=relay_messages.claim_id
           )`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      recipient: string;
      action: string;
      claim_expires_at: string;
    }>;

    for (const row of processingMessages) {
      const expMs = Date.parse(row.claim_expires_at);
      if (Number.isNaN(expMs) || expMs >= nowMs) continue;
      const upd = db
        .prepare(
          `UPDATE relay_messages
           SET status = 'failed', completed_at = ?, claim_expires_at = NULL
           WHERE id = ? AND status = 'processing'`,
        )
        .run(nowIso, row.id);
      if (upd.changes > 0) {
        reconcileGenerationSystemTermination(db, {
          messageId: row.id,
          ownerId: row.owner_id,
          outcome: "timeout",
          nowIso,
        });
        db.prepare(
          `INSERT OR IGNORE INTO relay_results
             (id, message_id, owner_id, status, output, error)
           VALUES (?, ?, ?, 'failed', '{"file_paths":[],"notes":null,"text":null}', 'lease_expired')`,
        ).run(randomUUID(), row.id, row.owner_id);
        expiredMessageIds.push(row.id);
        if (row.action === "image" || row.action === "video") {
          expiredProductionWorkers.push({
            ownerId: row.owner_id,
            recipient: row.recipient,
            messageId: row.id,
          });
        }
        expiredMessages++;
      }
    }

    // 2. Expired processing patch leases (reconcile if Muse already upgraded, otherwise lease_expired).
    const processingPatches = db
      .prepare(
        `SELECT rp.id, rp.owner_id, rp.claim_expires_at, rp.direction, rp.semver, rp.target_semver,
                rm.relay_version
         FROM relay_patches rp
         LEFT JOIN relay_muses rm
           ON LOWER(rm.recipient) = LOWER(rp.recipient) AND rm.owner_id = rp.owner_id
         WHERE rp.status = 'processing' AND rp.claim_expires_at IS NOT NULL`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      claim_expires_at: string;
      direction: PatchDirection;
      semver: string;
      target_semver: string | null;
      relay_version: string | null;
    }>;

    for (const row of processingPatches) {
      const expMs = Date.parse(row.claim_expires_at);
      if (Number.isNaN(expMs) || expMs >= nowMs) continue;
      if (
        row.relay_version &&
        isVersionAlreadySatisfied(
          row.direction,
          row.semver,
          row.target_semver,
          row.relay_version,
        )
      ) {
        if (
          markSatisfiedPatchReconciled(
            row.id,
            row.owner_id,
            "processing",
            row.relay_version,
            nowIso,
          )
        ) {
          expiredPatches++;
        }
        continue;
      }
      const upd = db
        .prepare(
          `UPDATE relay_patches
           SET status = 'failed', completed_at = ?, claim_expires_at = NULL
           WHERE id = ? AND status = 'processing'`,
        )
        .run(nowIso, row.id);
      if (upd.changes > 0) {
        db.prepare(
          `INSERT OR IGNORE INTO relay_patch_results
             (id, patch_id, owner_id, status, result, error)
           VALUES (?, ?, ?, 'failed', '{}', 'lease_expired')`,
        ).run(randomUUID(), row.id, row.owner_id);
        expiredPatches++;
      }
    }

    // 3. Expired pending patches -> patch_expired.
    const pendingPatches = db
      .prepare(
        `SELECT id, owner_id, expires_at
         FROM relay_patches
         WHERE status = 'pending'`,
      )
      .all() as Array<{
      id: string;
      owner_id: string;
      expires_at: string;
    }>;

    for (const row of pendingPatches) {
      const expMs = Date.parse(row.expires_at);
      if (Number.isNaN(expMs) || expMs > nowMs) continue;
      const upd = db
        .prepare(
          `UPDATE relay_patches
           SET status = 'failed', completed_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, row.id);
      if (upd.changes > 0) {
        db.prepare(
          `INSERT OR IGNORE INTO relay_patch_results
             (id, patch_id, owner_id, status, result, error)
           VALUES (?, ?, ?, 'failed', '{}', 'patch_expired')`,
        ).run(randomUUID(), row.id, row.owner_id);
        expiredPatches++;
      }
    }

    return { expiredMessages, expiredPatches };
  }).immediate();

  for (const w of expiredProductionWorkers) {
    recordWorkerInfraFailure(w.ownerId, w.recipient, nowMs, undefined, w.messageId);
  }
  for (const id of expiredMessageIds) {
    relayEvents.emitMessageResult(id);
  }
  for (const row of reclaimed) {
    relayEvents.emitMessageQueued(row.recipient, row.id);
  }

  return counts;
}

/** Starts the periodic 30-second lease sweeper (`.unref()`ed). */
export function startLeaseSweeper(): void {
  if (leaseSweeperTimer) return;
  leaseSweeperTimer = setInterval(() => {
    try {
      sweepExpiredLeases();
    } catch (err) {
      console.error("[relay] lease sweeper failed:", err);
    }
  }, getRuntimeSetting("LEASE_SWEEP_INTERVAL_MS"));
  leaseSweeperTimer.unref();
}

/** Stops the periodic lease sweeper timer. */
export function stopLeaseSweeper(): void {
  if (leaseSweeperTimer) {
    clearInterval(leaseSweeperTimer);
    leaseSweeperTimer = null;
  }
}
