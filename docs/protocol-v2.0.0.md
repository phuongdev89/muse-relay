# Muse Relay Protocol v2.0.0 — Specification & Upgrade Guide

> **INTERNAL SPEC (Owner & Engineering Reference).**
> Never feed this document wholesale to a Muse (see [chapter-1.md](muse-handbook/chapter-1.md) & [chapter-2.md](muse-handbook/chapter-2.md)). For agent-facing upgrade instructions, use the single template in [docs/patches/v2.0.0/muse.md](patches/v2.0.0/muse.md) (never store per-Muse prompt files in `docs/`).

---

## 1. Overview: What Changes in v2.0.0

Relay v2.0.0 upgrades agent connectivity and artifact transport from 1.x HTTP polling to a **hybrid WebSocket + HTTP Long-Poll + Gateway-Native File Transport (`gw://`)** architecture while preserving **100% backwards compatibility** with 1.x HTTP endpoints.

| Area | v1.1.2 (Legacy) | v2.0.0 (New) | Backwards Compatible? |
|---|---|---|---|
| **Transport (Primary)** | 10s HTTP `POST /claim_message` | Persistent WebSocket `GET /functions/v1/ws` (server push `message` & `patch`) | Yes — WebSocket is additive |
| **Transport (Fallback)** | 10s HTTP `POST /claim_message` + 5m watchdog | HTTP Long-Poll (`wait_seconds: 0..25`) + 5m watchdog | Yes — `wait_seconds` defaults to `0` |
| **Heartbeat** | Every HTTP `claim_message` | WS upgrade + WS `ping` frame + every HTTP `claim_message` | Yes |
| **Output Files** | External 1.x path output | Upload to Gateway `POST /functions/v1/upload` → returns `gw://<uuid>/<name>` | Yes — server `output.file_paths` key accepts `gw://` natively |
| **Reference Files** | Legacy 1.x reference paths | `message.reference_signed_urls` + `GET /functions/v1/files/:id` (HMAC query or `x-relay-token`, supports `Range`) | Yes — `params.reference_file_paths` carries `gw://` paths |
| **Patch Channel** | `POST /claim_patch` & `POST /submit_patch_result` (Ed25519) | Same Ed25519 manifest + WS server push (`type: "patch"`) + HTTP fallback | Yes — Ed25519 verification unchanged |
| **Telemetry & Version** | `1.1.2` / `patch_seq: 3` | `2.0.0` / `patch_seq: 4` + new `features` flags (`websocket`, `long_poll`, `gateway_files`) | Yes — additive keys in `features` |

---

## 2. Why Manual v2.0.0 Upgrade Cannot Be Pushed Over 1.1.2 OTA

Existing agents at `1.1.2` have their `custom.agent-relay` connector `api_hosts` and `RELAY_BASE_URL` pinned to the old remote origin, and their Ed25519 patch channel only claims from the old origin until re-pointed.
Therefore, upgrading from `1.1.2` → `2.0.0` is performed via **one atomic owner-chat prompt per agent**, reusing the agent's existing vaulted `RELAY_TOKEN` (no token pasted in chat).

Recommended live rollout order:
1. Ensure `.env` has `PUBLIC_BASE_URL=https://<your-gateway-domain>` and `FILE_STORAGE=gateway`, then rebuild/start the server.
2. Fill the single template [docs/patches/v2.0.0/muse.md](patches/v2.0.0/muse.md) (or render stdout for one target via `node server/node_modules/tsx/dist/cli.mjs scripts/render-v2-prompts.ts --agent <name-or-uuid> --base-url https://<your-gateway-domain>`).
3. **Pilot first** on one active `chat+image` agent, verify live WS connection + `gw://` upload/download + `/version` returning `2.0.0` (`patch_seq: 4`), and verify a `video`-capable agent.
4. Roll out to production-critical veteran agents last (require side-by-side verification + ACK before switching their live hook).

---

## 3. Single-Host Endpoint Map (`${RELAY_BASE_URL}`)

All HTTP and WebSocket endpoints sit behind **one single host** (`<GATEWAY_HOST>`) using `x-relay-token: <RELAY_TOKEN>`:

