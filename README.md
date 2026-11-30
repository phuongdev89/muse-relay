**English** | [Tiếng Việt](README.vi.md)

# Muse Relay

> Asynchronous command center, OpenAI-compatible Muse gateway, Tool Studio, and signed Ed25519 maintenance relay connecting an owner dashboard with distributed Muse AI agents (each isolated to its own Dropbox root) and OpenAI-compatible endpoints.

Muse Relay lets a single authenticated owner dispatch `chat`, `image`, `video`, and `command` (`/usage`, `/version`) jobs to independent Muse agents, organize agents into **Projects & Conversations** (1:1, `@mention` Muse groups, OpenAI collaborators, or mixed cross-tag workflows), direct multi-scene video productions in **Tool Studio (CinemaFlow)**, expose Muses over an OpenAI-compatible **`/v1/*`** gateway, and push Ed25519-signed prompt migrations across the fleet.

The stack combines a Supabase relay backend (Auth, Postgres, Storage, and 6 Deno Edge Functions) with a **Node.js (>= 20.11) + Express 5 + TypeScript** server with local SQLite (`data/relay.db`) (`server/`) and a **React 18 + Vite 6 + TypeScript** SPA (`dashboard/`).

---

## Quick Start

> **Prerequisites**: **Node.js >= 20.11** (required for `import.meta.dirname` in `server/`), **npm**, **Python 3** (with `cryptography` for `scripts/sign-patch.py`), a **Supabase project**, and on Windows **Git Bash** to run `.sh` scripts. See the full [Setup Guide](docs/setup-guide.md) for step-by-step instructions.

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

> **npm 12+ note (`allowScripts`)**: Both [`server/package.json`](server/package.json) and [`dashboard/package.json`](dashboard/package.json) declare `allowScripts` (`better-sqlite3@12.4.1`, `esbuild@0.28.2`, and `esbuild@0.25.12`) so native addons and binaries build during install. If native modules ever need rebuilding manually on a new Node version or OS, run `npm --prefix server rebuild better-sqlite3`.

For **production** (compiles `server/dist/` and `dashboard/dist/`, then serves `/api/*`, `/v1/*`, `/api/v1/*`, and the built SPA on `PORT`, default `3000`):

```bash
npm run build
npm start
```

Deploy Supabase migrations & Edge Functions, generate Ed25519 patch keys, and run the live acceptance suite:

```bash
# Apply individual additive SQL migrations via Management API (requires SUPABASE_ACCESS_TOKEN)
bash scripts/apply-migration.sh supabase/migrations/<file>.sql

# Deploy all 6 Edge Functions (submit_message, claim_message, submit_result, submit_patch, claim_patch, submit_patch_result)
bash scripts/deploy-functions.sh

# Generate Ed25519 owner patch keys into .env (PATCH_PUBLIC_KEY & PATCH_PRIVATE_KEY)
python scripts/sign-patch.py keygen

# Run live acceptance test suite
bash scripts/acceptance-tests.sh
```

> **Migration note**: The remote project tracks no Supabase CLI migration history when migrations are applied through the Management API, so `supabase db push` would attempt to replay every file. Use `scripts/apply-migration.sh` to apply new additive migrations individually; rollback SQL for `20261128001100_group_rules.sql` lives in [`scripts/rollback-group-rules.sql`](scripts/rollback-group-rules.sql).

---

## Environment Configuration (`.env.example`)

Copy [`.env.example`](.env.example) to `.env` and fill in the required groups:

