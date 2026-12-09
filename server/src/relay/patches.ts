import { randomUUID } from "node:crypto";
import { db } from "../db.js";
import { env } from "../env.js";
import { relayEvents } from "../events.js";
import {
  sha256Hex,
  stableStringify,
  verifyPatchSignatureSync,
} from "./crypto.js";
import {
  isVersionAlreadySatisfied,
  validatePatchManifest,
  validatePatchResultBody,
  type PatchDirection,
} from "./validation.js";

const CLAIM_LEASE_MS = 30 * 60 * 1000;

export interface ResolvedPatchMuse {
  id: string;
  recipient: string;
  name: string;
  relayVersion: string | null;
  patchSeq: number | null;
}

function getAllowedOwnerId(): string | null {
  void env.relayOwnerId;
  return process.env.RELAY_OWNER_ID?.trim() || null;
}

/**
 * Authenticates a Muse for the maintenance patch channel using `x-patch-token`
 * (`patch_token_hash`) or `x-relay-token` (`token_hash`). Fail-closed with 0 DB
 * writes when missing or unknown.
 */
export function resolvePatchMuse(headers: {
  patchToken?: string | null;
  relayToken?: string | null;
}): ResolvedPatchMuse | null {
  let column: "patch_token_hash" | "token_hash";
  let presented: string;

  if (headers.patchToken) {
    column = "patch_token_hash";
    presented = headers.patchToken;
  } else if (headers.relayToken) {
    column = "token_hash";
    presented = headers.relayToken;
  } else {
    return null;
  }

  const tokenHash = sha256Hex(presented);
  const row = db
    .prepare(
      `SELECT id, recipient, name, relay_version, patch_seq
       FROM relay_muses
       WHERE ${column} = ?
       LIMIT 1`,
    )
    .get(tokenHash) as
    | {
        id: string;
        recipient: string;
        name: string;
        relay_version: string | null;
        patch_seq: number | null;
      }
    | undefined;

  if (!row) return null;
  return {
    id: String(row.id),
    recipient: String(row.recipient).toLowerCase(),
    name: String(row.name),
    relayVersion: typeof row.relay_version === "string" ? row.relay_version : null,
    patchSeq:
      typeof row.patch_seq === "number" && Number.isInteger(row.patch_seq)
        ? row.patch_seq
        : null,
  };
}

/**
 * Transitions a `pending` `relay_patches` row to `applied` with an
 * `already_at_version` skip result inside the active transaction/caller.
 */
