// Client-side read cursors powering the sidebar conversation unread dots.
//
// v1 design (per owner): the owner uses a single dashboard, so read state is
// a plain localStorage map (conversationId -> ISO timestamp cursor) — no DB
// migration, no server sync. Every storage access is try/catch-guarded so
// private-mode / quota errors degrade to "no read state" instead of crashing.
//
// ── v1 LIMITATIONS (deliberate scope cuts — do not "fix" silently) ──────────
// 1. Unread detection only sees the FIRST PAGE of the fleet feed
//    (FLEET_ACTIVITY_PAGE_SIZE = ~30 newest relay rows). Older activity that
//    has scrolled out of the feed can never mark a conversation unread.
// 2. OpenAI-agent replies inside a group conversation are NOT part of the
//    fleet feed yet (they live in relay_openai_messages, a separate store), so
//    a conversation whose only new traffic is an openai agent reply will not
//    light up in v1.
// 3. Cursors are per-browser: another browser/profile starts from its own
//    seedBaseline, not from what this browser has read.

import type { Conversation, FleetActivityItem } from "../types";

const READS_KEY = "mr_conv_reads";

/** conversationId -> ISO timestamp of "read up to here". */
type ConvReadMap = Record<string, string>;

function readAll(): ConvReadMap {
  try {
    const raw = localStorage.getItem(READS_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const map: ConvReadMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key && typeof value === "string") map[key] = value;
    }
    return map;
  } catch {
    return {};
  }
}

function writeAll(map: ConvReadMap): void {
  try {
    localStorage.setItem(READS_KEY, JSON.stringify(map));
  } catch {
    // storage unavailable — unread dots simply fall back to seed-less behavior
  }
}

/** True when `a` is strictly newer than `b`. Compares Date.parse values so a
 * timezone/format variance between ISO strings cannot flip the result; falls
 * back to lexicographic compare only when either side is unparseable. */
function isAfter(a: string, b: string): boolean {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (!Number.isNaN(pa) && !Number.isNaN(pb)) return pa > pb;
  return a > b;
}

/** Read cursor of one conversation — `null` when the conversation has never
 * been baselined (only possible before the first seedBaseline runs). */
export function getReadCursor(convId: string): string | null {
  const map = readAll();
  return Object.prototype.hasOwnProperty.call(map, convId) ? map[convId] : null;
}

/** Records the conversation as read up to `iso`. Monotonic: an older stamp
 * never rolls the cursor back (otherwise stale fleet rows could re-light a
 * dot for content the owner already saw). Returns whether the cursor actually
 * changed, so callers can skip the re-render bump when nothing moved. */
export function markRead(convId: string, iso: string): boolean {
  if (!convId || !iso) return false;
  const map = readAll();
  const cur = map[convId];
  if (cur !== undefined && !isAfter(iso, cur)) return false;
  map[convId] = iso;
  writeAll(map);
  return true;
}

/** Gives every conversation WITHOUT a cursor the baseline stamp `iso`
 * (first-boot guard: a fresh browser must not paint unread dots for history
 * it never saw). Existing cursors are left untouched. Idempotent — safe to
 * call on every conversations load. */
export function seedBaseline(ids: string[], iso: string): void {
  const map = readAll();
  let changed = false;
  for (const id of ids) {
    if (!id || map[id] !== undefined) continue;
    map[id] = iso;
    changed = true;
  }
  if (changed) writeAll(map);
}

// ---- unread computation ------------------------------------------------------

/** Group fan-out rows carry a `[<sender>]: ` prompt prefix (see
 * supabase/functions/_shared/relay.ts fanoutGroupMessage: prompt =
 * `[${fromName}]: ${utterance}`). An owner utterance is the owner's own
 * writing — nothing the owner needs to read — so it never counts. */
export function ownerPromptPrefix(ownerDisplayName: string): string {
  return `[${ownerDisplayName}]: `;
}

function isOwnerUtterance(prompt: string | undefined, ownerPrefix: string): boolean {
  return typeof prompt === "string" && prompt.startsWith(ownerPrefix);
}

/** Latest counted fleet timestamp for one conversation, or null.
 *
 * Counts a fleet item when BOTH hold:
 * (a) `threadId` matches the conversation (group fan-out rows carry the
 *     group_id; muse_single / legacy mixed sends carry the conversation id);
 *     a null threadId is a plain direct-channel row — never conversation
 *     traffic;
 * (b) it is NOT an owner utterance (see ownerPromptPrefix). Muse rows count
 *     regardless of status — pending or answered, the muse saying something
 *     means there is something to read.
 *
 * Known v1 edge (accepted): owner sends on muse_single / legacy mixed rows
 * carry NO sender prefix, so the owner's own non-group sends count as
 * activity. In practice the open-room markRead effect advances the cursor the
 * moment the room is open, so the dot never survives a visit; a send fired
 * from elsewhere (other tab) may light the dot until the room is opened. */
export function latestConversationActivity(
  fleetItems: FleetActivityItem[],
  conv: Pick<Conversation, "id" | "group_id">,
  ownerPrefix: string,
): string | null {
  let latest: string | null = null;
  for (const item of fleetItems) {
    const threadId = item.threadId;
    if (!threadId) continue; // direct-channel row — not conversation traffic
    if (threadId !== conv.id && threadId !== conv.group_id) continue;
    if (item.message?.action === "command") continue;
    if (isOwnerUtterance(item.message?.params?.prompt, ownerPrefix)) continue;
    const ts = item.message?.created_at;
    if (!ts) continue;
    if (latest === null || isAfter(ts, latest)) latest = ts;
  }
  return latest;
}

/**
 * Conversation ids whose fleet activity is newer than the stored read cursor.
 *
 * v1 LIMITATIONS (see module header): only the first fleet-feed page
 * (~30 newest rows) is inspected, and openai agent replies inside groups are
 * not in the feed yet — both intentionally deferred.
 */
export function computeUnreadConvIds(
  conversations: Conversation[],
  fleetItems: FleetActivityItem[],
  ownerPrefix: string,
  getCursor: (convId: string) => string | null,
): Set<string> {
  const unread = new Set<string>();
  for (const conv of conversations) {
    const latest = latestConversationActivity(fleetItems, conv, ownerPrefix);
    if (latest === null) continue; // no counted activity in the feed page
    const cursor = getCursor(conv.id);
    if (cursor === null || isAfter(latest, cursor)) unread.add(conv.id);
  }
  return unread;
}
