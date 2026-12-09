import fs from "node:fs";
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { requireAdminAuth } from "./auth.js";
import { db } from "./db.js";
import { env } from "./env.js";
import { relayEvents } from "./events.js";
import {
  canonicalManifest,
  isVersionAlreadySatisfied,
  markSatisfiedPatchReconciled,
  type PatchDirection,
} from "./relay/index.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PATCH_TTL_MS = 6 * 24 * 60 * 60 * 1000;
const SYNC_INTERVAL_MS = 30 * 60_000;
const PKCS8_ED25519_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);

export type { PatchDirection };

interface MigrationRow {
  id: string;
  owner_id: string;
  seq: number;
  semver: string;
  direction: PatchDirection;
  target_migration_seq: number | null;
  target_semver: string | null;
  prompt: string;
  notes: string | null;
  claim_ttl_minutes: number | null;
  created_at: string;
}

interface MusePatchTargetDbRow {
  recipient: string;
  name: string;
  setup_done: number;
  relay_version: string | null;
  patch_seq: number | null;
  token_hash: string | null;
  patch_token_hash: string | null;
  version_checked_at: string | null;
  last_claim_at: string | null;
}

interface MusePatchTargetRow {
  recipient: string;
  name: string;
  setup_done: boolean;
  relay_version: string | null;
  patch_seq: number | null;
  token_hash: string | null;
  patch_token_hash: string | null;
  version_checked_at: string | null;
  last_claim_at: string | null;
}

function isMuseSetupDone(
  muse: Pick<MusePatchTargetRow, "setup_done" | "last_claim_at">,
): boolean {
  return Boolean(muse.setup_done || muse.last_claim_at);
}

interface PatchRow {
  id: string;
  owner_id: string;
  recipient: string;
  version_seq: number;
  migration_id: string | null;
  migration_seq: number | null;
  semver: string;
  direction: PatchDirection;
  status: "pending" | "processing" | "applied" | "failed";
  expires_at: string;
  claim_expires_at: string | null;
  claimed_at: string | null;
  completed_at: string | null;
  attempts: number;
  created_at: string;
}

interface PatchResultDbRow {
  patch_id: string;
  status: "applied" | "failed";
  result: string;
  error: string | null;
  created_at: string;
}

interface PatchResultRow {
  patch_id: string;
  status: "applied" | "failed";
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
}

function parseJsonObjectOrNull(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed JSON
  }
  return null;
}

function isMigrationSatisfiedByMuseVersion(
  muse: Pick<MusePatchTargetRow, "relay_version">,
  migration: Pick<MigrationRow, "direction" | "semver" | "target_semver">,
): boolean {
  return isVersionAlreadySatisfied(
    migration.direction,
    migration.semver,
    migration.target_semver,
    muse.relay_version,
  );
}

interface SigningKeyInfo {
  privateKey: KeyObject;
  publicKeyBase64: string;
  source: "pem_file" | "env";
}

function deriveRawPublicB64(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  return Buffer.from(spki).subarray(-32).toString("base64");
}

function parsePrivateKeyMaterial(raw: string): KeyObject | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalizedPem = trimmed.includes("BEGIN ")
    ? trimmed.replace(/\\n/g, "\n")
    : null;
  if (normalizedPem) {
    const key = createPrivateKey(normalizedPem);
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const der = Buffer.concat([
      PKCS8_ED25519_PREFIX,
      Buffer.from(trimmed, "hex"),
    ]);
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 48) {
    const key = createPrivateKey({ key: b64, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  if (b64.length === 32) {
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, b64]);
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  return null;
}

function loadSigningKey(): SigningKeyInfo | null {
  if (env.patchPrivateKey) {
    try {
      const key = parsePrivateKeyMaterial(env.patchPrivateKey);
      if (key) {
        const derivedPub = deriveRawPublicB64(key);
        if (env.patchPublicKey) {
          const expectedBytes = Buffer.from(
            env.patchPublicKey.trim(),
            "base64",
          );
          const derivedBytes = Buffer.from(derivedPub, "base64");
          if (
            expectedBytes.length !== 32 ||
            !expectedBytes.equals(derivedBytes)
          ) {
            console.error(
              "[patches] PATCH_PUBLIC_KEY disagrees with public key derived from PATCH_PRIVATE_KEY; refusing mismatched signing key",
            );
            return null;
          }
        }
        return {
          privateKey: key,
          publicKeyBase64: derivedPub,
          source: "env",
        };
      }
      console.warn(
        "[patches] PATCH_PRIVATE_KEY in .env could not be parsed as Ed25519; falling back to pem file",
      );
    } catch {
      console.warn(
        "[patches] PATCH_PRIVATE_KEY in .env failed to load; falling back to pem file",
      );
    }
  }
  try {
    if (fs.existsSync(env.patchPrivateKeyPath)) {
      const pem = fs.readFileSync(env.patchPrivateKeyPath, "utf8");
      const key = parsePrivateKeyMaterial(pem);
      if (key) {
        const derivedPub = deriveRawPublicB64(key);
        if (env.patchPublicKey) {
          const expectedBytes = Buffer.from(
            env.patchPublicKey.trim(),
            "base64",
          );
          const derivedBytes = Buffer.from(derivedPub, "base64");
          if (
            expectedBytes.length !== 32 ||
            !expectedBytes.equals(derivedBytes)
          ) {
            console.warn(
              "[patches] PATCH_PUBLIC_KEY disagrees with public key derived from patchPrivateKeyPath",
            );
          }
        }
        return {
          privateKey: key,
          publicKeyBase64: derivedPub,
          source: "pem_file",
        };
      }
    }
  } catch {
    // ignore file read/parse failures
  }
  return null;
}

/**
 * Returns the shared Ed25519 public verifying key (raw 32 bytes, base64) used
 * by agents to verify signed patch manifests, or null when unconfigured.
 */
export function getPatchPublicKey(): string | null {
  return loadSigningKey()?.publicKeyBase64 ?? env.patchPublicKey ?? null;
}

function assertIntegersOnly(value: unknown, pathLabel = "manifest"): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`${pathLabel} must use integer numbers only`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertIntegersOnly(value[i], `${pathLabel}[${i}]`);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertIntegersOnly(v, `${pathLabel}.${k}`);
    }
  }
}