export function markPendingPatchSkipped(
  patchId: string,
  ownerId: string,
  relayVersion: string,
  nowIso: string = new Date().toISOString(),
): boolean {
  const upd = db
    .prepare(
      `UPDATE relay_patches
       SET status = 'applied', completed_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(nowIso, patchId);
  if (upd.changes === 0) return false;

  db.prepare(
    `INSERT OR IGNORE INTO relay_patch_results
       (id, patch_id, owner_id, status, result, error, created_at)
     VALUES (?, ?, ?, 'applied', ?, NULL, ?)`,
  ).run(
    randomUUID(),
    patchId,
    ownerId,
    JSON.stringify({
      skipped: true,
      reason: "already_at_version",
      semver: relayVersion,
    }),
    nowIso,
  );
  return true;
}

/**
 * Reconciles a `pending` or `processing` `relay_patches` row whose target
 * version is already satisfied by `relayVersion` into `applied`.
 * Pending rows record `skipped: true`; processing rows record
 * `auto_reconciled: true` and clear `claim_expires_at` so active claims
 * don't stay stuck or expire as `lease_expired`.
 */
export function markSatisfiedPatchReconciled(
  patchId: string,
  ownerId: string,
  status: "pending" | "processing",
  relayVersion: string,
  nowIso: string = new Date().toISOString(),
): boolean {
  if (status === "pending") {
    return markPendingPatchSkipped(patchId, ownerId, relayVersion, nowIso);
  }

  const upd = db
    .prepare(
      `UPDATE relay_patches
       SET status = 'applied', completed_at = ?, claim_expires_at = NULL
       WHERE id = ? AND status = 'processing'`,
    )
    .run(nowIso, patchId);
  if (upd.changes === 0) return false;

  db.prepare(
    `INSERT OR IGNORE INTO relay_patch_results
       (id, patch_id, owner_id, status, result, error, created_at)
     VALUES (?, ?, ?, 'applied', ?, NULL, ?)`,
  ).run(
    randomUUID(),
    patchId,
    ownerId,
    JSON.stringify({
      auto_reconciled: true,
      reason: "already_at_version",
      semver: relayVersion,
    }),
    nowIso,
  );
  return true;
}

function reconcileSatisfiedPatchesForMuseTx(
  normRecipient: string,
  trimmedVersion: string,
  scopedOwner: string | null,
  nowIso: string,
): number {
  const sql = scopedOwner
    ? `SELECT id, owner_id, status, direction, semver, target_semver
       FROM relay_patches
       WHERE LOWER(recipient) = ? AND status IN ('pending', 'processing') AND owner_id = ?
       ORDER BY version_seq ASC`
    : `SELECT id, owner_id, status, direction, semver, target_semver
       FROM relay_patches
       WHERE LOWER(recipient) = ? AND status IN ('pending', 'processing')
       ORDER BY version_seq ASC`;
  const rows = (
    scopedOwner
      ? db.prepare(sql).all(normRecipient, scopedOwner)
      : db.prepare(sql).all(normRecipient)
  ) as Array<{
    id: string;
    owner_id: string;
    status: "pending" | "processing";
    direction: PatchDirection;
    semver: string;
    target_semver: string | null;
  }>;

  let reconciled = 0;
  for (const row of rows) {
    if (
      isVersionAlreadySatisfied(
        row.direction,
        row.semver,
        row.target_semver,
        trimmedVersion,
      )
    ) {
      if (
        markSatisfiedPatchReconciled(
          row.id,
          row.owner_id,
          row.status,
          trimmedVersion,
          nowIso,
        )
      ) {
        reconciled += 1;
      }
    }
  }
  return reconciled;
}

/**
 * Marks any `pending` or `processing` `relay_patches` rows for `recipient`
 * whose version target is already satisfied by `relayVersion` as `applied`.
 */
export function reconcileSatisfiedPendingPatchesForMuse(
  recipient: string,
  relayVersion: string | null | undefined,
  ownerId?: string | null,
): number {
  const normRecipient = recipient.trim().toLowerCase();
  const trimmedVersion =
    typeof relayVersion === "string" ? relayVersion.trim() : "";
  if (!normRecipient || !trimmedVersion) return 0;

  const scopedOwner = ownerId?.trim() || getAllowedOwnerId();
  const nowIso = new Date().toISOString();

  const tx = db.transaction(() =>
    reconcileSatisfiedPatchesForMuseTx(
      normRecipient,
      trimmedVersion,
      scopedOwner,
      nowIso,
    ),
  );

  return tx.immediate();
}

function recordPatchFailureResult(
  patchId: string,
  ownerId: string,
  errorCode: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO relay_patch_results
       (id, patch_id, owner_id, status, result, error)
     VALUES (?, ?, ?, 'failed', '{}', ?)`,
  ).run(randomUUID(), patchId, ownerId, errorCode);
}

interface PatchCandidateRow {
  id: string;
  owner_id: string;
  recipient: string;
  version_seq: number;
  migration_id: string | null;
  migration_seq: number | null;
  semver: string;
  direction: PatchDirection;
  target_patch_seq: number | null;
  target_semver: string | null;
  manifest: string;
  signature: string;
  artifact_path: string | null;
  artifact_sha256: string | null;
  attempts: number;
  expires_at: string;
}

/**
 * Lists IDs of unexpired `pending` patches for `recipient` in strict
 * migration/version order without claiming or mutating any rows.
 */
export function listPendingPatchIdsForRecipient(recipient: string): string[] {
  const normRecipient = recipient.trim().toLowerCase();
  if (!normRecipient) return [];
  const allowedOwner = getAllowedOwnerId();
  const nowMs = Date.now();
  const sql = allowedOwner
    ? `SELECT id, expires_at
       FROM relay_patches
       WHERE LOWER(recipient) = ? AND status = 'pending' AND owner_id = ?
       ORDER BY CASE WHEN migration_seq IS NULL THEN 1 ELSE 0 END ASC, migration_seq ASC, version_seq ASC`
    : `SELECT id, expires_at
       FROM relay_patches
       WHERE LOWER(recipient) = ? AND status = 'pending'
       ORDER BY CASE WHEN migration_seq IS NULL THEN 1 ELSE 0 END ASC, migration_seq ASC, version_seq ASC`;
  const rows = (
    allowedOwner
      ? db.prepare(sql).all(normRecipient, allowedOwner)
      : db.prepare(sql).all(normRecipient)
  ) as Array<{ id: string; expires_at: string }>;

  return rows
    .filter((row) => {
      const expMs = Date.parse(row.expires_at);
      return !Number.isNaN(expMs) && expMs > nowMs;
    })
    .map((row) => String(row.id));
}

