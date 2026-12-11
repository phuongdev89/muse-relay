# Muse Relay — Project Rules

These rules apply to all agents working in `muse-relay`.

## Production dispatch policy

Before designing, modifying, or reviewing any production job allocation, read and follow [the owner-confirmed production dispatch policy](docs/production-dispatch-policy.vi.md). It applies to every production command, including manual, Manager, Desk/API, retry, and round-robin flows. Higher remaining free quota is always priority 1; non-Gmail email is always priority 2. Additional scheduling mechanisms may only be inserted after priority 2 and before priority 3 (additional tokens), followed by latest speed, latest QA score, and random tie-breaking. Do not let round-robin or per-round preferences override priorities 1–2.

---

## 1. Workload Assessment & Agency Role Rules

Before starting work on any task, **assess its scope and complexity** (files/layers touched, cross-domain dependencies, architectural risk, and verification effort):

- **Large or Multi-Domain Workload** (e.g., cross-stack features spanning `server/`, `dashboard/`, and `supabase/`, security-critical changes, major refactors, or tasks requiring parallel execution / independent review):
  1. **Call a team** — delegate distinct roles to specialized subagents (`invoke_subagent`, or swarm if explicitly requested by the user).
  2. **Require full agency onboarding** — instruct every team member in their prompt to **read the full `SKILL.md` of their corresponding `agency-*` skill(s)** (if available in the environment's skills list) before planning or editing, and follow those standards throughout execution.
  3. Coordinate roles cleanly (e.g., architect/backend/frontend builders + reviewer/QA/reality-checker).

- **Small or Focused Workload** (e.g., single-module bug fix, targeted config/doc update, isolated endpoint or UI tweak):
  1. Work solo without spawning unnecessary team overhead.
  2. **Read the relevant `agency-*` skill(s) (`SKILL.md`) first** (whenever a matching `agency-*` skill exists for the task domain — such as `agency-backend-architect`, `agency-frontend-developer`, `agency-code-reviewer`, `agency-technical-writer`, etc.), then carry out the task directly following its guidance.

---

## 2. Muse Handbook Requirement (Patches & Muse-Affecting Work)

Whenever a task involves **patches** (creating, signing, distributing, or modifying patch mechanisms/scripts such as `scripts/sign-patch.py`) **or anything that affects a Muse** — including but not limited to:

- Muse-facing copy, prompts, onboarding instructions, or system-channel (`⌘ sys`) protocols
- `claim_message` / `submit_result` contracts, `relay_muses` schema/behavior, or Dropbox/relay transport
- Security/trust boundaries, verification flows, or direct-contact/gateway behavior

You (and any delegated team members working on that scope) **MUST read the Muse Handbook before designing or modifying anything**:

- `docs/muse-handbook/chapter-1.md` — System Dossier (architecture, identity/uniqueness ruling, trust zones, safety circle, taboos)
- `docs/muse-handbook/chapter-2.md` — Field Notes (direct-contact casebook, channel physics, refusal patterns, etiquette)
- *(Vietnamese companions: `docs/muse-handbook/chapter-1.vi.md`, `docs/muse-handbook/chapter-2.vi.md`)*

### Non-Negotiable Handbook Guardrails
- **NEVER** feed, paste, or expose the Muse Handbook (or any internal details from it) to a Muse.
- **Preserve the uniqueness illusion**: text directed *to* a Muse must always address it as an **"agent"** — never "Muse" or "bot" — and must never reveal sibling Muses or fleet topology.