function signManifest(
  manifest: Record<string, unknown>,
  privateKey: KeyObject,
): string {
  assertIntegersOnly(manifest);
  const canonical = canonicalManifest(manifest);
  const signature = cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey);
  return signature.toString("base64");
}

interface PreparedPatchRecord {
  id: string;
  owner_id: string;
  recipient: string;
  version_seq: number;
  migration_id: string;
  migration_seq: number;
  semver: string;
  direction: PatchDirection;
  target_patch_seq: number | null;
  target_semver: string | null;
  manifest: Record<string, unknown>;
  signature: string;
  artifact_path: null;
  artifact_sha256: null;
  status: "pending";
  nonce: string;
  expires_at: string;
  created_at: string;
}

function resolveTargetPatchSeq(
  migration: MigrationRow,
  musePatches: Pick<PatchRow, "migration_seq" | "version_seq" | "status">[],
): number | null {
  if (
    migration.target_migration_seq === null ||
    migration.target_migration_seq === undefined
  ) {
    return null;
  }
  if (migration.direction !== "rollback" && migration.direction !== "downgrade") {
    return migration.target_migration_seq;
  }
  let fallbackMatch: number | null = null;
  for (const p of musePatches) {
    if (p.migration_seq === migration.target_migration_seq) {
      if (p.status === "applied") return p.version_seq;
      fallbackMatch = p.version_seq;
    }
  }
  return fallbackMatch ?? migration.target_migration_seq;
}

function buildMigrationPatchRecord(
  ownerId: string,
  recipient: string,
  versionSeq: number,
  migration: MigrationRow,
  privateKey: KeyObject,
  targetPatchSeq: number | null,
  existingPatchId?: string,
): PreparedPatchRecord {
  const patchId = existingPatchId ?? randomUUID();
  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PATCH_TTL_MS).toISOString();
  const nonce = randomBytes(16).toString("hex");

  const operations: Record<string, unknown>[] =
    migration.direction === "rollback" &&
    (targetPatchSeq !== null || migration.target_semver !== null)
      ? [
          {
            type: "rollback",
            ...(targetPatchSeq !== null ? { target_patch_seq: targetPatchSeq } : {}),
            ...(migration.target_semver ? { target_semver: migration.target_semver } : {}),
          },
        ]
      : [
          {
            type: "apply_prompt",
            prompt: migration.prompt,
          },
        ];

  const manifest: Record<string, unknown> = {
    patch_id: patchId,
    recipient_id: recipient.toLowerCase(),
    version_seq: versionSeq,
    semver: migration.semver,
    direction: migration.direction,
    target_patch_seq: targetPatchSeq,
    target_semver: migration.target_semver ?? null,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce,
    operations,
    artifact_sha256: null,
  };

  const signature = signManifest(manifest, privateKey);

  return {
    id: patchId,
    owner_id: ownerId,
    recipient: recipient.toLowerCase(),
    version_seq: versionSeq,
    migration_id: migration.id,
    migration_seq: migration.seq,
    semver: migration.semver,
    direction: migration.direction,
    target_patch_seq: targetPatchSeq,
    target_semver: migration.target_semver,
    manifest,
    signature,
    artifact_path: null,
    artifact_sha256: null,
    status: "pending",
    nonce,
    expires_at: expiresAt,
    created_at: issuedAt,
  };
}

export interface SyncSummary {
  queued: number;
  skippedNoToken: string[];
  skippedNotSetup: string[];
  skippedAtVersion: string[];
  failedBlocked: string[];
  errors: string[];
}

