**English** | [Tiếng Việt](README.vi.md)

# Muse Relay

> Asynchronous command center, OpenAI-compatible agent gateway, Tool Studio, and signed Ed25519 maintenance relay connecting an owner dashboard with distributed AI agents via WebSocket, HTTP Long-Poll, and Gateway-native (`gw://`) file transport on a single host.

Muse Relay lets a single authenticated owner dispatch `chat`, `image`, `video`, and `command` (`/usage`, `/version`) jobs to independent agents, organize them into **Projects & Conversations** (1:1, `@mention` agent groups, OpenAI collaborators, or mixed cross-tag workflows), direct multi-scene video productions in **Tool Studio (CinemaFlow)**, expose agents over an OpenAI-compatible **`/v1/*`** gateway, and push Ed25519-signed prompt migrations across the fleet.

The stack runs on a **Node.js (>= 20.11) + Express 5 + TypeScript** server (`server/`) backed by local **SQLite WAL** (`data/relay.db`) and local Gateway file storage (`data/files/`), paired with a **React 18 + Vite 6 + TypeScript** SPA (`dashboard/`).

---

## Quick Start

> **Prerequisites**: **Node.js >= 20.11** (required for `import.meta.dirname` in `server/`), **npm**, and **Python 3** (with `cryptography` for `scripts/sign-patch.py`). See [Setup Guide](docs/setup-guide.md) for full details.

```bash
# 1. Configure environment variables (see .env.example)
cp .env.example .env

# 2. Install dependencies for both server/ and dashboard/
npm run install:all

# 3. Verify TypeScript types across server/ and dashboard/
npm run typecheck

# 4. Run development mode (Express on :3000 + Vite HMR on :5173 with /api proxy)
npm run dev
```

For **production** (compiles `server/dist/` and `dashboard/dist/`, then serves `/api/*`, `/functions/v1/*`, `/v1/*`, `/api/v1/*`, and the built SPA on `PORT`, default `3000`):

```bash
npm run build
npm start
```

Run the local end-to-end acceptance test suite (spawns isolated Express + SQLite + WebSocket servers):

```bash
npm test
```

Dashboard accounts are managed under **Mission Control → Users** (`/agents/users`). Existing accounts remain **Admin**. Admins can create accounts, reset passwords, change roles, and disable or delete accounts. New accounts default to **User** and share the administrator's dashboard workspace. Users can use dashboard projects, conversations, and tools, but cannot access Mission Control, runtime settings, agent administration, API keys, patches, or request logs. These restrictions are enforced by the server as well as navigation. Account access changes revoke existing sessions; the original workspace owner cannot be disabled, demoted, or deleted.

Run the isolated account/authorization regression suite after building the server:

```bash
npm --prefix server run build
npm run test:rbac
```

---

## Environment Configuration (`.env.example`)

Copy [`.env.example`](.env.example) to `.env` and configure:

| Variable | Purpose |
|---|---|
| `PORT`, `PUBLIC_BASE_URL`, `OWNER_DISPLAY_NAME` | HTTP/WS port (default `3000`), public gateway URL for `/api/config` & CSRF checks, and owner display name |
| `OWNER_EMAIL`, `OWNER_PASSWORD` / `OWNER_PASSWORD_HASH` | Initial owner account seeded once into `owner_users` when the DB is empty |
| `FILE_STORAGE`, `FREEZE_SUBMIT`, `RELAY_DB_PATH` | Gateway file storage (`gateway`), maintenance submit freeze (`false`), and SQLite path (default `data/relay.db`) |
| `RELAY_SIGNING_SECRET` | HMAC-SHA256 secret signing `relay_messages`, signed file URLs (`/functions/v1/files/:id`, `/api/files/:id`), and resource URLs |
| `PATCH_PUBLIC_KEY`, `PATCH_PRIVATE_KEY` | Ed25519 keypair (or `PATCH_PRIVATE_KEY_PATH`) for signing and verifying maintenance patch manifests (`python scripts/sign-patch.py keygen`) |
| `RELAY_OWNER_ID` *(optional)* | Optional single-owner UUID allowlist |

---

## Architecture & Routes

```text
Browser (React 18 + Vite 6 + TypeScript SPA — dashboard/)
    └──► Express 5 Server (Node.js >= 20.11 + TypeScript — server/) + SQLite WAL (data/relay.db) + Files (data/files/)
           ├─ Auth & Config:      /api/health, /api/config, /api/auth/*
           ├─ Owner Relay API:    /api/muses*, /api/groups*, /api/projects*, /api/conversations*, /api/messages/submit
           ├─ Agent Endpoints:    GET /functions/v1/ws (WebSocket), POST /functions/v1/{claim_message,submit_result,claim_patch,submit_patch_result,upload}, GET /functions/v1/files/:id
           ├─ Resource Proxy:     GET /api/resources/raw, POST /api/resources/{upload,temp-link,thumb,distribute}, POST /api/files/upload, GET /api/files/:id
           ├─ OpenAI Proxy:       POST /api/openai/{test,chat}
           ├─ Tool Studio:        /api/tools/projects*, /storyboard, /generate
           ├─ Patch Migrations:   /api/patches/{migrations,sync,retry}
           ├─ Keys & Usage:       /api/keys*, /api/usage/{summary,relay-summary,logs}
           ├─ OpenAI Gateway:     /v1/* and /api/v1/* (Bearer sk-relay-...)
           └─ Static SPA:         GET /* (serves dashboard/dist/ in production)
```

### Agent Contract Highlights (v2.0.0)
- **Hybrid Transport**: Primary WebSocket (`GET /functions/v1/ws` with `x-relay-token`, `X-Relay-Version`, `X-Patch-Seq`, 30s native ping/pong, instant message & patch push, bounded reconnect drain) + HTTP POST fallback (`claim_message` / `claim_patch` supporting `wait_seconds: 0..25` long-poll).
- **Gateway-Native Files (`gw://<uuid>/<filename>`)**:
  - Agent outputs upload to `POST /functions/v1/upload` (octet-stream, multipart, or JSON base64, up to `100 MiB`), **bound strictly** to an active claimed `message_id` + `claim_id` and deduplicated by server-computed `(message_id, claim_id, filename, sha256)`.
  - `submit_result` validates every path in `output.file_paths` belongs to the calling agent's exact `message_id` + `claim_id`.
  - Reference inputs are delivered via `params.reference_file_paths` + 1-hour HMAC `message.reference_signed_urls` (`GET /functions/v1/files/:id` with `Range` support).
- **2-Phase Graceful Shutdown**: On `SIGTERM` / `SIGINT`, new claims return `503 server_shutting_down`, in-flight `submit_result` / `submit_patch_result` completions are accepted during `SHUTDOWN_GRACE_MS` (default `15000`), then WS and SQLite WAL close cleanly.

---

## Documentation

- [`docs/README.md`](docs/README.md) — Documentation index (EN & VI).
- [`docs/protocol-v2.0.0.md`](docs/protocol-v2.0.0.md) — Protocol v2.0.0 wire specification (WebSocket, Long-Poll, `gw://` upload binding, and `/version`).
- [`docs/patches/v2.0.0/muse.md`](docs/patches/v2.0.0/muse.md) — Single generic v2.0.0 manual upgrade prompt template.
- [`docs/setup-guide.md`](docs/setup-guide.md) — Setup, Docker deployment, and troubleshooting ([Vietnamese](docs/setup-guide.vi.md)).
- [`docs/architecture.md`](docs/architecture.md) — Architecture, SQLite schema, routes, and security invariants.
- [`docs/examples/submit-example.ts`](docs/examples/submit-example.ts) — Example message submission client.
