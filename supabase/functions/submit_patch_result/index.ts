import { adminClient, allowedOwnerId, corsHeaders, jsonResponse } from "../_shared/relay.ts";
import { resolvePatchMuse, validatePatchResultBody } from "../_shared/patch.ts";

function isClientValidationError(message: string): boolean {
  return (
    message.includes("must be") ||
    message.includes("is required") ||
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
    const muse = await resolvePatchMuse(req);
    if (!muse) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "invalid_json" }, 400);
    }

    const parsed = validatePatchResultBody(body);
    const admin = adminClient();
    const allowedOwner = allowedOwnerId();
    const nowIso = new Date().toISOString();

    const { data: patch, error: patchError } = await admin
      .from("relay_patches")
      .select("id, owner_id, recipient, semver, version_seq, migration_seq, status, claim_id, claim_expires_at")
      .eq("id", parsed.patch_id)
      .maybeSingle();

    if (patchError) {
      return jsonResponse({ error: "db_error", detail: patchError.message }, 500);
    }
    if (!patch) {
      return jsonResponse({ error: "patch_not_found" }, 404);
    }
    if (
      String(patch.recipient).toLowerCase() !== muse.recipient ||
      (allowedOwner && String(patch.owner_id).toLowerCase() !== allowedOwner.toLowerCase())
    ) {
      return jsonResponse({ error: "recipient_mismatch" }, 403);
    }
    if (patch.status !== "processing" || patch.claim_id !== parsed.claim_id) {
      return jsonResponse(
        { error: "patch_not_processing_for_claim", status: patch.status },
        409,
      );
    }
    if (patch.claim_expires_at && Date.parse(String(patch.claim_expires_at)) < Date.now()) {
      return jsonResponse({ error: "claim_expired" }, 409);
    }

    const { error: insertError } = await admin.from("relay_patch_results").insert({
      patch_id: patch.id,
      owner_id: patch.owner_id,
      status: parsed.status,
      result: parsed.result,
      error: parsed.error,
    });

    if (insertError) {
      if (insertError.code === "23505") {
        return jsonResponse({ error: "result_already_exists" }, 409);
      }
      return jsonResponse({ error: "db_error", detail: insertError.message }, 500);
    }

    const { error: updateError } = await admin
      .from("relay_patches")
      .update({
        status: parsed.status,
        completed_at: nowIso,
        claim_expires_at: null,
      })
      .eq("id", patch.id)
      .eq("claim_id", parsed.claim_id);

    if (updateError) {
      return jsonResponse({ error: "db_error", detail: updateError.message }, 500);
    }

    if (parsed.status === "applied") {
      try {
        const nextVersion =
          typeof parsed.result["semver"] === "string" && parsed.result["semver"].length <= 64
            ? parsed.result["semver"]
            : String(patch.semver);
        const nextSeq =
          typeof parsed.result["patch_seq"] === "number" &&
          Number.isInteger(parsed.result["patch_seq"]) &&
          parsed.result["patch_seq"] >= 0
            ? parsed.result["patch_seq"]
            : typeof patch.migration_seq === "number" && Number.isInteger(patch.migration_seq)
              ? patch.migration_seq
              : Number(patch.version_seq);
        const musePatch: Record<string, unknown> = {
          relay_version: nextVersion,
          patch_seq: nextSeq,
          version_checked_at: nowIso,
        };
        if (
          typeof parsed.result["relay_code_sha256"] === "string" &&
          /^[0-9a-f]{64}$/i.test(parsed.result["relay_code_sha256"])
        ) {
          musePatch["relay_code_sha256"] = parsed.result["relay_code_sha256"].toLowerCase();
        }
        await admin
          .from("relay_muses")
          .update(musePatch)
          .eq("recipient", muse.recipient);
      } catch {
        // Best-effort version sync after patch completion.
      }
    }

    return jsonResponse(
      {
        status: "recorded",
        patch_id: parsed.patch_id,
        result_status: parsed.status,
      },
      201,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown_error";
    const status = isClientValidationError(message) ? 400 : 500;
    return jsonResponse({ error: message }, status);
  }
});
