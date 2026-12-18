# Muse Relay Protocol v2.1.0 — Specification

> **INTERNAL SPEC (Owner & Engineering Reference).**
> Never feed this document wholesale to a Muse (see [chapter-1.md](muse-handbook/chapter-1.md) & [chapter-2.md](muse-handbook/chapter-2.md)).

---

## 1. Overview (Additive over v2.0.0)

Protocol v2.1.0 extends [protocol-v2.0.0.md](protocol-v2.0.0.md) and [relay-progress-v2.0.3.md](relay-progress-v2.0.3.md) with:

1. **`X-Muse-Id` Client Identity Metadata**: Optional stable UUID header on HTTP endpoints (`claim_message`, `submit_result`, `report_progress`, `upload`, `files/:id`, `claim_patch`, `submit_patch_result`), WebSocket upgrade (`/functions/v1/ws`), and optional `muse_id` field on WS `submit_result` frames.
2. **Multi-Submit `progress` (`POST /functions/v1/submit_result`)**: Intermediate progress updates (`seq >= 1`) with optional fixed `1800s` lease reset (`need_extend_lease: true`), claim-level `X-Muse-Id` ownership enforcement, and idempotent `(message_id, claim_id, seq)` deduplication.
3. **Proactive `notify` (`POST /functions/v1/submit_result`, `claim_id: null`)**: Client-initiated notifications (`notify` | `error_report` | `question`) with thread ownership validation and atomic 7-day `dedup_key` deduplication.
4. **`/progress <message_id>` & `/watcher` Commands**: On-demand worker progress check (`POST /api/messages/:id/ask-progress`, 30s timeout) and fleet watcher summary (`GET /api/fleet/watcher-reports`, strict 3-key shape).

---

## 2. `X-Muse-Id` Header Contract

- **Header:** `X-Muse-Id: <uuid>` (CORS `Access-Control-Allow-Headers` includes `x-muse-id`).
- **Authentication:** `X-Muse-Id` is identity metadata, **not** a secret; `X-Relay-Token` (or `X-Patch-Token` on patch routes) remains the sole authentication credential.
- **Validation:**
  - Missing or blank header -> normalized to `null` (100% backwards-compatible).
  - Non-empty invalid UUID -> `400 { "error": "invalid_muse_id" }` (HTTP endpoints and WS `/functions/v1/ws` upgrade).
  - On WS `submit_result` frame: optional `muse_id` overrides handshake `X-Muse-Id` when present; invalid UUID returns `submit_result_ack` with `status: 400`, `body: { "error": "invalid_muse_id" }`.
- **Persistence & Observability:**
  - Stored in `relay_muses.last_muse_id`, `relay_messages.claim_muse_id` (cleared when silent claims are requeued), `relay_results.muse_id`, `relay_message_progress.muse_id`, `relay_muse_notifications.muse_id`, `relay_files.muse_id`, and production verbose logs.
  - Emitted in structured JSON logs as `muse_id`; credential headers (`X-Relay-Token`, `X-Patch-Token`, `Authorization`) are never logged.

---

## 3. Multi-Submit `progress` (`POST /functions/v1/submit_result`)

### Request
```json
{
  "message_id": "<uuid>",
  "claim_id": "<uuid>",
  "status": "progress",
  "seq": 1,
  "need_extend_lease": true,
  "output": {
    "file_paths": ["gw://<file-uuid>/step1.png"],
    "notes": null,
    "text": "Step 1 complete"
  }
}
```

- `seq`: integer `>= 1` (ordered `seq ASC, created_at ASC` on display).
- `need_extend_lease`: optional boolean (default `false`; non-boolean rejected with `400`).
  - `true`: resets `relay_messages.claim_expires_at = received_at + 1800s` (fixed 1800 seconds, never cumulative, never downgraded to `600s`).
  - `false` or omitted: keeps existing `claim_expires_at`.
- `output`: optional `{ file_paths?: gw://[], notes?: string|null, text?: string|null }` (`gw://` paths verified via `verifyMuseOutputGatewayFile`).
- Also refreshes `relay_claim_progress.at` when a row exists for `(message_id, claim_id)` so the 300s silent-claim sweeper does not prematurely requeue active progress jobs.