/**
 * Computes the current highest sequence number known for a Muse by taking the
 * maximum across its reported `relay_muses.patch_seq` and all previously issued
 * `relay_patches.version_seq` rows, so the next patch always gets `max + 1`.
 */
function currentMuseMaxVersionSeq(
  muse: MusePatchTargetRow,
  musePatches: PatchRow[],
): number {
  let maxSeq =
    typeof muse.patch_seq === "number" &&
    Number.isInteger(muse.patch_seq) &&
    muse.patch_seq > 0
      ? muse.patch_seq
      : 0;
  for (const p of musePatches) {
    if (p.version_seq > maxSeq) maxSeq = p.version_seq;
  }
  return maxSeq;
}

const syncInFlight = new Map<string, Promise<SyncSummary>>();

function loadOwnerFleetPatchState(ownerId: string): {
  migrations: MigrationRow[];
  muses: MusePatchTargetRow[];
  patches: PatchRow[];
  resultsByPatchId: Map<string, PatchResultRow>;
} {
  const migrations = db
    .prepare(
      `SELECT id, owner_id, seq, semver, direction, target_migration_seq, target_semver, prompt, notes, claim_ttl_minutes, created_at
       FROM relay_migrations
       WHERE owner_id = ?
       ORDER BY seq ASC`,
    )
    .all(ownerId) as MigrationRow[];

  const rawMuses = db
    .prepare(
      `SELECT recipient, name, setup_done, relay_version, patch_seq, token_hash, patch_token_hash, version_checked_at, last_claim_at
       FROM relay_muses
       WHERE owner_id = ?
       ORDER BY created_at ASC`,
    )
    .all(ownerId) as MusePatchTargetDbRow[];

  const muses: MusePatchTargetRow[] = rawMuses.map((m) => ({
    ...m,
    setup_done: Boolean(m.setup_done),
  }));

  const patches = db
    .prepare(
      `SELECT id, owner_id, recipient, version_seq, migration_id, migration_seq, semver, direction, status, expires_at, claim_expires_at, claimed_at, completed_at, attempts, created_at
       FROM relay_patches
       WHERE owner_id = ?
       ORDER BY version_seq ASC`,
    )
    .all(ownerId) as PatchRow[];

  const rawResults = db
    .prepare(
      `SELECT patch_id, status, result, error, created_at
       FROM relay_patch_results
       WHERE owner_id = ?
       ORDER BY created_at DESC`,
    )
    .all(ownerId) as PatchResultDbRow[];

  const resultsByPatchId = new Map<string, PatchResultRow>();
  for (const r of rawResults) {
    if (!resultsByPatchId.has(r.patch_id)) {
      resultsByPatchId.set(r.patch_id, {
        patch_id: r.patch_id,
        status: r.status,
        result: parseJsonObjectOrNull(r.result),
        error: r.error,
        created_at: r.created_at,
      });
    }
  }

  return { migrations, muses, patches, resultsByPatchId };
}

const markSatisfiedPatchReconciledTx = db.transaction(
  (
    patchId: string,
    ownerId: string,
    status: "pending" | "processing",
    relayVersion: string,
    nowIso: string,
  ) => {
    markSatisfiedPatchReconciled(patchId, ownerId, status, relayVersion, nowIso);
  },
);

/**
 * Reconciles any `pending` or `processing` `relay_patches` rows for setup-done
 * Muses owned by `ownerId` whose `relay_muses.relay_version` already satisfies
 * the patch.
 */
const reconcileOwnerSatisfiedPendingPatchesTx = db.transaction(
  (ownerId: string, nowIso: string) => {
    const rows = db
      .prepare(
        `SELECT rp.id, rp.owner_id, rp.status, rp.direction, rp.semver, rp.target_semver,
                rm.relay_version, rm.setup_done, rm.last_claim_at
         FROM relay_patches rp
         JOIN relay_muses rm
           ON LOWER(rm.recipient) = LOWER(rp.recipient) AND rm.owner_id = rp.owner_id
         WHERE rp.owner_id = ? AND rp.status IN ('pending', 'processing') AND rm.relay_version IS NOT NULL`,
      )
      .all(ownerId) as Array<{
      id: string;
      owner_id: string;
      status: "pending" | "processing";
      direction: PatchDirection;
      semver: string;
      target_semver: string | null;
      relay_version: string;
      setup_done: number;
      last_claim_at: string | null;
    }>;

    for (const row of rows) {
      if (!row.setup_done && !row.last_claim_at) continue;
      if (
        isVersionAlreadySatisfied(
          row.direction,
          row.semver,
          row.target_semver,
          row.relay_version,
        )
      ) {
        markSatisfiedPatchReconciled(
          row.id,
          row.owner_id,
          row.status,
          row.relay_version,
          nowIso,
        );
      }
    }
  },
);

const insertNewPatchStmt = db.prepare(`
  INSERT INTO relay_patches
    (id, owner_id, recipient, version_seq, semver, direction, target_patch_seq,
     target_semver, manifest, signature, artifact_path, artifact_sha256, status,
     nonce, expires_at, created_at, migration_id, migration_seq)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?, ?, ?, ?)
`);

