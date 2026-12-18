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
  parseReferenceFilePathsByRecipient,
  prependReplyQuote,
  validateParams,
  validateResultBody,
  type PatchDirection,
  type ReplyToMeta,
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
}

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
      `SELECT id, owner_id, recipient, name, setup_done, last_claim_at, relay_version, patch_seq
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
  };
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
): void {
  const nowMs = Date.now();
  const versionChanged =
    headerVersion !== null && headerVersion !== muse.relayVersion;
  const seqChanged =
    headerPatchSeq !== null && headerPatchSeq !== muse.patchSeq;
  const mustWriteNow =
    forceWrite ||
    !muse.setupDone ||
    muse.lastClaimAt === null ||
    versionChanged ||
    seqChanged;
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

    args.push(muse.id);
    db.prepare(`UPDATE relay_muses SET ${sets.join(", ")} WHERE id = ?`).run(
      ...args,
    );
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
  headers: { relayVersion: string | null; patchSeq: number | null },
  baseUrl?: string,
): Record<string, unknown> {
  const ownerAllowlist = getAllowedOwnerId();
  const nowUnix = Math.floor(Date.now() / 1000);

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
               attempts = attempts + 1
           WHERE id = ? AND status = 'pending' AND claim_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM relay_results r WHERE r.message_id = relay_messages.id)`,
        )
        .run(claimId, claimExpiresAt, claimedAt, candidate.id);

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
  recordProductionMessageExchange(claimed.message.id, claimed.ownerId, "claim_response", response);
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
}

/**
 * Records a Muse's `submit_result` atomically with idempotent replay support,
 * wakes SSE/sync waiters via `relayEvents`, and triggers best-effort group
 * mention routing + Gateway resource bridge.
 */
export async function submitResult(
  muse: ResolvedMuse,
  body: unknown,
  meta?: SubmitResultMeta,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const result = validateResultBody(body);
  const workerChatId = normalizeResultMetaValue(meta?.workerChatId);
  const runnerId = normalizeResultMetaValue(meta?.runnerId);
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

  const tx = db.transaction(() => {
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

    const validateOutputsSecurity = (): {
      status: number;
      body: Record<string, unknown>;
    } | null => {
      const outPaths = result.output["file_paths"];
      if (Array.isArray(outPaths)) {
        for (const p of outPaths) {
          if (typeof p === "string") {
            const check = verifyMuseOutputGatewayFile(p, {
              ownerId: message.owner_id,
              recipient: muse.recipient,
              messageId: result.message_id,
              claimId: result.claim_id,
            });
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
        }
      }
      return null;
    };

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
         (id, message_id, owner_id, status, output, error, claim_id, payload_sha256, worker_chat_id, runner_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        (msgParams["command"] === "version" || msgParams["command"] === "usage");
      const sets = [isConnectionCheck
        ? "last_claim_at = MAX(COALESCE(last_claim_at, ?), ?)"
        : "last_result_at = ?"];
      const args: unknown[] = [nowIso];
      if (isConnectionCheck) args.push(nowIso);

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
    request: result, meta: { workerChatId, runnerId },
    response: { status: outcome.status, body: outcome.body },
  });
  if (outcome.status !== 200 || outcome.idempotentReplay) {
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
            prompt: structuredValidation.combinedContent.slice(0, 4000),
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
      const formattedUtterance = prependReplyQuote(rawUtterance, replyTo);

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
        quoted.length > 4000 ? `${quoted.slice(0, 3999)}…` : quoted;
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
          claim_expires_at=NULL, claimed_at=NULL WHERE id=? AND status='processing'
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
