import {
  adminClient,
  allowedOwnerId,
  corsHeaders,
  jsonResponse,
  userClient,
} from "../_shared/relay.ts";
import {
  compareSemver,
  validatePatchManifest,
  verifyPatchSignature,
} from "../_shared/patch.ts";

function isClientValidationError(message: string): boolean {
  return (
    message.includes("must be") ||
    message.includes("must stay") ||
    message.includes("must specify") ||
    message.includes("must match") ||
    message.includes("must use") ||
    message.includes("is required") ||
    message.includes("is not allowlisted") ||
    message.includes("Unknown ")
  );
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  try {
    const authHeader = req.headers.get("authorization");
    if (!authHeader?.toLowerCase().startsWith("bearer ")) {
      return jsonResponse({ error: "missing_authorization" }, 401);
    }

    const userSupa = userClient(authHeader);
    const {
      data: { user },
      error: authError,
    } = await userSupa.auth.getUser();
    if (authError || !user) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    const allowedOwner = allowedOwnerId();
    if (allowedOwner && user.id !== allowedOwner) {
      return jsonResponse({ error: "forbidden_owner" }, 403);
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return jsonResponse({ error: "body must be an object" }, 400);
    }
    const payload = body as Record<string, unknown>;

    const signature = payload["signature"];
    if (typeof signature !== "string" || signature.length < 64 || signature.length > 256) {
      return jsonResponse({ error: "signature must be a base64 Ed25519 signature" }, 400);
    }

    const { manifest, rawManifest } = validatePatchManifest(payload["manifest"]);
    const sigOk = await verifyPatchSignature(rawManifest, signature);
    if (!sigOk) {
      return jsonResponse({ error: "invalid_signature" }, 403);
    }

    const admin = adminClient();
    const { data: muse, error: museError } = await admin
      .from("relay_muses")
      .select("recipient, owner_id, relay_version, patch_seq")
      .eq("recipient", manifest.recipient_id)
      .maybeSingle();

    if (museError) {
      return jsonResponse({ error: "db_error", detail: museError.message }, 500);
    }
    if (!muse || String(muse.owner_id).toLowerCase() !== user.id.toLowerCase()) {
      return jsonResponse({ error: "recipient_mismatch" }, 403);
    }

    const { data: latestSeqRows, error: seqError } = await admin
      .from("relay_patches")
      .select("version_seq")
      .eq("recipient", manifest.recipient_id)
      .order("version_seq", { ascending: false })
      .limit(1);

    if (seqError) {
      return jsonResponse({ error: "db_error", detail: seqError.message }, 500);
    }

    const maxPatchSeq =
      latestSeqRows && latestSeqRows.length > 0 && typeof latestSeqRows[0].version_seq === "number"
        ? latestSeqRows[0].version_seq
        : 0;
    if (manifest.version_seq <= maxPatchSeq) {
      return jsonResponse(
        { error: "version_seq_stale", latest_version_seq: maxPatchSeq },
        409,
      );
    }

    if (typeof muse.relay_version === "string" && muse.relay_version.length > 0) {
      try {
        const cmp = compareSemver(manifest.semver, muse.relay_version);
        if (manifest.direction === "upgrade" && cmp <= 0) {
          return jsonResponse(
            {
              error: `upgrade semver (${manifest.semver}) must be higher than current relay_version (${muse.relay_version})`,
            },
            400,
          );
        }
        if (manifest.direction === "downgrade" && cmp >= 0) {
          return jsonResponse(
            {
              error: `downgrade semver (${manifest.semver}) must be lower than current relay_version (${muse.relay_version})`,
            },
            400,
          );
        }
      } catch {
        // Ignore unparseable legacy relay_version values.
      }
    }

    const artifactPath = payload["artifact_path"] ?? null;
    if (artifactPath !== null) {
      if (
        typeof artifactPath !== "string" ||
        !artifactPath.startsWith(`${user.id}/`) ||
        artifactPath.includes("..") ||
        artifactPath.length > 512
      ) {
        return jsonResponse({ error: "artifact_path must stay within owner prefix" }, 400);
      }
      if (!manifest.artifact_sha256) {
        return jsonResponse(
          { error: "manifest.artifact_sha256 is required when artifact_path is provided" },
          400,
        );
      }
    }

    const { error: insertError } = await admin.from("relay_patches").insert({
      id: manifest.patch_id,
      owner_id: user.id,
      recipient: manifest.recipient_id,
      version_seq: manifest.version_seq,
      semver: manifest.semver,
      direction: manifest.direction,
      target_patch_seq: manifest.target_patch_seq ?? null,
      target_semver: manifest.target_semver ?? null,
      manifest: rawManifest,
      signature,
      artifact_path: artifactPath,
      artifact_sha256: manifest.artifact_sha256 ?? null,
      status: "pending",
      nonce: manifest.nonce,
      expires_at: manifest.expires_at,
    });

    if (insertError) {
      if (insertError.code === "23505") {
        return jsonResponse({ error: "patch_already_exists", detail: insertError.message }, 409);
      }
      return jsonResponse({ error: "db_error", detail: insertError.message }, 500);
    }

    return jsonResponse(
      {
        id: manifest.patch_id,
        recipient_id: manifest.recipient_id,
        status: "pending",
        version_seq: manifest.version_seq,
        semver: manifest.semver,
        direction: manifest.direction,
      },
      201,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    const status = isClientValidationError(message) ? 400 : 500;
    return jsonResponse({ error: message }, status);
  }
});