### Invariants & Responses
- Does **not** close the claim, does **not** write `relay_results`, does **not** wake `emitMessageResult`, and does **not** trigger group mention fan-out. Only `done`/`failed` closes the claim.
- **`200`**: `{"ok": true, "message_id": "...", "claim_id": "...", "status": "progress", "seq": 1, "claim_expires_at": "..."}`.
- **Duplicate `(message_id, claim_id, seq)`**: `200` with `"duplicate": true` and current `claim_expires_at` (no duplicate row, no lease re-extension).
- **`403 recipient_mismatch`**: message belongs to another recipient.
- **`403 muse_id_mismatch`**: `(message.claim_muse_id ?? null) !== (incoming_muse_id ?? null)`.
- **`404 message_not_found`**: unknown `message_id`.
- **`409 result_already_exists`**: final `done`/`failed` result already recorded.
- **`409 claim_mismatch` / `409 claim_expired`**: claim not `processing`, wrong `claim_id`, or expired lease.

---

## 4. Proactive `notify` (`POST /functions/v1/submit_result`)

### Request
```json
{
  "message_id": "<client-generated-uuid>",
  "claim_id": null,
  "status": "notify",
  "recipient": "<agent-recipient-uuid>",
  "thread_id": null,
  "kind": "notify",
  "text": "Worker recovered after transient restart.",
  "dedup_key": "recovery-2026-12-18"
}
```

- `claim_id`: must be `null` or omitted (non-null -> `400`).
- `kind`: strictly `"notify" | "error_report" | "question"` (other values -> `400`).
- `text`: non-empty string `1..8000` chars.
- `dedup_key`: non-empty string `1..256` chars without ASCII control chars.
- `thread_id`: `null` (direct owner chat) or `^[A-Za-z0-9_-]{1,64}$`. If matching `relay_groups.id` or `relay_conversations.id`, requires matching `owner_id` and membership (`403 thread_forbidden` otherwise).
- No server-side daily rate limit (client enforces its own 5/day/recipient cap).

### Deduplication & Responses
- Atomic 7-day (`7 * 86_400_000` ms) deduplication inside `BEGIN IMMEDIATE` scoped by `(owner_id, LOWER(recipient), dedup_key)` where `created_at_ms > now_ms - 7d`.
- **`200` (new)**: `{"ok": true, "message_id": "<id>", "status": "notify", "duplicate": false}`.
- **`200` (deduplicated within 7d or identical `message_id` + `dedup_key`)**: `{"ok": true, "message_id": "<existing-id>", "status": "notify", "duplicate": true}`.
- **`409 message_id_already_exists`**: `message_id` already exists with a different `(owner_id, recipient, dedup_key)`.

---

## 5. Commands & Owner API Endpoints

- **`/progress <message_id>`**:
  - `validateParams("command", ...)` accepts `command: "progress"` with `prompt` matching `/progress <uuid>` (normalized lowercase).
  - `POST /api/messages/:id/ask-progress` (`requireOwnerAuth`): requires target message in `processing` state (`404` / `409 message_not_processing`), dispatches `/progress <id>` command, waits up to `30s` (optional `timeout_ms` `100..30000`), and returns parsed `{ message_id, state, progress_seq, last_progress_text, last_progress_at, claim_expires_at }` (`state` in `processing | stuck | done | failed | not_found`) or `{ ok: false, timed_out: true, error: "worker_no_response", message: "worker chưa phản hồi" }`. **Never** closes, extends, or fails the original message.
- **`/watcher`**:
  - `validateParams("command", ...)` accepts `command: "watcher"`, `prompt: "/watcher"`.
  - `GET /api/fleet/watcher-reports` (`requireOwnerAuth`): parses latest `done` `/watcher` result per recipient strictly preserving only the 3 top-level keys `messages`, `runners`, `workers` (`total` + direct non-negative integer state keys, no `by_state`, no extra fields).
- **Thread & Fleet Feeds**:
  - `GET /api/muses`: includes `last_muse_id`.
  - `GET /api/muses/:recipient/thread`: includes `progress` per item (`seq ASC, created_at ASC`), `notifications`, `message.claim_muse_id`, and `result.muse_id`.
  - `GET /api/groups/:id/thread`: includes `progress_by_message`, `notifications`, `claim_muse_id`, and `result.muse_id`.
  - `GET /api/fleet/activity`: includes `progress` per item and `notifications`.