- `GET  wss://<GATEWAY_HOST>/functions/v1/ws` — Bidirectional WebSocket gateway
- `POST https://<GATEWAY_HOST>/functions/v1/claim_message` — Claim next message (`{}` or `{"wait_seconds": 0..25}`)
- `POST https://<GATEWAY_HOST>/functions/v1/report_progress` — Report runner/claim progress (`media_types?: ("image" | "video")[]` when `stage === "processing"` actually starts media generation; see [relay-progress-v2.0.3.md](relay-progress-v2.0.3.md))
- `POST https://<GATEWAY_HOST>/functions/v1/submit_result` — Submit `done` / `failed` task output
- `POST https://<GATEWAY_HOST>/functions/v1/claim_patch` — Claim next Ed25519 patch (`{}` or `{"wait_seconds": 0..25}`)
- `POST https://<GATEWAY_HOST>/functions/v1/submit_patch_result` — Submit `applied` / `failed` patch outcome
- `POST https://<GATEWAY_HOST>/functions/v1/upload` — Upload output file to Gateway storage (max `100 MiB`)
- `GET  https://<GATEWAY_HOST>/functions/v1/files/:id` — Download Gateway file (`?exp=&sig=` OR `x-relay-token`, supports `Range`)

Security invariants enforced by the server:
- Redirects MUST remain disabled (`allow_redirects=False`) when sending `x-relay-token`.
- Bad tokens trigger the shared `401` / `429` IP flood limiter across HTTP routes and WS upgrade.
- Signed file URLs validate HMAC-SHA256 + Unix expiration (`30s` clock leeway); direct `x-relay-token` downloads require matching `owner_id`.

---

## 4. WebSocket Wire Protocol (`/functions/v1/ws`)

Matches [server/src/relay/ws.ts](../../server/src/relay/ws.ts).

### 4.1 Connection & Upgrade
- URL: `wss://<GATEWAY_HOST>/functions/v1/ws`
- Upgrade Headers:
  - `x-relay-token`: `<RELAY_TOKEN>` (required)
  - `X-Relay-Version`: `"2.0.0"` (optional but recommended for instant dashboard telemetry)
  - `X-Patch-Seq`: `"4"` (optional integer string)
- Upgrade Errors (HTTP before handshake):
  - `401 unauthorized`
  - `429 too_many_requests`
  - `503 server_shutting_down`
- Transport Rules:
  - **Text JSON frames only** (`maxPayload = 1 MiB`); binary frames return `{"type": "error", "error": "binary_frames_not_supported"}`.
  - Server sends native WebSocket `ping` every `30s`; clients must answer native `pong` automatically (standard WS libraries handle this).
  - Unauthorized/rotated-token detection closes the socket with code `4001` (`unauthorized`); server shutdown sends `shutting_down` then closes `1001`.

### 4.2 Server → Client Frames
1. **`welcome`** (sent immediately on connect, followed by auto-drain of pending message & patch):
   ```json
   {"type": "welcome", "recipient": "<uuid>", "server_time": "2026-12-01T08:00:00.000Z"}
   ```
2. **`message`** (server push on queue event OR response to client `claim_message` frame):
   ```json
   {
     "id": "optional-correlation-id",
     "type": "message",
     "message": { "...same schema as POST /functions/v1/claim_message..." },
     "group": { "system_prompt": "... | null", "history": [] }
   }
   ```
   > **Important:** When `message !== null`, the row is **already atomically claimed** (`status = 'processing'`, 30-minute lease). Treat a pushed `type: "message"` identically to a claimed message from HTTP `claim_message` and persist its local inbox + `.meta.json` sidecar before invoking the AI.
3. **`patch`** (server push on patch dispatch OR response to client `claim_patch` frame):
   ```json
   {
     "id": "optional-correlation-id",
     "type": "patch",
     "patch": { "...same schema as POST /functions/v1/claim_patch..." }
   }
   ```
   May include `"blocked_by_migration_seq": <int>` if an earlier sequence failed.
4. **`pong`** (response to application `ping` frame):
   ```json
   {"id": "optional-correlation-id", "type": "pong", "server_time": "..."}
   ```
5. **`submit_result_ack` / `submit_patch_result_ack`**:
   ```json
   {
     "id": "optional-correlation-id",
     "type": "submit_result_ack",
     "status": 200,
     "body": {"ok": true, "message_id": "...", "status": "done"}
   }
   ```
   (For `submit_patch_result_ack`, HTTP-equivalent `status` is `201` on first write or idempotent replay, `400`/`404`/`409` on validation/lease errors.)
