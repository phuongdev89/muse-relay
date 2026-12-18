# Relay v2.0.3 — progress contract (patch_seq 7)

`POST /functions/v1/report_progress` uses the same `X-Relay-Token` authentication as claim/submit, with optional `X-Relay-Version: 2.0.3` and `X-Patch-Seq: 7`.

```json
{
  "runner_id": "runner-session-id",
  "stage": "processing",
  "message_id": "message-uuid",
  "claim_id": "claim-uuid",
  "media_types": ["image", "video"],
  "note": "optional, up to 200 Unicode characters"
}
```

- Stages: `booting`, `idle`, `processing`, `done`, `stuck`, `sleeping`.
- `runner_id` is a nonempty string up to 256 characters. A `sleeping` report may set `runner_id` to `null` when no runner is alive and omit message and claim IDs.
- `processing` requires `message_id` and `claim_id`. Other stages may omit both; supplied IDs must always be paired.
- Optional `media_types` (accepted only when `stage` is `"processing"` with active `message_id` + `claim_id`, at most 4 array items, valid elements `"image"` and/or `"video"`): signals which media generation modalities the agent has **actually started executing** for this claimed turn (for example inside `action = "chat"`). Repeated calls with the same modality or both modalities in one turn idempotently record at most one `image` and/or one `video` attempt for that `(message_id, claim_id)`. Clients MUST emit `media_types` only when a real image/video generation tool starts — never when inspecting attachments, cropping/charting, or building fallback previews (such as a local `.webp` frame when video quota is exhausted). Legacy clients that do not send `media_types` remain compatible, though `action = "chat"` timeouts or completions without `media_types` cannot be safely distinguished from ordinary file uploads and are not guessed from MIME types or `resource_type`. If a chat wrapper delegates generation to a child `image`/`video` job (`params.parent_message_id = <chat message_id>` or returning the child's newly produced Gateway file during the active claim), the parent chat attempt is deduplicated so only the child execution counts.
- Success: HTTP 200 `{"ok":true,"stage":"processing","at":"<server ISO timestamp>"}`. Repeated reports also return 200.
- Unknown, replaced or foreign claims return HTTP 409 `{"error":"claim_mismatch"}`. The caller ignores this telemetry conflict without failing its job.
- Invalid input returns 400. Missing/invalid token returns 401 (existing authentication flood protection applies).

The runner sends `booting`, `idle`, `processing` and `done`. The local watcher sends `stuck` when the runner heartbeat is over 15 seconds old, including `message_ids` for its active messages:

```json
{
  "runner_id": "runner-session-id",
  "stage": "stuck",
  "message_ids": ["active-message-uuid"],
  "note": "runner heartbeat stale"
}
```

The watcher sends `sleeping` when no runner is running and there has been no recent wake. These detection decisions belong to the local watcher; the gateway displays the reported stage without inferring it from polling age. Both use the existing identity token; there is no separate watcher credential or role claim. `message_ids` is accepted only for `stuck` (at most 100 active messages, all belonging to that identity).

A valid claim-bound report, including a watcher report listing that active message, renews its lease. Chat leases default to 600 seconds (`CHAT_CLAIM_LEASE_SECONDS` in runtime settings); other actions retain their existing lease duration. Renewal never shortens a lease. `stuck` itself does not release or replace a claim, so local recovery can submit using the original `claim_id`.

The existing lease sweeper requeues a progress-enabled processing message only after **strictly more than 300 seconds without a report for that claim**. It clears the old claim, creates no failed result, and uses the existing queue notification path. An expired queue envelope is refreshed and re-signed so the message can actually be claimed again. The existing sweep interval determines the delay after that threshold (30 seconds by default). An unbound runner report does not renew unrelated claims.

Clients which never report progress keep their existing expiry behavior. The only initial lease change is chat: ten minutes. Claim/submit/upload/download payloads and WS bell frames are unchanged.

Owner `/api/muses` includes `runner_progress` (latest report, or null). The dashboard shows the report as activity from a wake cycle, with its stage and report time. Connection status uses the heartbeat recorded in `last_claim_at`.

Verification:
- Standalone progress contract: `node --import ./server/node_modules/tsx/dist/loader.mjs scripts/relay-progress-tests.mts` (real Express middleware and Node HTTP streams, isolated temporary database, no listening socket).
- Standalone chat media counter suite (no sibling repo required): `RELAY_OWNER_ID="" node --import ./server/node_modules/tsx/dist/loader.mjs --test server/tests/chat-media-counters.test.mts`.
- Cross-repo `muse-relay-helper` E2E suite (fails explicitly if helper repo is missing; set `MUSE_RELAY_HELPER_DIR=/path/to/muse-relay-helper` when not adjacent): `RELAY_OWNER_ID="" node --import ./server/node_modules/tsx/dist/loader.mjs --test scripts/chat-media-helper-e2e-tests.mts`.

New-agent onboarding instructions will be updated separately after the owner supplies the final patch prompt.
