import type { Database as SqliteDatabase } from "better-sqlite3";

export type GenerationMediaType = "image" | "video";
export type GenerationSystemOutcome = "timeout" | "cancelled" | "system_failed";
export type GenerationAttemptOutcome =
  | "claimed"
  | "done"
  | "agent_failed"
  | GenerationSystemOutcome;

interface AttemptRow {
  message_id: string;
  claim_id: string;
  owner_id: string;
  recipient: string;
  media_type: GenerationMediaType;
  counter_epoch: number;
  counted: number;
  outcome: GenerationAttemptOutcome;
  terminal_payload_sha256: string | null;
}

function counterColumnFor(mediaType: GenerationMediaType): "gen_image_count" | "gen_video_count" {
  return mediaType === "video" ? "gen_video_count" : "gen_image_count";
}

/**
 * Executes `fn` atomically: starts `BEGIN IMMEDIATE` when called standalone, or
 * wraps in a SQLite SAVEPOINT when already nested inside an active transaction.
 */
function runInAtomicTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  const tx = db.transaction(fn);
  return db.inTransaction ? tx() : tx.immediate();
}

function incrementMuseCounterIfSameEpoch(
  db: SqliteDatabase,
  ownerId: string,
  recipientLower: string,
  mediaType: GenerationMediaType,
  expectedEpoch: number,
): void {
  const col = counterColumnFor(mediaType);
  db.prepare(
    `UPDATE relay_muses
     SET ${col} = ${col} + 1
     WHERE owner_id = ? AND LOWER(recipient) = ? AND gen_counter_epoch = ?`,
  ).run(ownerId, recipientLower, expectedEpoch);
}

function decrementMuseCounterIfSameEpoch(
  db: SqliteDatabase,
  ownerId: string,
  recipientLower: string,
  mediaType: GenerationMediaType,
  expectedEpoch: number,
): void {
  const col = counterColumnFor(mediaType);
  db.prepare(
    `UPDATE relay_muses
     SET ${col} = CASE WHEN ${col} > 0 THEN ${col} - 1 ELSE 0 END
     WHERE owner_id = ? AND LOWER(recipient) = ? AND gen_counter_epoch = ?`,
  ).run(ownerId, recipientLower, expectedEpoch);
}

/**
 * Records a claimed `image` or `video` attempt at dispatch handoff (`claimMessage`).
 * Unclaimed (`pending`) messages never call this and therefore contribute 0.
 * Batch outputs inside a single message share one `(message_id, claim_id)` attempt.
 */
export function recordGenerationAttemptClaim(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    claimId: string;
    ownerId: string;
    recipient: string;
    action: string;
    nowIso: string;
  },
): void {
  if (opts.action !== "image" && opts.action !== "video") return;
  const rec = opts.recipient.trim().toLowerCase();
  const claimId = opts.claimId.trim().toLowerCase();
  if (!rec || !claimId) return;

  runInAtomicTransaction(db, () => {
    const muse = db
      .prepare(
        `SELECT gen_counter_epoch
         FROM relay_muses
         WHERE owner_id = ? AND LOWER(recipient) = ?
         LIMIT 1`,
      )
      .get(opts.ownerId, rec) as { gen_counter_epoch: number } | undefined;
    if (!muse) return;

    db.prepare(
      `INSERT OR IGNORE INTO relay_agent_generation_attempts
         (message_id, claim_id, owner_id, recipient, media_type, counter_epoch,
          counted, outcome, terminal_payload_sha256, claimed_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'claimed', NULL, ?, NULL)`,
    ).run(
      opts.messageId,
      claimId,
      opts.ownerId,
      rec,
      opts.action,
      Number(muse.gen_counter_epoch ?? 0),
      opts.nowIso,
    );
  });
}

/**
 * Counts a claimed attempt once when the system terminates it without an agent
 * failure report (timeout, lease expiry, owner cancellation, or system reassignment).
 * Always atomic (standalone `BEGIN IMMEDIATE` or nested SAVEPOINT) so ledger and
 * counter updates commit or roll back together.
 * Never counts unclaimed (`claim_id IS NULL`) messages and never double-counts.
 */