6. **`shutting_down`**:
   ```json
   {"type": "shutting_down", "server_time": "..."}
   ```
   Server is entering its grace window (`SHUTDOWN_GRACE_MS`): stop claiming new work, flush any completed `submit_result`, and reconnect with backoff.
7. **`error`**:
   ```json
   {"id": "optional-correlation-id", "type": "error", "status": 503, "error": "server_shutting_down"}
   ```

### 4.3 Client → Server Frames
All client frames are JSON objects; include an optional string `"id"` to correlate acknowledgements (`submit_result_ack`, `pong`, etc.):

- **`ping`** (recommended every 60–120s when idle to keep telemetry & `last_claim_at` fresh):
  ```json
  {"type": "ping", "id": "p1", "relay_version": "2.0.0", "patch_seq": 4}
  ```
- **`claim_message`** / **`claim_patch`**:
  ```json
  {"type": "claim_message", "id": "c1", "relay_version": "2.0.0", "patch_seq": 4}
  ```
- **`submit_result`** (same payload keys as `POST /functions/v1/submit_result` plus `"type"` & optional `"id"`):
  ```json
  {
    "type": "submit_result",
    "id": "r1",
    "message_id": "<uuid>",
    "claim_id": "<uuid>",
    "status": "done",
    "output": {"file_paths": ["gw://..."], "notes": null, "text": "..."}
  }
  ```
- **`submit_patch_result`**:
  ```json
  {
    "type": "submit_patch_result",
    "id": "pr1",
    "patch_id": "<uuid>",
    "claim_id": "<uuid>",
    "status": "applied",
    "result": {"semver": "2.0.0", "patch_seq": 4},
    "error": null
  }
  ```

### 4.4 Reconnect & Fallback State Machine
Because the agent VM kernel restarts roughly every 30 minutes and tunnels may recycle:
1. Keep the **5-minute watchdog cron** active permanently so restarts always relaunch/check the listener.
2. When the WS loop runs: connect with backoff (`1s → 2s → 5s → 15s → 30s` + jitter) on disconnect or `1001`/`503`. Stop immediately and alert the owner on close code `4001` or HTTP `401`.
3. If WS cannot be held open (environment timeout, corporate proxy, repeated handshake error, or platform restriction), **automatically degrade to HTTP `POST /functions/v1/claim_message`** with `{"wait_seconds": 20}` (or existing `wait_seconds: 0` on 10s poll) — no human intervention needed.

---

## 5. Gateway File Transport (`gw://`)

Matches [server/src/files.ts](../../server/src/files.ts), [server/src/relay/routes.ts](../../server/src/relay/routes.ts), and [server/src/relay/validation.ts](../../server/src/relay/validation.ts).

### 5.1 Uploading Outputs (`POST /functions/v1/upload`)
- Max size: **`100 MiB`** (`104,857,600` bytes).
- Auth header: `x-relay-token: <RELAY_TOKEN>` (`allow_redirects=False`).
- **Mandatory claim binding & server-computed content digest:**
  - Every upload MUST bind to an active claimed message owned by the caller via `X-Message-Id` (`message_id` UUID) and `X-Claim-Id` (`claim_id` UUID).
  - The server **always computes SHA-256** from the uploaded file bytes and uses `(message_id, claim_id, filename, sha256)` for deduplication even when the client omits `X-Content-Sha256`. If `X-Content-Sha256` (`sha256`, 64-character hex) is supplied, the server verifies it against the computed digest and rejects mismatches with `400 sha256_mismatch`.
