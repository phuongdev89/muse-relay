**English** | [Tiếng Việt](setup-guide.vi.md)

# Setup, Deployment & Operations Guide

This guide walks you through setting up **Muse Relay** from scratch, configuring the local SQLite Gateway (`server/`) and React dashboard (`dashboard/`), onboarding agents, and running the local acceptance test suite.

---

## 1. Prerequisites

| Requirement | Notes |
|---|---|
| **Node.js >= 20.11** and **npm** | Required because `server/src/index.ts` and `server/src/env.ts` use `import.meta.dirname` (introduced in Node 20.11). Verify with `node -v`. |
| **Python 3** *(optional)* | Required if you generate Ed25519 patch keys with `scripts/sign-patch.py`. |
| **OpenSSL** *(optional)* | Convenient for generating `RELAY_SIGNING_SECRET` (`openssl rand -hex 32`). |

---

## 2. Environment Setup (`.env`)

Copy [`.env.example`](../.env.example) to `.env` in the repository root:

```bash
cp .env.example .env
```

> Never commit `.env` (it is git-ignored) and never paste secret keys or `RELAY_TOKEN` values into chat, logs, or screenshots.

### Core Environment Variables

| Variable | Default / Required | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port for `server/` (serves `/api/*`, `/functions/v1/*`, `/v1/*`, and `dashboard/dist/` in production). |
| `PUBLIC_BASE_URL` | Optional | Public URL of this gateway (e.g., `https://relay.example.com`), returned by `/api/config` and used for `reference_signed_urls` and onboarding URLs. |
| `OWNER_DISPLAY_NAME` | `Owner` | Display name returned by `GET /api/config` and shown in the dashboard UI. |
| `OWNER_EMAIL` | Recommended | Initial owner email seeded once into `owner_users` when the table is empty. |
| `OWNER_PASSWORD` | Recommended | Initial owner password (or use `OWNER_PASSWORD_HASH` with a pre-hashed `scrypt$<saltHex>$<keyHex>` string). |
| `FILE_STORAGE` | `gateway` | Gateway-native file storage mode (stores `gw://` files under `data/files/`). |
| `FREEZE_SUBMIT` | `false` | Set to `true` during maintenance/cutover to reject new message submissions. |
| `RELAY_DB_PATH` | `data/relay.db` | SQLite WAL database path. |
| `RELAY_SIGNING_SECRET` | Required | HMAC-SHA256 secret (`openssl rand -hex 32`) used to sign `relay_messages`, signed `gw://` URLs, and gateway tokens. |
| `PATCH_PUBLIC_KEY` | Optional | Base64 32-byte Ed25519 public key used by agents to verify maintenance patch manifests. |
| `PATCH_PRIVATE_KEY` | Optional | Ed25519 private key (or store at `PATCH_PRIVATE_KEY_PATH`, defaulting to `data/owner_patch_private.pem`). |

To generate Ed25519 patch keys locally:

```bash
python scripts/sign-patch.py keygen
```

---

## 3. Local Development & Production Build

All root commands are defined in [`package.json`](../package.json):

```bash
# 1. Install dependencies for both server/ and dashboard/
npm run install:all

# 2. Verify TypeScript types across server/ and dashboard/
npm run typecheck

# 3. Start development mode (Express on :3000 + Vite HMR on :5173 with /api proxy)
npm run dev
```

For **production** (single-port mode serving `/api/*`, `/functions/v1/*`, `/v1/*`, and `dashboard/dist/`):

```bash
npm run build
npm start
```

Open `http://localhost:5173` (dev) or `http://localhost:3000` (production) and sign in with your owner email and password.

---

## 4. Using the Dashboard

### 4.1 Onboarding a Muse (`AddMuseWizard`)

1. Open **Overview** or **Agent Admin** and click **Add Muse**.
2. Enter the **Muse Name** and choose its **Routing capabilities** (`chat`, `image`, `video`).
3. Click **Create**. The wizard generates a `recipient` UUID and a 64-hex `RELAY_TOKEN`, computes its SHA-256 hash in the browser, and saves the row into `relay_muses` via `POST /api/muses`.
4. Step 2 displays **two separate panels**:
   - **RELAY_TOKEN Panel**: Copy the token and paste it into the agent's **Secure Vault**. This token is shown **once only** and is never included in the instructions panel.
   - **Canonical Instructions Panel**: Copy or download `.md` and send to your agent so it configures WebSocket (`/functions/v1/ws`), HTTP fallback (`claim_message`, `submit_result`), Gateway file upload/download (`gw://`), and its watchdog schedule.