export function reconcileGenerationSystemTermination(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    ownerId: string;
    outcome: GenerationSystemOutcome;
    nowIso: string;
    claimId?: string | null;
  },
): void {
  runInAtomicTransaction(db, () => {
    const msg = db
      .prepare(
        `SELECT owner_id, recipient, action, claim_id
         FROM relay_messages
         WHERE id = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(opts.messageId, opts.ownerId) as
      | { owner_id: string; recipient: string; action: string; claim_id: string | null }
      | undefined;
    if (!msg || (msg.action !== "image" && msg.action !== "video")) return;

    const effectiveClaim = (opts.claimId ?? msg.claim_id ?? "").trim().toLowerCase();
    if (!effectiveClaim) return;

    const attempt = db
      .prepare(
        `SELECT message_id, claim_id, owner_id, recipient, media_type,
                counter_epoch, counted, outcome, terminal_payload_sha256
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(opts.messageId, effectiveClaim, opts.ownerId) as AttemptRow | undefined;

    if (!attempt || attempt.outcome !== "claimed" || attempt.counted !== 0) {
      return;
    }

    const upd = db
      .prepare(
        `UPDATE relay_agent_generation_attempts
         SET outcome = ?, counted = 1, resolved_at = ?
         WHERE message_id = ? AND claim_id = ? AND owner_id = ?
           AND outcome = 'claimed' AND counted = 0`,
      )
      .run(opts.outcome, opts.nowIso, opts.messageId, effectiveClaim, opts.ownerId);

    if (upd.changes > 0) {
      incrementMuseCounterIfSameEpoch(
        db,
        attempt.owner_id,
        attempt.recipient.toLowerCase(),
        attempt.media_type,
        attempt.counter_epoch,
      );
    }
  });
}

/**
 * Atomically fails a `pending`/`processing` `relay_messages` row and reconciles
 * its generation attempt ledger + `relay_muses` counter in one SQLite transaction
 * (or SAVEPOINT when nested). If any step fails, all three updates roll back.
 */
export function terminateRelayMessageWithGenerationCounter(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    ownerId: string;
    outcome: GenerationSystemOutcome;
    nowIso: string;
    clearClaimExpires?: boolean;
  },
): boolean {
  return runInAtomicTransaction(db, () => {
    const upd = opts.clearClaimExpires
      ? db
          .prepare(
            `UPDATE relay_messages
             SET status = 'failed', completed_at = ?, claim_expires_at = NULL
             WHERE id = ? AND owner_id = ? AND status IN ('pending', 'processing')`,
          )
          .run(opts.nowIso, opts.messageId, opts.ownerId)
      : db
          .prepare(
            `UPDATE relay_messages
             SET status = 'failed', completed_at = ?
             WHERE id = ? AND owner_id = ? AND status IN ('pending', 'processing')`,
          )
          .run(opts.nowIso, opts.messageId, opts.ownerId);
    if (upd.changes === 0) return false;

    reconcileGenerationSystemTermination(db, {
      messageId: opts.messageId,
      ownerId: opts.ownerId,
      outcome: opts.outcome,
      nowIso: opts.nowIso,
    });
    return true;
  });
}

export interface ReconcileAgentSubmitResult {
  matched: boolean;
  replay: boolean;
  conflict: boolean;
}

/**
 * Reconciles an agent-authenticated `submit_result` (`done` or `failed`) against
 * the exact `(message_id, claim_id)` attempt ledger entry.
 *
 * Guarantees:
 * - Only agent `done` / `failed` terminal outcomes count or uncount.
 * - First valid agent terminal decision is authoritative: replays with the same
 *   payload hash are idempotent no-ops; conflicting payloads cannot flip `done <-> agent_failed`.
 * - Late `done` after timeout keeps total contribution at 1 (`timeout -> done = 1`).
 * - Late `agent_failed` after timeout reverts `counted` to 0 and decrements the muse
 *   counter ONLY when `gen_counter_epoch` still matches the attempt's epoch (post-reset safe).
 */