/**
 * Atomically claims the next sequential patch for `muse` inside
 * `BEGIN IMMEDIATE`, sweeping expired patches/leases without auto-retry,
 * enforcing single-active-patch + migration blocking, validating manifest +
 * Ed25519 signature, and auto-skipping already-satisfied versions.
 */
export function claimPatch(
  muse: ResolvedPatchMuse,
  claimHeaders?: { relayVersion: string | null; patchSeq: number | null },
): {
  status: number;
  body: Record<string, unknown>;
} {
  const allowedOwner = getAllowedOwnerId();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const tx = db.transaction(() => {
    // 0. Read fresh version telemetry inside the immediate tx and sync any
    //    updated X-Relay-Version / X-Patch-Seq headers sent on claim_patch.
    const freshRow = db
      .prepare(
        `SELECT relay_version, patch_seq
         FROM relay_muses
         WHERE id = ?
         LIMIT 1`,
      )
      .get(muse.id) as
      | { relay_version: string | null; patch_seq: number | null }
      | undefined;

    let currentRelayVersion =
      typeof freshRow?.relay_version === "string"
        ? freshRow.relay_version
        : muse.relayVersion;
    const currentPatchSeq =
      typeof freshRow?.patch_seq === "number" && Number.isInteger(freshRow.patch_seq)
        ? freshRow.patch_seq
        : muse.patchSeq;

    const headerVer = claimHeaders?.relayVersion ?? null;
    const headerSeq = claimHeaders?.patchSeq ?? null;
    const verChanged = headerVer !== null && headerVer !== currentRelayVersion;
    const seqChanged = headerSeq !== null && headerSeq !== currentPatchSeq;
    if (verChanged || seqChanged) {
      const sets = ["version_checked_at = ?"];
      const args: unknown[] = [nowIso];
      if (verChanged) {
        sets.push("relay_version = ?");
        args.push(headerVer);
        currentRelayVersion = headerVer;
      }
      if (seqChanged) {
        sets.push("patch_seq = ?");
        args.push(headerSeq);
      }
      args.push(muse.id);
      db.prepare(`UPDATE relay_muses SET ${sets.join(", ")} WHERE id = ?`).run(
        ...args,
      );
    }

    // 0b. Reconcile any pending/processing rows already satisfied by currentRelayVersion
    //     so they neither stall behind activeRow nor expire as lease_expired.
    if (typeof currentRelayVersion === "string" && currentRelayVersion.trim()) {
      reconcileSatisfiedPatchesForMuseTx(
        muse.recipient,
        currentRelayVersion.trim(),
        allowedOwner,
        nowIso,
      );
    }

    // 1. Sweep expired pending patches for this Muse.
    const pendingSql = allowedOwner
      ? `SELECT id, owner_id, expires_at FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'pending' AND owner_id = ?`
      : `SELECT id, owner_id, expires_at FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'pending'`;
    const pendingRows = (
      allowedOwner
        ? db.prepare(pendingSql).all(muse.recipient, allowedOwner)
        : db.prepare(pendingSql).all(muse.recipient)
    ) as Array<{ id: string; owner_id: string; expires_at: string }>;

    for (const row of pendingRows) {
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
        recordPatchFailureResult(row.id, row.owner_id, "patch_expired");
      }
    }

    // 2. Sweep expired processing leases for this Muse (never auto-retry).
    const procSql = allowedOwner
      ? `SELECT id, owner_id, claim_expires_at, expires_at FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'processing' AND claim_expires_at IS NOT NULL AND owner_id = ?`
      : `SELECT id, owner_id, claim_expires_at, expires_at FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'processing' AND claim_expires_at IS NOT NULL`;
    const procRows = (
      allowedOwner
        ? db.prepare(procSql).all(muse.recipient, allowedOwner)
        : db.prepare(procSql).all(muse.recipient)
    ) as Array<{
      id: string;
      owner_id: string;
      claim_expires_at: string;
      expires_at: string;
    }>;

    for (const row of procRows) {
      const claimExpMs = Date.parse(row.claim_expires_at);
      if (Number.isNaN(claimExpMs) || claimExpMs >= nowMs) continue;
      const expiredWindow = Date.parse(row.expires_at) <= nowMs;
      const upd = db
        .prepare(
          `UPDATE relay_patches
           SET status = 'failed', completed_at = ?, claim_expires_at = NULL
           WHERE id = ? AND status = 'processing'`,
        )
        .run(nowIso, row.id);
      if (upd.changes > 0) {
        recordPatchFailureResult(
          row.id,
          row.owner_id,
          expiredWindow ? "patch_expired" : "lease_expired",
        );
      }
    }

    // 3. Single-file sequential execution: never claim while one is processing.
    const activeSql = allowedOwner
      ? `SELECT id FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'processing' AND owner_id = ? LIMIT 1`
      : `SELECT id FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'processing' LIMIT 1`;
    const activeRow = allowedOwner
      ? db.prepare(activeSql).get(muse.recipient, allowedOwner)
      : db.prepare(activeSql).get(muse.recipient);
    if (activeRow) {
      return { status: 200, body: { patch: null } as Record<string, unknown> };
    }

    // 4. Query oldest valid pending patches in strict migration order.
    const candidateSql = allowedOwner
      ? `SELECT id, owner_id, recipient, version_seq, migration_id, migration_seq, semver, direction, target_patch_seq, target_semver, manifest, signature, artifact_path, artifact_sha256, attempts, expires_at
         FROM relay_patches
         WHERE LOWER(recipient) = ? AND status = 'pending' AND owner_id = ?
         ORDER BY CASE WHEN migration_seq IS NULL THEN 1 ELSE 0 END ASC, migration_seq ASC, version_seq ASC
         LIMIT 50`
      : `SELECT id, owner_id, recipient, version_seq, migration_id, migration_seq, semver, direction, target_patch_seq, target_semver, manifest, signature, artifact_path, artifact_sha256, attempts, expires_at
         FROM relay_patches
         WHERE LOWER(recipient) = ? AND status = 'pending'
         ORDER BY CASE WHEN migration_seq IS NULL THEN 1 ELSE 0 END ASC, migration_seq ASC, version_seq ASC
         LIMIT 50`;
    const allCandidates = (
      allowedOwner
        ? db.prepare(candidateSql).all(muse.recipient, allowedOwner)
        : db.prepare(candidateSql).all(muse.recipient)
    ) as PatchCandidateRow[];

    const candidates = allCandidates.filter((c) => {
      const expMs = Date.parse(c.expires_at);
      return !Number.isNaN(expMs) && expMs > nowMs;
    });

    // 5. Check if an un-recovered failed migration sits earlier in the sequence
    //    (skipping failures whose target version is now satisfied by relay_version).
    let failedMigrationSeq: number | null = null;
    if (candidates.some((c) => typeof c.migration_seq === "number")) {
      const failedSql = allowedOwner
        ? `SELECT migration_id, migration_seq, direction, semver, target_semver FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'failed' AND migration_seq IS NOT NULL AND owner_id = ? ORDER BY migration_seq ASC LIMIT 20`
        : `SELECT migration_id, migration_seq, direction, semver, target_semver FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'failed' AND migration_seq IS NOT NULL ORDER BY migration_seq ASC LIMIT 20`;
      const failedRows = (
        allowedOwner
          ? db.prepare(failedSql).all(muse.recipient, allowedOwner)
          : db.prepare(failedSql).all(muse.recipient)
      ) as Array<{
        migration_id: string | null;
        migration_seq: number | null;
        direction: PatchDirection;
        semver: string;
        target_semver: string | null;
      }>;

      if (failedRows.length > 0) {
        const appliedSql = allowedOwner
          ? `SELECT migration_id FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'applied' AND migration_id IS NOT NULL AND owner_id = ?`
          : `SELECT migration_id FROM relay_patches WHERE LOWER(recipient) = ? AND status = 'applied' AND migration_id IS NOT NULL`;
        const appliedRows = (
          allowedOwner
            ? db.prepare(appliedSql).all(muse.recipient, allowedOwner)
            : db.prepare(appliedSql).all(muse.recipient)
        ) as Array<{ migration_id: string | null }>;
        const appliedIds = new Set(
          appliedRows
            .map((r) => (typeof r.migration_id === "string" ? r.migration_id : ""))
            .filter(Boolean),
        );
        for (const f of failedRows) {
          const mid = typeof f.migration_id === "string" ? f.migration_id : "";
          const mseq = typeof f.migration_seq === "number" ? f.migration_seq : null;
          const satisfiedByVersion = isVersionAlreadySatisfied(
            f.direction,
            f.semver,
            f.target_semver,
            currentRelayVersion,
          );
          if (mseq !== null && (!mid || !appliedIds.has(mid)) && !satisfiedByVersion) {
            failedMigrationSeq = mseq;
            break;
          }
        }
      }
    }

    for (const candidate of candidates) {
      let parsedManifestObj: unknown = null;
      let validManifestRecipient: string | null = null;
      let sigOk = false;

      try {
        parsedManifestObj = JSON.parse(candidate.manifest);
        const { manifest, rawManifest } = validatePatchManifest(parsedManifestObj);
        validManifestRecipient = manifest.recipient_id;
        sigOk =
          validManifestRecipient === muse.recipient &&
          typeof candidate.signature === "string" &&
          verifyPatchSignatureSync(rawManifest, candidate.signature);
      } catch (err) {
        // Propagate server key-configuration failures so claim_patch fails closed (500)
        // rather than permanently marking valid pending patches as invalid.
        if (
          err instanceof Error &&
          (err.message.startsWith("Missing environment variable:") ||
            err.message.includes("PATCH_PUBLIC_KEY"))
        ) {
          throw err;
        }
        sigOk = false;
      }

      if (!sigOk) {
        const upd = db
          .prepare(
            `UPDATE relay_patches
             SET status = 'failed', completed_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(nowIso, candidate.id);
        if (upd.changes > 0) {
          recordPatchFailureResult(
            candidate.id,
            candidate.owner_id,
            "invalid_signature_or_manifest",
          );
        }
        continue;
      }

      if (
        currentRelayVersion &&
        isVersionAlreadySatisfied(
          candidate.direction,
          candidate.semver,
          candidate.target_semver,
          currentRelayVersion,
        )
      ) {
        markPendingPatchSkipped(
          candidate.id,
          candidate.owner_id,
          currentRelayVersion,
          nowIso,
        );
        continue;
      }

      if (
        failedMigrationSeq !== null &&
        typeof candidate.migration_seq === "number" &&
        candidate.migration_seq > failedMigrationSeq
      ) {
        return {
          status: 200,
          body: {
            patch: null,
            blocked_by_migration_seq: failedMigrationSeq,
          },
        };
      }

      let leaseMs = CLAIM_LEASE_MS;
      if (candidate.migration_id) {
        const migRow = db
          .prepare(
            `SELECT claim_ttl_minutes FROM relay_migrations WHERE id = ? LIMIT 1`,
          )
          .get(candidate.migration_id) as
          | { claim_ttl_minutes: number | null }
          | undefined;
        if (
          migRow &&
          typeof migRow.claim_ttl_minutes === "number" &&
          Number.isFinite(migRow.claim_ttl_minutes) &&
          migRow.claim_ttl_minutes >= 1
        ) {
          leaseMs = Math.round(migRow.claim_ttl_minutes) * 60 * 1000;
        }
      }

      const claimId = randomUUID();
      const claimExpiresAt = new Date(Date.now() + leaseMs).toISOString();
      const nextAttempts = (Number(candidate.attempts) || 0) + 1;

      const upd = db
        .prepare(
          `UPDATE relay_patches
           SET status = 'processing',
               claim_id = ?,
               claim_expires_at = ?,
               claimed_at = ?,
               attempts = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(claimId, claimExpiresAt, nowIso, nextAttempts, candidate.id);

      if (upd.changes === 0) continue;

      return {
        status: 200,
        body: {
          patch: {
            id: candidate.id,
            claim_id: claimId,
            version_seq: candidate.version_seq,
            migration_id: candidate.migration_id ?? null,
            migration_seq: candidate.migration_seq ?? null,
            semver: candidate.semver,
            direction: candidate.direction,
            target_patch_seq: candidate.target_patch_seq ?? null,
            target_semver: candidate.target_semver ?? null,
            manifest: parsedManifestObj,
            signature: candidate.signature,
            artifact_path: candidate.artifact_path ?? null,
            artifact_sha256: candidate.artifact_sha256 ?? null,
            artifact_signed_url: null,
            claim_expires_at: claimExpiresAt,
            attempts: nextAttempts,
          },
        },
      };
    }

    return { status: 200, body: { patch: null } };
  });

  return tx.immediate();
}

function syncMuseVersionAfterPatchApply(
  recipient: string,
  patch: {
    semver: string;
    version_seq: number;
    direction: PatchDirection;
    target_patch_seq: number | null;
    target_semver: string | null;
  },
  parsedResult: Record<string, unknown>,
  nowIso: string,
): void {
  try {
    const nextVersion =
      typeof parsedResult["semver"] === "string" &&
      parsedResult["semver"].length > 0 &&
      parsedResult["semver"].length <= 64
        ? parsedResult["semver"]
        : patch.target_semver &&
            patch.target_semver.length > 0 &&
            patch.target_semver.length <= 64
          ? patch.target_semver
          : String(patch.semver);
    const reportedSeq =
      typeof parsedResult["patch_seq"] === "number" &&
      Number.isInteger(parsedResult["patch_seq"]) &&
      parsedResult["patch_seq"] >= 0
        ? parsedResult["patch_seq"]
        : null;
    const nextSeq =
      patch.direction === "rollback" && patch.target_patch_seq !== null
        ? patch.target_patch_seq
        : reportedSeq !== null
          ? reportedSeq
          : Number(patch.version_seq);

    const sets = [
      "relay_version = ?",
      "patch_seq = ?",
      "version_checked_at = ?",
    ];
    const args: unknown[] = [nextVersion, nextSeq, nowIso];

    if (
      typeof parsedResult["relay_code_sha256"] === "string" &&
      /^[0-9a-f]{64}$/i.test(parsedResult["relay_code_sha256"])
    ) {
      sets.push("relay_code_sha256 = ?");
      args.push(parsedResult["relay_code_sha256"].toLowerCase());
    }

    args.push(recipient);
    db.prepare(
      `UPDATE relay_muses SET ${sets.join(", ")} WHERE LOWER(recipient) = ?`,
    ).run(...args);
  } catch {
    // Best-effort version sync after patch completion.
  }
}

function isAutoReconciledResultJson(raw: string): boolean {
  try {
    const obj = JSON.parse(raw) as Record<string, unknown> | null;
    return Boolean(
      obj && typeof obj === "object" && obj.auto_reconciled === true,
    );
  } catch {
    return false;
  }
}

/**
 * Records a patch execution result atomically inside `BEGIN IMMEDIATE` with
 * replay idempotency (`claim_id` + `payload_sha256` match -> `201 recorded`).
 */
export function submitPatchResult(
  muse: ResolvedPatchMuse,
  body: unknown,
): { status: number; body: Record<string, unknown> } {
  const parsed = validatePatchResultBody(body);
  const allowedOwner = getAllowedOwnerId();
  const nowIso = new Date().toISOString();

  const payloadSha256 = sha256Hex(
    stableStringify({
      patch_id: parsed.patch_id,
      claim_id: parsed.claim_id,
      status: parsed.status,
      result: parsed.result,
      error: parsed.error,
    }),
  );

  const tx = db.transaction(() => {
    const patch = db
      .prepare(
        `SELECT id, owner_id, recipient, semver, version_seq, migration_seq, direction, target_patch_seq, target_semver, status, claim_id, claim_expires_at
         FROM relay_patches
         WHERE id = ?`,
      )
      .get(parsed.patch_id) as
      | {
          id: string;
          owner_id: string;
          recipient: string;
          semver: string;
          version_seq: number;
          migration_seq: number | null;
          direction: PatchDirection;
          target_patch_seq: number | null;
          target_semver: string | null;
          status: string;
          claim_id: string | null;
          claim_expires_at: string | null;
        }
      | undefined;

    if (!patch) {
      return {
        status: 404,
        body: { error: "patch_not_found" } as Record<string, unknown>,
        newlyApplied: false,
      };
    }
    if (
      String(patch.recipient).toLowerCase() !== muse.recipient ||
      (allowedOwner &&
        String(patch.owner_id).toLowerCase() !== allowedOwner.toLowerCase())
    ) {
      return {
        status: 403,
        body: { error: "recipient_mismatch" },
        newlyApplied: false,
      };
    }

    const existingResult = db
      .prepare(
        `SELECT status, claim_id, payload_sha256, result
         FROM relay_patch_results
         WHERE patch_id = ?`,
      )
      .get(patch.id) as
      | {
          status: string;
          claim_id: string | null;
          payload_sha256: string | null;
          result: string;
        }
      | undefined;

    if (existingResult) {
      if (
        existingResult.claim_id === parsed.claim_id &&
        existingResult.payload_sha256 === payloadSha256
      ) {
        return {
          status: 201,
          body: {
            status: "recorded",
            patch_id: parsed.patch_id,
            result_status: existingResult.status,
          },
          newlyApplied: false,
        };
      }
      if (
        existingResult.claim_id === null &&
        existingResult.status === "applied" &&
        parsed.status === "applied" &&
        patch.claim_id === parsed.claim_id &&
        isAutoReconciledResultJson(existingResult.result)
      ) {
        db.prepare(
          `UPDATE relay_patch_results
           SET result = ?, error = NULL, claim_id = ?, payload_sha256 = ?
           WHERE patch_id = ? AND claim_id IS NULL`,
        ).run(
          JSON.stringify(parsed.result),
          parsed.claim_id,
          payloadSha256,
          patch.id,
        );
        if (
          typeof parsed.result["relay_code_sha256"] === "string" &&
          /^[0-9a-f]{64}$/i.test(parsed.result["relay_code_sha256"])
        ) {
          db.prepare(
            `UPDATE relay_muses SET relay_code_sha256 = ? WHERE LOWER(recipient) = ?`,
          ).run(
            parsed.result["relay_code_sha256"].toLowerCase(),
            muse.recipient,
          );
        }
        return {
          status: 201,
          body: {
            status: "recorded",
            patch_id: parsed.patch_id,
            result_status: "applied",
          },
          newlyApplied: false,
        };
      }
      return {
        status: 409,
        body: { error: "result_already_exists" },
        newlyApplied: false,
      };
    }

    if (patch.status !== "processing" || patch.claim_id !== parsed.claim_id) {
      return {
        status: 409,
        body: {
          error: "patch_not_processing_for_claim",
          status: patch.status,
        },
        newlyApplied: false,
      };
    }

    if (
      patch.claim_expires_at &&
      Date.parse(String(patch.claim_expires_at)) < Date.now()
    ) {
      return {
        status: 409,
        body: { error: "claim_expired" },
        newlyApplied: false,
      };
    }

    db.prepare(
      `INSERT INTO relay_patch_results
         (id, patch_id, owner_id, status, result, error, claim_id, payload_sha256)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      patch.id,
      patch.owner_id,
      parsed.status,
      JSON.stringify(parsed.result),
      parsed.error,
      parsed.claim_id,
      payloadSha256,
    );

    db.prepare(
      `UPDATE relay_patches
       SET status = ?, completed_at = ?, claim_expires_at = NULL
       WHERE id = ? AND claim_id = ?`,
    ).run(parsed.status, nowIso, patch.id, parsed.claim_id);

    if (parsed.status === "applied") {
      syncMuseVersionAfterPatchApply(
        muse.recipient,
        patch,
        parsed.result,
        nowIso,
      );
    }

    return {
      status: 201,
      body: {
        status: "recorded",
        patch_id: parsed.patch_id,
        result_status: parsed.status,
      },
      newlyApplied: parsed.status === "applied",
    };
  });

  const outcome = tx.immediate();
  if (outcome.newlyApplied) {
    const nextPatchIds = listPendingPatchIdsForRecipient(muse.recipient);
    if (nextPatchIds.length > 0) {
      relayEvents.emitPatchQueued(muse.recipient, nextPatchIds[0]!);
    }
  }
  return { status: outcome.status, body: outcome.body };
}