5. **Initial `setup_done` lock**: Until the agent makes its first authenticated WebSocket connect or `claim_message` poll (`setup_done = true`), its direct room composer remains locked with a waiting banner. Once connected, `setup_done = true` and `last_claim_at` unlock the room automatically.

### 4.2 Rotating Tokens, Renaming, Clearing History & Deleting Muses

- In **Agent Admin** or inside a Muse's room (**Manage ▾** menu):
  - **Rename**: Updates `relay_muses.name` and syncs cached `agent_name` in `relay_project_agents`.
  - **Rotate token**: Generates a new token, updates `token_hash` and `token_rotated_at`. The old token stops working immediately (`401`); the dashboard shows **Reconnecting** until the agent polls with the new token.
  - **Clear history** *(inside direct Muse room)*: Deletes the owner's direct `relay_messages` / `relay_results` for that Muse.
  - **Delete Muse**: Removes the row from `relay_muses` (revoking `claim_message`/`submit_result` immediately) and cleans up project/group memberships.

### 4.3 Configuring OpenAI-Compatible Agents

1. Open **Agent Admin** → **Add OpenAI Agent**.
2. Provide **Name**, **Base URL** (e.g., `https://api.openai.com/v1`), **Model**, **API Key**, and optional **System Prompt**.
3. Click **Test Connection** to verify `/chat/completions` connectivity through `POST /api/openai/test`.

### 4.4 Projects & Conversations

Click **+ New Project** in the left **Sidebar** (`ProjectWizard`), assign any mix of Muse and OpenAI-compatible agents, then create a **Conversation** (`NewConversationModal`) in one of four modes:

| Mode | Behavior |
|---|---|
| `muse_single` | 1:1 thread with one Muse (`chat`, `image`, `video` + up to 4 Gateway file attachments ≤ 50 MB). |
| `muse_group` | Owner-initiated group chat backed by `relay_groups`. `submit_result` fans out replies to other Muse members up to `GROUP_TURN_LIMIT = 12`. |
| `openai` | Server-proxied `POST /api/openai/chat` to one or more OpenAI-compatible agents, stored in local SQLite (`relay_openai_messages`). |
| `mixed` | Broadcasts each owner prompt simultaneously to both Muse Relay agents and OpenAI-compatible agents in a single unified timeline. |

---

## 5. Running Acceptance Tests & Troubleshooting

### 5.1 Running the Local Acceptance Suite

[`scripts/local-acceptance-tests.ts`](../scripts/local-acceptance-tests.ts) verifies the local server, SQLite database, WebSocket/HTTP relay flows, Gateway `gw://` uploads/downloads, and Ed25519 patches in an isolated test environment:

```bash
npm test
```

### 5.2 Troubleshooting

| Symptom | Cause & Fix |
|---|---|
| **API returns `401` / `403 forbidden`** | Check that you signed in with the configured owner account (`OWNER_EMAIL` / `OWNER_PASSWORD`). For agent calls (`claim_message` / `submit_result` / `/functions/v1/ws`), verify `x-relay-token` matches the SHA-256 `token_hash` in `relay_muses`. |
| **Direct Muse composer is locked ("Waiting for Muse setup")** | `relay_muses.setup_done` is still `false`. Confirm the agent has the right `RELAY_BASE_URL` and `RELAY_TOKEN` in its vault and has connected via WS or called `POST /functions/v1/claim_message`. |
| **Verify an agent's `RELAY_TOKEN` hash locally** | Without sending the token over the network, run:<br>`python -c "import hashlib; print(hashlib.sha256(input().encode()).hexdigest())"`<br>and compare the output to `token_hash` in `relay_muses`. |
| **Node error `Cannot read properties of undefined` / `import.meta.dirname` undefined** | Upgrade Node.js to **>= 20.11** (`node -v`). |