export function reconcileGenerationAgentSubmit(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    claimId: string;
    ownerId: string;
    recipient: string;
    status: "done" | "failed";
    payloadSha256: string;
    nowIso: string;
  },
): ReconcileAgentSubmitResult {
  const claimId = opts.claimId.trim().toLowerCase();
  const rec = opts.recipient.trim().toLowerCase();
  if (!claimId || !rec) {
    return { matched: false, replay: false, conflict: false };
  }

  return runInAtomicTransaction(db, (): ReconcileAgentSubmitResult => {
    const attempt = db
      .prepare(
        `SELECT message_id, claim_id, owner_id, recipient, media_type,
                counter_epoch, counted, outcome, terminal_payload_sha256
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND LOWER(recipient) = ?
         LIMIT 1`,
      )
      .get(opts.messageId, claimId, opts.ownerId, rec) as AttemptRow | undefined;

    if (!attempt) {
      return { matched: false, replay: false, conflict: false };
    }

    if (attempt.outcome === "done" || attempt.outcome === "agent_failed") {
      const isExactReplay =
        attempt.terminal_payload_sha256 !== null &&
        attempt.terminal_payload_sha256 === opts.payloadSha256;
      return {
        matched: true,
        replay: isExactReplay,
        conflict: !isExactReplay,
      };
    }

    if (opts.status === "done") {
      const upd = db
        .prepare(
          `UPDATE relay_agent_generation_attempts
           SET outcome = 'done',
               counted = 1,
               terminal_payload_sha256 = ?,
               resolved_at = ?
           WHERE message_id = ? AND claim_id = ? AND owner_id = ?
             AND outcome IN ('claimed', 'timeout', 'cancelled', 'system_failed')`,
        )
        .run(
          opts.payloadSha256,
          opts.nowIso,
          opts.messageId,
          claimId,
          opts.ownerId,
        );

      if (upd.changes > 0 && attempt.counted === 0) {
        incrementMuseCounterIfSameEpoch(
          db,
          attempt.owner_id,
          rec,
          attempt.media_type,
          attempt.counter_epoch,
        );
      }
      return { matched: true, replay: false, conflict: false };
    }

    // opts.status === "failed" -> verified agent failure excludes this attempt.
    const upd = db
      .prepare(
        `UPDATE relay_agent_generation_attempts
         SET outcome = 'agent_failed',
             counted = 0,
             terminal_payload_sha256 = ?,
             resolved_at = ?
         WHERE message_id = ? AND claim_id = ? AND owner_id = ?
           AND outcome IN ('claimed', 'timeout', 'cancelled', 'system_failed')`,
      )
      .run(
        opts.payloadSha256,
        opts.nowIso,
        opts.messageId,
        claimId,
        opts.ownerId,
      );

    if (upd.changes > 0 && attempt.counted === 1) {
      decrementMuseCounterIfSameEpoch(
        db,
        attempt.owner_id,
        rec,
        attempt.media_type,
        attempt.counter_epoch,
      );
    }
    return { matched: true, replay: false, conflict: false };
  });
}

export interface ResetMuseCountersResult {
  recipient: string;
  gen_image_count: number;
  gen_video_count: number;
  gen_counter_epoch: number;
  gen_counter_reset_at: string;
}

/**
 * Resets both image and video generation counters for a single owner-scoped Muse
 * and bumps `gen_counter_epoch` so pre-reset in-flight or late callbacks never
 * revive or decrement the post-reset counters. Preserves jobs, history, and quota.
 */
export function resetMuseGenerationCounters(
  db: SqliteDatabase,
  opts: {
    ownerId: string;
    recipient: string;
    nowIso?: string;
  },
): ResetMuseCountersResult | null {
  const rec = opts.recipient.trim().toLowerCase();
  const resetAt = opts.nowIso ?? new Date().toISOString();

  return runInAtomicTransaction(db, (): ResetMuseCountersResult | null => {
    const upd = db
      .prepare(
        `UPDATE relay_muses
         SET gen_image_count = 0,
             gen_video_count = 0,
             gen_counter_epoch = gen_counter_epoch + 1,
             gen_counter_reset_at = ?
         WHERE owner_id = ? AND LOWER(recipient) = ?`,
      )
      .run(resetAt, opts.ownerId, rec);
    if (upd.changes === 0) return null;

    const row = db
      .prepare(
        `SELECT recipient, gen_image_count, gen_video_count, gen_counter_epoch, gen_counter_reset_at
         FROM relay_muses
         WHERE owner_id = ? AND LOWER(recipient) = ?
         LIMIT 1`,
      )
      .get(opts.ownerId, rec) as ResetMuseCountersResult | undefined;
    return row ?? null;
  });
}