| Group | Variables | Purpose |
|---|---|---|
| **Supabase** | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_SECRET` (optional HS256 fallback; ES256 verifies via JWKS), `RELAY_DB_PATH` (optional local SQLite path, default `data/relay.db`), `SUPABASE_ACCESS_TOKEN` (CLI/deploy only) | Connects `server/`, `dashboard/` (via `/api/config`), and deploy scripts to Supabase and local SQLite |
| **Owner** | `RELAY_OWNER_ID` | Single authenticated owner UUID allowlist enforced on JWTs |
| **Signing Secret** | `RELAY_SIGNING_SECRET` | HMAC-SHA256 secret used to sign `relay_messages` at submission and verify at claim |
| **Muse Credentials** | `RELAY_TOKEN`, `RELAY_RECIPIENT_ID` | Nyx/test-Muse credential & recipient UUID used by `scripts/acceptance-tests.sh` |
| **Server & Dropbox** | `PORT` (default `3000`), `OWNER_DISPLAY_NAME` (default `Owner`), `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET`, `DROPBOX_REFRESH_TOKEN`, `DROPBOX_ACCESS_TOKEN`, `OWNER_DROPBOX_ROOT` (default `/owner/`) | Express server port, owner display prefix, and direct Dropbox OAuth/API proxy (0 Supabase egress) |
| **Ed25519 Patch Keys** | `PATCH_PUBLIC_KEY`, `PATCH_PRIVATE_KEY` | Ed25519 verifying public key (32-byte raw base64, exposed to onboarding via `/api/config`) and PKCS8 private signing key (also supports `PATCH_PRIVATE_KEY_PATH`, default `data/owner_patch_private.pem`) |

---

## Architecture & Routes

```text
Browser (React 18 + Vite 6 + TypeScript SPA — dashboard/)
    ├──► Express 5 Server (Node.js >= 20.11 + TypeScript — server/) + SQLite (data/relay.db)
    │      ├─ Health & Config:   GET /api/health, GET /api/config (includes patchPublicKey)
    │      ├─ Dropbox Proxy:     GET /api/dropbox/raw, POST /api/dropbox/{upload,temp-link,thumb,distribute}
    │      ├─ OpenAI Proxy:      POST /api/openai/{test,chat}
    │      ├─ Tool Studio:       GET/POST/PATCH/DELETE /api/tools/projects*, /storyboard, /generate
    │      ├─ Patch Migrations:  GET/POST /api/patches/migrations, POST /api/patches/{sync,retry}
    │      ├─ Keys & Usage:      GET/POST/DELETE /api/keys*, GET /api/usage/{summary,relay-summary,logs}
    │      ├─ Muse API Gateway:  /v1/* and /api/v1/* (OpenAI-compatible, Bearer sk-relay-...)
    │      └─ Production SPA:    GET /* (serves dashboard/dist/)
    │
    └──► Supabase (Auth + Postgres + Storage + 6 Deno Edge Functions)
           ├─ Owner Edge Functions (verify_jwt = true):  submit_message, submit_patch
           ├─ Muse Edge Functions  (x-relay-token):      claim_message, submit_result, claim_patch, submit_patch_result
           └─ Postgres (22 additive SQL migrations, RLS owner-only)
```

### Express 5 Routes (`server/src/`)

- **Core**:
  - `GET /api/health` — Liveness probe (`{ ok: true }`).
  - `GET /api/config` — Loads `.env` at runtime (`Cache-Control: no-store`) and returns `{ supabaseUrl, supabasePublishableKey, ownerDisplayName, dropboxConfigured, patchPublicKey }` so `dashboard/dist/` embeds zero secrets.
- **Dropbox Proxy (`server/src/dropbox.ts`)**:
  - `GET /api/dropbox/raw` — Signed-token raw media proxy (`<img>`/`<video>` streaming).
  - `POST /api/dropbox/upload` — Owner JWT; raw `application/octet-stream` up to **50 MB** written under the Muse's `dropbox_root`.
  - `POST /api/dropbox/temp-link`, `POST /api/dropbox/thumb`, `POST /api/dropbox/distribute` — Owner JWT; temporary download links, thumbnails, and cross-Muse Dropbox file copies.
- **OpenAI Proxy (`server/src/openai.ts`)**:
  - `POST /api/openai/test`, `POST /api/openai/chat` — Owner JWT; RLS lookup of `relay_agents_openai`, prepends `system_prompt`, and calls upstream `/chat/completions` server-side.
- **Tool Studio (`server/src/tools.ts`)**:
  - `GET /api/tools/projects`, `POST /api/tools/projects`, `GET /api/tools/projects/:id`, `PATCH /api/tools/projects/:id`, `DELETE /api/tools/projects/:id`
  - `POST /api/tools/projects/:id/storyboard` — Generates a 4–25 scene CinemaFlow JSON storyboard via the project's OpenAI agent.
  - `POST /api/tools/projects/:id/generate` — Dispatches `image` (`count` 1–4) or `video` (`duration_seconds` 5–10) jobs using capability-filtered atomic round-robin Muse rotation, automatically copying cross-Muse `reference_dropbox_paths` when needed.
- **Maintenance Patch Migrations (`server/src/patches.ts`)**:
  - `GET /api/patches/migrations`, `POST /api/patches/migrations`, `POST /api/patches/sync`, `POST /api/patches/retry` — Signs Ed25519 manifests from `.env` (`PATCH_PRIVATE_KEY` / `PATCH_PUBLIC_KEY`, or PEM fallback) and queues sequential migrations across all registered Muses (plus a 60 s background sync loop `startPatchSyncLoop()`).
- **API Keys & Usage (`server/src/apikeys.ts`)**:
  - `POST /api/keys`, `GET /api/keys`, `POST /api/keys/:id/revoke`, `DELETE /api/keys/:id`
  - `GET /api/usage/summary`, `GET /api/usage/relay-summary`, `GET /api/usage/logs` (`days=7|14|30`, `key_id`, `outcome=ok|error`, `limit=1..200`, `offset`).
- **OpenAI-Compatible Muse Gateway (`server/src/gateway.ts` — `/v1/*` and `/api/v1/*`)**:
  - `GET /v1/openapi.json` — Unauthenticated OpenAPI 3.1 spec.
  - `GET /v1/models` — Lists configured Muses by name slug (`muse/<recipient>` accepted as legacy alias).
  - `POST /v1/chat/completions`, `POST /v1/images/generations`, `POST /v1/images/edits` (multipart ≤ 10 MB, no mask), `POST /v1/videos/generations`, `POST /v1/videos/edits`, `GET /v1/videos/generations/:id`.
  - `GET/POST /v1/projects`, `PATCH/DELETE /v1/projects/:id`, `GET/POST /v1/conversations`, `PATCH/DELETE /v1/conversations/:id`, `GET/POST /v1/conversations/:id/messages`.
  - Authenticated via `Authorization: Bearer sk-relay-...`, in-memory rate limit `120 req/min/key`, sync holds up to `300 s` for chat/image.

### Local SQLite (`data/relay.db` — `server/src/db.ts`)

`server/` persists server-private state in SQLite (`WAL` mode, 90-day usage pruning, and nightly snapshots to `data/backups/` keeping 14 backups):

- `relay_api_keys` (snapshot-imported from Supabase at boot, stores SHA-256 `key_hash` + owner-visible `key_secret`)
- `relay_api_usage` (metered `/v1/*` request telemetry)
- `relay_tools`, `relay_tool_runs`, `relay_tool_projects` (Tool Studio projects, serialized state JSON, and atomic `rr_cursors_json` per capability)

### Supabase Edge Functions & Migrations (`supabase/`)

- **6 Active Edge Functions**:
  - `submit_message` (`verify_jwt = true`) — Owner submission (direct recipient or `@mention` group fan-out, HMAC-SHA256 signed).
  - `claim_message` (`verify_jwt = false`, `x-relay-token`) — Muse queue claim, stamps `setup_done`, `last_claim_at`, and realtime `X-Relay-Version` / `X-Patch-Seq` telemetry.
  - `submit_result` (`verify_jwt = false`, `x-relay-token`) — Validates claim lease & `dropbox_root` prefix, records `/usage` & `/version` replies, and fans out `@mention` group chains + Dropbox bridge copies.
  - `submit_patch` (`verify_jwt = true`) — Verifies Ed25519 manifest signature and inserts into `relay_patches`.
  - `claim_patch` (`verify_jwt = false`, `x-relay-token` or legacy `x-patch-token`) — Enforces sequential migration order and Ed25519 signature verification before leasing a patch.
  - `submit_patch_result` (`verify_jwt = false`, `x-relay-token` or legacy `x-patch-token`) — Records patch outcome (`applied` / `failed`) and syncs `relay_version`, `patch_seq`, and `relay_code_sha256` on `relay_muses`.
- **22 Additive SQL Migrations** (`supabase/migrations/20261127000000_relay.sql` → `20261130002000_relay_migrations.sql`):
  - `relay_messages`, `relay_results` (production-frozen for Nyx), `relay_muses` (SHA-256 `token_hash`, caps, heartbeat & version telemetry), `relay_groups` / `relay_group_members` / `relay_group_posts`, `relay_agents_openai` / `relay_projects` / `relay_project_agents` / `relay_conversations` / `relay_openai_messages`, `relay_api_keys` / `relay_api_usage` (frozen Supabase copies), `relay_patches` / `relay_patch_results`, and `relay_migrations`.

---

## Dashboard Capabilities (`dashboard/`)

### Mission Control

- **Dashboard**: KPI totals, daily request/error line chart, Muse relay action breakdown (`chat`, `image`, `video`), top models, and per-key request counts (`7 | 14 | 30` days).
- **Agents**:
  - Fleet KPI strip, search/filter bar (`All | Muse Relay | OpenAI Compatible`), and **`Patches` (`Bản vá`)** button in the page header (`.pane-head`) opening `MigrationsView` (kept out of the sidebar submenu while keeping `Agents` highlighted).
  - **3-Step Add Muse Wizard (`AddMuseWizard.tsx`)**:
    1. **Identity & Capabilities**: Name, Muse owner email (auto-derives `/<email>/`), and routing capabilities (`chat`, `image`, `video`).
    2. **Dropbox Shared Folder Guide**: One-click copy for folder name (`<email>`), full root (`/<email>/`), owner share target, `Can edit` share permission, and Dropbox OAuth scopes (`files.metadata.read`, `files.content.read`, `files.content.write`).
    3. **Canonical Onboarding Instructions & Token**: Top-mounted instruction prompt (`RELAY_VERSION="1.1.1"`, `X-Relay-Version` / `X-Patch-Seq`, `/version` JSON contract, `PATCH_OWNER_PUBLIC_KEY` from `/api/config`, unified `x-relay-token` patch auth) with **Copy** and **Download `.md`**, plus the one-time **`RELAY_TOKEN`** `TokenPanel` at the bottom (modal stays non-dismissable via Escape/backdrop in Step 3).
  - **OpenAI-Compatible Agents**: Add/edit `/chat/completions` endpoints and run live latency/connection probes.
  - **Muse Probes**: Trigger `/usage` (AI quota bar + sidebar progress ring) and `/version` (semver, `patch_seq`, `code_sha256`) directly from Muse cards or `/usage` / `/version` in 1:1 chat.
- **API Keys**: Create, view/copy, revoke, and delete `sk-relay-...` keys.
- **API Docs**: Copy-ready `curl` examples pre-filled with your current origin and active API key.
- **Request History**: Paginated `/api/usage/logs` table filtered by day window, API key, and outcome (`ok` / `error`).

### Tool Studio

- **Fixed-Tool Parent Menu**: `Tool Studio` in `Sidebar.tsx` lists registered tools (`CinemaFlow`) and automatically collapses the desktop sidebar (`railCollapsed`) upon entry so the canvas gets maximum horizontal space.
- **Per-Tool Project History (`StudioView.tsx`)**: Displays saved projects, topic/scene summary, assigned OpenAI agent, and participating Muses with capability tags.
- **Mandatory Agent Validation (`ToolProjectModal.tsx`)**: Every project requires **1 OpenAI Agent** (storyboard director) and **>= 1 Muse** (media workers), warning if selected Muses lack `cap_image` or `cap_video`.
- **Capability-Based Round-Robin Rotation**: Generating **x1 / x2 / x3 / x4** frame candidates or videos distributes jobs atomically across capable Muses in the project (`cap_image` for frames, `cap_video` for clips) and copies cross-Muse references automatically.
- **CinemaFlow (`CinemaFlowCanvas.tsx`)**: Top-to-Bottom genealogy storyboard canvas with global image/video config nodes, up to 2 character reference images, AI storyboard planning + JSON import/export, per-scene branch/start/end/video nodes, exact visual continuity reuse (`S(n-1)` End Frame → `S(n)` Start Frame), and auto-sequential / batch video rendering.

---

## Ed25519 Maintenance Patch Channel & `scripts/sign-patch.py`

All Muses authenticate to the maintenance patch channel (`claim_patch` / `submit_patch_result`) using their existing **`RELAY_TOKEN`** (`x-relay-token`, no separate per-Muse `PATCH_TOKEN` required) and verify every manifest signature using the shared Ed25519 **`PATCH_OWNER_PUBLIC_KEY`** (`PATCH_PUBLIC_KEY`).

[`scripts/sign-patch.py`](scripts/sign-patch.py) manages `.env`-backed Ed25519 keys (`PATCH_PUBLIC_KEY` and `PATCH_PRIVATE_KEY`) and enforces canonical sorted-key, integer-only JSON serialization matching [`supabase/functions/_shared/patch.ts`](supabase/functions/_shared/patch.ts) byte-for-byte:

```bash
# Generate Ed25519 keypair into .env and print the Muse update prompt
python scripts/sign-patch.py keygen [--force] [--out-private data/owner_patch_private.pem]

# Print the raw 32-byte base64 public key + Muse update prompt from .env
python scripts/sign-patch.py public

# Sign a manifest JSON file -> {manifest, signature} + Muse update prompt
python scripts/sign-patch.py sign --manifest path/to/manifest.json [--out signed.json]

# Verify a manifest JSON file against PATCH_PUBLIC_KEY (from .env or --public-key)
python scripts/sign-patch.py verify --manifest path/to/manifest.json --signature "<base64>"
```

Each `keygen`, `public`, and `sign` run outputs a ready-to-send **Muse Public Key Update Prompt** (`PATCH_OWNER_PUBLIC_KEY=<base64>`) for updating existing Muses' Secure Vaults when keys are first provisioned or rotated.

---

## Folder Structure

```text
package.json                       Root scripts: install:all, dev, build, start, typecheck
.env.example                       Annotated template for Supabase, Owner, Signing, Muse, Dropbox & Patch env vars
README.md                          Project documentation (English)
README.vi.md                       Project documentation (Tiếng Việt)
docs/
  ├─ README.md                     Documentation index (EN + VI)
  ├─ setup-guide.md                Setup, deployment, dashboard & troubleshooting guide (EN)
  ├─ setup-guide.vi.md             Setup, deployment, dashboard & troubleshooting guide (VI)
  ├─ architecture.md               Architecture, schemas, Edge Function contracts & security invariants
  ├─ examples/
  │  └─ submit-example.ts          TypeScript client example invoking submit_message
  └─ muse-handbook/
     ├─ chapter-1.md               Owner-side Muse architecture & invariants dossier (EN)
     ├─ chapter-1.vi.md            Owner-side Muse architecture & invariants dossier (VI)
     ├─ chapter-2.md               Owner-side Muse field notes & casebook (EN)
     └─ chapter-2.vi.md            Owner-side Muse field notes & casebook (VI)
server/                            Node.js (>= 20.11) + Express 5 + TypeScript backend
  ├─ package.json                  Scripts: dev, typecheck, build, start (+ allowScripts for better-sqlite3 & esbuild)
  ├─ tsconfig.json                 TypeScript NodeNext config (src/ → dist/)
  └─ src/
     ├─ index.ts                   Express 5 app, /api/health, /api/config, /api/dropbox/*, /api/openai/*, static SPA
     ├─ env.ts                     Runtime .env loader, URL/Dropbox root validators & Patch key paths
     ├─ auth.ts                    requireOwnerAuth middleware (Supabase JWT + RELAY_OWNER_ID)
     ├─ db.ts                      Local SQLite store (data/relay.db), boot backfill, 90d pruning & nightly backups
     ├─ dropbox.ts                 Dropbox OAuth refresh cache + raw/upload/temp-link/thumb/distribute handlers
     ├─ openai.ts                  /api/openai/{test,chat} proxy (RLS lookup + system_prompt)
     ├─ tools.ts                   /api/tools/projects* CRUD, storyboard director & round-robin Muse generation
     ├─ patches.ts                 /api/patches/* Ed25519 migration signing, fleet sync loop & retry endpoints
     ├─ apikeys.ts                 /api/keys* CRUD + /api/usage/{summary,relay-summary,logs}
     ├─ gateway.ts                 /v1/* and /api/v1/* OpenAI-compatible Muse gateway + /v1/openapi.json
     └─ supabase.ts                Supabase PostgREST helpers (owner JWT RLS & service role)
dashboard/                         React 18 + Vite 6 + TypeScript SPA (EN/VI, Dark/Light)
  ├─ index.html                    Entrypoint with pre-paint theme & language boot script
  ├─ package.json                  Scripts: dev, typecheck, build, preview (+ allowScripts for esbuild)
  ├─ tsconfig.json                 Frontend TypeScript config
  ├─ vite.config.ts                Dev server proxy (/api → VITE_API_ORIGIN or http://127.0.0.1:3000)
  └─ src/
     ├─ main.tsx                   Calls loadRuntimeConfig() and initSupabase() before mount
     ├─ App.tsx                    Root state, hash routing, auto-collapsing studio rail, 10s fleet polling
     ├─ types.ts                   Shared domain types (Muses, Projects, CinemaFlow, Migrations, ConsoleTab)
     ├─ vite-env.d.ts              Vite environment type declarations
     ├─ lib/
     │  ├─ api.ts                  Supabase REST, Edge Functions, /api/{dropbox,openai,tools,patches,keys,usage}
     │  ├─ config.ts               Fetches runtime config (incl. patchPublicKey) from GET /api/config
     │  ├─ dropbox.ts              Dropbox root normalization (/email/), file kind & size helpers
     │  ├─ format.ts               ownerState, summarizeMuseFleet, museConnectionInfo telemetry
     │  ├─ i18n.ts                 EN/VI translation dictionary & hook (localStorage: muse_relay_lang)
     │  ├─ instructions.ts         Canonical v1.1.1 onboarding instruction builder for new Muses
     │  ├─ mentions.ts             @mention parsing & highlight helpers for group chats
     │  ├─ reads.ts                Local read-cursor tracking for unread conversation dots
     │  ├─ sha256.ts               Browser SHA-256 helper
     │  ├─ studioTools.ts          Fixed Tool Studio registry (CinemaFlow metadata)
     │  ├─ supabase.ts             Lazy-initialized Supabase browser client
     │  ├─ theme.ts                Dark/Light theme state hook (localStorage: muse_relay_theme)
     │  └─ uuid.ts                 Client UUID v4 generator
     ├─ components/
     │  ├─ chat/
     │  │  ├─ Composer.tsx         Multi-mode composer (chat/image/video, attachments, reply quote)
     │  │  ├─ MarkdownBody.tsx     Markdown message renderer
     │  │  ├─ MessageBubble.tsx    Owner/Muse chat bubble, resource cards & URL previews
     │  │  ├─ ResourcePreview.tsx  Dropbox image/video/document preview modal & inline cards
     │  │  ├─ UsageBar.tsx         AI quota usage bar
     │  │  └─ previewKind.ts       Media preview type classifier
     │  ├─ common/
     │  │  ├─ CapsPicker.tsx       Muse capability toggle pills (chat/image/video)
     │  │  ├─ Icons.tsx            SVG icon components
     │  │  ├─ MarqueeText.tsx      Overflowing label marquee helper
     │  │  ├─ TokenPanel.tsx       One-time RELAY_TOKEN display & copy panel
     │  │  ├─ charts.tsx           LineChart, BarChart & HBarChart components
     │  │  └─ ui.tsx               Modal, Chip, ErrorMsg, LangToggle, ToastHost & copyText
     │  ├─ layout/
     │  │  ├─ InspectorPanel.tsx   Context-aware right inspector drawer
     │  │  ├─ LoginView.tsx        Owner Supabase sign-in view
     │  │  └─ Sidebar.tsx          Left navigation rail (Overview, Mission Control, Tool Studio, Projects, Muses)
     │  ├─ modals/
     │  │  ├─ AddMuseWizard.tsx    3-step Muse onboarding wizard (Identity → Dropbox guide → Instructions & Token)
     │  │  ├─ MuseManage.tsx       Edit Muse, rotate RELAY_TOKEN, clear history & delete dialogs
     │  │  ├─ NewConversationModal.tsx Create 1:1 / Muse Group / OpenAI / Mixed conversations
     │  │  ├─ OpenAIAgentModal.tsx Create/edit OpenAI-compatible agent dialog
     │  │  ├─ ProjectWizard.tsx    Create/edit conversation project dialog
     │  │  └─ ToolProjectModal.tsx Create/edit Tool Studio project (1 OpenAI + >=1 Muse validation)
     │  └─ views/
     │     ├─ AgentsAdminView.tsx  Muse & OpenAI agent cards, KPIs, /usage & /version probes
     │     ├─ ApiDocsView.tsx      Live curl reference for /v1/* endpoints
     │     ├─ ApiLogsView.tsx      Paginated /api/usage/logs viewer
     │     ├─ CinemaFlowCanvas.tsx Genealogy storyboard canvas, x1-x4 generation & auto-sequential runner
     │     ├─ CinemaFlowCanvas.css Canvas node, edge & toolbar styles
     │     ├─ ConsoleView.tsx      Mission Control container (Dashboard, Agents + Patches header, Keys, Docs, Logs)
     │     ├─ ConversationRoom.tsx Group / OpenAI / Mixed conversation timeline & cross-tag dispatcher
     │     ├─ MigrationsView.tsx   Ed25519 fleet migration publisher, progress cards & history
     │     ├─ MuseRoom.tsx         Direct 1:1 Muse chat room with drag-drop Dropbox uploads
     │     ├─ OverviewView.tsx     Fleet overview & recent activity feed
     │     ├─ ProjectView.tsx      Project workspace & conversation list
     │     ├─ StudioView.tsx       Tool Studio project history & canvas launcher
     │     └─ StudioView.css       Tool Studio grid & modal styles
     ├─ dev/
     │  ├─ MockApp.tsx             Offline mock UI harness for QA
     │  └─ fixtures.ts             Mock fixtures for MockApp
     └─ styles/
        ├─ tokens.css              Dark/Light design tokens
        └─ app.css                 Global application styles
supabase/
  ├─ config.toml                   JWT flags (submit_message & submit_patch=true; claim/result=false)
  ├─ README.md                     Detailed Vietnamese Supabase specification
  ├─ functions/
  │  ├─ _shared/
  │  │  ├─ dropbox.ts              Edge Dropbox copy bridge helper
  │  │  ├─ patch.ts                Ed25519 canonical verification & x-relay-token patch auth
  │  │  └─ relay.ts                HMAC-SHA256 signing, SHA-256 lookup, validation & group fan-out
  │  ├─ submit_message/index.ts    Owner message submission (direct or group fan-out)
  │  ├─ claim_message/index.ts     Muse poll/claim + X-Relay-Version / X-Patch-Seq heartbeat
  │  ├─ submit_result/index.ts     Muse completion + /version & /usage capture + group chain routing
  │  ├─ submit_patch/index.ts      Signed Ed25519 patch submission
  │  ├─ claim_patch/index.ts       Sequential Muse patch claim
  │  └─ submit_patch_result/index.ts Patch result recording & Muse version sync
  └─ migrations/                   22 strictly additive SQL migrations:
     ├─ 20261127000000_relay.sql
     ├─ 20261127000100_relay_chat.sql
     ├─ 20261127000200_recipient_hash.sql
     ├─ 20261127000300_relay_muses.sql
     ├─ 20261127000400_relay_groups.sql
     ├─ 20261127000500_relay_muses_last_claim.sql
     ├─ 20261127000550_relay_projects.sql
     ├─ 20261127000600_cleanup_legacy_and_owner_delete.sql
     ├─ 20261127000700_muse_connection_state.sql
     ├─ 20261127000800_relay_muses_email_owner.sql
     ├─ 20261127000900_relay_muses_caps.sql
     ├─ 20261128001000_backfill_group_thread_id.sql
     ├─ 20261128001100_group_rules.sql
     ├─ 20261129001200_conv_prompt_attachments_reply.sql
     ├─ 20261129001300_api_v1.sql
     ├─ 20261129001400_group_openai_cross_tag.sql
     ├─ 20261129001500_openai_claimed_at.sql
     ├─ 20261129001600_api_key_secret.sql
     ├─ 20261130001700_relay_action_command.sql
     ├─ 20261130001800_relay_muses_version.sql
     ├─ 20261130001900_relay_patches.sql
     └─ 20261130002000_relay_migrations.sql
scripts/
  ├─ acceptance-tests.sh           Live end-to-end acceptance test suite
  ├─ apply-migration.sh            Applies one SQL migration via Supabase Management API
  ├─ deploy-functions.sh           Deploys all 6 Edge Functions using .env
  ├─ rollback-group-rules.sql      Reverse of migration 20261128001100
  └─ sign-patch.py                 Ed25519 keygen, public, sign & verify CLI backed by .env
```

---

## Documentation

- [`docs/README.md`](docs/README.md) — Documentation index (English & Vietnamese).
- [`docs/setup-guide.md`](docs/setup-guide.md) — Step-by-step setup, deployment, dashboard usage, acceptance tests & troubleshooting ([Vietnamese version](docs/setup-guide.vi.md)).
- [`docs/architecture.md`](docs/architecture.md) — System architecture, Express routes, React modules, Supabase schema/RLS, Muse contracts, and telemetry.
- [`supabase/README.md`](supabase/README.md) — Detailed Vietnamese Supabase schema, Muse contract, and operations spec.
- [`docs/examples/submit-example.ts`](docs/examples/submit-example.ts) — Client example for `submit_message`.
- [`.env.example`](.env.example) — Annotated environment variable template.
