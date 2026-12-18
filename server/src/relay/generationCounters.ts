import type { Database as SqliteDatabase } from "better-sqlite3";

export type GenerationMediaType = "image" | "video";
export type GenerationSystemOutcome = "timeout" | "cancelled" | "system_failed";
export type GenerationAttemptOutcome =
  | "claimed"
  | "done"
  | "agent_failed"
  | "excluded"
  | GenerationSystemOutcome;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GW_PATH_FILE_ID_RE = /^gw:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;
const TERMINAL_OUTCOMES = new Set<GenerationAttemptOutcome>(["done", "agent_failed", "excluded"]);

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
  claimed_at?: string;
  resolved_at?: string | null;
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

function safeParseParams(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractParentCorrelationFromParams(paramsJson: string | null | undefined): {
  parentMessageId: string | null;
  parentClaimId: string | null;
} {
  const parsed = safeParseParams(paramsJson);
  const rawMsg = parsed?.["parent_message_id"];
  const rawClaim = parsed?.["parent_claim_id"];
  const msgClean = typeof rawMsg === "string" ? rawMsg.trim().toLowerCase() : "";
  const claimClean = typeof rawClaim === "string" ? rawClaim.trim().toLowerCase() : "";
  return {
    parentMessageId: UUID_RE.test(msgClean) ? msgClean : null,
    parentClaimId: UUID_RE.test(claimClean) ? claimClean : null,
  };
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function childFallsInParentAttemptWindow(
  attempt: Pick<AttemptRow, "claim_id" | "outcome" | "claimed_at" | "resolved_at">,
  childCreatedAt: string | null | undefined,
  explicitParentClaimId?: string | null,
): boolean {
  if (explicitParentClaimId && attempt.claim_id.toLowerCase() !== explicitParentClaimId.toLowerCase()) {
    return false;
  }
  const childMs = parseIsoMs(childCreatedAt);
  const claimedMs = parseIsoMs(attempt.claimed_at);
  if (childMs !== null && claimedMs !== null && childMs < claimedMs) {
    return false;
  }
  if (attempt.outcome !== "timeout" && attempt.resolved_at) {
    const resolvedMs = parseIsoMs(attempt.resolved_at);
    if (childMs !== null && resolvedMs !== null && childMs > resolvedMs) {
      return false;
    }
  }
  return true;
}

function extractGatewayFileId(gwPath: string): string | null {
  const match = GW_PATH_FILE_ID_RE.exec(gwPath.trim());
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Excludes the correlated parent `chat` attempt row when a child `image`/`video`
 * job claims or counts execution under it, scoped strictly by `owner_id`,
 * optional `parent_claim_id`, and claim time window (`claimed_at <= child.created_at`),
 * decrementing same-epoch counters if the parent had already counted (e.g. timeout).
 */
function excludeParentChatAttemptsForChild(
  db: SqliteDatabase,
  opts: {
    ownerId: string;
    parentMessageId: string;
    parentClaimId?: string | null;
    mediaType: GenerationMediaType;
    childCreatedAt?: string | null;
    nowIso: string;
  },
): void {
  const parent = db
    .prepare(
      `SELECT id
       FROM relay_messages
       WHERE id = ? AND owner_id = ? AND action = 'chat'
       LIMIT 1`,
    )
    .get(opts.parentMessageId, opts.ownerId) as { id: string } | undefined;
  if (!parent) return;

  const rows = db
    .prepare(
      `SELECT message_id, claim_id, owner_id, recipient, media_type,
              counter_epoch, counted, outcome, terminal_payload_sha256,
              claimed_at, resolved_at
       FROM relay_agent_generation_attempts
       WHERE message_id = ? AND owner_id = ? AND media_type = ?
         AND outcome IN ('claimed', 'done', 'timeout', 'cancelled', 'system_failed')
       ORDER BY claimed_at DESC, rowid DESC`,
    )
    .all(opts.parentMessageId, opts.ownerId, opts.mediaType) as AttemptRow[];

  const updStmt = db.prepare(
    `UPDATE relay_agent_generation_attempts
     SET outcome = 'excluded',
         counted = 0,
         resolved_at = COALESCE(resolved_at, ?)
     WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
       AND outcome IN ('claimed', 'done', 'timeout', 'cancelled', 'system_failed')`,
  );

  for (const row of rows) {
    if (!childFallsInParentAttemptWindow(row, opts.childCreatedAt, opts.parentClaimId)) {
      continue;
    }
    const upd = updStmt.run(
      opts.nowIso,
      row.message_id,
      row.claim_id,
      row.owner_id,
      row.media_type,
    );
    if (upd.changes > 0 && row.counted === 1) {
      decrementMuseCounterIfSameEpoch(
        db,
        row.owner_id,
        row.recipient.toLowerCase(),
        row.media_type,
        row.counter_epoch,
      );
    }
    // Exclude only the latest matching parent claim so unrelated older/retry
    // attempts stay accurately isolated.
    break;
  }
}

/**
 * Checks whether `parentMessageId` already has an active or counted child
 * `relay_messages` job (`action === mediaType`) referencing `parent_message_id`
 * within the parent attempt's claim window and holding a real generation attempt.
 * Unclaimed `pending` jobs and `agent_failed` children do NOT suppress parent.
 */
function hasActiveOrCountedChildJob(
  db: SqliteDatabase,
  opts: {
    ownerId: string;
    parentMessageId: string;
    parentClaimId?: string | null;
    parentClaimedAt?: string | null;
    parentResolvedAt?: string | null;
    parentOutcome?: GenerationAttemptOutcome;
    mediaType: GenerationMediaType;
  },
): boolean {
  const children = db
    .prepare(
      `SELECT m.id, m.params, m.created_at
       FROM relay_messages m
       WHERE m.owner_id = ?
         AND m.action = ?
         AND LOWER(COALESCE(json_extract(m.params, '$.parent_message_id'), '')) = ?
         AND EXISTS (
           SELECT 1
           FROM relay_agent_generation_attempts a
           WHERE a.message_id = m.id
             AND a.owner_id = m.owner_id
             AND a.media_type = ?
             AND a.outcome IN ('claimed', 'done', 'timeout', 'cancelled', 'system_failed')
         )`,
    )
    .all(opts.ownerId, opts.mediaType, opts.parentMessageId.toLowerCase(), opts.mediaType) as Array<{
    id: string;
    params: string | null;
    created_at: string;
  }>;

  const syntheticAttempt = {
    claim_id: opts.parentClaimId ?? "",
    outcome: opts.parentOutcome ?? "claimed",
    claimed_at: opts.parentClaimedAt ?? undefined,
    resolved_at: opts.parentResolvedAt ?? null,
  } satisfies Pick<AttemptRow, "claim_id" | "outcome" | "claimed_at" | "resolved_at">;

  for (const child of children) {
    const { parentClaimId: childDeclaredClaim } = extractParentCorrelationFromParams(child.params);
    if (
      childDeclaredClaim &&
      opts.parentClaimId &&
      childDeclaredClaim !== opts.parentClaimId.toLowerCase()
    ) {
      continue;
    }
    if (childFallsInParentAttemptWindow(syntheticAttempt, child.created_at)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects whether a `chat` turn's submitted `output.file_paths` for a given
 * modality ONLY reference external/non-new files (owner attachments, echoed
 * `reference_file_paths`, or outputs from a real child `image`/`video` or
 * `relay_image_jobs` execution in this claim's window), with zero fresh outputs.
 */
function detectExternalMediaTypesFromOutputs(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    claimId: string;
    ownerId: string;
    paramsJson: string | null;
    claimedAt: string | null;
    outputFilePaths?: string[];
  },
): Set<GenerationMediaType> {
  const excluded = new Set<GenerationMediaType>();
  const paths = opts.outputFilePaths;
  if (!Array.isArray(paths) || paths.length === 0) return excluded;

  const parsedParams = safeParseParams(opts.paramsJson);
  const inputRefFileIds = new Set<string>();
  const rawRefs = parsedParams?.["reference_file_paths"];
  if (Array.isArray(rawRefs)) {
    for (const ref of rawRefs) {
      if (typeof ref !== "string") continue;
      const fid = extractGatewayFileId(ref);
      if (fid) inputRefFileIds.add(fid);
    }
  }

  const hasFresh: Record<GenerationMediaType, boolean> = { image: false, video: false };
  const hasExternal: Record<GenerationMediaType, boolean> = { image: false, video: false };
  const msgIdLower = opts.messageId.trim().toLowerCase();
  const claimIdLower = opts.claimId.trim().toLowerCase();
  const parentClaimedMs = parseIsoMs(opts.claimedAt);

  const fileStmt = db.prepare(
    `SELECT id, uploader_kind, message_id, mime_type, created_at
     FROM relay_files
     WHERE id = ? AND owner_id = ?
     LIMIT 1`,
  );
  const originMsgStmt = db.prepare(
    `SELECT m.action, m.params, m.created_at
     FROM relay_messages m
     WHERE m.id = ? AND m.owner_id = ?
       AND EXISTS (
         SELECT 1 FROM relay_agent_generation_attempts a
         WHERE a.message_id = m.id AND a.owner_id = m.owner_id
           AND a.media_type = ?
           AND a.outcome IN ('claimed', 'done', 'timeout', 'cancelled', 'system_failed')
       )
     LIMIT 1`,
  );
  const originImgJobStmt = db.prepare(
    `SELECT id, created_at
     FROM relay_image_jobs
     WHERE owner_id = ? AND (result_message_id = ? OR owner_message_id = ?)
       AND status != 'failed'
     LIMIT 1`,
  );

  for (const gwPath of paths) {
    const fileId = extractGatewayFileId(gwPath);
    if (!fileId) continue;
    const rf = fileStmt.get(fileId, opts.ownerId) as
      | {
          id: string;
          uploader_kind: string;
          message_id: string | null;
          mime_type: string;
          created_at: string;
        }
      | undefined;
    if (!rf) continue;

    const mime = rf.mime_type.toLowerCase();
    const kind: GenerationMediaType | null = mime.startsWith("image/")
      ? "image"
      : mime.startsWith("video/")
        ? "video"
        : null;
    if (!kind) continue;

    const originMsgId = rf.message_id ? rf.message_id.trim().toLowerCase() : null;
    if (rf.uploader_kind === "muse" && originMsgId === msgIdLower && !inputRefFileIds.has(fileId)) {
      hasFresh[kind] = true;
      continue;
    }

    if (inputRefFileIds.has(fileId) || rf.uploader_kind === "owner") {
      hasExternal[kind] = true;
      continue;
    }

    if (originMsgId && originMsgId !== msgIdLower) {
      const originMsg = originMsgStmt.get(originMsgId, opts.ownerId, kind) as
        | { action: string; params: string | null; created_at: string }
        | undefined;
      if (originMsg && originMsg.action === kind) {
        const { parentMessageId: originParent, parentClaimId: originParentClaim } =
          extractParentCorrelationFromParams(originMsg.params);
        const originTimeMs = parseIsoMs(originMsg.created_at) ?? parseIsoMs(rf.created_at);
        const withinClaimWindow =
          parentClaimedMs === null || (originTimeMs !== null && originTimeMs >= parentClaimedMs);
        const claimMatches =
          originParentClaim === null || originParentClaim === claimIdLower;
        if (
          withinClaimWindow &&
          ((originParent === msgIdLower && claimMatches) || originParent === null)
        ) {
          hasExternal[kind] = true;
          continue;
        }
      }

      if (kind === "image") {
        const imgJob = originImgJobStmt.get(opts.ownerId, originMsgId, originMsgId) as
          | { id: string; created_at: string }
          | undefined;
        const jobMs = parseIsoMs(imgJob?.created_at);
        if (imgJob && (parentClaimedMs === null || (jobMs !== null && jobMs >= parentClaimedMs))) {
          hasExternal.image = true;
          continue;
        }
      }
    }
  }

  for (const kind of ["image", "video"] as const) {
    if (hasExternal[kind] && !hasFresh[kind]) {
      excluded.add(kind);
    }
  }
  return excluded;
}

/**
 * Records a claimed `image` or `video` attempt at dispatch handoff (`claimMessage`).
 * Unclaimed (`pending`) and `chat` messages create no ledger rows at claim time;
 * `chat` turns register `media_type` rows only when `report_progress` reports
 * real generation tool starts (`media_types`).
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
    paramsJson?: string | null;
    messageCreatedAt?: string | null;
  },
): void {
  if (opts.action !== "image" && opts.action !== "video") return;
  const mediaType: GenerationMediaType = opts.action;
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
      mediaType,
      Number(muse.gen_counter_epoch ?? 0),
      opts.nowIso,
    );
  });
}

/**
 * Registers started generation modalities (`'image'` and/or `'video'`) reported
 * by an active claim via `report_progress(stage='processing', media_types=[...])`.
 * Idempotent per `(message_id, claim_id, media_type)`.
 */
export function recordChatGenerationMediaStarts(
  db: SqliteDatabase,
  opts: {
    messageId: string;
    claimId: string;
    ownerId: string;
    recipient: string;
    messageAction: string;
    mediaTypes: GenerationMediaType[];
    nowIso: string;
  },
): void {
  if (opts.mediaTypes.length === 0) return;
  if (opts.messageAction === "command") return;

  const rec = opts.recipient.trim().toLowerCase();
  const claimId = opts.claimId.trim().toLowerCase();
  if (!rec || !claimId) return;

  const effectiveTypes =
    opts.messageAction === "image" || opts.messageAction === "video"
      ? opts.mediaTypes.filter((m) => m === opts.messageAction)
      : opts.mediaTypes;
  if (effectiveTypes.length === 0) return;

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

    const epoch = Number(muse.gen_counter_epoch ?? 0);
    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO relay_agent_generation_attempts
         (message_id, claim_id, owner_id, recipient, media_type, counter_epoch,
          counted, outcome, terminal_payload_sha256, claimed_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, ?, ?)`,
    );

    for (const mediaType of new Set(effectiveTypes)) {
      const childExists =
        opts.messageAction === "chat" &&
        hasActiveOrCountedChildJob(db, {
          ownerId: opts.ownerId,
          parentMessageId: opts.messageId,
          parentClaimId: claimId,
          parentClaimedAt: opts.nowIso,
          parentResolvedAt: null,
          parentOutcome: "claimed",
          mediaType,
        });
      insertStmt.run(
        opts.messageId,
        claimId,
        opts.ownerId,
        rec,
        mediaType,
        epoch,
        childExists ? "excluded" : "claimed",
        opts.nowIso,
        childExists ? opts.nowIso : null,
      );
    }
  });
}

/**
 * Counts claimed attempts once per `(message_id, claim_id, media_type)` when the
 * system terminates a claimed message without an agent failure report (timeout,
 * lease expiry, owner cancellation, or system reassignment).
 * Always atomic (standalone `BEGIN IMMEDIATE` or nested SAVEPOINT).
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
        `SELECT owner_id, recipient, action, claim_id, params, created_at
         FROM relay_messages
         WHERE id = ? AND owner_id = ?
         LIMIT 1`,
      )
      .get(opts.messageId, opts.ownerId) as
      | {
          owner_id: string;
          recipient: string;
          action: string;
          claim_id: string | null;
          params: string | null;
          created_at: string;
        }
      | undefined;
    if (!msg || (msg.action !== "image" && msg.action !== "video" && msg.action !== "chat")) {
      return;
    }

    const effectiveClaim = (opts.claimId ?? msg.claim_id ?? "").trim().toLowerCase();
    if (!effectiveClaim) return;

    if (msg.action === "image" || msg.action === "video") {
      const { parentMessageId, parentClaimId } = extractParentCorrelationFromParams(msg.params);
      if (parentMessageId) {
        excludeParentChatAttemptsForChild(db, {
          ownerId: opts.ownerId,
          parentMessageId,
          parentClaimId,
          mediaType: msg.action,
          childCreatedAt: msg.created_at,
          nowIso: opts.nowIso,
        });
      }
    }

    const attempts = db
      .prepare(
        `SELECT message_id, claim_id, owner_id, recipient, media_type,
                counter_epoch, counted, outcome, terminal_payload_sha256,
                claimed_at, resolved_at
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ? AND owner_id = ?
           AND outcome = 'claimed' AND counted = 0
         ORDER BY media_type ASC`,
      )
      .all(opts.messageId, effectiveClaim, opts.ownerId) as AttemptRow[];

    const excludeStmt = db.prepare(
      `UPDATE relay_agent_generation_attempts
       SET outcome = 'excluded', counted = 0, resolved_at = ?
       WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
         AND outcome = 'claimed' AND counted = 0`,
    );
    const countStmt = db.prepare(
      `UPDATE relay_agent_generation_attempts
       SET outcome = ?, counted = 1, resolved_at = ?
       WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
         AND outcome = 'claimed' AND counted = 0`,
    );

    for (const attempt of attempts) {
      if (
        msg.action === "chat" &&
        hasActiveOrCountedChildJob(db, {
          ownerId: opts.ownerId,
          parentMessageId: opts.messageId,
          parentClaimId: attempt.claim_id,
          parentClaimedAt: attempt.claimed_at,
          parentResolvedAt: attempt.resolved_at,
          parentOutcome: attempt.outcome,
          mediaType: attempt.media_type,
        })
      ) {
        excludeStmt.run(
          opts.nowIso,
          opts.messageId,
          effectiveClaim,
          opts.ownerId,
          attempt.media_type,
        );
        continue;
      }

      const upd = countStmt.run(
        opts.outcome,
        opts.nowIso,
        opts.messageId,
        effectiveClaim,
        opts.ownerId,
        attempt.media_type,
      );

      if (upd.changes > 0) {
        incrementMuseCounterIfSameEpoch(
          db,
          attempt.owner_id,
          attempt.recipient.toLowerCase(),
          attempt.media_type,
          attempt.counter_epoch,
        );
      }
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
 * all `(message_id, claim_id, media_type)` attempt ledger entries for that claim.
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
    messageAction?: string;
    messageParamsJson?: string | null;
    messageClaimedAt?: string | null;
    outputFilePaths?: string[];
  },
): ReconcileAgentSubmitResult {
  const claimId = opts.claimId.trim().toLowerCase();
  const rec = opts.recipient.trim().toLowerCase();
  if (!claimId || !rec) {
    return { matched: false, replay: false, conflict: false };
  }

  return runInAtomicTransaction(db, (): ReconcileAgentSubmitResult => {
    const attempts = db
      .prepare(
        `SELECT message_id, claim_id, owner_id, recipient, media_type,
                counter_epoch, counted, outcome, terminal_payload_sha256,
                claimed_at, resolved_at
         FROM relay_agent_generation_attempts
         WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND LOWER(recipient) = ?
         ORDER BY media_type ASC`,
      )
      .all(opts.messageId, claimId, opts.ownerId, rec) as AttemptRow[];

    if (attempts.length === 0) {
      return { matched: false, replay: false, conflict: false };
    }

    const terminalRows = attempts.filter((a) => TERMINAL_OUTCOMES.has(a.outcome));
    const nonTerminalRows = attempts.filter((a) => !TERMINAL_OUTCOMES.has(a.outcome));

    for (const row of terminalRows) {
      if (row.terminal_payload_sha256 !== null && row.terminal_payload_sha256 !== opts.payloadSha256) {
        return { matched: true, replay: false, conflict: true };
      }
    }

    if (nonTerminalRows.length === 0) {
      const unhashedExcluded = terminalRows.filter(
        (a) => a.outcome === "excluded" && a.terminal_payload_sha256 === null,
      );
      if (unhashedExcluded.length === 0) {
        return { matched: true, replay: true, conflict: false };
      }
    }

    const stampExcludedStmt = db.prepare(
      `UPDATE relay_agent_generation_attempts
       SET terminal_payload_sha256 = ?,
           resolved_at = COALESCE(resolved_at, ?)
       WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
         AND outcome = 'excluded' AND terminal_payload_sha256 IS NULL`,
    );
    for (const row of terminalRows) {
      if (row.outcome === "excluded" && row.terminal_payload_sha256 === null) {
        stampExcludedStmt.run(
          opts.payloadSha256,
          opts.nowIso,
          opts.messageId,
          claimId,
          opts.ownerId,
          row.media_type,
        );
      }
    }

    if (nonTerminalRows.length === 0) {
      return { matched: true, replay: false, conflict: false };
    }

    if (opts.status === "failed") {
      const failStmt = db.prepare(
        `UPDATE relay_agent_generation_attempts
         SET outcome = 'agent_failed',
             counted = 0,
             terminal_payload_sha256 = ?,
             resolved_at = ?
         WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
           AND outcome IN ('claimed', 'timeout', 'cancelled', 'system_failed')`,
      );
      for (const attempt of nonTerminalRows) {
        const upd = failStmt.run(
          opts.payloadSha256,
          opts.nowIso,
          opts.messageId,
          claimId,
          opts.ownerId,
          attempt.media_type,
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
      }
      return { matched: true, replay: false, conflict: false };
    }

    // opts.status === "done"
    let msgAction = opts.messageAction;
    let msgParamsJson = opts.messageParamsJson ?? null;
    let msgClaimedAt = opts.messageClaimedAt ?? null;
    let msgCreatedAt: string | null = null;
    if (msgAction === undefined || (msgAction === "chat" && msgParamsJson === null) || msgAction === "image" || msgAction === "video") {
      const msgRow = db
        .prepare(
          `SELECT action, params, claimed_at, created_at
           FROM relay_messages
           WHERE id = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(opts.messageId, opts.ownerId) as
        | { action: string; params: string | null; claimed_at: string | null; created_at: string }
        | undefined;
      if (msgRow) {
        msgAction = msgRow.action;
        msgParamsJson = msgRow.params;
        msgClaimedAt = msgRow.claimed_at;
        msgCreatedAt = msgRow.created_at;
      }
    }

    if (msgAction === "image" || msgAction === "video") {
      const { parentMessageId, parentClaimId } = extractParentCorrelationFromParams(msgParamsJson);
      if (parentMessageId) {
        excludeParentChatAttemptsForChild(db, {
          ownerId: opts.ownerId,
          parentMessageId,
          parentClaimId,
          mediaType: msgAction,
          childCreatedAt: msgCreatedAt ?? opts.nowIso,
          nowIso: opts.nowIso,
        });
      }
    }

    const excludedMediaTypes =
      msgAction === "chat"
        ? detectExternalMediaTypesFromOutputs(db, {
            messageId: opts.messageId,
            claimId,
            ownerId: opts.ownerId,
            paramsJson: msgParamsJson,
            claimedAt: msgClaimedAt,
            outputFilePaths: opts.outputFilePaths,
          })
        : new Set<GenerationMediaType>();

    const excludeDoneStmt = db.prepare(
      `UPDATE relay_agent_generation_attempts
       SET outcome = 'excluded',
           counted = 0,
           terminal_payload_sha256 = ?,
           resolved_at = COALESCE(resolved_at, ?)
       WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
         AND outcome IN ('claimed', 'timeout', 'cancelled', 'system_failed')`,
    );
    const doneStmt = db.prepare(
      `UPDATE relay_agent_generation_attempts
       SET outcome = 'done',
           counted = 1,
           terminal_payload_sha256 = ?,
           resolved_at = ?
       WHERE message_id = ? AND claim_id = ? AND owner_id = ? AND media_type = ?
         AND outcome IN ('claimed', 'timeout', 'cancelled', 'system_failed')`,
    );

    for (const attempt of nonTerminalRows) {
      const childExcluded =
        msgAction === "chat" &&
        (excludedMediaTypes.has(attempt.media_type) ||
          hasActiveOrCountedChildJob(db, {
            ownerId: opts.ownerId,
            parentMessageId: opts.messageId,
            parentClaimId: attempt.claim_id,
            parentClaimedAt: attempt.claimed_at,
            parentResolvedAt: attempt.resolved_at,
            parentOutcome: attempt.outcome,
            mediaType: attempt.media_type,
          }));

      if (childExcluded) {
        const upd = excludeDoneStmt.run(
          opts.payloadSha256,
          opts.nowIso,
          opts.messageId,
          claimId,
          opts.ownerId,
          attempt.media_type,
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
        continue;
      }

      const upd = doneStmt.run(
        opts.payloadSha256,
        opts.nowIso,
        opts.messageId,
        claimId,
        opts.ownerId,
        attempt.media_type,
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
