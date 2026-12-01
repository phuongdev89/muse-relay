# Architecture & Security Reference

This document describes the technical architecture, component layout, SQLite schema, Gateway relay contracts, telemetry model, and security invariants of **Muse Relay (v2)**.

---

## 1. High-Level Topology

```text
Browser (React 18 + Vite 6 + TypeScript SPA — dashboard/)
    └──► Express 5 Server (Node.js >= 20.11 + TypeScript — server/)
           ├─ GET  /api/health                Liveness probe
           ├─ GET  /api/config                Runtime config from .env (Cache-Control: no-store)
           ├─ POST /api/auth/*                Local owner login/logout/session/password (owner_users + owner_sessions)
           ├─ POST /api/resources/upload      Owner auth → raw binary ≤50 MB to Gateway gw:// storage
           ├─ POST /api/resources/temp-link   Owner auth → signed /api/resources/raw proxy URL
           ├─ POST /api/resources/thumb       Owner auth → image thumbnail placeholder
           ├─ POST /api/resources/distribute  Owner auth → copy/share gw:// paths across recipients
           ├─ GET  /api/resources/raw         HMAC-signed raw media proxy
           ├─ POST /api/messages/submit       Owner auth → HMAC-SHA256 message insert + group fan-out
           ├─ POST /api/openai/test|chat      Owner auth → server-side /chat/completions proxy
           ├─ /v1/*                           OpenAI-compatible gateway API (API key auth)
           ├─ /functions/v1/ws                Agent WebSocket gateway (x-relay-token)
           ├─ /functions/v1/*                 Agent HTTP fallback (claim_message, submit_result, upload, files/:id, claim_patch, submit_patch_result)
           └─ GET  /*                         Serves dashboard/dist/ static SPA in production
                │
                ▼
         SQLite WAL Database (data/relay.db) + Gateway File Store (data/files/)
           ├─ owner_users / owner_sessions (local scrypt auth)
           ├─ relay_messages / relay_results (message queue & results)
           ├─ relay_muses (SHA-256 token_hash registry, fail-closed, live telemetry)
           ├─ relay_groups / relay_group_members / relay_group_posts (group fan-out)
           ├─ relay_agents_openai / relay_projects / relay_project_agents /
           │  relay_conversations / relay_openai_messages (projects & conversations)
           ├─ relay_files (Gateway-native gw:// file metadata & claim bindings)
           ├─ relay_migrations / relay_patches / relay_patch_results (Ed25519 patch channel)
           └─ relay_api_keys / relay_api_usage / relay_tools / relay_tool_projects
                │
                ▼
         Agents ×N (single-host Gateway transport)
           ├─ Connects via wss://<HOST>/functions/v1/ws (or HTTP long-poll POST /functions/v1/claim_message)
           ├─ Uploads outputs to POST /functions/v1/upload → gw://<uuid>/<name>
           ├─ Downloads inputs via signed_url or GET /functions/v1/files/:id
           └─ Submits output.file_paths / output.text via WS or POST /functions/v1/submit_result
```

---

## 2. The Four Invariant Principles

Any change to `server/`, `dashboard/`, or database schemas must preserve these four invariants:

1. **Additive, backward-compatible SQLite schema**
   - `server/src/db/schema.ts` uses idempotent `CREATE TABLE IF NOT EXISTS` and additive migrations verified against [`scripts/local-acceptance-tests.ts`](../scripts/local-acceptance-tests.ts) (`npm test`).
2. **No privileged agent (fail-closed registry)**
   - Every Muse agent is registered as a row in `relay_muses` and authenticated solely by matching `sha256(x-relay-token)` against `relay_muses.token_hash`.
   - Any missing token, unknown hash, or registry lookup error returns `401 unauthorized` with **zero fallback** to any default agent or env variable.
   - Every direct `submit_message` call must explicitly specify `recipient` (UUID) or `group_id`. Missing `recipient` returns `400`; unknown `recipient` returns `403 recipient_mismatch`.
3. **`RELAY_TOKEN` lives only in the agent's Secure Vault**
   - Plaintext tokens are never stored in SQLite (`relay_muses` stores only lowercase 64-hex SHA-256 hashes), never sent in chat, and never written to logs or files.
   - The dashboard displays a generated token **once** during creation (`AddMuseWizard.tsx`) or token rotation (`MuseManage.tsx`).
4. **Single-host Gateway & local secret isolation**
   - All runtime secrets (`RELAY_SIGNING_SECRET`, `OWNER_PASSWORD` / `OWNER_PASSWORD_HASH`, `PATCH_PRIVATE_KEY`) live in `.env` or `data/` on the server and are never exposed to `dashboard/dist/`.
   - Agents communicate solely with the single Gateway host (`PUBLIC_BASE_URL`), with HTTP redirects disabled on credentialed requests.