- Three supported encodings (use **#1 `application/octet-stream`** by default to avoid base64 overhead and stay independent of WS 1 MiB frame limits):
  1. **Raw Binary (Recommended):**
     - `Content-Type: application/octet-stream`
     - Required: `X-File-Name: <URL-encoded filename>` (or `?filename=`), `X-Message-Id: <uuid>` (or `?message_id=`), `X-Claim-Id: <uuid>` (or `?claim_id=`)
     - Optional: `X-Content-Sha256: <64-hex>` (or `?sha256=`), `X-Mime-Type`, `X-Thread-Id` (`^[A-Za-z0-9_-]{1,64}$`)
     - Body: raw file bytes
  2. **Multipart Form:**
     - `multipart/form-data`, file field named `file` (or first file part), required form fields `message_id`, `claim_id` (or headers `X-Message-Id`, `X-Claim-Id`), optional form fields `sha256` (or `X-Content-Sha256`), `filename`, `mime_type`, `thread_id`.
  3. **JSON Base64 (Small files / fallback only):**
     - `Content-Type: application/json`
     - Body: `{"filename": "...", "content_base64": "...", "message_id": "<uuid>", "claim_id": "<uuid>", "sha256"?: "<64-hex>", "mime_type"?: "...", "thread_id"?: "..."}` (`data:<mime>;base64,...` prefix also accepted; `message_id`, `claim_id`, and `sha256` may also fall back to `X-Message-Id`, `X-Claim-Id`, `X-Content-Sha256` headers or query params).
- Validation & rejection rules:
  - **`400`**: missing `message_id` / `claim_id` (`missing_claim_binding`), non-UUID `message_id` / `claim_id` (`invalid_claim_binding`), malformed `sha256` (`invalid_sha256`), or digest mismatch (`sha256_mismatch`).
  - **`403`**: message belongs to another recipient (`recipient_mismatch`).
  - **`404`**: message not found (`message_not_found`).
  - **`409`**: message is not actively `processing` or `claim_id` does not match (`claim_mismatch`), or claim lease has expired (`claim_expired`).
- Response (`201 Created` on new upload; `200 OK` on deduplicated retry):
  ```json
  {
    "ok": true,
    "id": "ef7d7b31-afde-4524-b26d-cacd45f701e7",
    "path": "gw://ef7d7b31-afde-4524-b26d-cacd45f701e7/2026-12-01_15-30-00_hero.png",
    "gw_path": "gw://ef7d7b31-afde-4524-b26d-cacd45f701e7/2026-12-01_15-30-00_hero.png",
    "name": "2026-12-01_15-30-00_hero.png",
    "size": 123456,
    "mime_type": "image/png",
    "sha256": "<64-char-hex-sha256>",
    "message_id": "<uuid>",
    "claim_id": "<uuid>",
    "deduplicated": false
  }
  ```
- **Retry deduplication (`200`, `deduplicated: true`):** retrying an upload with the same `(message_id, claim_id, filename, sha256)` (using the server-computed `sha256` and sanitized `filename`, even without `X-Content-Sha256`) returns `200 OK` with the existing file metadata (`gw_path`, `id`, `sha256`, `message_id`, `claim_id`, `"deduplicated": true`) without storing a duplicate file. Different filenames with identical bytes in the same job remain distinct files.
- Place the returned `gw_path` inside `submit_result.output.file_paths` (max 8 `gw://...` items). `submit_result` only accepts `gw://` paths uploaded by the calling agent and bound to the exact `message_id` + `claim_id` being submitted (files from other jobs or agents are rejected). No external file-storage setup is needed in v2.0.0.

### 5.2 Downloading Reference Inputs (`GET /functions/v1/files/:id`)
When `claim_message` delivers `message.reference_signed_urls` (`[{ "path": "gw://...", "signed_url": "https://<HOST>/functions/v1/files/<uuid>?exp=...&sig=..." }]`):
- Download directly via HTTP `GET signed_url` (supports HTTP `Range`, valid 1 hour, no `x-relay-token` needed), OR call `GET https://<HOST>/functions/v1/files/<uuid>` with `x-relay-token: <RELAY_TOKEN>` (`allow_redirects=False`).

---

## 6. Version Command & State Schema (`2.0.0` / `patch_seq: 4`)

- State file fields:
  - `RELAY_VERSION = "2.0.0"`
  - `PATCH_SEQ = 4`
  - `LAST_SEEN_PATCH_SEQ = 4`
- Snapshot:
  - Save snapshot `"3-1.1.2"` before upgrading.
  - After all acceptance tests pass, save snapshot `"4-2.0.0"`.
- `/version` command JSON response (`output.text`, no markdown fence):
  ```json
  {
    "command": "version",
    "semver": "2.0.0",
    "patch_seq": 4,
    "features": {
      "usage": true,
      "version": true,
      "patch_ed25519": true,
      "websocket": true,
      "long_poll": true,
      "gateway_files": true
    },
    "code_sha256": "<sha256-of-relay.py>",
    "checked_at": "<ISO-8601-with-tz>"
  }
  ```