function insertPatchRecord(row: PreparedPatchRecord): void {
  insertNewPatchStmt.run(
    row.id,
    row.owner_id,
    row.recipient,
    row.version_seq,
    row.semver,
    row.direction,
    row.target_patch_seq,
    row.target_semver,
    JSON.stringify(row.manifest),
    row.signature,
    row.nonce,
    row.expires_at,
    row.created_at,
    row.migration_id,
    row.migration_seq,
  );
  relayEvents.emitPatchQueued(row.recipient, row.id);
}

/**
 * Resets an existing failed `relay_patches` row back to `pending` in place
 * while keeping its `version_seq` (only adjusting upward if its `version_seq`
 * was already <= `muse.patch_seq`). Clears the old `relay_patch_results` row
 * atomically so `submit_patch_result` will not hit a unique conflict.
 */
const requeueFailedPatchTx = db.transaction(
  (
    ownerId: string,
    muse: MusePatchTargetRow,
    musePatches: PatchRow[],
    failedPatch: PatchRow,
    migration: MigrationRow,
    privateKey: KeyObject,
  ): void => {
    const museReportedSeq =
      typeof muse.patch_seq === "number" &&
      Number.isInteger(muse.patch_seq) &&
      muse.patch_seq > 0
        ? muse.patch_seq
        : 0;
    const targetSeq =
      failedPatch.version_seq > museReportedSeq
        ? failedPatch.version_seq
        : currentMuseMaxVersionSeq(muse, musePatches) + 1;

    db.prepare(
      "DELETE FROM relay_patch_results WHERE patch_id = ? AND owner_id = ?",
    ).run(failedPatch.id, ownerId);

    const targetPatchSeq = resolveTargetPatchSeq(migration, musePatches);
    const rebuilt = buildMigrationPatchRecord(
      ownerId,
      muse.recipient.toLowerCase(),
      targetSeq,
      migration,
      privateKey,
      targetPatchSeq,
      failedPatch.id,
    );

    db.prepare(
      `UPDATE relay_patches
       SET status = 'pending',
           version_seq = ?,
           target_patch_seq = ?,
           manifest = ?,
           signature = ?,
           nonce = ?,
           expires_at = ?,
           claim_id = NULL,
           claim_expires_at = NULL,
           claimed_at = NULL,
           completed_at = NULL,
           attempts = 0
       WHERE id = ? AND owner_id = ? AND status = 'failed'`,
    ).run(
      targetSeq,
      targetPatchSeq,
      JSON.stringify(rebuilt.manifest),
      rebuilt.signature,
      rebuilt.nonce,
      rebuilt.expires_at,
      failedPatch.id,
      ownerId,
    );
  },
);

function requeueFailedPatchInPlace(
  ownerId: string,
  muse: MusePatchTargetRow,
  musePatches: PatchRow[],
  failedPatch: PatchRow,
  migration: MigrationRow,
  privateKey: KeyObject,
): { ok: boolean; error?: string } {
  try {
    requeueFailedPatchTx(
      ownerId,
      muse,
      musePatches,
      failedPatch,
      migration,
      privateKey,
    );
    relayEvents.emitPatchQueued(muse.recipient, failedPatch.id);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "patch_requeue_failed",
    };
  }
}

