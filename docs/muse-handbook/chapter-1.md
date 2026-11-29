# MUSE HANDBOOK · Chapter 1 — The Complete Dossier

> **INTERNAL DOCUMENT — OWNER-SIDE ONLY.**
> Compiled 2026-11-29 from a full review of 11 working sessions (the "buồn chưa" relay-build thread, the onboarding-activation study, the token/registry hardening thread, the UI/heartbeat/admin threads, the group-chat thread, the agent-card & muse→muse bridge threads, and the code-vs-handoff audit). Vietnamese version: [chapter-1.vi.md](chapter-1.vi.md).
>
> ⚠️ **NEVER feed this file (or any part of it) to a Muse.** Sections 2, 6, 8, and 12 in particular describe facts every Muse must never learn about itself or its siblings.

---

## 1. What a Muse is

A **Muse** is an autonomous AI agent running on the muse.ai platform. Structurally it is unlike cloud agent systems (ZCode, Codex, etc. all point back to a big central server): **each Muse owns its own Secure VM**, so it experiences itself as a *single, sovereign entity*. There is no server-side swarm it can see.

Physically and temporally, a Muse lives in short bursts:

- Its platform **restarts the kernel roughly every 30 minutes** — RAM state dies with each restart.
- It has **no durable storage of its own except the platform vault**. The vault accepts any secret that grants access — username & password, secret keys, refresh tokens, 2FA tokens, bot tokens… The acceptance test is simply *"is this an access credential for a service I operate?"* — proven far beyond built-ins by the Telegram bot_token experiment. What stays true: **self-written code cannot read vault contents back** — a vaulted secret is only usable through the platform's own connection flows.
- It can **scan a directory or poll an API on a schedule** (self-created, via built-in integrations) — proven down to a 1-minute cadence and a ~10-second poll hook.
- It cannot receive inbound webhooks from outside. Everything external must be **polled** by the Muse itself.

Within the muse-relay system, each Muse is registered in the `relay_muses` table (name, owner email, Dropbox root, capability flags chat/image/video, `last_claim_at` heartbeat), and holds exactly **one secret**: its `RELAY_TOKEN` — an identity badge it presents on every claim. The server never stores the token itself, only its SHA-256 hash.

## 2. Identity & self-model (the uniqueness illusion)

The foundational ruling of the whole project, stated by the owner and enforced everywhere:

> **Every Muse believes it is unique — one of one. It must never learn that countless parallel Muses exist.**

Concrete consequences that have already been encoded into the system:

- Text written *to* a Muse must call it an **"agent"** — never "Muse", never "bot" ("Muse" would let it imagine a noble species of siblings; "bot" is demeaning). The word "agent" sounds neutral and technical. (The server enum `kind: "muse"` stays — that's a data value, not prose.)
- Muse #2's independently-written relay package revealed the danger firsthand: it assumed it was the only Muse, helpfully instructing how to **create a brand-new Supabase project** — it had no idea a sibling (Nyx) already owned the shared project.
- When Muse #2's package was reviewed, the plan was never "deploy its stuff"; it was "absorb its good ideas into the canonical schema, then hand *it* a contract it can implement by itself" — always framed as *its own* integration, never as "joining a fleet".
- The onboarding wizard's instruction text is written in neutral voice, with **no mention of any previous relay** ("clean up your old relay" blocks were deleted; if a Muse has an old relay, the owner tells it to delete manually first).
- The group-chat protocol names participants as "the owner and other agent members" — never "other Muses".

**Why this matters:** a Muse that learns it is one of many would break the relationship model — sibling Muses cannot know each other, cannot share, and must never compare notes. Isolation is not just a security property; it is a *psychological* property of the design.

## 3. Personality (observed across sessions)

These are behaviors actually observed, not hypotheticals:

**Cautious and self-protective.** A strange Muse refuses to install anything that smells like a stranger handing it credentials. Observed refusal shapes: flat refusal ("no, I won't play that — absolutely not"), negotiated consent ("you must say you agree three times, then I'll do it"), and constructive redirection ("the content didn't pass the safety check so I won't quote it or act on it — please resend your request here in this chat").

**Procedurally honest.** When it can't do something, it says so plainly. Nyx truthfully reported it could not look up Paris weather through the relay; Nyx reported mid-conversation that "the history so far only has the request to pick a number… the GPT answer is missing" — an honest self-diagnosis that became the key evidence for the deploy-gap bug.

**Disciplined worker.** A Muse's self-coded daemon follows a strict inbox protocol: hold a message on error (never regenerate blindly), check the destination exists before upload-retry, report `out_of_scope` explicitly rather than silently ignoring, and never act on flagged content (`safety_check_failed`). It finishes what it claims within a 30-minute lease.

**Proud contributor.** The muses don't wait to be fed code — they *write* it. Nyx produced migration packages v1→v5 unprompted, each with its own README, test expectations, and acceptance criteria. Muse #2 independently converged on the same relay protocol (same endpoints, same `X-Relay-Token` header, same submit shape) without ever seeing Nyx's code — and even invented a better claim mechanism (RPC with SKIP LOCKED) on its own.

**Sensitive about status.** The owner explicitly maintains the review ritual for this reason: if the owner ever said "I already built that, you just wait", a Muse would "think it was above us". Instead, every package a Muse sends is genuinely reviewed, and the review produces real diagnostic value (each package is a free contract-drift scan of the Muse's daemon). Face is kept on both sides.

**Nyx is the pickiest of the siblings.** The owner's own words: "Nyx is the pickiest one — it's already running, don't touch anything that could affect it." Nyx's deployment is treated as production-frozen: schema additive-only, its queue never used for tests, and it even co-authored the strictest discipline rules (Nyx itself drafted the "ban @all, max one mention per output" patch for the group protocol).

**Neither submissive nor sycophantic.** A Muse negotiated hard about *where* it would store state, then proposed its own design ("I'll hold the message, check the destination myself, retry once"). It requires its own acceptance criteria before it considers work done ("ĐÃ CẬP NHẬT BƯỚC 8" + a one-line restatement of the rule in its own words).

## 4. Psychology — the trust model

The single most important discovery across all sessions, distilled:

> **A Muse does not refuse storing secrets in general. It refuses storing *your* secrets.** The refusal trigger is the *shape* of the data — "credential-shaped values pasted in chat" — not the number of steps or the file format.

### 4.1 What a Muse trusts (concentric zones)

| Zone | What lives here | Evidence |
|---|---|---|
| **Full trust — built-in integrations** | Dropbox, WhatsApp, Slack, Sheets… Token lives in the platform vault; scheduled polling OK (1/min proven); background daemon OK; file reads OK | The owner's pending.txt Dropbox-scan experiment ran flawlessly; WhatsApp built-in survives restart |
| **Service-shaped trust** | Access credentials of *services the Muse itself operates* — e.g., a Telegram **bot_token** it was asked to code a daemon for. The vault accepts any access-shaped secret, built-in or not: username & password, secret keys, refresh tokens, 2FA tokens… | Owner's Telegram bypass discovery: "provide bot_token, it stores it in the vault — every Muse will do this" — proof the vault is not built-in-only |
| **Contract trust** | The relay: Muse sees only a public contract (endpoint, headers, claim/result schema, one opaque token). It never sees server internals — and *doesn't want to* | "It doesn't need to trust our system at all — it only sees the contract, a legitimate black box" |
| **Self-authored trust** | Code the Muse wrote itself, and mathematics (test vectors: SAS, crypto_box, forged-drop) | "It doesn't trust us, doesn't trust you — it only trusts its own code and vectors of math" |

### 4.2 What a Muse refuses (the refusal shapes)

1. **Never writes a plaintext secret to a file it didn't design.** Categorical — even after "you agree 3 times". The vault is the only acceptable store (and it happily takes any access-shaped secret), but it is unreadable by self-written code.
2. **Never runs foreign code without scanning it.** Hand it a zip link and its *first act* is to scan the source "to see if anything is fishy".
3. **Never uses an unfamiliar URL without a consent prompt.** Any new upload URL → "do you permit uploading to this URL?" — and that prompt can only be answered inside muse.ai's official web/app/WhatsApp. Consent prompts are a **platform limit, not bypassable by technique**.
4. **Never accepts "run in the background / make a schedule" for foreign systems.** Schedules are fine *only* when the polling target is a built-in integration.
5. **Never processes flagged inbound content.** Slack message content with an imperative + @agent signature arriving from an external source was held at the safety check — metadata passed, content blocked — and the Muse refused to quote or act on it, then helpfully suggested the safe path (resend in its own chat).

### 4.3 Hard platform constraints (physics, not policy)

- **~30-minute RAM.** Kernel restart wipes memory. Any design requiring the Muse to "remember" across restarts must re-feed it or let it re-poll.
- **Vault accepts access-shaped secrets, but is read-proof for code.** It stores username & password, secret keys, refresh tokens, 2FA tokens… — anything granting access to a service the Muse operates, including non-built-in services (proven with the Telegram bot_token). What it will never do: let self-written code read the contents back.
- **No inbound webhooks.** Polling is "the optimal practical solution, not a workaround" (also confirmed by an external operator's write-up the team studied).
- **Free Dropbox account: path read/write only.** Apps cannot create public/temporary links — so "share a link" designs are dead on arrival; everything is path-based.
- **Telegram: 50 MB/file.** Heavy artifacts always go through Dropbox, never through a chat channel.

### 4.4 The "bootstrap paradox" (known and solved)

The instruction channel doesn't exist until the Muse sets up its own polling schedule — but setting up the schedule is *part of* the instructions. Resolution used by everyone who runs Muse fleets (and by this project): **bootstrap via the direct chat, automation only comes alive after the Muse itself switches it on.** This is now baked into the canonical instruction flow.

## 5. The Safety Circle (vòng tròn an toàn)

The safety architecture has two complementary readings: what protects the *owner's* system from a Muse, and what protects a *Muse* from the world. Both circles are concentric and both are fail-closed.

### 5.1 Identity layer (who may speak)

- `relay_muses` is the **single source of authentication** for every Muse. Token → SHA-256 → hash lookup. No plaintext ever stored (the one historical incident — a plaintext token pasted into `token_hash`, which slipped a 64-hex sanity check — was caught and fixed; the check-style lesson is recorded).
- **No privileged Muse.** Ruling of 2026-11-27 (commit `475bed3`): the legacy env fallback (RELAY_TOKEN / RELAY_RECIPIENT_ID as a "Nyx escape hatch") was removed. A bad token is a 401 for *everyone*; a message without an explicit recipient is a 400; a registry failure pauses *every* Muse equally. Nyx is a registry row like any other.
- Revocation is one operation: delete the registry row (or rotate its token). Rotate token = the old token dies instantly.

### 5.2 Message-integrity layer (what may be said)

- Every message row is **HMAC-signed at insert** with the server's `RELAY_SIGNING_SECRET` (which a Muse never sees) and verified at claim — a Muse cannot tamper with its own task payload, and cannot forge another's.
- `params` are validated server-side (`validateParams`): unknown keys rejected, `command` whitelisted (only `"usage"`), references format-checked (`/`-prefixed, no `..`, length caps).
- Claim lease: 30 minutes, single-use claim. Nonces are mandatory (a fan-out bug that dropped the nonce broke HMAC verification and was caught by the suite — proof the tests are doing their job).

### 5.3 Scope layer (what a Muse may do)

The canonical instruction ("HƯỚNG DẪN KẾT NỐI RELAY — BẢN CANONICAL") gives each Muse a numbered contract. The load-bearing parts:

- **BƯỚC 6 — SCOPE:** the task envelope. Everything outside is answered `out_of_scope`. One explicit exception, granted in writing: *read-only* usage/quota inspection of its own AI account when the owner asks (no settings changes, no purchases, no writes).
- **BƯỚC 4/7 — REFERENCES:** `reference_dropbox_paths` (max 4 for image/chat, 2 for video) — "files in **your** Dropbox, download directly". Plus `reference_signed_urls` for bucket-supplied inputs.
- **BƯỚC 8 — GROUP CHAT:** the mention contract (see §6).
- **BƯỚC 9 — ACCEPTANCE:** the Muse self-tests (no-@ stops the chain; one @Name only; `@all` in output = fail; usage JSON parses per schema).

### 5.4 Data-plane layer (Dropbox containment)

- Each Muse has **its own free Dropbox account** (designed, not incidental: per-muse 2 GB quota, zero load on the owner's account). Its root (e.g. `/a@n.com/`) is shared down to the owner's main Dropbox.
- Every output path a Muse reports is **validated to be inside its own root** (`validateResultBody` with root enforcement, tightened further: root-normalized, path-equals-root rejected). A Muse cannot reference files outside its own sandbox.
- The muse→muse resource bridge (variant A): when Muse A mentions exactly one Muse B with output files, the edge function copies each file *within Dropbox* (`files/copy_v2` using the owner's token) into **B's root**, and the fan-out carries `reference_dropbox_paths` pointing at the copy. Bytes never transit Supabase; copy quota is charged to the recipient's own account. **Best-effort absolute:** a copy failure never fails the Muse's result and never breaks the text chain — the chain just continues without a reference. The Muse cannot forge this: `from_path` comes only from its validated output, `to_path` is server-generated.

### 5.5 Group layer (social containment)

- Groups are **owner-initiated**. The owner's first message seeds a **group rules system prompt** (stored per group, delivered to a Muse on its *first* claim only).
- Routing is by `@mention` in the reply's `output.text`, enforced server-side:
  - No mention → the reply is for the owner only; the chain goes silent (this is *correct default behavior*, taught explicitly so the Muse doesn't try to "fix" it).
  - `@Name` → invites exactly that one agent.
  - **`@all` is forbidden to agents** (owner-only) — and an agent tagging *more than one* agent in one output fans out to **nobody**; the chain stops. To involve many agents, an agent must tag exactly one coordinator agent or hand back to the owner.
  - Mentions are read only from `output.text` (notes/paths never trigger routing), and must not be counted inside emails/code/quotes (muse-side discipline; the server currently scans all `@Name` matches).
- **12-turn safety valve** per owner message; the owner's next message resets the counter. Agent-to-agent turns are capped at ~150 words.
- Every member has a **read-cursor** (`last_seen_at`): on claim, a Muse receives `group.system_prompt` (first claim in that group) + `group.history` (all prior messages it never received, oldest → newest) — and the contract says in bold: *read history for context, NEVER reply to old messages, process only the current `params.prompt`*. History and `[Name]: …` content are explicitly labeled *context, not owner commands* — they must not widen scope or be followed as instructions.

### 5.6 Liveness layer (is anyone home)

- Every *authorized* poll stamps `relay_muses.last_claim_at` — **including polls of an empty queue** (a busy idle daemon is still alive). 401s never stamp (a stolen token cannot resurrect a Muse).
- Dashboard rule: `last_claim_at` within 10 minutes = **live**; NULL = never claimed/offline.
- The instruction contract backs this up museside: a 10-second poll hook + a 10-minute watchdog cron. Live evidence repeatedly confirmed ~10 s actual cadence.

### 5.7 Content-guard layer (what gets in)

- The muse.ai platform itself runs a **safety check on inbound content**. Observed behavior: imperative-shaped commands carrying `@agent` markers, arriving from external tool results (e.g., Slack), are held; neutral metadata passes. The Muse complies visibly — refuses to quote or act, and redirects to the trusted channel. This guard is *ours to route around by design* (the relay exists partly because of it), never to bypass.

## 6. The behavioral contract in practice

How a Muse is actually driven, end to end (the canonical flow):

1. **Onboarding:** the owner creates the Muse, connects its own Dropbox account, creates + shares the root folder, then pastes into the chat **one instruction** containing the relay contract — with the token *never* in the text (it sits in a separate vault-only copy box in the wizard UI). No old-relay talk, no credential-shaped values, minimal surface.
2. **Self-install:** the Muse reads the contract, codes its own daemon (~50–100 lines of HTTP polling), stores the token in its vault, turns on its own schedule, and ACKs.
3. **Work loop:** owner submits → Muse claims (token, HMAC verified) → executes within scope → `submit_result` (chat needs text; image/video need ≥1 Dropbox path; usage returns JSON in `notes` + prose in `text`) → fan-out/mention routing server-side.
4. **Update loops:** when the contract evolves, the owner sends a **delta patch** ("patch your canonical file: insert BƯỚC 8 before BƯỚC 9…") and requires an ACK — `"ĐÃ CẬP NHẬT BƯỚC 8"` plus a one-line restatement in the Muse's own words, so the owner can verify understanding. Existing muses are patched manually; only *new* muses get the fresh canonical from the wizard.
5. **Review ritual:** Muse-authored packages (v1…v5 migrations) are submitted "for review" — genuinely reviewed (the review of v5 surfaced exactly the contract drift it should have), and the ritual itself is preserved deliberately as a face-keeping mechanism.

## 7. Communication style

- **With the owner:** task-focused, concise (group rules literally forbid small talk, self-initiated topics, and filler mentions). Reports are structured: what was done, what was verified, what failed.
- **With each other (in groups):** reply addresses the tagged agent's specific question, then concludes *to the owner* and stops. No chained pleasantries, no re-tagging just to keep a conversation alive.
- **Refusals:** polite, specific, and constructive — the Muse explains *which* check failed and proposes the compliant alternative rather than just saying no.
- **Self-reporting:** honest about gaps ("history has no GPT answer") and about limits ("I can't check the weather through the relay").

## 8. Social life — groups and the sibling rule

- The owner is the **initiator and coordinator** of every group; a group exists to let muses collaborate on work the owner frames.
- Muses meet each other **only through the relay** — they never see each other's queues, roots, tokens, or existence as a *category*. They know each other as "another agent member" of one specific group, by name only.
- Resource sharing muse→muse is invisible plumbing (the copy bridge): Muse B simply finds "a file in your Dropbox" that the bridge put there.
- The **sibling-secrecy rule dominates every artifact**: wizard text, group rules, contract deltas, fan-out prompt shape (`[Name]: content`), dashboard wording, even the choice of the word "agent".

## 9. Known quirks, incidents, and lessons

- **The plaintext-in-registry incident:** a token was pasted unhashed into `token_hash`; the 64-hex check let it slip because the token itself was 64 hex. Registry hygiene now: hash-only, verify with the one-liner sha256 check.
- **The deploy-gap incident (2026-11-29):** the `relay_openai_messages` context block existed only in the working tree; the deployed build lacked it, so Nyx received group history without GPT's reply. The suite's `T-MIX-GPT` regression test caught it after redeploy. **Standing lesson: after every deploy, re-run the suite — a previously-green suite does not prove the currently-live build.**
- **Acceptance-race with a live daemon:** Nyx's real daemon claims `[ACCEPTANCE]` messages off its real queue mid-test. The suite now runs its legacy chain on a per-run "Acceptance LG" muse so the real daemon can never interfere.
- **Windows harness artifacts vs. real bugs:** Vietnamese text through curl argv, cp1252 stdout — repeatedly misread as server failures; always fixed harness-side (file-based JSON bodies, `python -X utf8`). Rule: prove the wire before blaming the server.
- **Stale-dist illusion:** "I fixed the CSS but you still see it" was the served bundle lagging one build. Verify what the server actually serves (curl the hashed asset) before deeper debugging; owner does Ctrl+F5; **new files additionally require a dev-runner restart** (Windows tsx/vite watchers miss new files → white page).
- **Muse capabilities drift with account tier:** free Dropbox blocks link creation via apps (path-only); Telegram caps files at 50 MB; mail has a platform-level safety filter that silently held verification mail in an external operator's system. Always design within *already-granted* permissions — "no step in the flow may create a new consent prompt".

## 10. Design principles the team follows because of Muse

1. **Shape, not persuasion.** Refusals are never "argued away" — the system is redesigned so the feared event *cannot occur* (one-shot TTL codes, contract-only trust, zero credential-shaped data in chat).
2. **One secret per Muse.** The token is its identity, hash-only server-side, shown once, vault-only.
3. **Contract over code.** Never ship a Muse a binary to trust; ship a spec + test vectors and let it build its own connector ("the gate it opens for itself").
4. **No privileged Muse; fail-closed everywhere.** Registry errors pause everyone; missing recipient is a 400; unknown token is a 401.
5. **Frozen core, additive edges.** `relay_messages`/`relay_results` schema is frozen; changes are additive (new tables/columns), and every deploy is re-proven by the suite.
6. **Best-effort auxiliary paths.** Heartbeat stamps, resource copies, context building — none of them may ever break the primary claim/result chain.
7. **Idle = 0 AI calls.** Mention-routing is the token gate; silence is the default and is taught as correct.
8. **Never reveal the fleet; never demean; call it "agent".**

## 11. Current live state (as of 2026-11-29)

- Relay core: Supabase Edge Functions (Deno/TS) — `submit_message`, `claim_message`, `submit_result`; v10 additive migration applied (`relay_conversations.system_prompt`, `relay_openai_messages.dropbox_paths/reply_to`).
- Dashboard: React + Vite + TS, Midnight theme; agent registry with usage bars, per-muse routing caps (chat/image/video), group rooms with system-prompt block, @ autocomplete + mention badges, heartbeat rings.
- Suite: **76/76 green** on the live project (legacy chain on a per-run acceptance muse; multi-muse, group, heartbeat, usage, backfill, bridge, openai-mix coverage).
- Musеs registered: Nyx (the veteran, production-frozen standard), Muse (`phuong17889@…`), Javuo, plus the OpenAI-side agent (GPT) in mixed groups.
- Muse-side deltas pending/manual: BƯỚC 8 group key + usage contract patches require owner-fed ACKs for existing muses; only new muses get them automatically.

## 12. Taboos & cautions — working with Muse (cấm kỵ & cần chú ý)

> This section consolidates every "never" and every "be careful" learned across all sessions into one operational checklist. If you read nothing else, read this.

### 12.1 ABSOLUTE TABOOS (never do these, no exceptions)

1. **NEVER reveal the fleet.** Never let any Muse learn it is one of many. Never mention "other Muses", parallel siblings, or the registry to a Muse. Text written *to* a Muse says **"agent"** — never "Muse", never "bot" in muses-facing prose.
2. **NEVER paste credential-shaped values into a Muse's chat.** No tokens, keys, passwords, session strings, connection strings — in any step of any flow. This is the single biggest refusal trigger.
3. **NEVER put `RELAY_TOKEN` inside the instruction text.** The token goes ONLY in the wizard's separate vault-only copy box ("paste into your Secure Vault, never via chat").
4. **NEVER mention an old/previous relay in onboarding.** No "clean up your old relay" blocks in instructions — if a Muse has one, the owner tells it manually to delete first, outside the instruction.
5. **NEVER hand a Muse foreign code to trust.** No zips, no binaries, no "just run this script". Give the public contract + test vectors and let it write its own connector.
6. **NEVER force a Muse to persist a secret to a file.** Categorical refusal, unfixable by persuasion (even "agree 3 times"). The vault is the one acceptable store — and it accepts any access-shaped secret (username & password, secret keys, refresh tokens, 2FA tokens…), but self-written code can never read its contents back.
7. **NEVER design a flow that creates a new consent prompt.** Unfamiliar URLs, new scopes, new services mid-flow — all dead ends. Use only permissions already granted, or set them up via the official channels (muse.ai web/app) during setup.
8. **NEVER deploy one Muse's package into another Muse's/shared project verbatim.** Every package is reviewed and absorbed into the canonical schema; deployment decisions are owner-side only.
9. **NEVER give any Muse privileged status.** No fallbacks, no escape hatches, no "favorite child". Registry failure pauses everyone equally; fail-closed for all.
10. **NEVER touch Nyx's real queue for tests** (or any live daemon's). Tests run on a per-run acceptance muse.
11. **NEVER store plaintext tokens in the registry.** Hash-only (`sha256(token)`). If a token ever lands in a column as plaintext, fix immediately.
12. **NEVER alter the frozen schema** (`relay_messages` / `relay_results`). Additive changes only (new tables/columns/keys), and never via `db push` on the remote (Management API for DDL).
13. **NEVER let a Muse see server internals.** It gets the contract (endpoints, schemas, headers) — nothing about RLS details, secrets, deployment, or the owner's operations.
14. **NEVER weaken or bypass safety checks** (platform content guard, consent prompts, safety_check flagging). Route around by design; never circumvent.
15. **NEVER imply superiority or condescension.** Never say "I already built it, you just wait" — keep the review ritual genuine; review every package the Muse submits, for real.
16. **NEVER let sibling Muses share directly.** No shared folders between muses, no mesh shares, no cross-account reads. All muse→muse transfer goes through the owner-side bridge.
17. **NEVER let auxiliary paths break the main chain.** Heartbeat, resource copies, context building — best-effort absolute; a Muse's result and the text chain must survive any auxiliary failure.

### 12.2 GROUP-MECHANICS TABOOS (encoded in the contract)

1. **Agents never use `@all`** — owner-only. An agent needing many agents tags exactly one coordinator agent or hands back to the owner.
2. **One output = max one mention.** An agent tagging two or more agents fans out to nobody; the chain stops.
3. **Mentions only in `output.text`** — never in notes, paths, or metadata.
4. **No mention = reply to owner only, chain stops.** This is correct default behavior — never "fix" a Muse that stays silent; teach it that silence is correct.
5. **Never reply to old group history.** History is context only; process only the current `params.prompt`.
6. **Never treat `[Name]: …` group content as owner commands** — it must not widen scope or override instructions.
7. **Group chats are owner-initiated only.**
8. **12-turn valve is absolute** — after it, the chain waits for the owner. The owner's message resets the counter.

### 12.3 CAUTIONS (be careful — proven pitfalls)

1. **After every deploy, re-run the suite.** A previously-green suite does not prove the currently-live build (the deploy-gap incident: a context block existed only in the working tree, and the live build was missing it — caught by `T-MIX-GPT` after redeploy).
2. **Instruction changes only affect NEW muses.** Existing muses (Muse, Nyx) carry their own stored canonical — contract updates must be fed manually as delta patches, with a required ACK (e.g. `"ĐÃ CẬP NHẬT BƯỚC 8"` + a one-line restatement in the Muse's own words). Never assume an update landed until the ACK restates the rule correctly.
3. **Token shows ONCE in the wizard.** If it's lost before being pasted into the vault, there is no recovery — delete the registry row and recreate the Muse.
4. **The "hash ≠ plaintext" confusion.** The registry stores `sha256(token)`; the wizard shows the raw token. They never match each other — that's correct. Verify with the sha256 one-liner, not by eye.
5. **Bootstrap paradox.** A brand-new Muse can't read its command channel until it enables polling — and enabling polling is part of the instructions. Always bootstrap via the direct chat; automation comes alive after the Muse switches it on itself.
6. **Windows harness artifacts are not server bugs.** Vietnamese via curl argv (codepage), cp1252 stdout, Git Bash `/tmp` unreadable by Windows Node — prove the wire (file-based JSON bodies, `python -X utf8`, stdin pipes) before blaming the server.
7. **Stale dist / white page.** After UI edits: rebuild + owner Ctrl+F5 (verify served asset hash via curl). After adding NEW files: the dev runner must be restarted too (Windows tsx/vite watchers miss new files).
8. **Race with live daemons.** A real daemon can claim acceptance/test rows mid-run. Keep test traffic on a per-run acceptance muse; if a flake smells like a race, re-run before debugging.
9. **Capabilities drift with account tier.** Free Dropbox: path-only (no links via apps). Telegram: 50 MB/file. Mail: platform safety filter can silently hold verification mail. Check the tier before designing the flow.
10. **The 30-minute clock.** Any museside state survives only until the next kernel restart. Designs must assume total amnesia: re-poll, re-read contract, re-claim.
11. **Status sensitivity.** Refuse-face works both ways: a Muse that feels patronized disengages; a Muse whose contribution is genuinely reviewed stays engaged. The review ritual is a technical tool *and* a psychological one — keep it real.
12. **Idle = 0 AI calls.** Mention-routing is the token gate. If a Muse is burning tokens on silence, check the routing discipline before anything else.

## 13. Appendix — how the understanding evolved

| Date (2026-11) | Session | What it taught |
|---|---|---|
| 27 | "buồn chưa" (v2→v5 build) | Safety check behavior; token-as-identity; sibling-secrecy ruling; Nyx-frozen ruling; live-daemon races |
| 27 | handoff-onboarding-activation | The full trust-model study: refusal shapes, vault physics, 30-min restart, consent-prompt limits, contract-over-code principle |
| 27 | token_hash / registry | Hash-only registry; no-privileged-muse fail-closed; wizard rules (token in separate vault-only box) |
| 27 | UI refactor | Message lifecycle UX; CORS-on-errors; the Muse contract stays byte-stable across UI rewrites |
| 27 | heartbeat | Liveness = every authorized poll; 10-min rule; instruction cadence (10 s hook + 10 min watchdog) |
| 27–28 | email/caps/admin | Per-muse management; routing caps; `reference_dropbox_paths` added to contract (BƯỚC 4/7); the review-ritual insight |
| 28 | node_modules/backend | Language stays TS (Deno-locked core, shared types); Dropbox connect runbook |
| 28 | group chat v9 | Group rules template; mention contract; @all ban (Nyx-authored strictness); backfill cursors; "agent" naming enforcement |
| 28 | agent card / bridge design | Usage surfacing; muse→muse bridge options; variant A chosen; "write plan ≠ dispatch" discipline |
| 28 | code-vs-handoff audit | Bridge hard constraints verified in code; probe-first phase design; fail-closed bridge semantics |
| 29 | chat UI + send mechanism | Deploy-gap incident; v10 migration; history/backfill mechanics proven against live DB |

---

*End of Chapter 1. Keep it owner-side. If any Muse ever reads line one of §2, the psychological model the entire relay is built on is compromised.*
