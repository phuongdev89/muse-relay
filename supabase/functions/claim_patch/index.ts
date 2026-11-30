import { adminClient, allowedOwnerId, corsHeaders, jsonResponse } from "../_shared/relay.ts";
import {
  PATCH_BUCKET,
  isVersionAlreadySatisfied,
  resolvePatchMuse,
  validatePatchManifest,
  verifyPatchSignature,
} from "../_shared/patch.ts";

const CLAIM_LEASE_MS = 30 * 60 * 1000;
const MAX_CLAIM_ATTEMPTS = 3;

async function recordPatchFailure(
  admin: ReturnType<typeof adminClient>,
  row: { id: string; owner_id: string },
  errorCode: string,
): Promise<void> {
  const { error: insertErr } = await admin.from("relay_patch_results").insert({
    patch_id: row.id,
    owner_id: row.owner_id,
    status: "failed",
    result: {},
    error: errorCode,
  });
  if (insertErr && insertErr.code !== "23505") {
    console.error("Failed to record patch failure result:", insertErr.message);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  try {
    const muse = await resolvePatchMuse(req);
    if (!muse) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    const admin = adminClient();
    const allowedOwner = allowedOwnerId();
    const nowIso = new Date().toISOString();

    // 1. Sweep expired pending patches for this Muse.
    let expiredPendingQuery = admin
      .from("relay_patches")
      .select("id, owner_id, recipient")
      .eq("recipient", muse.recipient)
      .eq("status", "pending")
      .lte("expires_at", nowIso);
    if (allowedOwner) {
      expiredPendingQuery = expiredPendingQuery.eq("owner_id", allowedOwner);
    }
    const { data: expiredPending } = await expiredPendingQuery;
    for (const row of expiredPending ?? []) {
      const { data: updated } = await admin
        .from("relay_patches")
        .update({ status: "failed", completed_at: nowIso })
        .eq("id", row.id)
        .eq("status", "pending")
        .select("id")
        .maybeSingle();
      if (updated) {
        await recordPatchFailure(admin, row, "patch_expired");
      }
    }

    // 2. Sweep stale processing leases for this Muse (re-claim up to MAX_CLAIM_ATTEMPTS).
    let staleProcessingQuery = admin
      .from("relay_patches")
      .select("id, owner_id, recipient, claim_id, attempts, expires_at")
      .eq("recipient", muse.recipient)
      .eq("status", "processing")
      .lt("claim_expires_at", nowIso);
    if (allowedOwner) {
      staleProcessingQuery = staleProcessingQuery.eq("owner_id", allowedOwner);
    }
    const { data: staleProcessing } = await staleProcessingQuery;
    for (const row of staleProcessing ?? []) {
      const expiredWindow = Date.parse(String(row.expires_at)) <= Date.now();
      const attempts = typeof row.attempts === "number" ? row.attempts : 0;
      if (expiredWindow || attempts >= MAX_CLAIM_ATTEMPTS) {
        const { data: markedFailed } = await admin
          .from("relay_patches")
          .update({ status: "failed", completed_at: nowIso, claim_expires_at: null })
          .eq("id", row.id)
          .eq("status", "processing")
          .select("id")
          .maybeSingle();
        if (markedFailed) {
          await recordPatchFailure(
            admin,
            row,
            expiredWindow ? "patch_expired" : "max_claim_attempts_exceeded",
          );
        }
      } else {
        await admin
          .from("relay_patches")
          .update({ status: "pending", claim_id: null, claim_expires_at: null })
          .eq("id", row.id)
          .eq("status", "processing");
      }
    }

    // 3. Enforce single-file sequential migration execution: never claim another
    // patch while one is still processing for this Muse.
    let activeProcessingQuery = admin
      .from("relay_patches")
      .select("id")
      .eq("recipient", muse.recipient)
      .eq("status", "processing")
      .limit(1);
    if (allowedOwner) {
      activeProcessingQuery = activeProcessingQuery.eq("owner_id", allowedOwner);
    }
    const { data: activeProcessing, error: activeProcError } = await activeProcessingQuery;
    if (activeProcError) {
      return jsonResponse({ error: "db_error", detail: activeProcError.message }, 500);
    }
    if (activeProcessing && activeProcessing.length > 0) {
      return jsonResponse({ patch: null });
    }

    // 4. Query oldest valid pending patches in strict migration order.
    let candidateQuery = admin
      .from("relay_patches")
      .select(
        "id, owner_id, recipient, version_seq, migration_id, migration_seq, semver, direction, target_patch_seq, target_semver, manifest, signature, artifact_path, artifact_sha256, attempts",
      )
      .eq("recipient", muse.recipient)
      .eq("status", "pending")
      .gt("expires_at", nowIso)
      .order("migration_seq", { ascending: true, nullsFirst: false })
      .order("version_seq", { ascending: true })
      .limit(5);
    if (allowedOwner) {
      candidateQuery = candidateQuery.eq("owner_id", allowedOwner);
    }
    const { data: candidates, error: fetchError } = await candidateQuery;

    if (fetchError) {
      return jsonResponse({ error: "db_error", detail: fetchError.message }, 500);
    }

    // Check if an un-recovered failed migration sits earlier in the sequence.
    let failedMigrationSeq: number | null = null;
    if ((candidates ?? []).some((c) => typeof c.migration_seq === "number")) {
      let failedQuery = admin
        .from("relay_patches")
        .select("migration_id, migration_seq")
        .eq("recipient", muse.recipient)
        .eq("status", "failed")
        .not("migration_seq", "is", null)
        .order("migration_seq", { ascending: true })
        .limit(20);
      if (allowedOwner) {
        failedQuery = failedQuery.eq("owner_id", allowedOwner);
      }
      const { data: failedRows } = await failedQuery;
      if (failedRows && failedRows.length > 0) {
        let appliedQuery = admin
          .from("relay_patches")
          .select("migration_id")
          .eq("recipient", muse.recipient)
          .eq("status", "applied")
          .not("migration_id", "is", null);
        if (allowedOwner) {
          appliedQuery = appliedQuery.eq("owner_id", allowedOwner);
        }
        const { data: appliedRows } = await appliedQuery;
        const appliedIds = new Set(
          (appliedRows ?? [])
            .map((r) => (typeof r.migration_id === "string" ? r.migration_id : ""))
            .filter(Boolean),
        );
        for (const f of failedRows) {
          const mid = typeof f.migration_id === "string" ? f.migration_id : "";
          const mseq = typeof f.migration_seq === "number" ? f.migration_seq : null;
          if (mseq !== null && (!mid || !appliedIds.has(mid))) {
            failedMigrationSeq = mseq;
            break;
          }
        }
      }
    }

    for (const candidate of candidates ?? []) {
      if (
        failedMigrationSeq !== null &&
        typeof candidate.migration_seq === "number" &&
        candidate.migration_seq > failedMigrationSeq
      ) {
        return jsonResponse({
          patch: null,
          blocked_by_migration_seq: failedMigrationSeq,
        });
      }

      let validManifestRecipient: string | null = null;
      let sigOk = false;
      try {
        const { manifest, rawManifest } = validatePatchManifest(candidate.manifest);
        validManifestRecipient = manifest.recipient_id;
        sigOk =
          validManifestRecipient === muse.recipient &&
          typeof candidate.signature === "string" &&
          (await verifyPatchSignature(rawManifest, candidate.signature));
      } catch {
        sigOk = false;
      }

      if (!sigOk) {
        const { data: markedInvalid } = await admin
          .from("relay_patches")
          .update({ status: "failed", completed_at: nowIso })
          .eq("id", candidate.id)
          .eq("status", "pending")
          .select("id")
          .maybeSingle();
        if (markedInvalid) {
          await recordPatchFailure(admin, candidate, "invalid_signature_or_manifest");
        }
        continue;
      }

      if (
        isVersionAlreadySatisfied(
          candidate.direction,
          candidate.semver,
          candidate.target_semver,
          muse.relayVersion,
        )
      ) {
        const { data: markedSkipped } = await admin
          .from("relay_patches")
          .update({ status: "applied", completed_at: nowIso })
          .eq("id", candidate.id)
          .eq("status", "pending")
          .select("id")
          .maybeSingle();
        if (markedSkipped) {
          const { error: skipResultErr } = await admin.from("relay_patch_results").insert({
            patch_id: candidate.id,
            owner_id: candidate.owner_id,
            status: "applied",
            result: {
              skipped: true,
              reason: "already_at_version",
              semver: muse.relayVersion,
            },
            error: null,
          });
          if (skipResultErr && skipResultErr.code !== "23505") {
            console.error("Failed to record skipped patch result:", skipResultErr.message);
          }
        }
        continue;
      }

      const claimId = crypto.randomUUID();
      const claimExpiresAt = new Date(Date.now() + CLAIM_LEASE_MS).toISOString();
      const nextAttempts = (typeof candidate.attempts === "number" ? candidate.attempts : 0) + 1;

      const { data: claimed, error: claimError } = await admin
        .from("relay_patches")
        .update({
          status: "processing",
          claim_id: claimId,
          claim_expires_at: claimExpiresAt,
          claimed_at: nowIso,
          attempts: nextAttempts,
        })
        .eq("id", candidate.id)
        .eq("status", "pending")
        .select(
          "id, claim_id, version_seq, migration_id, migration_seq, semver, direction, target_patch_seq, target_semver, manifest, signature, artifact_path, artifact_sha256, claim_expires_at, attempts",
        )
        .maybeSingle();

      if (claimError || !claimed) {
        continue;
      }

      let artifactSignedUrl: string | null = null;
      if (claimed.artifact_path) {
        const { data: signed } = await admin.storage
          .from(PATCH_BUCKET)
          .createSignedUrl(claimed.artifact_path, 3600);
        artifactSignedUrl = signed?.signedUrl ?? null;
      }

      return jsonResponse({
        patch: {
          id: claimed.id,
          claim_id: claimed.claim_id,
          version_seq: claimed.version_seq,
          migration_id: claimed.migration_id ?? null,
          migration_seq: claimed.migration_seq ?? null,
          semver: claimed.semver,
          direction: claimed.direction,
          target_patch_seq: claimed.target_patch_seq,
          target_semver: claimed.target_semver,
          manifest: claimed.manifest,
          signature: claimed.signature,
          artifact_path: claimed.artifact_path,
          artifact_sha256: claimed.artifact_sha256,
          artifact_signed_url: artifactSignedUrl,
          claim_expires_at: claimed.claim_expires_at,
          attempts: claimed.attempts,
        },
      });
    }

    return jsonResponse({ patch: null });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "unknown_error" },
      500,
    );
  }
});