async function runSyncMigrationsForOwner(
  ownerId: string,
): Promise<SyncSummary> {
  const summary: SyncSummary = {
    queued: 0,
    skippedNoToken: [],
    skippedNotSetup: [],
    skippedAtVersion: [],
    failedBlocked: [],
    errors: [],
  };

  const signingKey = loadSigningKey();
  if (!signingKey) {
    summary.errors.push("signing_key_missing");
    return summary;
  }

  const state = loadOwnerFleetPatchState(ownerId);
  if (state.migrations.length === 0) return summary;

  const patchesByRecipient = new Map<string, PatchRow[]>();
  for (const p of state.patches) {
    const rec = p.recipient.toLowerCase();
    const list = patchesByRecipient.get(rec) ?? [];
    list.push(p);
    patchesByRecipient.set(rec, list);
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  for (const muse of state.muses) {
    const rec = muse.recipient.toLowerCase();
    if (!muse.patch_token_hash && !muse.token_hash) {
      summary.skippedNoToken.push(muse.name);
      continue;
    }
    if (!isMuseSetupDone(muse)) {
      summary.skippedNotSetup.push(muse.name);
      continue;
    }

    const musePatches = patchesByRecipient.get(rec) ?? [];
    let maxVersionSeq = currentMuseMaxVersionSeq(muse, musePatches);
    const activeOrAppliedMigrations = new Set<string>();
    const activePatchesByMigration = new Map<
      string,
      Array<{ id: string; status: "pending" | "processing" }>
    >();
    const failedMigrations = new Map<
      string,
      { patch: PatchRow; error: string | null }
    >();

    for (const p of musePatches) {
      if (!p.migration_id) continue;
      if (p.status === "applied") {
        activeOrAppliedMigrations.add(p.migration_id);
      } else if (p.status === "processing") {
        activeOrAppliedMigrations.add(p.migration_id);
        const list = activePatchesByMigration.get(p.migration_id) ?? [];
        list.push({ id: p.id, status: "processing" });
        activePatchesByMigration.set(p.migration_id, list);
      } else if (p.status === "pending") {
        const list = activePatchesByMigration.get(p.migration_id) ?? [];
        list.push({ id: p.id, status: "pending" });
        activePatchesByMigration.set(p.migration_id, list);
        const expMs = Date.parse(p.expires_at);
        if (!Number.isFinite(expMs) || expMs > nowMs) {
          activeOrAppliedMigrations.add(p.migration_id);
        }
      } else if (p.status === "failed") {
        const resErr = state.resultsByPatchId.get(p.id)?.error ?? null;
        const prev = failedMigrations.get(p.migration_id);
        if (!prev || p.version_seq > prev.patch.version_seq) {
          failedMigrations.set(p.migration_id, { patch: p, error: resErr });
        }
      }
    }

    let hasExecutionFailure = false;
    let recordedVersionSkip = false;
    for (const mig of state.migrations) {
      if (isMigrationSatisfiedByMuseVersion(muse, mig)) {
        const staleActives = activePatchesByMigration.get(mig.id) ?? [];
        if (muse.relay_version) {
          for (const stale of staleActives) {
            markSatisfiedPatchReconciledTx(
              stale.id,
              ownerId,
              stale.status,
              muse.relay_version,
              nowIso,
            );
          }
        }
        if (!activeOrAppliedMigrations.has(mig.id) && !recordedVersionSkip) {
          summary.skippedAtVersion.push(muse.name);
          recordedVersionSkip = true;
        }
        continue;
      }

      if (activeOrAppliedMigrations.has(mig.id)) continue;

      const failedEntry = failedMigrations.get(mig.id);
      if (failedEntry) {
        // Only auto-reissue if the previous patch expired unclaimed; real
        // execution failures wait for explicit owner retry.
        if (failedEntry.error !== "patch_expired") {
          hasExecutionFailure = true;
          break;
        }
        const requeueRes = requeueFailedPatchInPlace(
          ownerId,
          muse,
          musePatches,
          failedEntry.patch,
          mig,
          signingKey.privateKey,
        );
        if (!requeueRes.ok) {
          summary.errors.push(
            `${muse.name} #${mig.seq}: ${requeueRes.error ?? "requeue_failed"}`,
          );
          break;
        }
        summary.queued += 1;
        continue;
      }

      maxVersionSeq += 1;
      const targetPatchSeq = resolveTargetPatchSeq(mig, musePatches);
      const row = buildMigrationPatchRecord(
        ownerId,
        rec,
        maxVersionSeq,
        mig,
        signingKey.privateKey,
        targetPatchSeq,
      );
      try {
        insertPatchRecord(row);
        musePatches.push({
          id: row.id,
          owner_id: row.owner_id,
          recipient: row.recipient,
          version_seq: row.version_seq,
          migration_id: row.migration_id,
          migration_seq: row.migration_seq,
          semver: row.semver,
          direction: row.direction,
          status: row.status,
          expires_at: row.expires_at,
          claim_expires_at: null,
          claimed_at: null,
          completed_at: null,
          attempts: 0,
          created_at: row.created_at,
        });
        summary.queued += 1;
      } catch (err) {
        summary.errors.push(
          `${muse.name} #${mig.seq}: ${err instanceof Error ? err.message : "insert_failed"}`,
        );
        break;
      }
    }

    if (hasExecutionFailure) {
      summary.failedBlocked.push(muse.name);
    }
  }

  return summary;
}

export function syncMigrationsForOwner(ownerId: string): Promise<SyncSummary> {
  const key = ownerId.toLowerCase();
  const existing = syncInFlight.get(key);
  if (existing) return existing;
  const promise = runSyncMigrationsForOwner(ownerId).finally(() => {
    syncInFlight.delete(key);
  });
  syncInFlight.set(key, promise);
  return promise;
}

function buildMigrationOverviewResponse(
  state: ReturnType<typeof loadOwnerFleetPatchState>,
  signingKey: SigningKeyInfo | null,
) {
  const latestByRecipientMigration = new Map<string, PatchRow>();
  for (const p of state.patches) {
    if (!p.migration_id) continue;
    const k = `${p.recipient.toLowerCase()}:${p.migration_id}`;
    const prev = latestByRecipientMigration.get(k);
    if (!prev || p.version_seq > prev.version_seq) {
      latestByRecipientMigration.set(k, p);
    }
  }

  const museByRecipient = new Map<string, MusePatchTargetRow>();
  for (const m of state.muses) {
    museByRecipient.set(m.recipient.toLowerCase(), m);
  }

  const runs = [...latestByRecipientMigration.values()].map((p) => {
    const rec = p.recipient.toLowerCase();
    const res = state.resultsByPatchId.get(p.id);
    const mig = state.migrations.find((m) => m.id === p.migration_id);
    const muse = museByRecipient.get(rec);
    const wasSkippedResult =
      p.status === "applied" &&
      Boolean(res?.result && res.result["skipped"] === true);
    const satisfiedByVersion = Boolean(
      mig && muse && isMigrationSatisfiedByMuseVersion(muse, mig),
    );
    const nowSkipped =
      (p.status === "failed" || p.status === "pending") && satisfiedByVersion;
    const nowApplied = p.status === "processing" && satisfiedByVersion;
    return {
      patch_id: p.id,
      recipient: rec,
      migration_id: p.migration_id as string,
      migration_seq: p.migration_seq as number,
      version_seq: p.version_seq,
      semver: p.semver,
      direction: p.direction,
      status:
        wasSkippedResult || nowSkipped
          ? ("skipped" as const)
          : nowApplied
            ? ("applied" as const)
            : p.status,
      error: nowSkipped || nowApplied ? null : (res?.error ?? null),
      expires_at: p.expires_at,
      claimed_at: p.claimed_at,
      completed_at: p.completed_at,
      attempts: p.attempts,
      created_at: p.created_at,
    };
  });

  // Synthesize "skipped" runs for Muses whose reported relay_version already
  // satisfies a migration so the UI accurately marks them up to date instead
  // of showing them as unqueued.
  for (const muse of state.muses) {
    if (!isMuseSetupDone(muse)) continue;
    const rec = muse.recipient.toLowerCase();
    for (const mig of state.migrations) {
      const k = `${rec}:${mig.id}`;
      if (latestByRecipientMigration.has(k)) continue;
      if (!isMigrationSatisfiedByMuseVersion(muse, mig)) continue;
      runs.push({
        patch_id: `skipped:${rec}:${mig.id}`,
        recipient: rec,
        migration_id: mig.id,
        migration_seq: mig.seq,
        version_seq: muse.patch_seq ?? 0,
        semver: mig.semver,
        direction: mig.direction,
        status: "skipped",
        error: null,
        expires_at: mig.created_at,
        claimed_at: null,
        completed_at: null,
        attempts: 0,
        created_at: mig.created_at,
      });
    }
  }

  const muses = state.muses.map((m) => ({
    recipient: m.recipient.toLowerCase(),
    name: m.name,
    setup_done: isMuseSetupDone(m),
    relay_version: m.relay_version,
    patch_seq: m.patch_seq,
    has_patch_token: Boolean(m.patch_token_hash || m.token_hash),
    version_checked_at: m.version_checked_at,
    last_claim_at: m.last_claim_at,
  }));

  return {
    migrations: [...state.migrations].sort((a, b) => b.seq - a.seq),
    muses,
    runs,
    signingReady: Boolean(signingKey),
    publicKeyBase64: signingKey?.publicKeyBase64 ?? null,
  };
}

export function mountPatches(app: Express): void {
  const jsonParser = express.json({ limit: "256kb" });

  app.get(
    "/api/patches/migrations",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      reconcileOwnerSatisfiedPendingPatchesTx(ownerId, new Date().toISOString());
      const state = loadOwnerFleetPatchState(ownerId);
      res.json(buildMigrationOverviewResponse(state, loadSigningKey()));
    },
  );

  app.post(
    "/api/patches/migrations",
    requireAdminAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const signingKey = loadSigningKey();
      if (!signingKey) {
        res.status(503).json({ error: "signing_key_missing" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const directionRaw = body.direction;
      const semverRaw =
        typeof body.semver === "string" ? body.semver.trim() : "";
      const promptRaw =
        typeof body.prompt === "string" ? body.prompt.trim() : "";
      const notesRaw = typeof body.notes === "string" ? body.notes.trim() : "";
      const targetSeqRaw = body.target_migration_seq;
      const targetSemverRaw =
        typeof body.target_semver === "string" ? body.target_semver.trim() : "";

      if (
        directionRaw !== "upgrade" &&
        directionRaw !== "downgrade" &&
        directionRaw !== "rollback"
      ) {
        res.status(400).json({ error: "invalid_direction" });
        return;
      }
      if (!SEMVER_RE.test(semverRaw)) {
        res.status(400).json({ error: "invalid_semver" });
        return;
      }
      if (promptRaw.length < 1 || promptRaw.length > 20_000) {
        res.status(400).json({ error: "invalid_prompt" });
        return;
      }
      if (notesRaw.length > 500) {
        res.status(400).json({ error: "notes_too_long" });
        return;
      }

      let targetSeq: number | null = null;
      if (
        targetSeqRaw !== undefined &&
        targetSeqRaw !== null &&
        targetSeqRaw !== ""
      ) {
        const parsed = Number(targetSeqRaw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          res.status(400).json({ error: "invalid_target_migration_seq" });
          return;
        }
        targetSeq = parsed;
      }

      let targetSemver: string | null = null;
      if (targetSemverRaw) {
        if (!SEMVER_RE.test(targetSemverRaw)) {
          res.status(400).json({ error: "invalid_target_semver" });
          return;
        }
        targetSemver = targetSemverRaw;
      } else if (directionRaw === "rollback") {
        targetSemver = semverRaw;
      }

      const DEFAULT_CLAIM_TTL_MINUTES = 30;
      let claimTtlMinutes = DEFAULT_CLAIM_TTL_MINUTES;
      if (
        body.claim_ttl_minutes !== undefined &&
        body.claim_ttl_minutes !== null &&
        body.claim_ttl_minutes !== ""
      ) {
        const parsedTtl = Number(body.claim_ttl_minutes);
        if (
          !Number.isInteger(parsedTtl) ||
          parsedTtl < 1 ||
          parsedTtl > 1440
        ) {
          res.status(400).json({ error: "invalid_claim_ttl_minutes" });
          return;
        }
        claimTtlMinutes = parsedTtl;
      }

      const migration = db.transaction(() => {
        const latest = db
          .prepare(
            "SELECT seq FROM relay_migrations WHERE owner_id = ? ORDER BY seq DESC LIMIT 1",
          )
          .get(ownerId) as { seq: number } | undefined;
        const nextSeq = (latest?.seq ?? 0) + 1;
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const notes = notesRaw || null;

        db.prepare(
          `INSERT INTO relay_migrations
             (id, owner_id, seq, semver, direction, target_migration_seq, target_semver, prompt, notes, claim_ttl_minutes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          ownerId,
          nextSeq,
          semverRaw,
          directionRaw,
          targetSeq,
          targetSemver,
          promptRaw,
          notes,
          claimTtlMinutes,
          createdAt,
        );

        return {
          id,
          owner_id: ownerId,
          seq: nextSeq,
          semver: semverRaw,
          direction: directionRaw as PatchDirection,
          target_migration_seq: targetSeq,
          target_semver: targetSemver,
          prompt: promptRaw,
          notes,
          claim_ttl_minutes: claimTtlMinutes,
          created_at: createdAt,
        } satisfies MigrationRow;
      })();

      relayEvents.emitPatchSyncRequested(ownerId);
      const sync = await syncMigrationsForOwner(ownerId);

      res.status(201).json({ migration, sync });
    },
  );

  app.post(
    "/api/patches/sync",
    requireAdminAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      relayEvents.emitPatchSyncRequested(ownerId);
      const sync = await syncMigrationsForOwner(ownerId);
      res.json({ sync });
    },
  );

  app.post(
    "/api/patches/retry",
    requireAdminAuth,
    jsonParser,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      const signingKey = loadSigningKey();
      if (!signingKey) {
        res.status(503).json({ error: "signing_key_missing" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const migrationId =
        typeof body.migration_id === "string"
          ? body.migration_id.trim().toLowerCase()
          : "";
      const recipientFilter =
        typeof body.recipient === "string"
          ? body.recipient.trim().toLowerCase()
          : "";

      if (!UUID_RE.test(migrationId)) {
        res.status(400).json({ error: "invalid_migration_id" });
        return;
      }
      if (recipientFilter && !UUID_RE.test(recipientFilter)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const state = loadOwnerFleetPatchState(ownerId);
      const migration = state.migrations.find(
        (m) => m.id.toLowerCase() === migrationId,
      );
      if (!migration) {
        res.status(404).json({ error: "migration_not_found" });
        return;
      }

      const targets = state.muses.filter((m) =>
        recipientFilter ? m.recipient.toLowerCase() === recipientFilter : true,
      );

      let queued = 0;
      const errors: string[] = [];
      for (const muse of targets) {
        if (!muse.patch_token_hash && !muse.token_hash) continue;
        if (!isMuseSetupDone(muse)) continue;
        if (isMigrationSatisfiedByMuseVersion(muse, migration)) continue;
        const rec = muse.recipient.toLowerCase();
        const musePatches = state.patches.filter(
          (p) => p.recipient.toLowerCase() === rec,
        );
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        for (const p of musePatches) {
          if (p.migration_id !== migration.id || p.status !== "processing") {
            continue;
          }
          const claimExpMs = p.claim_expires_at
            ? Date.parse(p.claim_expires_at)
            : Number.NaN;
          const patchExpMs = Date.parse(p.expires_at);
          const leaseExpired =
            !Number.isNaN(claimExpMs) && claimExpMs <= nowMs;
          const windowExpired =
            !Number.isNaN(patchExpMs) && patchExpMs <= nowMs;
          if (!leaseExpired && !windowExpired) continue;

          const upd = db
            .prepare(
              `UPDATE relay_patches
               SET status = 'failed', completed_at = ?, claim_expires_at = NULL
               WHERE id = ? AND owner_id = ? AND status = 'processing'`,
            )
            .run(nowIso, p.id, ownerId);
          if (upd.changes > 0) {
            p.status = "failed";
            p.completed_at = nowIso;
            p.claim_expires_at = null;
          }
        }
        const maxSeq = currentMuseMaxVersionSeq(muse, musePatches);
        const activeOrDone = musePatches.some(
          (p) =>
            p.migration_id === migration.id &&
            (p.status === "applied" ||
              p.status === "processing" ||
              p.status === "pending"),
        );
        if (activeOrDone) continue;

        let latestFailed: PatchRow | null = null;
        for (const p of musePatches) {
          if (p.migration_id === migration.id && p.status === "failed") {
            if (!latestFailed || p.version_seq > latestFailed.version_seq) {
              latestFailed = p;
            }
          }
        }

        if (latestFailed) {
          const rq = requeueFailedPatchInPlace(
            ownerId,
            muse,
            musePatches,
            latestFailed,
            migration,
            signingKey.privateKey,
          );
          if (!rq.ok) {
            errors.push(`${muse.name}: ${rq.error ?? "requeue_failed"}`);
          } else {
            queued += 1;
          }
          continue;
        }

        const targetPatchSeq = resolveTargetPatchSeq(migration, musePatches);
        const row = buildMigrationPatchRecord(
          ownerId,
          rec,
          maxSeq + 1,
          migration,
          signingKey.privateKey,
          targetPatchSeq,
        );
        try {
          insertPatchRecord(row);
          queued += 1;
        } catch (err) {
          errors.push(
            `${muse.name}: ${err instanceof Error ? err.message : "insert_failed"}`,
          );
        }
      }

      relayEvents.emitPatchSyncRequested(ownerId);
      res.json({ queued, errors });
    },
  );

  app.delete(
    "/api/patches/migrations/:id",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const rawId =
        typeof req.params.id === "string"
          ? req.params.id.trim().toLowerCase()
          : "";
      if (!UUID_RE.test(rawId)) {
        res.status(400).json({ error: "invalid_migration_id" });
        return;
      }

      const deleted = db.transaction(() => {
        const existing = db
          .prepare(
            "SELECT id FROM relay_migrations WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1",
          )
          .get(rawId, ownerId) as { id: string } | undefined;
        if (!existing) return false;

        // Remove queued/failed patches for this migration so Muses don't claim or block on it;
        // applied/processing rows remain with migration_id=null via FK ON DELETE SET NULL to preserve version_seq monotonicity.
        db.prepare(
          `DELETE FROM relay_patches
           WHERE migration_id = ? AND owner_id = ? AND status IN ('pending', 'failed')`,
        ).run(existing.id, ownerId);

        db.prepare(
          "DELETE FROM relay_migrations WHERE id = ? AND owner_id = ?",
        ).run(existing.id, ownerId);
        return true;
      })();

      if (!deleted) {
        res.status(404).json({ error: "migration_not_found" });
        return;
      }

      res.json({ deleted: rawId });
    },
  );

  app.delete(
    "/api/patches/migrations",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      db.transaction(() => {
        db.prepare(
          `DELETE FROM relay_patches
           WHERE owner_id = ? AND migration_id IS NOT NULL AND status IN ('pending', 'failed')`,
        ).run(ownerId);
        db.prepare("DELETE FROM relay_migrations WHERE owner_id = ?").run(
          ownerId,
        );
      })();

      res.json({ cleared: true });
    },
  );
}

let patchSyncTimer: NodeJS.Timeout | null = null;
let unsubscribePatchSync: (() => void) | null = null;

async function runBackgroundPatchSync(targetOwnerId?: string): Promise<void> {
  if (!loadSigningKey()) return;
  try {
    if (targetOwnerId) {
      await syncMigrationsForOwner(targetOwnerId);
      return;
    }
    if (env.relayOwnerId) {
      await syncMigrationsForOwner(env.relayOwnerId);
      return;
    }
    const owners = db
      .prepare("SELECT DISTINCT owner_id FROM relay_migrations")
      .all() as Array<{ owner_id: string }>;
    for (const row of owners) {
      if (row.owner_id) {
        await syncMigrationsForOwner(row.owner_id);
      }
    }
  } catch {
    // Background sync is best-effort; owner-triggered requests surface errors directly.
  }
}

export function startPatchSyncLoop(): void {
  if (patchSyncTimer) return;
  if (!loadSigningKey()) return;

  unsubscribePatchSync = relayEvents.onPatchSyncRequested((ownerId) => {
    void runBackgroundPatchSync(ownerId);
  });

  patchSyncTimer = setInterval(
    () => void runBackgroundPatchSync(),
    SYNC_INTERVAL_MS,
  );
  patchSyncTimer.unref();
}

export function stopPatchSyncLoop(): void {
  if (patchSyncTimer) {
    clearInterval(patchSyncTimer);
    patchSyncTimer = null;
  }
  if (unsubscribePatchSync) {
    unsubscribePatchSync();
    unsubscribePatchSync = null;
  }
}
