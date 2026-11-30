import { copyV2 } from "../_shared/dropbox.ts";
import {
  GROUP_TURN_LIMIT,
  adminClient,
  fanoutGroupMessage,
  jsonResponse,
  parseMentionTargets,
  resolveMuse,
  resolveRecipientRoot,
  truncateUtterance,
  validateResultBody,
  type GroupMemberLike,
} from "../_shared/relay.ts";

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }
  const muse = await resolveMuse(req);
  if (!muse) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  try {
    const body = await req.json().catch(() => null);
    const result = validateResultBody(body, muse.dropboxRoot);
    const supabase = adminClient();

    const { data: message, error: selectError } = await supabase
      .from("relay_messages")
      .select("id, owner_id, recipient, action, params, status, claim_id, claim_expires_at")
      .eq("id", result.message_id)
      .maybeSingle();
    if (selectError) throw selectError;
    if (!message) return jsonResponse({ error: "message_not_found" }, 404);
    if (message.recipient !== muse.recipient) {
      return jsonResponse({ error: "recipient_mismatch" }, 403);
    }
    if (message.status !== "processing" || message.claim_id !== result.claim_id) {
      return jsonResponse({ error: "claim_mismatch" }, 409);
    }
    if (
      message.claim_expires_at &&
      new Date(message.claim_expires_at).getTime() < Date.now()
    ) {
      return jsonResponse({ error: "claim_expired" }, 409);
    }
    if (result.status === "done" && message.action === "chat") {
      const text = result.output["text"];
      if (typeof text !== "string" || text.trim().length < 1) {
        return jsonResponse({ error: "chat result text is required" }, 400);
      }
    }
    if (result.status === "done" && message.action === "command") {
      const text = typeof result.output["text"] === "string"
        ? result.output["text"].trim()
        : "";
      const notes = typeof result.output["notes"] === "string"
        ? result.output["notes"].trim()
        : "";
      if (!text && !notes) {
        return jsonResponse(
          { error: "command result output text or notes is required" },
          400,
        );
      }
    }
    if (
      result.status === "done" &&
      (message.action === "image" || message.action === "video")
    ) {
      const paths = result.output["dropbox_paths"];
      if (!Array.isArray(paths) || paths.length < 1) {
        return jsonResponse({ error: "media result dropbox_paths is required" }, 400);
      }
    }

    const { error: insertError } = await supabase.from("relay_results").insert({
      message_id: result.message_id,
      owner_id: message.owner_id,
      status: result.status,
      output: result.output,
      error: result.error,
    });
    if (insertError) {
      if (insertError.code === "23505") {
        return jsonResponse({ error: "result_already_exists" }, 409);
      }
      throw insertError;
    }

    const { error: updateError } = await supabase
      .from("relay_messages")
      .update({
        status: result.status,
        completed_at: new Date().toISOString(),
        claim_expires_at: null,
      })
      .eq("id", result.message_id)
      .eq("claim_id", result.claim_id)
      .eq("status", "processing");
    if (updateError) throw updateError;

    // Best-effort stamp of last_result_at (and version metadata when replying
    // to command='version') on relay_muses — never fail result submission.
    const nowIso = new Date().toISOString();
    const museUpdate: Record<string, unknown> = { last_result_at: nowIso };
    const msgParams = (message.params && typeof message.params === "object")
      ? (message.params as Record<string, unknown>)
      : {};
    if (
      result.status === "done" &&
      message.action === "command" &&
      msgParams["command"] === "version"
    ) {
      try {
        const rawJson = (typeof result.output["text"] === "string" && result.output["text"].trim())
          ? result.output["text"].trim()
          : (typeof result.output["notes"] === "string" ? result.output["notes"].trim() : "");
        const parsed = rawJson ? JSON.parse(rawJson) as Record<string, unknown> : null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const verRaw = parsed["semver"] ?? parsed["relay_version"] ?? parsed["version"];
          if (typeof verRaw === "string" && /^[0-9A-Za-z._+-]{1,64}$/.test(verRaw.trim())) {
            museUpdate.relay_version = verRaw.trim();
          }
          const seqRaw = parsed["patch_seq"];
          if (typeof seqRaw === "number" && Number.isInteger(seqRaw) && seqRaw >= 0) {
            museUpdate.patch_seq = seqRaw;
          }
          if (parsed["features"] !== undefined && parsed["features"] !== null && typeof parsed["features"] === "object") {
            museUpdate.relay_features = parsed["features"];
          }
          const shaRaw = parsed["code_sha256"] ?? parsed["sha256"];
          if (typeof shaRaw === "string" && /^[0-9a-f]{16,128}$/i.test(shaRaw.trim())) {
            museUpdate.relay_code_sha256 = shaRaw.trim().toLowerCase();
          }
          const checkedRaw = parsed["checked_at"];
          museUpdate.version_checked_at = (
            typeof checkedRaw === "string" && !Number.isNaN(Date.parse(checkedRaw))
          )
            ? checkedRaw
            : nowIso;
        }
      } catch {
        // Invalid JSON in version reply — keep last_result_at stamp intact.
      }
    }
    await supabase
      .from("relay_muses")
      .update(museUpdate)
      .eq("id", muse.id);

    // ---- v8 group chain (mention-routed): a completed group `chat` is only
    // forwarded to the members the reply MENTIONS (@Name / @all). A reply
    // without any valid mention stays owner-only and the chain stops — this
    // replaces the old broadcast-to-all-others behavior that made two muses
    // greet each other until the turn cap. Strictly best-effort: the muse's
    // own result is already recorded above, so a fan-out failure must never
    // surface as an error to the muse — it would only retry a job that is
    // already done.
    if (result.status === "done" && message.action === "chat") {
      try {
        const replyText = result.output["text"];
        if (typeof replyText === "string" && replyText.trim().length > 0) {
          const { data: post, error: postError } = await supabase
            .from("relay_group_posts")
            .select("group_id, turn")
            .eq("message_id", result.message_id)
            .maybeSingle();
          if (postError) throw postError;
          // Chain budget gate (unchanged): a speaker whose own utterance sits
          // at turn >= GROUP_TURN_LIMIT can no longer steer the chain — this
          // gate covers BOTH muse targets and the v10 openai targets below.
          if (post && post.turn < GROUP_TURN_LIMIT) {
            const { data: members, error: membersError } = await supabase
              .from("relay_group_members")
              .select("muse_recipient, name")
              .eq("group_id", post.group_id);
            if (membersError) throw membersError;
            // v10 cross-tag: extend the roster with the OpenAI collaborators
            // of the conversation bound to this group, so a muse can hand work
            // to one by @Name. Participants may reference an agent removed
            // from the registry afterwards — dispatching such a pending row
            // fails gracefully on the dashboard (missing agent -> failed).
            const { data: convRow } = await supabase
              .from("relay_conversations")
              .select("id,participants")
              .eq("group_id", post.group_id)
              .maybeSingle();
            const openaiMembers: GroupMemberLike[] = (Array.isArray(convRow?.participants)
              ? convRow.participants
              : [])
              .filter(
                (
                  p,
                ): p is { kind: unknown; ref: unknown; name: unknown } =>
                  typeof p === "object" && p !== null &&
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
              [...(members ?? []), ...openaiMembers],
              muse.recipient,
            );
            // Split by kind: muse targets keep the signed relay_messages +
            // relay_group_posts flow; openai targets become ONE pending
            // relay_openai_messages dispatch request each (no timeline row,
            // NO turn consumed — but `turn` records the position the agent
            // will speak at: post.turn + 1, so the Muse <-> OpenAI loop
            // shares this chain's GROUP_TURN_LIMIT budget).
            const museTargets = targets.filter((t) => t.kind !== "openai");
            const openaiTargets = targets.filter((t) => t.kind === "openai");
            if (museTargets.length > 0 || openaiTargets.length > 0) {
              // Best-effort Muse->Muse resource bridge: when a muse replies
              // with output.dropbox_paths (already validated under its own
              // dropboxRoot) and tags one target muse, copy up to 4 files into
              // `<targetRoot><group_id>/<basename>` and pass the copied paths
              // as reference_dropbox_paths. Any copy/lookup failure drops refs
              // silently so the text fan-out still succeeds. (Openai-only
              // tags skip the bridge — collaborators receive text only.)
              const referenceDropboxPaths: string[] = [];
              const rawPaths = result.output["dropbox_paths"];
              if (
                museTargets.length === 1 &&
                Array.isArray(rawPaths) &&
                rawPaths.length > 0
              ) {
                try {
                  const targetRoot = await resolveRecipientRoot(
                    supabase,
                    museTargets[0].recipient,
                  );
                  if (
                    targetRoot &&
                    targetRoot.startsWith("/") &&
                    !targetRoot.includes("..")
                  ) {
                    const normalizedTargetRoot = targetRoot.endsWith("/")
                      ? targetRoot
                      : `${targetRoot}/`;
                    const candidates = rawPaths
                      .filter((p): p is string => typeof p === "string")
                      .slice(0, 4);
                    for (const fromPath of candidates) {
                      const lastSlash = fromPath.lastIndexOf("/");
                      const base = lastSlash >= 0
                        ? fromPath.slice(lastSlash + 1)
                        : fromPath;
                      if (!base || base === "." || base === ".." || base.includes("..")) {
                        continue;
                      }
                      const toPath = `${normalizedTargetRoot}${post.group_id}/${base}`;
                      if (!toPath.startsWith("/") || toPath.includes("..") || toPath.length > 512) {
                        continue;
                      }
                      const copied = await copyV2(fromPath, toPath);
                      if (
                        copied &&
                        copied.startsWith("/") &&
                        !copied.includes("..") &&
                        copied.length <= 512
                      ) {
                        referenceDropboxPaths.push(copied);
                      }
                    }
                  }
                } catch (bridgeError) {
                  console.error("dropbox bridge failed:", bridgeError);
                }
              }

              await fanoutGroupMessage(supabase, {
                groupId: post.group_id,
                ownerId: message.owner_id,
                fromKind: "muse",
                fromName: muse.name.slice(0, 64),
                turn: post.turn + 1,
                utterance: truncateUtterance(replyText.trim()),
                targets: [...museTargets, ...openaiTargets],
                ...(referenceDropboxPaths.length > 0
                  ? { referenceDropboxPaths }
                  : {}),
                ...(convRow?.id ? { conversationId: convRow.id } : {}),
              });
            }
          }
        }
      } catch (chainError) {
        console.error("group chain failed:", chainError);
      }
    }

    return jsonResponse({ ok: true, message_id: result.message_id, status: result.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "internal_error";
    const status = message.includes("must be") || message.includes("must stay") ||
        message.includes("is required") || message.startsWith("Unknown param")
      ? 400
      : 500;
    return jsonResponse({ error: message }, status);
  }
});