---

## 3. Express Backend (`server/`)

Implemented in [`server/src/index.ts`](../server/src/index.ts), `server/` uses Node.js >= 20.11 (`import.meta.dirname` for resolving `.env`, `data/`, and `dashboard/dist/`).

### Environment Loading ([`server/src/env.ts`](../server/src/env.ts))

At startup, `env.ts` searches for `.env` in `../../.env` (relative to `server/src` or `server/dist`), then `.env` and `../.env` relative to `cwd`.
Core variables: `PORT` (default `3000`), `PUBLIC_BASE_URL`, `OWNER_DISPLAY_NAME` (default `Owner`), `OWNER_EMAIL`, `OWNER_PASSWORD` (or `OWNER_PASSWORD_HASH`), `FILE_STORAGE=gateway`, `RELAY_DB_PATH`, `RELAY_SIGNING_SECRET`, `PATCH_PUBLIC_KEY`, `PATCH_PRIVATE_KEY` / `PATCH_PRIVATE_KEY_PATH`.

### Owner Auth Middleware ([`server/src/auth.ts`](../server/src/auth.ts))

`requireOwnerAuth`:
1. Extracts either the `mr_session` HTTP-only cookie or the `Authorization: Bearer <token>` header (missing → `401 unauthorized`).
2. Validates the SHA-256 session hash against `owner_sessions` joined with `owner_users` in SQLite (invalid/expired → `401 unauthorized`).
3. If `RELAY_OWNER_ID` is set in `.env`, enforces `user.id.toLowerCase() === RELAY_OWNER_ID.toLowerCase()` (mismatch → `403 forbidden`).
4. Attaches `req.auth = { userId, email, displayName, jwt }`.

### HTTP Endpoints

| Method & Path | Auth | Behavior |
|---|---|---|
| `GET /api/health` | Public | Returns `{ ok: true }`. |
| `GET /api/config` | Public | Serves `{ publicBaseUrl, ownerDisplayName, fileStorage: "gateway", patchPublicKey, authConfigured }` with `Cache-Control: no-store`. Ensures `dashboard/dist/` embeds zero secrets. |
| `POST /api/resources/upload` | `requireOwnerAuth` | Accepts `application/octet-stream` up to **50 MB** (`413 payload_too_large` if exceeded). Stores the file in Gateway storage (`data/files/` + `relay_files`) and returns `{ file_path, path, name, size, mime_type }`. |
| `POST /api/resources/temp-link` | `requireOwnerAuth` | Validates a `gw://` resource path and returns a same-origin HMAC-signed `/api/resources/raw` proxy URL `{ link, proxy, name, size, path }`. |
| `POST /api/resources/thumb` | `requireOwnerAuth` | Returns a compact JPEG placeholder/thumbnail for supported image resources. |
| `POST /api/resources/distribute` | `requireOwnerAuth` | Clones/associates uploaded `gw://` paths across multiple tagged recipients (`{ paths_by_recipient }`). |
| `GET /api/resources/raw` | HMAC signature | Streams raw Gateway file bytes with `Range` support for inline media previews. |
| `POST /api/openai/test` | `requireOwnerAuth` | Tests `/chat/completions` connectivity (by `agent_id` or inline `base_url`/`model`/`api_key`) with a server-side timeout; returns `{ ok, latencyMs, reply, error }`. |
| `POST /api/openai/chat` | `requireOwnerAuth` | Looks up `relay_agents_openai` by `agent_id`, prepends `system_prompt` server-side, and forwards `/chat/completions`. |
| `GET /*` | Public | When `dashboard/dist/index.html` exists, serves the built SPA and falls back to `index.html` for non-`/api/` GET routes. |

---

## 4. React Dashboard (`dashboard/`)

Built with React 18, Vite 6, and TypeScript:

- **Runtime boot ([`dashboard/src/main.tsx`](../dashboard/src/main.tsx) & [`dashboard/src/lib/config.ts`](../dashboard/src/lib/config.ts))**: Calls `loadRuntimeConfig()` (`GET /api/config` with `cache: "no-store"`) and verifies owner session state before mounting React.
- **Pre-paint theme & language ([`dashboard/index.html`](../dashboard/index.html), [`theme.ts`](../dashboard/src/lib/theme.ts), [`i18n.ts`](../dashboard/src/lib/i18n.ts))**: Persists `muse_relay_theme` (`dark`/`light`) and `muse_relay_lang` (`en`/`vi`) in `localStorage`.
- **Component organization (`dashboard/src/components/`)**:
  - `common/` — `Icons.tsx` (SVG icon set), `TokenPanel.tsx` (one-time token display), `ui.tsx` (shared `Modal`, `Chip`, `ErrorMsg`, `LangToggle`, `ToastHost`, `copyText`, `setButtonBusy`).
  - `layout/` — `LoginView.tsx` (owner sign-in + theme/language controls), `Sidebar.tsx` (navigation rail for Overview, Agent Admin, Projects & Conversations, Direct Muses, theme/lang toggles), `InspectorPanel.tsx` (context drawer for Muse telemetry, Gateway `gw://` file paths, or project/conversation details).
  - `chat/` — `Composer.tsx` (prompt input, `chat`/`image`/`video` mode selector, `aspect_ratio`, `count`, `duration_seconds`, `resource_type`, `output_format`, `thread_id`, and up to 4 file attachments ≤ 50 MB), `MarkdownBody.tsx` (markdown & syntax-labeled code block renderer), `MessageBubble.tsx` (owner/agent message bubbles, Gateway resource cards, URL previews).
  - `views/` — `OverviewView.tsx` (fleet KPIs & 10s-polled activity feed), `AgentsAdminView.tsx` (Muse + OpenAI agent registry management & live test), `ProjectView.tsx` (project details, assigned agents, conversation list), `MuseRoom.tsx` (direct 1:1 channel locked until `setup_done = true`), `ConversationRoom.tsx` (unified timeline for `muse_single`, `muse_group`, `openai`, and `mixed` modes), `CinemaFlowCanvas.tsx` (storyboard & media generation studio).
  - `modals/` — `AddMuseWizard.tsx` (2-step Muse creation + canonical v2.0.0 onboarding prompt), `MuseManage.tsx` (rename, rotate token, delete Muse, clear direct history), `OpenAIAgentModal.tsx` (CRUD for OpenAI-compatible endpoints), `ProjectWizard.tsx` (create/edit project & assign agents), `NewConversationModal.tsx` (launch conversation in any of the 4 modes).

---

## 5. Relay Contracts (`/functions/v1/*`)

See [protocol-v2.0.0.md](protocol-v2.0.0.md) for full WebSocket (`/functions/v1/ws`), long-poll (`claim_message`), Gateway file (`upload`, `files/:id`), and Ed25519 patch (`claim_patch`, `submit_patch_result`) specifications.

### Message Signing ([`server/src/relay/crypto.ts`](../server/src/relay/crypto.ts))

Every inserted `relay_messages` row is signed using HMAC-SHA256 (`RELAY_SIGNING_SECRET`) over a deterministic canonical JSON representation (`stableStringify` with sorted keys) of `{ action, expires_at_unix, id, nonce, owner_id, params, recipient }` and verified on claim.

### `submit_result` Contract

- **Request**: WebSocket `submit_result` frame or `POST /functions/v1/submit_result` with `x-relay-token: <token>`:
  ```json
  {
    "message_id": "<uuid>",
    "claim_id": "<uuid>",
    "status": "done",
    "output": {
      "file_paths": ["gw://<uuid>/2026-12-01_14-05-00_output.png"],
      "notes": null,
      "text": "Optional summary or required chat reply"
    },
    "error": null
  }
  ```
- **Validation**:
  - `message.recipient === agent.recipient` (`403 recipient_mismatch` otherwise).
  - `message.status === 'processing'` and `message.claim_id === body.claim_id` (`409 claim_mismatch` otherwise).
  - `claim_expires_at >= now()` (`409 claim_expired` otherwise).
  - Every item in `output.file_paths` (max 8) must be a valid `gw://` path uploaded by the calling agent and bound to the matching `(message_id, claim_id)`.
  - `done` + `chat` requires non-empty `output.text` (≤ 8000 chars).
  - `done` + `image`/`video` requires at least 1 path in `output.file_paths`.
  - `failed` accepts either `error` or `error_code` (e.g., `"out_of_scope"`, ≤ 2000 chars).

---

## 6. Live `relay_muses` Telemetry

The dashboard (`museConnectionInfo` in [`dashboard/src/lib/format.ts`](../dashboard/src/lib/format.ts)) derives connection status from `relay_muses` columns:

| State | Condition | Meaning |
|---|---|---|
| `not_setup` | `!setup_done && !last_claim_at` | Newly created Muse; daemon has never polled `claim_message` yet. Direct room Composer is locked. |
| `reconnecting` | `token_rotated_at > last_claim_at` | Owner rotated the token; waiting for the daemon to poll with the new `RELAY_TOKEN`. |
| `live` | `now - last_claim_at ≤ 3 min` | Daemon is actively connected/polling within the 3-minute live window. |
| `standby` | `3 min < now - last_claim_at ≤ 15 min` | Daemon polled recently (within watchdog interval). |
| `offline` | `now - last_claim_at > 15 min` | No recent `claim_message` / WS heartbeat. |
