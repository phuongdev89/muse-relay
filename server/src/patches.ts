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
import { requireOwnerAuth } from "./auth.js";
import { env } from "./env.js";
import { serviceRest, serviceRestAllRows } from "./supabase.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PATCH_TTL_MS = 6 * 24 * 60 * 60 * 1000;
const SYNC_INTERVAL_MS = 60_000;
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export type PatchDirection = "upgrade" | "downgrade" | "rollback";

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
  created_at: string;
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
  claimed_at: string | null;
  completed_at: string | null;
  attempts: number;
  created_at: string;
}

interface PatchResultRow {
  patch_id: string;
  status: "applied" | "failed";
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const core = (v.split("-")[0] ?? "").split("+")[0] ?? "";
    return core.split(".").map((n) => Number(n));
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

/**
 * Returns true when a Muse's reported `relay_version` already satisfies the
 * migration target, so sending the patch would be redundant (or rejected).
 */
function isMigrationSatisfiedByMuseVersion(
  muse: Pick<MusePatchTargetRow, "relay_version">,
  migration: Pick<MigrationRow, "direction" | "semver" | "target_semver">,
): boolean {
  const rawVer = typeof muse.relay_version === "string" ? muse.relay_version.trim() : "";
  if (!rawVer || !SEMVER_RE.test(rawVer)) return false;

  if (migration.direction === "upgrade") {
    return compareSemver(migration.semver, rawVer) <= 0;
  }
  if (migration.direction === "downgrade") {
    return compareSemver(migration.semver, rawVer) >= 0;
  }
  if (migration.direction === "rollback") {
    const targetVer = migration.target_semver ?? migration.semver;
    return compareSemver(targetVer, rawVer) === 0;
  }
  return false;
}

interface SigningKeyInfo {
  privateKey: KeyObject;
  publicKeyBase64: string;
  source: "pem_file" | "env";
}

function deriveRawPublicB64(privateKey: KeyObject): string {
  const spki = createPublicKey(privateKey).export({ type: "spki", format: "der" });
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
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(trimmed, "hex")]);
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
          const expectedBytes = Buffer.from(env.patchPublicKey.trim(), "base64");
          const derivedBytes = Buffer.from(derivedPub, "base64");
          if (expectedBytes.length !== 32 || !expectedBytes.equals(derivedBytes)) {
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
          const expectedBytes = Buffer.from(env.patchPublicKey.trim(), "base64");
          const derivedBytes = Buffer.from(derivedPub, "base64");
          if (expectedBytes.length !== 32 || !expectedBytes.equals(derivedBytes)) {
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
 * by Muses to verify signed patch manifests, or null when unconfigured.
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

/** Canonical serialization matching supabase/functions/_shared/patch.ts. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function signManifest(manifest: Record<string, unknown>, privateKey: KeyObject): string {
  assertIntegersOnly(manifest);
  const canonical = stableStringify(manifest);
  const signature = cryptoSign(null, Buffer.from(canonical, "utf8"), privateKey);
  return signature.toString("base64");
}

function buildMigrationPatchRecord(
  ownerId: string,
  recipient: string,
  versionSeq: number,
  migration: MigrationRow,
  privateKey: KeyObject,
  existingPatchId?: string,
): Record<string, unknown> {
  const patchId = existingPatchId ?? randomUUID();
  const nowMs = Date.now();
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + PATCH_TTL_MS).toISOString();

  const manifest: Record<string, unknown> = {
    patch_id: patchId,
    recipient_id: recipient.toLowerCase(),
    version_seq: versionSeq,
    semver: migration.semver,
    direction: migration.direction,
    target_patch_seq: migration.target_migration_seq ?? null,
    target_semver: migration.target_semver ?? null,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce: randomBytes(16).toString("hex"),
    operations: [
      {
        type: "apply_prompt",
        prompt: migration.prompt,
      },
    ],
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
    target_patch_seq: migration.target_migration_seq,
    target_semver: migration.target_semver,
    manifest,
    signature,
    artifact_path: null,
    artifact_sha256: null,
    status: "pending",
    nonce: manifest.nonce,
    expires_at: expiresAt,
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

async function loadOwnerFleetPatchState(ownerId: string): Promise<{
  migrations: MigrationRow[];
  muses: MusePatchTargetRow[];
  patches: PatchRow[];
  resultsByPatchId: Map<string, PatchResultRow>;
  error?: string;
}> {
  const encodedOwner = encodeURIComponent(ownerId);
  const [migrations, muses, patches, results] = await Promise.all([
    serviceRestAllRows<MigrationRow>(
      `relay_migrations?select=id,owner_id,seq,semver,direction,target_migration_seq,target_semver,prompt,notes,created_at&owner_id=eq.${encodedOwner}&order=seq.asc`,
    ),
    serviceRestAllRows<MusePatchTargetRow>(
      `relay_muses?select=recipient,name,setup_done,relay_version,patch_seq,token_hash,patch_token_hash,version_checked_at,last_claim_at&owner_id=eq.${encodedOwner}&order=created_at.asc`,
    ),
    serviceRestAllRows<PatchRow>(
      `relay_patches?select=id,owner_id,recipient,version_seq,migration_id,migration_seq,semver,direction,status,expires_at,claimed_at,completed_at,attempts,created_at&owner_id=eq.${encodedOwner}&order=version_seq.asc`,
    ),
    serviceRestAllRows<PatchResultRow>(
      `relay_patch_results?select=patch_id,status,result,error,created_at&owner_id=eq.${encodedOwner}&order=created_at.desc`,
    ),
  ]);

  if (!migrations || !muses || !patches || !results) {
    return {
      migrations: [],
      muses: [],
      patches: [],
      resultsByPatchId: new Map(),
      error: "supabase_query_failed",
    };
  }

  const resultsByPatchId = new Map<string, PatchResultRow>();
  for (const r of results) {
    if (!resultsByPatchId.has(r.patch_id)) {
      resultsByPatchId.set(r.patch_id, r);
    }
  }

  return { migrations, muses, patches, resultsByPatchId };
}

async function markPendingPatchSkippedAtVersion(
  patchId: string,
  ownerId: string,
  relayVersion: string,
  nowIso: string,
): Promise<void> {
  const upd = await serviceRest<{ id: string }[]>(
    "PATCH",
    `relay_patches?id=eq.${encodeURIComponent(patchId)}&status=eq.pending`,
    { status: "applied", completed_at: nowIso },
    "return=representation",
  );
  if (!upd.ok || !Array.isArray(upd.data) || upd.data.length === 0) return;
  await serviceRest("POST", "relay_patch_results", {
    patch_id: patchId,
    owner_id: ownerId,
    status: "applied",
    result: { skipped: true, reason: "already_at_version", semver: relayVersion },
    error: null,
  });
}

/**
 * Resets an existing failed `relay_patches` row back to `pending` in place
 * while keeping its `version_seq` (only adjusting upward if its `version_seq`
 * was already <= `muse.patch_seq`). Clears the old `relay_patch_results` row
 * so `submit_patch_result` will not hit a 409 unique conflict.
 */
async function requeueFailedPatchInPlace(
  ownerId: string,
  muse: MusePatchTargetRow,
  musePatches: PatchRow[],
  failedPatch: PatchRow,
  migration: MigrationRow,
  privateKey: KeyObject,
): Promise<{ ok: boolean; error?: string }> {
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

  const delRes = await serviceRest(
    "DELETE",
    `relay_patch_results?patch_id=eq.${encodeURIComponent(failedPatch.id)}&owner_id=eq.${encodeURIComponent(ownerId)}`,
    undefined,
    "return=minimal",
  );
  if (!delRes.ok) {
    return { ok: false, error: delRes.error ?? "result_cleanup_failed" };
  }

  const rebuilt = buildMigrationPatchRecord(
    ownerId,
    muse.recipient.toLowerCase(),
    targetSeq,
    migration,
    privateKey,
    failedPatch.id,
  );

  const upd = await serviceRest(
    "PATCH",
    `relay_patches?id=eq.${encodeURIComponent(failedPatch.id)}&owner_id=eq.${encodeURIComponent(ownerId)}&status=eq.failed`,
    {
      status: "pending",
      version_seq: targetSeq,
      manifest: rebuilt.manifest,
      signature: rebuilt.signature,
      nonce: rebuilt.nonce,
      expires_at: rebuilt.expires_at,
      claim_id: null,
      claim_expires_at: null,
      claimed_at: null,
      completed_at: null,
      attempts: 0,
    },
    "return=minimal",
  );
  if (!upd.ok) {
    return { ok: false, error: upd.error ?? "patch_requeue_failed" };
  }
  return { ok: true };
}

async function runSyncMigrationsForOwner(ownerId: string): Promise<SyncSummary> {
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

  const state = await loadOwnerFleetPatchState(ownerId);
  if (state.error) {
    summary.errors.push(state.error);
    return summary;
  }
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
    const pendingPatchesByMigration = new Map<string, PatchRow>();
    const failedMigrations = new Map<string, { patch: PatchRow; error: string | null }>();

    for (const p of musePatches) {
      if (!p.migration_id) continue;
      if (p.status === "applied" || p.status === "processing") {
        activeOrAppliedMigrations.add(p.migration_id);
      } else if (p.status === "pending") {
        const expMs = Date.parse(p.expires_at);
        if (!Number.isFinite(expMs) || expMs > nowMs) {
          activeOrAppliedMigrations.add(p.migration_id);
          pendingPatchesByMigration.set(p.migration_id, p);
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
        const stalePending = pendingPatchesByMigration.get(mig.id);
        if (stalePending && muse.relay_version) {
          await markPendingPatchSkippedAtVersion(
            stalePending.id,
            ownerId,
            muse.relay_version,
            nowIso,
          );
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
        const requeueRes = await requeueFailedPatchInPlace(
          ownerId,
          muse,
          musePatches,
          failedEntry.patch,
          mig,
          signingKey.privateKey,
        );
        if (!requeueRes.ok) {
          summary.errors.push(`${muse.name} #${mig.seq}: ${requeueRes.error ?? "requeue_failed"}`);
          break;
        }
        summary.queued += 1;
        continue;
      }

      maxVersionSeq += 1;
      const row = buildMigrationPatchRecord(
        ownerId,
        rec,
        maxVersionSeq,
        mig,
        signingKey.privateKey,
      );
      const insertRes = await serviceRest("POST", "relay_patches", row, "return=minimal");
      if (!insertRes.ok) {
        summary.errors.push(`${muse.name} #${mig.seq}: ${insertRes.error ?? "insert_failed"}`);
        break;
      }
      summary.queued += 1;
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
  state: Awaited<ReturnType<typeof loadOwnerFleetPatchState>>,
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
      p.status === "applied" && Boolean(res?.result && res.result["skipped"] === true);
    const nowSatisfiedAfterFailure =
      p.status === "failed" &&
      Boolean(mig && muse && isMigrationSatisfiedByMuseVersion(muse, mig));
    return {
      patch_id: p.id,
      recipient: rec,
      migration_id: p.migration_id as string,
      migration_seq: p.migration_seq as number,
      version_seq: p.version_seq,
      semver: p.semver,
      direction: p.direction,
      status: wasSkippedResult || nowSatisfiedAfterFailure ? ("skipped" as const) : p.status,
      error: nowSatisfiedAfterFailure ? null : res?.error ?? null,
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

  app.get("/api/patches/migrations", requireOwnerAuth, async (req: Request, res: Response) => {
    const ownerId = req.auth?.userId;
    if (!ownerId) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (!env.supabaseSecretKey) {
      res.status(503).json({ error: "service_role_missing" });
      return;
    }

    const state = await loadOwnerFleetPatchState(ownerId);
    if (state.error) {
      res.status(502).json({ error: state.error });
      return;
    }
    res.json(buildMigrationOverviewResponse(state, loadSigningKey()));
  });

  app.post(
    "/api/patches/migrations",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }

      const signingKey = loadSigningKey();
      if (!signingKey) {
        res.status(503).json({ error: "signing_key_missing" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const directionRaw = body.direction;
      const semverRaw = typeof body.semver === "string" ? body.semver.trim() : "";
      const promptRaw = typeof body.prompt === "string" ? body.prompt.trim() : "";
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
      if (targetSeqRaw !== undefined && targetSeqRaw !== null && targetSeqRaw !== "") {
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

      const existing = await serviceRestAllRows<{ seq: number }>(
        `relay_migrations?select=seq&owner_id=eq.${encodeURIComponent(ownerId)}&order=seq.desc`,
      );
      if (!existing) {
        res.status(502).json({ error: "supabase_query_failed" });
        return;
      }
      const nextSeq = (existing[0]?.seq ?? 0) + 1;

      const insertRes = await serviceRest<MigrationRow[]>(
        "POST",
        "relay_migrations",
        {
          owner_id: ownerId,
          seq: nextSeq,
          semver: semverRaw,
          direction: directionRaw,
          target_migration_seq: targetSeq,
          target_semver: targetSemver,
          prompt: promptRaw,
          notes: notesRaw || null,
        },
        "return=representation",
      );

      if (!insertRes.ok || !Array.isArray(insertRes.data) || !insertRes.data[0]) {
        res.status(insertRes.status || 502).json({
          error: insertRes.error ?? "migration_insert_failed",
        });
        return;
      }

      const migration = insertRes.data[0];
      const sync = await syncMigrationsForOwner(ownerId);

      res.status(201).json({ migration, sync });
    },
  );

  app.post(
    "/api/patches/sync",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }
      const sync = await syncMigrationsForOwner(ownerId);
      res.json({ sync });
    },
  );

  app.post(
    "/api/patches/retry",
    requireOwnerAuth,
    jsonParser,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }
      const signingKey = loadSigningKey();
      if (!signingKey) {
        res.status(503).json({ error: "signing_key_missing" });
        return;
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const migrationId =
        typeof body.migration_id === "string" ? body.migration_id.trim().toLowerCase() : "";
      const recipientFilter =
        typeof body.recipient === "string" ? body.recipient.trim().toLowerCase() : "";

      if (!UUID_RE.test(migrationId)) {
        res.status(400).json({ error: "invalid_migration_id" });
        return;
      }
      if (recipientFilter && !UUID_RE.test(recipientFilter)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const state = await loadOwnerFleetPatchState(ownerId);
      if (state.error) {
        res.status(502).json({ error: state.error });
        return;
      }

      const migration = state.migrations.find((m) => m.id.toLowerCase() === migrationId);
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
        const musePatches = state.patches.filter((p) => p.recipient.toLowerCase() === rec);
        const maxSeq = currentMuseMaxVersionSeq(muse, musePatches);
        const activeOrDone = musePatches.some(
          (p) =>
            p.migration_id === migration.id &&
            (p.status === "applied" || p.status === "processing" || p.status === "pending"),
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
          const rq = await requeueFailedPatchInPlace(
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

        const row = buildMigrationPatchRecord(
          ownerId,
          rec,
          maxSeq + 1,
          migration,
          signingKey.privateKey,
        );
        const ins = await serviceRest("POST", "relay_patches", row, "return=minimal");
        if (!ins.ok) {
          errors.push(`${muse.name}: ${ins.error ?? "insert_failed"}`);
        } else {
          queued += 1;
        }
      }

      res.json({ queued, errors });
    },
  );

  app.delete(
    "/api/patches/migrations/:id",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }

      const rawId = typeof req.params.id === "string" ? req.params.id.trim().toLowerCase() : "";
      if (!UUID_RE.test(rawId)) {
        res.status(400).json({ error: "invalid_migration_id" });
        return;
      }

      const encOwner = encodeURIComponent(ownerId);
      const encId = encodeURIComponent(rawId);

      // Verify ownership first so we never cancel patches for an unknown id.
      const existing = await serviceRestAllRows<{ id: string }>(
        `relay_migrations?select=id&id=eq.${encId}&owner_id=eq.${encOwner}&limit=1`,
      );
      if (!existing) {
        res.status(502).json({ error: "supabase_query_failed" });
        return;
      }
      if (existing.length === 0) {
        res.status(404).json({ error: "migration_not_found" });
        return;
      }

      // Remove queued/failed patches for this migration so Muses don't claim or block on it;
      // applied/processing rows remain with migration_id=null to preserve version_seq monotonicity.
      const cleanPatches = await serviceRest(
        "DELETE",
        `relay_patches?migration_id=eq.${encId}&owner_id=eq.${encOwner}&status=in.(pending,failed)`,
        undefined,
        "return=minimal",
      );
      if (!cleanPatches.ok) {
        res.status(cleanPatches.status || 502).json({
          error: cleanPatches.error ?? "patch_cleanup_failed",
        });
        return;
      }

      const delMig = await serviceRest(
        "DELETE",
        `relay_migrations?id=eq.${encId}&owner_id=eq.${encOwner}`,
        undefined,
        "return=minimal",
      );
      if (!delMig.ok) {
        res.status(delMig.status || 502).json({
          error: delMig.error ?? "migration_delete_failed",
        });
        return;
      }

      res.json({ deleted: rawId });
    },
  );

  app.delete(
    "/api/patches/migrations",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }

      const encOwner = encodeURIComponent(ownerId);
      const cleanPatches = await serviceRest(
        "DELETE",
        `relay_patches?owner_id=eq.${encOwner}&migration_id=not.is.null&status=in.(pending,failed)`,
        undefined,
        "return=minimal",
      );
      if (!cleanPatches.ok) {
        res.status(cleanPatches.status || 502).json({
          error: cleanPatches.error ?? "patch_cleanup_failed",
        });
        return;
      }

      const delAll = await serviceRest(
        "DELETE",
        `relay_migrations?owner_id=eq.${encOwner}`,
        undefined,
        "return=minimal",
      );
      if (!delAll.ok) {
        res.status(delAll.status || 502).json({
          error: delAll.error ?? "migration_delete_failed",
        });
        return;
      }

      res.json({ cleared: true });
    },
  );
}

let patchSyncTimer: NodeJS.Timeout | null = null;

export function startPatchSyncLoop(): void {
  if (patchSyncTimer || !env.supabaseSecretKey) return;
  if (!loadSigningKey()) return;

  const tick = async () => {
    try {
      if (env.relayOwnerId) {
        await syncMigrationsForOwner(env.relayOwnerId);
        return;
      }
      const owners = await serviceRestAllRows<{ owner_id: string }>(
        "relay_migrations?select=owner_id",
      );
      if (!owners) return;
      const seen = new Set<string>();
      for (const row of owners) {
        if (row.owner_id && !seen.has(row.owner_id)) {
          seen.add(row.owner_id);
          await syncMigrationsForOwner(row.owner_id);
        }
      }
    } catch {
      // Background sync is best-effort; owner-triggered requests surface errors directly.
    }
  };

  patchSyncTimer = setInterval(() => void tick(), SYNC_INTERVAL_MS);
  patchSyncTimer.unref();
}
