import { sha256HexPure } from "./sha256";
import type {
  AgentKind,
  CinemaFlowProjectState,
  CinemaFlowScenePlan,
  CinemaFlowSceneRole,
  CinemaFlowStoryboard,
  Conversation,
  ConversationMode,
  ConversationParticipant,
  FleetActivityItem,
  GroupBubble,
  GroupPost,
  MessageParams,
  MigrationOverview,
  MigrationSyncSummary,
  Muse,
  OpenAIAgent,
  OpenAIMessage,
  PatchDirection,
  Project,
  ProjectAgent,
  RelayMessage,
  RelayMessageAction,
  RelayMigration,
  RelayResult,
  ReplyToMeta,
  SpeakerContext,
  ThreadItem,
  ToolGenerationJob,
  ToolProject,
} from "../types";
import { MAX_UPLOAD_BYTES, stripReplyPrefix } from "./dropbox";
import { ownerState, type OwnerState } from "./format";
import { tNow } from "./i18n";
import { db } from "./supabase";

// ---- crypto helpers (wizard + token rotation) -----------------------------

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(text: string): Promise<string> {
  // crypto.subtle is SecureContext-only — undefined on plain-http LAN
  // origins, which made the Add Muse wizard hang forever hashing the token.
  if (typeof crypto !== "undefined" && typeof crypto.subtle?.digest === "function") {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(text),
    );
    return [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return sha256HexPure(text);
}

async function requireUserId(): Promise<{ userId?: string; error: string | null }> {
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) return { error: tNow("api.sessionExpired") };
  return { userId: user.id, error: null };
}

async function getOwnerJwt(): Promise<string | null> {
  return (await db.auth.getSession()).data.session?.access_token ?? null;
}

// ---- muse registry ---------------------------------------------------------
// relay_muses is RLS owner-only: every call below runs as the signed-in owner,
// so the server independently scopes reads/writes to their own rows.

export async function listMuses(): Promise<{ data: Muse[]; error: string | null }> {
  const { data, error } = await db
    .from("relay_muses")
    .select(
      "recipient,name,dropbox_root,email_owner,cap_chat,cap_image,cap_video,setup_done,first_connected_at,last_claim_at,last_result_at,token_rotated_at,relay_version,patch_seq,relay_features,relay_code_sha256,version_checked_at,created_at",
    )
    .order("created_at", { ascending: true });
  return { data: (data ?? []) as Muse[], error: error?.message ?? null };
}

export async function createMuse(row: {
  owner_id: string;
  recipient: string;
  name: string;
  token_hash: string;
  dropbox_root: string;
  email_owner?: string;
  cap_chat?: boolean;
  cap_image?: boolean;
  cap_video?: boolean;
}): Promise<string | null> {
  const { error } = await db.from("relay_muses").insert(row);
  // Any truthy error is a failure — an empty error object (no `message`,
  // e.g. a non-PostgREST response shape) must NOT read as success, or the
  // wizard would mint a one-time token for a row that was never inserted.
  if (error) return error?.message || "relay_muses insert failed";
  return null;
}

export async function updateMuse(
  recipient: string,
  patch: {
    name?: string;
    email_owner?: string | null;
    dropbox_root?: string;
    cap_chat?: boolean;
    cap_image?: boolean;
    cap_video?: boolean;
  },
): Promise<string | null> {
  if (Object.keys(patch).length === 0) return null;
  const { error } = await db
    .from("relay_muses")
    .update(patch)
    .eq("recipient", recipient);
  if (error) return error.message;
  // Best-effort sync of cached display name in relay_project_agents
  if (patch.name) {
    await db
      .from("relay_project_agents")
      .update({ agent_name: patch.name })
      .eq("agent_kind", "muse")
      .eq("agent_ref", recipient);
  }
  return null;
}

export async function rotateMuseToken(
  recipient: string,
  tokenHash: string,
): Promise<string | null> {
  const { error } = await db
    .from("relay_muses")
    .update({
      token_hash: tokenHash,
      token_rotated_at: new Date().toISOString(),
    })
    .eq("recipient", recipient);
  return error?.message ?? null;
}

async function deleteProjectAgentByRef(
  agentKind: AgentKind,
  agentRef: string,
): Promise<string | null> {
  const { error } = await db
    .from("relay_project_agents")
    .delete()
    .eq("agent_kind", agentKind)
    .eq("agent_ref", agentRef);
  return error?.message ?? null;
}

export async function deleteMuse(recipient: string): Promise<string | null> {
  const { error: apiErr } = await gatewayRequest(
    `/api/agents/muses/${encodeURIComponent(recipient)}`,
    { method: "DELETE" },
  );
  if (!apiErr) return null;
  if (apiErr !== "not_found" && apiErr !== "service_role_missing") {
    return apiErr;
  }

  // Fallback for static dashboard without backend service role: clean up
  // relational Supabase rows directly under the owner RLS policies.
  const { error: me } = await db
    .from("relay_group_members")
    .delete()
    .eq("muse_recipient", recipient);
  if (me) return me.message;

  const paErr = await deleteProjectAgentByRef("muse", recipient);
  if (paErr) return paErr;

  await db.from("relay_messages").delete().eq("recipient", recipient);
  await db.from("relay_patches").delete().eq("recipient", recipient);

  const { error } = await db
    .from("relay_muses")
    .delete()
    .eq("recipient", recipient);
  return error?.message ?? null;
}

// ---- groups ----------------------------------------------------------------

export async function createGroup(
  name: string,
  members: { muse_recipient: string; name: string }[],
  rules?: string,
): Promise<{ id?: string; error: string | null }> {
  const auth = await requireUserId();
  if (!auth.userId) return { error: auth.error };
  const trimmedRules = rules?.trim() ?? "";
  // RLS requires owner_id = auth.uid() on the row itself.
  const { data: g, error: ge } = await db
    .from("relay_groups")
    .insert({
      name,
      owner_id: auth.userId,
      rules: trimmedRules.length > 0 ? trimmedRules : null,
    })
    .select("id")
    .single();
  if (ge) return { error: ge.message };
  const { error: me } = await db
    .from("relay_group_members")
    .insert(members.map((m) => ({ ...m, group_id: g.id })));
  if (me) {
    await db.from("relay_groups").delete().eq("id", g.id);
    return { error: me.message };
  }
  return { id: g.id, error: null };
}

export async function deleteGroup(id: string): Promise<string | null> {
  const { error } = await db.from("relay_groups").delete().eq("id", id);
  return error?.message ?? null;
}

export async function updateGroupRules(
  groupId: string,
  rules: string | null,
): Promise<string | null> {
  const trimmed = rules?.trim() ?? "";
  const { error } = await db
    .from("relay_groups")
    .update({ rules: trimmed.length > 0 ? trimmed : null })
    .eq("id", groupId);
  return error?.message ?? null;
}

export async function clearMuseThread(
  recipient: string,
  threadId?: string,
): Promise<string | null> {
  if (threadId) {
    const { error } = await db
      .from("relay_messages")
      .delete()
      .eq("recipient", recipient)
      .eq("params->>thread_id", threadId);
    return error?.message ?? null;
  }

  // Clear direct-channel history without deleting messages scoped to Project
  // Conversations or Relay groups (group fan-out rows carry thread_id = group_id).
  const [
    { data: convs, error: convErr },
    { data: groups, error: groupErr },
    { data: msgs, error: msgErr },
  ] = await Promise.all([
    db.from("relay_conversations").select("id"),
    db.from("relay_groups").select("id"),
    db.from("relay_messages").select("id,params").eq("recipient", recipient),
  ]);
  if (convErr) return convErr.message;
  if (groupErr) return groupErr.message;
  if (msgErr) return msgErr.message;

  const scopedIds = new Set([
    ...(convs ?? []).map((c) => String(c.id)),
    ...(groups ?? []).map((g) => String(g.id)),
  ]);
  const directIds = (msgs ?? [])
    .filter((m) => {
      const tid = (m.params as { thread_id?: unknown } | null)?.thread_id;
      return typeof tid !== "string" || !scopedIds.has(tid);
    })
    .map((m) => String(m.id));
  if (directIds.length === 0) return null;

  const { error } = await db.from("relay_messages").delete().in("id", directIds);
  return error?.message ?? null;
}

// ---- sending ---------------------------------------------------------------

async function extractFunctionError(
  error: unknown,
): Promise<{ code: string; message: string }> {
  if (error && typeof error === "object" && "context" in error) {
    const ctx = (error as { context?: unknown }).context;
    if (ctx instanceof Response) {
      try {
        const body = (await ctx.clone().json()) as { error?: unknown } | null;
        if (body && typeof body.error === "string" && body.error.trim()) {
          const msg = body.error.trim();
          return { code: msg, message: msg };
        }
      } catch {
        // ignore JSON parse failure on error body
      }
    }
  }
  const msg =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "").trim()
      : String(error ?? "").trim();
  return { code: msg, message: msg || tNow("api.failed") };
}

export async function sendMessage(input: {
  recipient: string;
  action: RelayMessageAction;
  params: MessageParams;
}): Promise<{ data: { message_id: string; expires_at: string } | null; error: string | null }> {
  const { data, error } = await db.functions.invoke("submit_message", {
    body: { recipient: input.recipient, action: input.action, params: input.params },
  });
  if (error) {
    const parsed = await extractFunctionError(error);
    return { data: null, error: parsed.message };
  }
  return { data: (data as never) ?? null, error: null };
}

export async function sendGroupMessage(input: {
  groupId: string;
  prompt: string;
  ownerName: string;
  referenceDropboxPaths?: string[];
  referenceDropboxPathsByRecipient?: Record<string, string[]>;
  replyTo?: ReplyToMeta;
  /** v10 cross-tag: set when an OpenAI collaborator (not the owner) is the
   * speaker of this utterance — the edge validates the agent against the
   * owner registry + conversation participants and enforces the 1-tag chain
   * discipline on its behalf. */
  speaker?: SpeakerContext;
}): Promise<{ error: string | null }> {
  const params: Record<string, unknown> = { prompt: input.prompt };
  if (input.referenceDropboxPaths && input.referenceDropboxPaths.length > 0) {
    params.reference_dropbox_paths = input.referenceDropboxPaths;
  }
  if (input.replyTo) {
    params.reply_to = input.replyTo;
  }
  const body: Record<string, unknown> = {
    group_id: input.groupId,
    action: "chat",
    params,
    owner_name: input.ownerName,
  };
  if (input.speaker) {
    body.speaker = input.speaker;
  }
  if (
    input.referenceDropboxPathsByRecipient &&
    Object.keys(input.referenceDropboxPathsByRecipient).length > 0
  ) {
    body.reference_dropbox_paths_by_recipient = input.referenceDropboxPathsByRecipient;
  }
  const { error } = await db.functions.invoke("submit_message", { body });
  if (error) {
    const parsed = await extractFunctionError(error);
    return { error: parsed.message };
  }
  return { error: null };
}

// ---- dropbox_proxy (temp_link cache + upload) ------------------------------

export interface DropboxTempLinkResult {
  link: string | null;
  name?: string;
  size?: number | null;
  path?: string;
  notConfigured?: boolean;
  error?: string;
}

const TEMP_LINK_TTL_MS = 30 * 60 * 1000;
const NOT_CONFIGURED_TTL_MS = 30 * 1000;

const tempLinkCache = new Map<string, { res: DropboxTempLinkResult; expiresAt: number }>();
const inflightTempLinks = new Map<string, Promise<DropboxTempLinkResult>>();

// ---- dropbox thumbs (blur-up placeholders) ---------------------------------

const thumbCache = new Map<string, { url: string | null; expiresAt: number }>();
const THUMB_TTL_MS = 60 * 60 * 1000;
const THUMB_MISS_TTL_MS = 5 * 60 * 1000;

/** Tiny JPEG preview (server-cached, immutable paths). Null = no thumbnail
 * exists for this path (docs/audio) — cached briefly so cards stop retrying. */
export async function getDropboxThumb(path: string): Promise<string | null> {
  const key = path.trim();
  const cached = thumbCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.url;
  try {
    const jwt = await getOwnerJwt();
    if (!jwt) return null;
    const response = await fetch("/api/dropbox/thumb", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path: key }),
    });
    if (!response.ok) {
      thumbCache.set(key, { url: null, expiresAt: Date.now() + THUMB_MISS_TTL_MS });
      return null;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    thumbCache.set(key, { url, expiresAt: Date.now() + THUMB_TTL_MS });
    return url;
  } catch {
    return null;
  }
}

async function readJsonPayload(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await res.json()) as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function getDropboxTempLink(path: string): Promise<DropboxTempLinkResult> {
  const key = path.trim();
  const cached = tempLinkCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return Promise.resolve(cached.res);
  }
  const existing = inflightTempLinks.get(key);
  if (existing) return existing;

  const task = (async (): Promise<DropboxTempLinkResult> => {
    try {
      const jwt = await getOwnerJwt();
      if (!jwt) {
        return { link: null, error: tNow("api.sessionExpired") };
      }

      const response = await fetch("/api/dropbox/temp-link", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: key }),
      });

      const payload = await readJsonPayload(response);
      const errCode = typeof payload?.error === "string" ? payload.error : "";

      if (response.status === 503 || errCode === "dropbox_not_configured") {
        const res: DropboxTempLinkResult = { link: null, notConfigured: true };
        tempLinkCache.set(key, { res, expiresAt: Date.now() + NOT_CONFIGURED_TTL_MS });
        return res;
      }

      if (!response.ok) {
        return { link: null, error: errCode || `HTTP ${response.status}` };
      }

      if (!payload || typeof payload.link !== "string" || !payload.link) {
        return {
          link: null,
          error: errCode || tNow("api.failed"),
        };
      }

      // Prefer the server-proxied URL when provided: direct Dropbox cd links
      // fail to load in the browser the owner previews with (sandboxed IAB
      // returns a local stub instead of Dropbox bytes); the proxy also dodges
      // CORS for pdf/text fetch. Same-origin, HMAC-signed, 4h TTL.
      const proxied =
        typeof payload.proxy === "string" && payload.proxy
          ? payload.proxy
          : null;
      const res: DropboxTempLinkResult = {
        link: proxied ?? payload.link,
        name: typeof payload.name === "string" ? payload.name : undefined,
        size: typeof payload.size === "number" ? payload.size : null,
        path: typeof payload.path === "string" ? payload.path : key,
      };
      tempLinkCache.set(key, { res, expiresAt: Date.now() + TEMP_LINK_TTL_MS });
      return res;
    } catch (err) {
      return { link: null, error: err instanceof Error ? err.message : String(err) };
    } finally {
      inflightTempLinks.delete(key);
    }
  })();

  inflightTempLinks.set(key, task);
  return task;
}

export async function uploadFileToMuseDropbox(input: {
  recipient: string;
  threadId?: string | null;
  file: File;
}): Promise<{ dropbox_path: string | null; name?: string; size?: number; error: string | null }> {
  if (input.file.size <= 0 || input.file.size > MAX_UPLOAD_BYTES) {
    return {
      dropbox_path: null,
      error: tNow("composer.fileSizeErr", { name: input.file.name }),
    };
  }
  try {
    const jwt = await getOwnerJwt();
    if (!jwt) {
      return { dropbox_path: null, error: tNow("api.sessionExpired") };
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/octet-stream",
      "x-recipient": input.recipient,
      "x-file-name": encodeURIComponent(input.file.name),
    };
    const trimmedThread = input.threadId?.trim();
    if (trimmedThread) {
      headers["x-thread-id"] = trimmedThread;
    }

    const response = await fetch("/api/dropbox/upload", {
      method: "POST",
      headers,
      body: input.file,
    });

    const payload = await readJsonPayload(response);
    const errCode = typeof payload?.error === "string" ? payload.error : "";

    if (response.status === 503 || errCode === "dropbox_not_configured") {
      return { dropbox_path: null, error: tNow("dropbox.notConfiguredErr") };
    }

    if (!response.ok) {
      return { dropbox_path: null, error: errCode || `HTTP ${response.status}` };
    }

    if (!payload || typeof payload.dropbox_path !== "string" || !payload.dropbox_path) {
      return {
        dropbox_path: null,
        error: errCode || tNow("api.failed"),
      };
    }

    return {
      dropbox_path: payload.dropbox_path,
      name: typeof payload.name === "string" ? payload.name : input.file.name,
      size: typeof payload.size === "number" ? payload.size : input.file.size,
      error: null,
    };
  } catch (err) {
    return {
      dropbox_path: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export const uploadFileToDropbox = uploadFileToMuseDropbox;

export async function distributeDropboxFiles(input: {
  threadId?: string | null;
  sourcePaths: string[];
  targetRecipients: string[];
}): Promise<{ paths_by_recipient: Record<string, string[]>; error: string | null }> {
  try {
    const jwt = await getOwnerJwt();
    if (!jwt) {
      return { paths_by_recipient: {}, error: tNow("api.sessionExpired") };
    }
    const trimmedThread = input.threadId?.trim();
    const response = await fetch("/api/dropbox/distribute", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(trimmedThread ? { thread_id: trimmedThread } : {}),
        source_paths: input.sourcePaths,
        target_recipients: input.targetRecipients,
      }),
    });
    const payload = await readJsonPayload(response);
    const errCode = typeof payload?.error === "string" ? payload.error : "";

    if (response.status === 503 || errCode === "dropbox_not_configured") {
      return { paths_by_recipient: {}, error: tNow("dropbox.notConfiguredErr") };
    }
    if (!response.ok) {
      return { paths_by_recipient: {}, error: errCode || `HTTP ${response.status}` };
    }

    const rawMap = payload?.paths_by_recipient;
    const pathsByRecipient: Record<string, string[]> = {};
    if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
      for (const [recipient, rawList] of Object.entries(rawMap as Record<string, unknown>)) {
        if (Array.isArray(rawList)) {
          pathsByRecipient[recipient] = rawList.filter(
            (p): p is string => typeof p === "string" && p.length > 0,
          );
        }
      }
    }
    return { paths_by_recipient: pathsByRecipient, error: null };
  } catch (err) {
    return {
      paths_by_recipient: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---- muse thread (1:1 chat) ------------------------------------------------

export async function fetchMuseThread(
  recipient: string,
  threadId?: string,
): Promise<{
  items: ThreadItem[];
  error: string | null;
}> {
  let query = db
    .from("relay_messages")
    .select("id,recipient,action,params,status,attempts,created_at,expires_at,claim_expires_at")
    .eq("recipient", recipient)
    .neq("action", "command");

  if (threadId) {
    query = query.eq("params->>thread_id", threadId);
  } else {
    // Direct channel: only true direct messages. Group fan-out rows carry
    // thread_id = group_id (stamped server-side) and project conversation
    // rows carry their conversation id — both must stay out of this view.
    query = query.is("params->>thread_id", null);
  }

  const msgs = await query.order("created_at", { ascending: false }).limit(50);
  if (msgs.error) return { items: [], error: msgs.error.message };
  const rows = (msgs.data ?? []) as RelayMessage[];
  const items: ThreadItem[] = [];
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const res = await db
      .from("relay_results")
      .select("message_id,status,output,error,created_at")
      .in("message_id", ids);
    if (res.error) return { items: [], error: res.error.message };
    const byMessage = new Map<string, RelayResult>();
    for (const r of res.data ?? []) byMessage.set(r.message_id, r as RelayResult);
    for (const m of [...rows].reverse()) {
      items.push({ message: m, result: byMessage.get(m.id) ?? null });
    }
  }
  return { items, error: null };
}

/** Page size for the Overview "Recent activity" infinite scroll feed. */
export const FLEET_ACTIVITY_PAGE_SIZE = 30;

export async function fetchFleetActivity(
  limit: number = FLEET_ACTIVITY_PAGE_SIZE,
  offset = 0,
): Promise<{
  items: FleetActivityItem[];
  error: string | null;
}> {
  const msgs = await db
    .from("relay_messages")
    .select("id,recipient,action,params,status,attempts,created_at,expires_at,claim_expires_at")
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);
  if (msgs.error) return { items: [], error: msgs.error.message };
  const rows = (msgs.data ?? []) as (RelayMessage & { recipient: string })[];
  if (rows.length === 0) return { items: [], error: null };

  const ids = rows.map((r) => r.id);
  const res = await db
    .from("relay_results")
    .select("message_id,status,output,error,created_at")
    .in("message_id", ids);
  if (res.error) return { items: [], error: res.error.message };

  const byMessage = new Map<string, RelayResult>();
  for (const r of res.data ?? []) byMessage.set(r.message_id, r as RelayResult);

  return {
    items: rows.map((m) => ({
      recipient: m.recipient,
      // params->>thread_id: group fan-out rows are stamped with the group_id,
      // conversation sends carry the conversation id, direct channel is null.
      threadId: readThreadParam(m.params),
      message: m,
      result: byMessage.get(m.id) ?? null,
    })),
    error: null,
  };
}

/** Extracts params.thread_id as string | null from the params JSON column. */
function readThreadParam(params: unknown): string | null {
  const tid = (params as { thread_id?: unknown } | null)?.thread_id;
  return typeof tid === "string" && tid.length > 0 ? tid : null;
}

// ---- v9: AI usage quota reports ---------------------------------------------
// Owner asks a muse for its AI account quota via params.command = "usage"
// (prompt "/usage"). The muse answers with a human summary in output.text and
// a machine JSON in output.notes (submit_result only allows
// dropbox_paths/notes/text, so the JSON rides in notes, ≤ 2000 chars).

export interface UsageReport {
  plan: string;
  weeklyUsedPercent: number;
  weeklyRemainingPercent: number;
  weeklyResetAt: string;
  additionalTokensUsedPercent: number;
  /** Kept as string ("31B") — the muse's own unit, not a plain number. */
  additionalTokensRemaining: string;
  checkedAt: string;
  /** relay_results.created_at of the row the report was parsed from. */
  resultAt: string;
}

/** Raw snake_case JSON the muse packs into notes for a usage request. */
interface UsageNotesPayload {
  command?: unknown;
  plan?: unknown;
  weekly_used_percent?: unknown;
  weekly_remaining_percent?: unknown;
  weekly_reset_at?: unknown;
  additional_tokens_used_percent?: unknown;
  additional_tokens_remaining?: unknown;
  checked_at?: unknown;
}

/** notes → JSON.parse(trim). Never throws; null on any failure. */
function parseNotesJson(raw: string): UsageNotesPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as UsageNotesPayload;
    }
  } catch {
    // fall through
  }
  return null;
}

/** text → first {...} block (task contract fallback when notes is unparseable). */
function parseTextJsonBlock(raw: string): UsageNotesPayload | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as UsageNotesPayload;
    }
  } catch {
    // fall through
  }
  return null;
}

function numOr(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function strOr(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return fallback;
}

/** Validates the payload (numeric weekly_used_percent 0–100 required). */
function toUsageReport(payload: UsageNotesPayload, resultAt: string): UsageReport | null {
  const used = numOr(payload.weekly_used_percent, NaN);
  if (!Number.isFinite(used) || used < 0 || used > 100) return null;
  const remaining = numOr(
    payload.weekly_remaining_percent,
    Math.max(0, 100 - Math.round(used)),
  );
  return {
    plan: strOr(payload.plan, ""),
    weeklyUsedPercent: used,
    weeklyRemainingPercent: remaining,
    weeklyResetAt: strOr(payload.weekly_reset_at, ""),
    additionalTokensUsedPercent: numOr(payload.additional_tokens_used_percent, 0),
    additionalTokensRemaining: strOr(payload.additional_tokens_remaining, ""),
    checkedAt: strOr(payload.checked_at, resultAt),
    resultAt,
  };
}

export async function fetchUsageReports(): Promise<{
  reports: Map<string, UsageReport>;
  error: string | null;
}> {
  const reports = new Map<string, UsageReport>();
  try {
    const msgs = await db
      .from("relay_messages")
      .select("id,recipient,params,created_at")
      .eq("params->>command", "usage")
      .order("created_at", { ascending: false })
      .limit(100);
    if (msgs.error) return { reports, error: msgs.error.message };
    const rows = (msgs.data ?? []) as {
      id: string;
      recipient: string;
      created_at: string;
    }[];
    if (rows.length === 0) return { reports, error: null };

    const ids = rows.map((r) => r.id);
    const res = await db
      .from("relay_results")
      .select("message_id,status,output,created_at")
      .in("message_id", ids)
      .eq("status", "done");
    if (res.error) return { reports, error: res.error.message };

    const messageById = new Map(rows.map((r) => [r.id, r]));
    // Latest report per recipient: .in() results are unordered, so compare
    // result timestamps explicitly instead of relying on row order.
    for (const r of res.data ?? []) {
      if (r.status !== "done") continue;
      const msg = messageById.get(r.message_id);
      if (!msg || !msg.recipient) continue;
      const result = r as RelayResult;
      const resultAt = result.created_at || msg.created_at;
      const notesRaw = result.output?.notes ?? "";
      const textRaw = result.output?.text ?? "";
      const parsed =
        parseNotesJson(notesRaw) ??
        parseTextJsonBlock(notesRaw) ??
        parseNotesJson(textRaw) ??
        parseTextJsonBlock(textRaw);
      if (!parsed) continue;
      const report = toUsageReport(parsed, resultAt);
      if (!report) continue;

      const key = msg.recipient.toLowerCase();
      const prev = reports.get(key);
      const thisMs = new Date(resultAt).getTime();
      const prevMs = prev ? new Date(prev.resultAt).getTime() : NaN;
      if (!prev || (Number.isFinite(thisMs) && thisMs > prevMs)) {
        reports.set(key, report);
      }
    }
    return { reports, error: null };
  } catch (err) {
    return {
      reports,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export type RelayCommandKind = "usage" | "version";

export interface RelayCommandState {
  command: RelayCommandKind;
  status: OwnerState;
  createdAt: string;
}

/** Latest `usage` and `version` command row per lowercase muse recipient.
 * Used to disable re-sending until the previous command is done/failed (or
 * expired so an offline muse never permanently locks the control). */
export async function fetchCommandStates(): Promise<{
  states: Map<string, Partial<Record<RelayCommandKind, RelayCommandState>>>;
  error: string | null;
}> {
  const states = new Map<string, Partial<Record<RelayCommandKind, RelayCommandState>>>();
  try {
    const msgs = await db
      .from("relay_messages")
      .select("id,recipient,status,params,created_at,expires_at,claim_expires_at")
      .eq("action", "command")
      .order("created_at", { ascending: false })
      .limit(300);
    if (msgs.error) return { states, error: msgs.error.message };
    for (const row of msgs.data ?? []) {
      const recipient = typeof row.recipient === "string" ? row.recipient.toLowerCase() : "";
      if (!recipient) continue;
      const cmdRaw = (row.params as { command?: unknown } | null)?.command;
      if (cmdRaw !== "usage" && cmdRaw !== "version") continue;
      let entry = states.get(recipient);
      if (!entry) {
        entry = {};
        states.set(recipient, entry);
      }
      if (entry[cmdRaw]) continue;
      entry[cmdRaw] = {
        command: cmdRaw,
        status: ownerState(
          String(row.status ?? "pending"),
          typeof row.expires_at === "string" ? row.expires_at : null,
          typeof row.claim_expires_at === "string" ? row.claim_expires_at : null,
        ),
        createdAt: String(row.created_at ?? ""),
      };
    }
    return { states, error: null };
  } catch (err) {
    return {
      states,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function sendUsageRequest(recipient: string) {
  return sendMessage({
    recipient,
    action: "command",
    params: { command: "usage", prompt: "/usage" },
  });
}

export async function sendVersionRequest(recipient: string) {
  return sendMessage({
    recipient,
    action: "command",
    params: { command: "version", prompt: "/version" },
  });
}

function parseReplyTo(raw: unknown): ReplyToMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as { message_id?: unknown; sender?: unknown; excerpt?: unknown };
  const sender = typeof obj.sender === "string" ? obj.sender.trim() : "";
  if (!sender) return null;
  const excerpt = typeof obj.excerpt === "string" ? obj.excerpt : "";
  const message_id =
    typeof obj.message_id === "string" && obj.message_id.length > 0
      ? obj.message_id
      : undefined;
  return message_id ? { message_id, sender, excerpt } : { sender, excerpt };
}

// ---- group thread ----------------------------------------------------------

function batchState(
  rows: { id: string; status: string }[],
  results: Map<string, RelayResult>,
): { state: GroupBubble["state"]; error: string | null } {
  let failedErr: string | null = null;
  let pending = false;
  let processing = false;
  for (const r of rows) {
    if (r.status === "failed") {
      failedErr = results.get(r.id)?.error ?? tNow("api.failed");
      return { state: "failed", error: failedErr };
    }
    if (r.status === "pending") pending = true;
    if (r.status === "processing") processing = true;
  }
  if (pending) return { state: "pending", error: null };
  if (processing) return { state: "processing", error: null };
  return { state: "done", error: null };
}

// v8 reply=result model: owner utterances render as one bubble per fan-out
// batch; each muse reply renders from the relay_results row recorded on the
// message that muse claimed — so a reply stays visible even when it mentions
// nobody (no fan-out rows are created for it).
// v9: also returns the group regulation text (system prompt) for the
// collapsed prepended block; null while the group has no rules yet.
export async function fetchGroupThread(groupId: string): Promise<{
  bubbles: GroupBubble[];
  rules: string | null;
  error: string | null;
}> {
  const [{ data: posts, error: pe }, { data: memberRows, error: gme }, { data: groupRows, error: ge }] =
    await Promise.all([
      db
        .from("relay_group_posts")
        .select("message_id,from_kind,from_name,turn,batch_id,created_at")
        .eq("group_id", groupId)
        .order("created_at", { ascending: true })
        .limit(400),
      db
        .from("relay_group_members")
        .select("muse_recipient,name")
        .eq("group_id", groupId),
      db
        .from("relay_groups")
        .select("rules")
        .eq("id", groupId)
        .maybeSingle(),
    ]);
  if (pe) return { bubbles: [], rules: null, error: pe.message };
  if (gme) return { bubbles: [], rules: null, error: gme.message };
  if (ge) return { bubbles: [], rules: null, error: ge.message };
  const rules = typeof groupRows?.rules === "string" && groupRows.rules.length > 0 ? groupRows.rules : null;
  const postRows = (posts ?? []) as GroupPost[];
  const nameByRecipient = new Map<string, string>();
  for (const m of memberRows ?? []) {
    nameByRecipient.set(String(m.muse_recipient).toLowerCase(), String(m.name));
  }
  if (postRows.length === 0) return { bubbles: [], rules, error: null };

  const ids = [...new Set(postRows.map((p) => p.message_id))];
  const [
    { data: msgs, error: me },
    { data: results, error: re },
    { data: museRows },
  ] = await Promise.all([
    db.from("relay_messages").select("id,recipient,action,status,params,created_at").in("id", ids),
    db.from("relay_results").select("message_id,status,output,error,created_at").in("message_id", ids),
    db.from("relay_muses").select("recipient,name"),
  ]);
  if (me) return { bubbles: [], rules, error: me.message };
  if (re) return { bubbles: [], rules, error: re.message };
  // Registry names fill gaps for members removed after they replied.
  for (const m of museRows ?? []) {
    const key = String(m.recipient).toLowerCase();
    if (!nameByRecipient.has(key)) nameByRecipient.set(key, String(m.name));
  }

  // Group bubbles only need a narrow slice of each message row.
  type MsgRow = {
    id: string;
    recipient: string;
    action?: string;
    status: string;
    params: { prompt?: string; reference_dropbox_paths?: unknown; reply_to?: unknown };
  };
  const msgMap = new Map<string, MsgRow>(
    (msgs ?? [])
      .filter((m) => (m as MsgRow).action !== "command")
      .map((m) => [m.id, m as MsgRow]),
  );
  const resMap = new Map<string, RelayResult>((results ?? []).map((r) => [r.message_id, r as RelayResult]));

  const bubbles: GroupBubble[] = [];

  // Bridge hand-off refs ride in fan-out row params — keep string entries only
  // (the edge already caps at 4 and validates prefix, this is just type guard).
  const readRefPaths = (params: MsgRow["params"] | undefined): string[] => {
    const raw = params?.reference_dropbox_paths;
    if (!Array.isArray(raw)) return [];
    return raw.filter((p): p is string => typeof p === "string" && p.length > 0);
  };

  // Owner utterances: one bubble per fan-out batch (delivery rows share it).
  const seenBatch = new Set<string>();
  for (const p of postRows) {
    if (p.from_kind !== "owner" || seenBatch.has(p.batch_id)) continue;
    seenBatch.add(p.batch_id);
    const rows = postRows
      .filter((q) => q.batch_id === p.batch_id)
      .map((q) => msgMap.get(q.message_id))
      .filter((m): m is MsgRow => Boolean(m));
    const first = rows[0];
    if (!first) continue;
    const b = batchState(rows, resMap);
    let ownerPaths: string[] = [];
    for (const r of rows) {
      const refs = readRefPaths(r.params);
      if (refs.length > 0) {
        ownerPaths = refs;
        break;
      }
    }
    const replyTo = parseReplyTo(first.params?.reply_to);
    bubbles.push({
      batchId: p.batch_id,
      kind: "owner",
      name: p.from_name,
      time: p.created_at,
      state: b.state,
      text: stripReplyPrefix((first.params?.prompt ?? "").replace(/^\[[^\]]+\]:\s*/, "")),
      paths: ownerPaths,
      refPaths: [],
      notes: null,
      error: b.state === "failed" ? b.error : null,
      replyTo,
    });
  }

  // Muse replies: one bubble per claimed group row — every post row whose
  // message carries a result (done/failed) or is currently processing.
  // Owner record-only rows are done without a result, so they never match.
  for (const p of postRows) {
    const msg = msgMap.get(p.message_id);
    if (!msg) continue;
    const result = resMap.get(p.message_id) ?? null;
    if (!result && msg.status !== "processing") continue;
    const state: GroupBubble["state"] = result
      ? result.status === "failed"
        ? "failed"
        : "done"
      : "processing";
    bubbles.push({
      batchId: p.message_id,
      kind: "muse",
      name: nameByRecipient.get(String(msg.recipient).toLowerCase()) ?? "Muse",
      time: result?.created_at ?? p.created_at,
      state,
      text: result?.output?.text ?? "",
      paths: result?.output?.dropbox_paths ?? [],
      refPaths: readRefPaths(msg.params),
      notes: result?.output?.notes ?? null,
      error: state === "failed" ? result?.error ?? tNow("api.failed") : null,
    });
  }

  bubbles.sort((a, b) => a.time.localeCompare(b.time));
  return { bubbles, rules, error: null };
}

// ---- v7: OpenAI Compatible Agents ------------------------------------------

export async function listOpenAIAgents(): Promise<{
  data: OpenAIAgent[];
  error: string | null;
}> {
  const { data, error } = await db
    .from("relay_agents_openai")
    .select("id,name,base_url,model,api_key,system_prompt,created_at")
    .order("created_at", { ascending: true });
  return { data: (data ?? []) as OpenAIAgent[], error: error?.message ?? null };
}

export async function createOpenAIAgent(input: {
  name: string;
  base_url: string;
  model: string;
  api_key: string;
  system_prompt: string;
}): Promise<{ data?: OpenAIAgent; error: string | null }> {
  const auth = await requireUserId();
  if (!auth.userId) return { error: auth.error };

  const { data, error } = await db
    .from("relay_agents_openai")
    .insert({
      owner_id: auth.userId,
      name: input.name,
      base_url: input.base_url,
      model: input.model,
      api_key: input.api_key,
      system_prompt: input.system_prompt,
    })
    .select("id,name,base_url,model,api_key,system_prompt,created_at")
    .single();
  return { data: data as OpenAIAgent | undefined, error: error?.message ?? null };
}

export async function updateOpenAIAgent(
  id: string,
  input: {
    name: string;
    base_url: string;
    model: string;
    api_key: string;
    system_prompt: string;
  },
): Promise<string | null> {
  const { error } = await db
    .from("relay_agents_openai")
    .update({
      name: input.name,
      base_url: input.base_url,
      model: input.model,
      api_key: input.api_key,
      system_prompt: input.system_prompt,
    })
    .eq("id", id);
  if (error) return error.message;

  await db
    .from("relay_project_agents")
    .update({ agent_name: input.name })
    .eq("agent_kind", "openai")
    .eq("agent_ref", id);
  return null;
}

export async function deleteOpenAIAgent(id: string): Promise<string | null> {
  const { error: apiErr } = await gatewayRequest(
    `/api/agents/openai/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  if (!apiErr) return null;
  if (apiErr !== "not_found" && apiErr !== "service_role_missing") {
    return apiErr;
  }

  const paErr = await deleteProjectAgentByRef("openai", id);
  if (paErr) return paErr;

  await db.from("relay_openai_messages").delete().eq("agent_ref", id);

  const { error } = await db
    .from("relay_agents_openai")
    .delete()
    .eq("id", id);
  return error?.message ?? null;
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.toLowerCase().endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && err.name === "AbortError";
}

function mapOpenAIProxyError(codeOrMsg: string): string {
  switch (codeOrMsg) {
    // timeout_20s / timeout_60s are legacy codes from the pre-45s/180s server
    // builds; kept so an older server still renders a readable message.
    case "timeout_45s":
    case "timeout_20s":
      return tNow("api.timeoutTest");
    case "timeout_180s":
    case "timeout_60s":
      return tNow("api.timeoutChat");
    case "empty_choices":
      return tNow("api.noChoices");
    case "empty_reply":
      return tNow("api.emptyReply");
    case "invalid_json_response":
      return tNow("api.invalidJson");
    default:
      return codeOrMsg;
  }
}

export async function testOpenAIAgentConnection(
  agent: Pick<OpenAIAgent, "base_url" | "model" | "api_key"> & { id?: string },
): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const jwt = await getOwnerJwt();
  if (!jwt) {
    return { ok: false, latencyMs: 0, error: tNow("api.sessionExpired") };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 50000);
  const started = performance.now();

  try {
    const res = await fetch("/api/openai/test", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(agent.id ? { agent_id: agent.id } : {}),
        base_url: agent.base_url,
        model: agent.model,
        api_key: agent.api_key,
      }),
      signal: controller.signal,
    });
    const fallbackLatency = Math.round(performance.now() - started);
    const payload = await readJsonPayload(res);
    const latencyMs =
      typeof payload?.latencyMs === "number" ? payload.latencyMs : fallbackLatency;

    if (!payload) {
      return {
        ok: false,
        latencyMs,
        error: res.ok ? tNow("api.invalidJson") : `HTTP ${res.status}`,
      };
    }

    if (res.ok && payload.ok === true) {
      const reply = typeof payload.reply === "string" ? payload.reply.trim() : "";
      return { ok: true, latencyMs, reply: reply || "OK" };
    }

    const rawErr =
      typeof payload.error === "string" && payload.error
        ? payload.error
        : `HTTP ${res.status}`;
    return { ok: false, latencyMs, error: mapOpenAIProxyError(rawErr) };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    if (isAbortError(err)) {
      return { ok: false, latencyMs, error: tNow("api.timeoutTest") };
    }
    return {
      ok: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

export interface OpenAIChatHistoryTurn {
  role: "owner" | "agent" | "user" | "assistant";
  content: string;
  status?: "done" | "failed";
}

export interface OpenAIChatOptions {
  signal?: AbortSignal;
  conversationId?: string;
  attachmentDropboxPaths?: string[];
}

export async function callOpenAIChatCompletion(
  agent: Pick<OpenAIAgent, "id">,
  history: OpenAIChatHistoryTurn[],
  prompt: string,
  options?: AbortSignal | OpenAIChatOptions,
): Promise<{ content?: string; error?: string }> {
  const opts: OpenAIChatOptions =
    options && options instanceof AbortSignal ? { signal: options } : (options ?? {});
  const signal = opts.signal;

  const jwt = await getOwnerJwt();
  if (!jwt) {
    return { error: tNow("api.sessionExpired") };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 190000);
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener("abort", onExternalAbort);

  const messages = [
    ...history
      .filter((m) => (m.status ?? "done") === "done" && m.content.trim().length > 0)
      .slice(-16)
      .map((m) => ({
        role: (m.role === "owner" || m.role === "user" ? "user" : "assistant") as
          | "user"
          | "assistant",
        content: m.content,
      })),
    { role: "user" as const, content: prompt },
  ];

  try {
    const res = await fetch("/api/openai/chat", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        agent_id: agent.id,
        messages,
        ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
        ...(opts.attachmentDropboxPaths && opts.attachmentDropboxPaths.length > 0
          ? { attachment_dropbox_paths: opts.attachmentDropboxPaths }
          : {}),
      }),
      signal: controller.signal,
    });

    const payload = await readJsonPayload(res);
    if (!payload) {
      return { error: res.ok ? tNow("api.invalidJson") : `HTTP ${res.status}` };
    }

    const rawErr = typeof payload.error === "string" && payload.error ? payload.error : "";
    if (!res.ok || rawErr) {
      return { error: mapOpenAIProxyError(rawErr || `HTTP ${res.status}`) };
    }

    const content = typeof payload.content === "string" ? payload.content : "";
    if (!content.trim()) {
      return { error: tNow("api.emptyReply") };
    }
    return { content };
  } catch (err) {
    if (isAbortError(err)) {
      return { error: tNow("api.timeoutChat") };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
  }
}

// ---- v7: Projects & Project Agents -----------------------------------------

export async function listProjects(): Promise<{
  data: Project[];
  error: string | null;
}> {
  const { data, error } = await db
    .from("relay_projects")
    .select("id,name,description,created_at")
    .order("created_at", { ascending: true });
  return { data: (data ?? []) as Project[], error: error?.message ?? null };
}

export async function createProject(input: {
  name: string;
  description: string;
}): Promise<{ data?: Project; error: string | null }> {
  const auth = await requireUserId();
  if (!auth.userId) return { error: auth.error };

  const { data, error } = await db
    .from("relay_projects")
    .insert({
      owner_id: auth.userId,
      name: input.name,
      description: input.description,
    })
    .select("id,name,description,created_at")
    .single();
  return { data: data as Project | undefined, error: error?.message ?? null };
}

export async function updateProject(
  id: string,
  input: { name: string; description: string },
): Promise<string | null> {
  const { error } = await db
    .from("relay_projects")
    .update({ name: input.name, description: input.description })
    .eq("id", id);
  return error?.message ?? null;
}

export async function deleteProject(id: string): Promise<string | null> {
  // Clean up any relay_groups linked by this project's conversations
  const { data: convs } = await db
    .from("relay_conversations")
    .select("group_id")
    .eq("project_id", id)
    .not("group_id", "is", null);

  const { error } = await db.from("relay_projects").delete().eq("id", id);
  if (error) return error.message;

  const groupIds = (convs ?? [])
    .map((c) => (c as { group_id: string | null }).group_id)
    .filter((gid): gid is string => Boolean(gid));
  if (groupIds.length > 0) {
    await db.from("relay_groups").delete().in("id", groupIds);
  }
  return null;
}

export async function listProjectAgents(): Promise<{
  data: ProjectAgent[];
  error: string | null;
}> {
  const { data, error } = await db
    .from("relay_project_agents")
    .select("id,project_id,agent_kind,agent_ref,agent_name,created_at")
    .order("created_at", { ascending: true });
  return { data: (data ?? []) as ProjectAgent[], error: error?.message ?? null };
}

export async function syncProjectAgents(
  projectId: string,
  desired: { agent_kind: AgentKind; agent_ref: string; agent_name: string }[],
): Promise<string | null> {
  const auth = await requireUserId();
  if (!auth.userId) return auth.error;

  const { data: existingRows, error: fetchErr } = await db
    .from("relay_project_agents")
    .select("id,agent_kind,agent_ref,agent_name")
    .eq("project_id", projectId);
  if (fetchErr) return fetchErr.message;

  const existing = (existingRows ?? []) as {
    id: string;
    agent_kind: AgentKind;
    agent_ref: string;
    agent_name: string;
  }[];

  const keyOf = (k: AgentKind, ref: string) => `${k}:${ref}`;
  const desiredMap = new Map(desired.map((d) => [keyOf(d.agent_kind, d.agent_ref), d]));
  const existingMap = new Map(existing.map((e) => [keyOf(e.agent_kind, e.agent_ref), e]));

  const toDeleteIds = existing
    .filter((e) => !desiredMap.has(keyOf(e.agent_kind, e.agent_ref)))
    .map((e) => e.id);

  if (toDeleteIds.length > 0) {
    const { error: delErr } = await db
      .from("relay_project_agents")
      .delete()
      .in("id", toDeleteIds);
    if (delErr) return delErr.message;
  }

  const toInsert = desired
    .filter((d) => !existingMap.has(keyOf(d.agent_kind, d.agent_ref)))
    .map((d) => ({
      project_id: projectId,
      owner_id: auth.userId,
      agent_kind: d.agent_kind,
      agent_ref: d.agent_ref,
      agent_name: d.agent_name,
    }));

  if (toInsert.length > 0) {
    const { error: insErr } = await db.from("relay_project_agents").insert(toInsert);
    if (insErr) return insErr.message;
  }

  const toRename = existing.filter((e) => {
    const target = desiredMap.get(keyOf(e.agent_kind, e.agent_ref));
    return target && target.agent_name !== e.agent_name;
  });
  for (const e of toRename) {
    const target = desiredMap.get(keyOf(e.agent_kind, e.agent_ref));
    if (!target) continue;
    await db
      .from("relay_project_agents")
      .update({ agent_name: target.agent_name })
      .eq("id", e.id);
  }

  return null;
}

export async function removeProjectAgent(
  projectId: string,
  agentKind: AgentKind,
  agentRef: string,
): Promise<string | null> {
  const { error } = await db
    .from("relay_project_agents")
    .delete()
    .eq("project_id", projectId)
    .eq("agent_kind", agentKind)
    .eq("agent_ref", agentRef);
  return error?.message ?? null;
}

// ---- v7: Conversations & OpenAI Messages -----------------------------------

function normalizeConversation(row: Record<string, unknown>): Conversation {
  const rawParts = row.participants;
  const participants: ConversationParticipant[] = Array.isArray(rawParts)
    ? rawParts
        .filter(
          (p): p is ConversationParticipant =>
            Boolean(p) &&
            typeof p === "object" &&
            "kind" in p &&
            "ref" in p &&
            "name" in p,
        )
        .map((p) => ({
          kind: p.kind === "openai" ? "openai" : "muse",
          ref: String(p.ref),
          name: String(p.name),
        }))
    : [];

  return {
    id: String(row.id),
    project_id: String(row.project_id),
    title: String(row.title),
    mode: row.mode as ConversationMode,
    group_id: row.group_id ? String(row.group_id) : null,
    participants,
    system_prompt:
      typeof row.system_prompt === "string" && row.system_prompt.length > 0
        ? row.system_prompt
        : null,
    created_at: String(row.created_at),
  };
}

function isMissingSchemaColumnError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  const code = err.code ?? "";
  const msg = (err.message ?? "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache")
  );
}

export async function listConversations(): Promise<{
  data: Conversation[];
  error: string | null;
}> {
  let { data, error } = await db
    .from("relay_conversations")
    .select("id,project_id,title,mode,group_id,participants,system_prompt,created_at")
    .order("created_at", { ascending: true });
  if (isMissingSchemaColumnError(error)) {
    const legacy = await db
      .from("relay_conversations")
      .select("id,project_id,title,mode,group_id,participants,created_at")
      .order("created_at", { ascending: true });
    data = legacy.data as typeof data;
    error = legacy.error;
  }
  return {
    data: (data ?? []).map((r) => normalizeConversation(r as Record<string, unknown>)),
    error: error?.message ?? null,
  };
}

export async function createConversation(input: {
  project_id: string;
  title: string;
  mode: ConversationMode;
  group_id: string | null;
  participants: ConversationParticipant[];
}): Promise<{ data?: Conversation; error: string | null }> {
  const auth = await requireUserId();
  if (!auth.userId) return { error: auth.error };

  const payload = {
    project_id: input.project_id,
    owner_id: auth.userId,
    title: input.title,
    mode: input.mode,
    group_id: input.group_id,
    participants: input.participants,
  };
  let { data, error } = await db
    .from("relay_conversations")
    .insert(payload)
    .select("id,project_id,title,mode,group_id,participants,system_prompt,created_at")
    .single();
  if (isMissingSchemaColumnError(error)) {
    const legacy = await db
      .from("relay_conversations")
      .insert(payload)
      .select("id,project_id,title,mode,group_id,participants,created_at")
      .single();
    data = legacy.data as typeof data;
    error = legacy.error;
  }
  if (error || !data) return { error: error?.message ?? tNow("api.createConvFailed") };
  return { data: normalizeConversation(data as Record<string, unknown>), error: null };
}

export async function updateConversationSystemPrompt(
  conversationId: string,
  systemPrompt: string | null,
): Promise<string | null> {
  const trimmed = systemPrompt?.trim() ?? "";
  const { error } = await db
    .from("relay_conversations")
    .update({ system_prompt: trimmed.length > 0 ? trimmed : null })
    .eq("id", conversationId);
  return error?.message ?? null;
}

export async function deleteConversation(
  id: string,
  groupId?: string | null,
): Promise<string | null> {
  const { error } = await db.from("relay_conversations").delete().eq("id", id);
  if (error) return error.message;
  if (groupId) {
    await db.from("relay_groups").delete().eq("id", groupId);
  }
  await db.from("relay_messages").delete().eq("params->>thread_id", id);
  return null;
}

function normalizeOpenAIMessage(row: Record<string, unknown>): OpenAIMessage {
  const rawPaths = row.dropbox_paths;
  const dropbox_paths = Array.isArray(rawPaths)
    ? rawPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  return {
    id: String(row.id),
    conversation_id: String(row.conversation_id),
    role: row.role === "owner" ? "owner" : "agent",
    agent_ref: row.agent_ref ? String(row.agent_ref) : null,
    agent_name: String(row.agent_name ?? ""),
    content: String(row.content ?? ""),
    dropbox_paths,
    reply_to: parseReplyTo(row.reply_to),
    // v10 cross-tag: "pending" rows are dispatch requests and must survive
    // normalization untouched (they render as typing bubbles, never text).
    status: row.status === "failed" ? "failed" : row.status === "pending" ? "pending" : "done",
    error: typeof row.error === "string" ? row.error : null,
    turn: typeof row.turn === "number" && Number.isInteger(row.turn) ? row.turn : null,
    created_at: String(row.created_at),
  };
}

export async function fetchOpenAIMessages(conversationId: string): Promise<{
  data: OpenAIMessage[];
  error: string | null;
}> {
  let { data, error } = await db
    .from("relay_openai_messages")
    .select(
      "id,conversation_id,role,agent_ref,agent_name,content,dropbox_paths,reply_to,status,error,turn,created_at",
    )
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .limit(300);
  if (isMissingSchemaColumnError(error)) {
    // Pre-v10 schema (no turn / dropbox_paths / reply_to columns yet).
    const legacy = await db
      .from("relay_openai_messages")
      .select("id,conversation_id,role,agent_ref,agent_name,content,status,error,created_at")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true })
      .limit(300);
    data = legacy.data as typeof data;
    error = legacy.error;
  }
  return {
    data: (data ?? []).map((r) => normalizeOpenAIMessage(r as Record<string, unknown>)),
    error: error?.message ?? null,
  };
}

export async function insertOpenAIMessage(input: {
  conversation_id: string;
  role: "owner" | "agent";
  agent_ref: string | null;
  agent_name: string;
  content: string;
  dropbox_paths?: string[];
  reply_to?: ReplyToMeta | null;
  status?: "done" | "failed";
  error?: string | null;
}): Promise<{ data?: OpenAIMessage; error: string | null }> {
  const auth = await requireUserId();
  if (!auth.userId) return { error: auth.error };

  const baseRow = {
    conversation_id: input.conversation_id,
    owner_id: auth.userId,
    role: input.role,
    agent_ref: input.agent_ref,
    agent_name: input.agent_name,
    content: input.content,
    status: input.status ?? "done",
    error: input.error ?? null,
  };

  let { data, error } = await db
    .from("relay_openai_messages")
    .insert({
      ...baseRow,
      ...(input.dropbox_paths !== undefined ? { dropbox_paths: input.dropbox_paths } : {}),
      ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}),
    })
    .select(
      "id,conversation_id,role,agent_ref,agent_name,content,dropbox_paths,reply_to,status,error,created_at",
    )
    .single();
  if (isMissingSchemaColumnError(error)) {
    const legacy = await db
      .from("relay_openai_messages")
      .insert(baseRow)
      .select("id,conversation_id,role,agent_ref,agent_name,content,status,error,created_at")
      .single();
    data = legacy.data as typeof data;
    error = legacy.error;
  }
  return {
    data: data ? normalizeOpenAIMessage(data as Record<string, unknown>) : undefined,
    error: error?.message ?? null,
  };
}

/** v10 cross-tag: flips a pending dispatch-request row to done/failed after
 * the dashboard dispatched the tagged collaborator. Owner RLS scopes the
 * update to this owner's own rows. */
export async function updateOpenAIMessage(
  id: string,
  patch: { status: "done" | "failed" | "pending"; content?: string; error?: string | null },
): Promise<string | null> {
  if (Object.keys(patch).length === 0) return null;
  const { error } = await db
    .from("relay_openai_messages")
    .update(patch)
    .eq("id", id);
  return error?.message ?? null;
}

/** Atomic dispatch claim for a pending row. PostgREST re-evaluates the WHERE
 * under the row lock, so with two tabs polling the same conversation exactly
 * one `update().select()` returns a row — the loser sees 0 and skips. The
 * 5-minute stale window reclaims claims from a tab that died mid-dispatch
 * (upstream timeout ceiling is 180s + latency). */
export async function claimPendingOpenAIMessage(id: string): Promise<boolean> {
  const staleBefore = new Date(Date.now() - 5 * 60_000).toISOString();
  const { data, error } = await db
    .from("relay_openai_messages")
    .update({ claimed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("status", "pending")
    // The ISO value carries colons — double-quote it so PostgREST's or=
    // parser treats it as one literal, not field:op fragments.
    .or(`claimed_at.is.null,claimed_at.lt."${staleBefore}"`)
    .select("id");
  return !error && (data?.length ?? 0) === 1;
}

// ---- v1 gateway: API keys & usage analytics (server /api/*, owner JWT) ------

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  key: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
}

export interface CreatedApiKey {
  id: string;
  name: string;
  prefix: string;
  /** Full secret — returned once at creation, never again. */
  key: string;
  created_at: string;
  expires_at: string | null;
}

export interface UsageSummaryDay {
  date: string;
  requests: number;
  errors: number;
  avg_latency_ms: number;
}

export interface UsageSummaryModel {
  model: string;
  requests: number;
  errors: number;
}

export interface UsageSummaryKey {
  key_id: string;
  key_name: string;
  requests: number;
}

export interface UsageSummary {
  days: UsageSummaryDay[];
  by_model: UsageSummaryModel[];
  by_key: UsageSummaryKey[];
  totals: { requests: number; errors: number; success_rate: number };
}

export interface RelayUsageDay {
  date: string;
  chat: number;
  image: number;
  video: number;
  done: number;
  failed: number;
}

export interface RelayUsageSummary {
  days: RelayUsageDay[];
}

/** Shared JSON call to the v1 gateway with the owner's Supabase JWT. */
async function gatewayRequest(
  url: string,
  init?: RequestInit,
): Promise<{ payload: Record<string, unknown> | null; error: string | null }> {
  const jwt = await getOwnerJwt();
  if (!jwt) {
    return { payload: null, error: tNow("api.sessionExpired") };
  }
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${jwt}`,
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const payload = await readJsonPayload(res);
    if (!res.ok) {
      const errMsg =
        typeof payload?.message === "string" && payload.message.trim()
          ? payload.message.trim()
          : "";
      const errCode =
        typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : "";
      return { payload, error: errMsg || errCode || `HTTP ${res.status}` };
    }
    return { payload, error: null };
  } catch (err) {
    return { payload: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function apiKeyFromRow(row: Record<string, unknown>): ApiKeyRow | null {
  if (typeof row.id !== "string" || typeof row.name !== "string" || typeof row.prefix !== "string") {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    key: typeof row.key === "string" ? row.key : null,
    created_at: typeof row.created_at === "string" ? row.created_at : "",
    last_used_at: typeof row.last_used_at === "string" ? row.last_used_at : null,
    revoked_at: typeof row.revoked_at === "string" ? row.revoked_at : null,
    expires_at: typeof row.expires_at === "string" ? row.expires_at : null,
  };
}

export async function fetchApiKeys(): Promise<{ keys: ApiKeyRow[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/keys");
  if (error) return { keys: [], error };
  const raw = payload?.keys;
  if (!Array.isArray(raw)) return { keys: [], error: tNow("api.invalidJson") };
  const keys: ApiKeyRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = apiKeyFromRow(item as Record<string, unknown>);
    if (row) keys.push(row);
  }
  return { keys, error: null };
}

export async function createApiKey(
  name: string,
  expiresAt?: string,
): Promise<{ key: CreatedApiKey | null; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/keys", {
    method: "POST",
    body: JSON.stringify({
      name,
      ...(expiresAt ? { expires_at: expiresAt } : {}),
    }),
  });
  if (error) return { key: null, error };
  if (
    !payload ||
    typeof payload.id !== "string" ||
    typeof payload.name !== "string" ||
    typeof payload.prefix !== "string" ||
    typeof payload.key !== "string"
  ) {
    return { key: null, error: tNow("api.invalidJson") };
  }
  return {
    key: {
      id: payload.id,
      name: payload.name,
      prefix: payload.prefix,
      key: payload.key,
      created_at: typeof payload.created_at === "string" ? payload.created_at : "",
      expires_at: typeof payload.expires_at === "string" ? payload.expires_at : null,
    },
    error: null,
  };
}

export async function revokeApiKey(
  id: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(`/api/keys/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  });
  if (error) return { ok: false, error };
  return { ok: payload?.ok === true, error: null };
}

export async function deleteApiKey(
  id: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(`/api/keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (error) return { ok: false, error };
  return { ok: payload?.ok === true, error: null };
}

export async function fetchUsageSummary(
  days: 7 | 14 | 30,
): Promise<{ summary: UsageSummary | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(`/api/usage/summary?days=${days}`);
  if (error) return { summary: null, error };
  if (!payload || !Array.isArray(payload.days)) {
    return { summary: null, error: tNow("api.invalidJson") };
  }
  const parseDay = (item: unknown): UsageSummaryDay | null => {
    if (!item || typeof item !== "object") return null;
    const row = item as Record<string, unknown>;
    if (typeof row.date !== "string") return null;
    return {
      date: row.date,
      requests: numOr(row.requests, 0),
      errors: numOr(row.errors, 0),
      avg_latency_ms: numOr(row.avg_latency_ms, 0),
    };
  };
  const days_ = (payload.days as unknown[])
    .map(parseDay)
    .filter((d): d is UsageSummaryDay => d !== null);

  const byModel: UsageSummaryModel[] = Array.isArray(payload.by_model)
    ? (payload.by_model as unknown[])
        .filter(
          (m): m is Record<string, unknown> =>
            Boolean(m) && typeof m === "object" && typeof (m as Record<string, unknown>).model === "string",
        )
        .map((m) => ({
          model: String(m.model),
          requests: numOr(m.requests, 0),
          errors: numOr(m.errors, 0),
        }))
    : [];

  const byKey: UsageSummaryKey[] = Array.isArray(payload.by_key)
    ? (payload.by_key as unknown[])
        .filter((k): k is Record<string, unknown> => Boolean(k) && typeof k === "object")
        .map((k) => ({
          key_id: typeof k.key_id === "string" ? k.key_id : "",
          key_name: typeof k.key_name === "string" ? k.key_name : "",
          requests: numOr(k.requests, 0),
        }))
    : [];

  const totalsRaw =
    payload.totals && typeof payload.totals === "object" && !Array.isArray(payload.totals)
      ? (payload.totals as Record<string, unknown>)
      : {};
  const totals = {
    requests: numOr(totalsRaw.requests, days_.reduce((s, d) => s + d.requests, 0)),
    errors: numOr(totalsRaw.errors, days_.reduce((s, d) => s + d.errors, 0)),
    success_rate: numOr(totalsRaw.success_rate, 0),
  };
  return { summary: { days: days_, by_model: byModel, by_key: byKey, totals }, error: null };
}

export async function fetchRelayUsageSummary(
  days: 7 | 14 | 30,
): Promise<{ summary: RelayUsageSummary | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(`/api/usage/relay-summary?days=${days}`);
  if (error) return { summary: null, error };
  if (!payload || !Array.isArray(payload.days)) {
    return { summary: null, error: tNow("api.invalidJson") };
  }
  const parsed = (payload.days as unknown[])
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object")
    .map((row) => ({
      date: typeof row.date === "string" ? row.date : "",
      chat: numOr(row.chat, 0),
      image: numOr(row.image, 0),
      video: numOr(row.video, 0),
      done: numOr(row.done, 0),
      failed: numOr(row.failed, 0),
    }))
    .filter((d) => d.date !== "");
  return { summary: { days: parsed }, error: null };
}

// ---- request history (GET /api/usage/logs — server contract, frozen) --------
// Params: days=7|14|30, key_id=<uuid> (400 invalid_key_id when malformed),
// outcome=ok|error (400 invalid_outcome otherwise), limit, offset.
// Response: { logs: [...], total } — key_name can be null (e.g. fetch keys
// unavailable), key_id null for deleted keys.

export interface UsageLogRow {
  id: string;
  created_at: string;
  endpoint: string;
  model: string;
  status: number;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
  key_id: string | null;
  key_name: string | null;
}

export interface UsageLogsPage {
  logs: UsageLogRow[];
  total: number;
}

export interface UsageLogsParams {
  days?: 7 | 14 | 30;
  keyId?: string;
  outcome?: "ok" | "error";
  limit?: number;
  offset?: number;
}

function parseUsageLogRow(item: unknown): UsageLogRow | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const row = item as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.created_at !== "string") return null;
  if (typeof row.endpoint !== "string") return null;
  const status = numOr(row.status, NaN);
  if (!Number.isFinite(status)) return null;
  return {
    id: row.id,
    created_at: row.created_at,
    endpoint: row.endpoint,
    model: typeof row.model === "string" ? row.model : "",
    status,
    latency_ms: numOr(row.latency_ms, 0),
    prompt_tokens: typeof row.prompt_tokens === "number" ? row.prompt_tokens : null,
    completion_tokens: typeof row.completion_tokens === "number" ? row.completion_tokens : null,
    error: typeof row.error === "string" && row.error.length > 0 ? row.error : null,
    key_id: typeof row.key_id === "string" && row.key_id.length > 0 ? row.key_id : null,
    key_name: typeof row.key_name === "string" && row.key_name.length > 0 ? row.key_name : null,
  };
}

export async function fetchUsageLogs(
  params: UsageLogsParams = {},
): Promise<{ data: UsageLogsPage | null; error: string | null }> {
  const qs = new URLSearchParams();
  qs.set("days", String(params.days ?? 14));
  if (params.keyId) qs.set("key_id", params.keyId);
  if (params.outcome) qs.set("outcome", params.outcome);
  qs.set("limit", String(params.limit ?? 50));
  qs.set("offset", String(params.offset ?? 0));
  const { payload, error } = await gatewayRequest(`/api/usage/logs?${qs.toString()}`);
  if (error) return { data: null, error };
  if (!payload || !Array.isArray(payload.logs)) {
    return { data: null, error: tNow("api.invalidJson") };
  }
  const logs = (payload.logs as unknown[])
    .map(parseUsageLogRow)
    .filter((row): row is UsageLogRow => row !== null);
  return { data: { logs, total: numOr(payload.total, logs.length) }, error: null };
}

// ---- Tool Studio Projects (/api/tools/projects*, owner JWT) ----------------

function parseToolProjectState(raw: unknown): Record<string, unknown> | CinemaFlowProjectState | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as CinemaFlowProjectState;
      }
    } catch {
      return null;
    }
    return null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as CinemaFlowProjectState;
  }
  return null;
}

function parseToolGenerationJob(raw: unknown): ToolGenerationJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return null;
  const nodeType = r.node_type;
  if (nodeType !== "start" && nodeType !== "end" && nodeType !== "video") return null;
  const kind = r.kind === "video" ? "video" : "image";
  const status =
    r.status === "running" ||
    r.status === "done" ||
    r.status === "failed" ||
    r.status === "cancelled"
      ? r.status
      : "running";
  const rawJobs = Array.isArray(r.jobs)
    ? r.jobs
    : Array.isArray(r.jobs_meta)
      ? r.jobs_meta
      : [];
  const jobs = rawJobs
    .filter((j): j is Record<string, unknown> => Boolean(j) && typeof j === "object")
    .map((j, idx) => ({
      index: typeof j.index === "number" && Number.isFinite(j.index) ? j.index : idx,
      recipient: typeof j.recipient === "string" ? j.recipient : "",
      muse_name: typeof j.muse_name === "string" ? j.muse_name : "",
    }));
  const results = Array.isArray(r.results)
    ? r.results
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item, idx) => ({
          index:
            typeof item.index === "number" && Number.isFinite(item.index) ? item.index : idx,
          recipient: typeof item.recipient === "string" ? item.recipient : "",
          muse_name: typeof item.muse_name === "string" ? item.muse_name : "",
          dropbox_paths: Array.isArray(item.dropbox_paths)
            ? item.dropbox_paths.filter(
                (p): p is string => typeof p === "string" && p.trim().length > 0,
              )
            : [],
          error: typeof item.error === "string" && item.error.trim() ? item.error.trim() : null,
        }))
    : [];
  return {
    id: r.id,
    project_id: typeof r.project_id === "string" ? r.project_id : "",
    scene_index:
      typeof r.scene_index === "number" && Number.isFinite(r.scene_index) ? r.scene_index : 0,
    node_type: nodeType,
    kind,
    status,
    expected_count:
      typeof r.expected_count === "number" && Number.isFinite(r.expected_count)
        ? r.expected_count
        : Math.max(1, jobs.length),
    jobs,
    results,
    error: typeof r.error === "string" && r.error.trim() ? r.error.trim() : null,
    ...(typeof r.last_state_revision === "number" && Number.isFinite(r.last_state_revision)
      ? { last_state_revision: r.last_state_revision }
      : {}),
    created_at: typeof r.created_at === "string" ? r.created_at : "",
    updated_at: typeof r.updated_at === "string" ? r.updated_at : "",
  };
}

function parseToolGenerationJobs(raw: unknown): ToolGenerationJob[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(parseToolGenerationJob)
    .filter((j): j is ToolGenerationJob => j !== null);
}

function parseToolProject(raw: unknown, activeJobsRaw?: unknown): ToolProject | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || typeof r.name !== "string") return null;
  const rawRecipients = r.muse_recipients;
  const museRecipients = Array.isArray(rawRecipients)
    ? rawRecipients.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : [];
  const rawActiveJobs = Array.isArray(activeJobsRaw)
    ? activeJobsRaw
    : Array.isArray(r.active_jobs)
      ? r.active_jobs
      : undefined;
  return {
    id: r.id,
    tool_id: typeof r.tool_id === "string" ? r.tool_id : "cinemaflow",
    name: r.name,
    description: typeof r.description === "string" ? r.description : "",
    openai_agent_id: typeof r.openai_agent_id === "string" ? r.openai_agent_id : "",
    muse_recipients: museRecipients,
    state: parseToolProjectState(r.state ?? r.state_json),
    topic: typeof r.topic === "string" ? r.topic : undefined,
    scene_count:
      typeof r.scene_count === "number" && Number.isFinite(r.scene_count)
        ? r.scene_count
        : undefined,
    ...(typeof r.state_revision === "number" && Number.isFinite(r.state_revision)
      ? { state_revision: r.state_revision }
      : {}),
    ...(rawActiveJobs !== undefined ? { active_jobs: parseToolGenerationJobs(rawActiveJobs) } : {}),
    created_at: typeof r.created_at === "string" ? r.created_at : "",
    updated_at: typeof r.updated_at === "string" ? r.updated_at : "",
  };
}

function normalizeSceneRole(raw: unknown, idx: number, total: number): CinemaFlowSceneRole {
  if (raw === "hook" || raw === "setup" || raw === "body" || raw === "reward") {
    return raw;
  }
  if (idx === 0) return "hook";
  if (idx === 1) return "setup";
  if (idx === total - 1) return "reward";
  return "body";
}

function parseCinemaFlowStoryboard(raw: unknown, fallbackTopic = ""): CinemaFlowStoryboard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.scenes) || r.scenes.length === 0) return null;
  const total = r.scenes.length;
  const scenes: CinemaFlowScenePlan[] = [];
  for (let idx = 0; idx < total; idx++) {
    const item = r.scenes[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    const dur =
      typeof s.durationSeconds === "number" && Number.isFinite(s.durationSeconds)
        ? Math.max(5, Math.min(10, Math.round(s.durationSeconds)))
        : idx === 0
          ? 5
          : 8;
    scenes.push({
      id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `S${String(idx + 1).padStart(2, "0")}`,
      nameVi: typeof s.nameVi === "string" && s.nameVi.trim() ? s.nameVi.trim() : `Cảnh ${idx + 1}`,
      role: normalizeSceneRole(s.role, idx, total),
      durationSeconds: dur,
      editorialTrimNotes: typeof s.editorialTrimNotes === "string" ? s.editorialTrimNotes : "",
      startPrompt: typeof s.startPrompt === "string" ? s.startPrompt : "",
      endPrompt: typeof s.endPrompt === "string" ? s.endPrompt : "",
      videoPrompt: typeof s.videoPrompt === "string" ? s.videoPrompt : "",
      ...(typeof s.reusesStartFromSceneEnd === "string"
        ? { reusesStartFromSceneEnd: s.reusesStartFromSceneEnd }
        : {}),
      ...(typeof s.isMasterStart === "boolean" ? { isMasterStart: s.isMasterStart } : {}),
      scaleAnchorDesc: typeof s.scaleAnchorDesc === "string" ? s.scaleAnchorDesc : "",
      stateChange: typeof s.stateChange === "string" ? s.stateChange : "",
    });
  }
  if (scenes.length === 0) return null;
  const totalDurationSeconds =
    typeof r.totalDurationSeconds === "number" && Number.isFinite(r.totalDurationSeconds)
      ? r.totalDurationSeconds
      : scenes.reduce((acc, s) => acc + s.durationSeconds, 0);
  return {
    topic: typeof r.topic === "string" && r.topic.trim() ? r.topic : fallbackTopic,
    category: typeof r.category === "string" && r.category.trim() ? r.category : "creative",
    totalDurationSeconds,
    scenes,
    dependencyExplanation:
      typeof r.dependencyExplanation === "string" ? r.dependencyExplanation : "",
  };
}

export async function listToolProjects(
  toolId: string,
): Promise<{ projects: ToolProject[]; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects?tool_id=${encodeURIComponent(toolId)}`,
  );
  if (error) return { projects: [], error };
  const rawList = Array.isArray(payload?.projects)
    ? payload.projects
    : Array.isArray(payload)
      ? (payload as unknown[])
      : null;
  if (!rawList) return { projects: [], error: tNow("api.invalidJson") };
  const projects = rawList
    .map(parseToolProject)
    .filter((p): p is ToolProject => p !== null);
  return { projects, error: null };
}

export async function createToolProject(input: {
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients: string[];
}): Promise<{ project: ToolProject | null; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/tools/projects", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { project: null, error };
  const project = parseToolProject(payload?.project ?? payload);
  if (!project) return { project: null, error: tNow("api.invalidJson") };
  return { project, error: null };
}

export async function getToolProject(
  id: string,
): Promise<{ project: ToolProject | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(id)}`,
  );
  if (error) return { project: null, error };
  const project = parseToolProject(payload?.project ?? payload, payload?.active_jobs);
  if (!project) return { project: null, error: tNow("api.invalidJson") };
  return { project, error: null };
}

export async function updateToolProject(
  id: string,
  patch: {
    name?: string;
    description?: string;
    openai_agent_id?: string;
    muse_recipients?: string[];
    state?: CinemaFlowProjectState | Record<string, unknown>;
    base_updated_at?: string;
    base_state_revision?: number;
  },
): Promise<{ project: ToolProject | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  if (error) return { project: null, error };
  const project = parseToolProject(payload?.project ?? payload, payload?.active_jobs);
  if (!project) return { project: null, error: tNow("api.invalidJson") };
  return { project, error: null };
}

export async function deleteToolProject(
  id: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  if (error) return { ok: false, error };
  return { ok: payload?.ok !== false, error: null };
}

export async function generateToolStoryboard(
  projectId: string,
  input: { topic: string; scene_count: number; aspect_ratio?: string },
): Promise<{ storyboard: CinemaFlowStoryboard | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/storyboard`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  if (error) return { storyboard: null, error };
  const storyboard = parseCinemaFlowStoryboard(payload?.storyboard ?? payload, input.topic);
  if (!storyboard) return { storyboard: null, error: tNow("api.invalidJson") };
  return { storyboard, error: null };
}

export interface ToolGeneratedMediaItem {
  dropbox_path: string;
  muse_recipient?: string;
  muse_name?: string;
}

export interface ToolGenerateMediaInput {
  kind: "image" | "video";
  prompt: string;
  aspect_ratio?: string;
  count?: number;
  duration_seconds?: number;
  reference_dropbox_paths?: string[];
  target?: { scene_index: number; node_type: "start" | "end" | "video" };
}

export interface ToolGenerateMediaResult {
  job_id?: string;
  updated_at?: string;
  state_revision?: number;
  stream_incomplete?: boolean;
  items: ToolGeneratedMediaItem[];
  dropbox_paths: string[];
  muse_recipient?: string;
  muse_name?: string;
  notes?: string | null;
  error: string | null;
}

export interface ToolStreamStartedJob {
  index: number;
  recipient: string;
  muse_name: string;
}

export interface ToolStreamResultItem {
  index: number;
  recipient: string;
  muse_name: string;
  dropbox_paths: string[];
  error: string | null;
  updated_at?: string;
  state_revision?: number;
}

export interface ToolStreamDoneMeta {
  job_id?: string;
  updated_at?: string;
  state_revision?: number;
}

export interface GenerateToolMediaStreamCallbacks {
  onStarted?: (jobs: ToolStreamStartedJob[], jobId?: string) => void;
  onResult?: (item: ToolStreamResultItem) => void;
  onDone?: (meta: ToolStreamDoneMeta) => void;
  signal?: AbortSignal;
}

function extractGatewayError(payload: Record<string, unknown> | null, status: number): string {
  const errMsg =
    typeof payload?.message === "string" && payload.message.trim()
      ? payload.message.trim()
      : "";
  const errCode =
    typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : "";
  return errMsg || errCode || `HTTP ${status}`;
}

function appendGenerateResultEntry(
  rawEntry: unknown,
  items: ToolGeneratedMediaItem[],
  dropboxPaths: string[],
  jobErrors: string[],
): ToolStreamResultItem | null {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
  const entry = rawEntry as Record<string, unknown>;
  const recipient =
    typeof entry.recipient === "string" && entry.recipient.trim() ? entry.recipient.trim() : "";
  const museName =
    typeof entry.muse_name === "string" && entry.muse_name.trim() ? entry.muse_name.trim() : "";
  const paths = Array.isArray(entry.dropbox_paths)
    ? entry.dropbox_paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const itemErr =
    typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : null;

  for (const p of paths) {
    items.push({
      dropbox_path: p,
      muse_recipient: recipient || undefined,
      muse_name: museName || undefined,
    });
    dropboxPaths.push(p);
  }
  if (itemErr) {
    jobErrors.push(museName ? `${museName}: ${itemErr}` : itemErr);
  }

  const updatedAt =
    typeof entry.updated_at === "string" && entry.updated_at.trim()
      ? entry.updated_at.trim()
      : undefined;
  const stateRevision =
    typeof entry.state_revision === "number" && Number.isFinite(entry.state_revision)
      ? entry.state_revision
      : undefined;

  return {
    index: typeof entry.index === "number" && Number.isFinite(entry.index) ? entry.index : 0,
    recipient,
    muse_name: museName,
    dropbox_paths: paths,
    error: itemErr,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(stateRevision !== undefined ? { state_revision: stateRevision } : {}),
  };
}

function parseToolGeneratePayload(payload: Record<string, unknown> | null): ToolGenerateMediaResult {
  const items: ToolGeneratedMediaItem[] = [];
  const dropbox_paths: string[] = [];
  const jobErrors: string[] = [];

  if (Array.isArray(payload?.results)) {
    for (const rawItem of payload.results as unknown[]) {
      appendGenerateResultEntry(rawItem, items, dropbox_paths, jobErrors);
    }
  } else {
    const rawPaths = payload?.dropbox_paths ?? payload?.paths;
    const flatPaths = Array.isArray(rawPaths)
      ? rawPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    const fallbackRecipient =
      typeof payload?.muse_recipient === "string" ? payload.muse_recipient : undefined;
    const fallbackName =
      typeof payload?.muse_name === "string" ? payload.muse_name : undefined;
    for (const p of flatPaths) {
      items.push({
        dropbox_path: p,
        muse_recipient: fallbackRecipient,
        muse_name: fallbackName,
      });
      dropbox_paths.push(p);
    }
  }

  const notes =
    typeof payload?.notes === "string"
      ? payload.notes
      : items.length > 0 && jobErrors.length > 0
        ? jobErrors.join("; ")
        : null;

  const jobId =
    typeof payload?.job_id === "string" && payload.job_id.trim()
      ? payload.job_id.trim()
      : undefined;
  const updatedAt =
    typeof payload?.updated_at === "string" && payload.updated_at.trim()
      ? payload.updated_at.trim()
      : undefined;
  const stateRevision =
    typeof payload?.state_revision === "number" && Number.isFinite(payload.state_revision)
      ? payload.state_revision
      : undefined;

  return {
    ...(jobId ? { job_id: jobId } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(stateRevision !== undefined ? { state_revision: stateRevision } : {}),
    items,
    dropbox_paths,
    muse_recipient: items[0]?.muse_recipient,
    muse_name: items[0]?.muse_name,
    notes,
    error: items.length === 0 ? jobErrors[0] ?? tNow("api.invalidJson") : null,
  };
}

export async function generateToolMedia(
  projectId: string,
  input: ToolGenerateMediaInput,
): Promise<ToolGenerateMediaResult> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/generate`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  if (error) return { items: [], dropbox_paths: [], error };
  return parseToolGeneratePayload(payload);
}

/** Streams tool media generation via SSE (with clean JSON/error fallback). */
export async function generateToolMediaStream(
  projectId: string,
  input: ToolGenerateMediaInput,
  callbacks?: GenerateToolMediaStreamCallbacks,
): Promise<ToolGenerateMediaResult> {
  const jwt = await getOwnerJwt();
  if (!jwt) {
    return { items: [], dropbox_paths: [], error: tNow("api.sessionExpired") };
  }

  let jobId: string | undefined;
  try {
    const res = await fetch(
      `/api/tools/projects/${encodeURIComponent(projectId)}/generate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ...input, stream: true }),
        signal: callbacks?.signal,
      },
    );

    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (!res.ok || !contentType.includes("text/event-stream")) {
      const payload = await readJsonPayload(res);
      if (!res.ok) {
        return {
          items: [],
          dropbox_paths: [],
          error: extractGatewayError(payload, res.status),
        };
      }
      return parseToolGeneratePayload(payload);
    }

    if (!res.body) {
      return { items: [], dropbox_paths: [], error: tNow("api.invalidJson") };
    }

    const items: ToolGeneratedMediaItem[] = [];
    const dropbox_paths: string[] = [];
    const jobErrors: string[] = [];
    let latestUpdatedAt: string | undefined;
    let latestStateRevision: number | undefined;
    let streamError: string | null = null;
    let doneNotes: string | null = null;
    let sawResultEvent = false;
    let sawDoneEvent = false;
    let sawErrorEvent = false;

    const recordMeta = (obj: { updated_at?: unknown; state_revision?: unknown }) => {
      if (typeof obj.state_revision === "number" && Number.isFinite(obj.state_revision)) {
        if (latestStateRevision === undefined || obj.state_revision >= latestStateRevision) {
          latestStateRevision = obj.state_revision;
          if (typeof obj.updated_at === "string" && obj.updated_at.trim()) {
            latestUpdatedAt = obj.updated_at.trim();
          }
        }
      } else if (
        latestStateRevision === undefined &&
        typeof obj.updated_at === "string" &&
        obj.updated_at.trim()
      ) {
        latestUpdatedAt = obj.updated_at.trim();
      }
    };

    const processSseFrame = (rawFrame: string) => {
      const trimmed = rawFrame.trim();
      if (!trimmed) return;
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of rawFrame.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }
      }
      if (dataLines.length === 0) return;

      let parsed: unknown;
      try {
        parsed = JSON.parse(dataLines.join("\n"));
      } catch {
        return;
      }

      if (eventName === "started") {
        const startedObj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        if (startedObj && typeof startedObj.job_id === "string" && startedObj.job_id.trim()) {
          jobId = startedObj.job_id.trim();
        }
        const rawJobs = Array.isArray(parsed)
          ? parsed
          : startedObj && Array.isArray(startedObj.jobs)
            ? startedObj.jobs
            : [];
        const jobs: ToolStreamStartedJob[] = rawJobs
          .filter((j): j is Record<string, unknown> => Boolean(j) && typeof j === "object")
          .map((j, idx) => ({
            index: typeof j.index === "number" && Number.isFinite(j.index) ? j.index : idx,
            recipient: typeof j.recipient === "string" ? j.recipient : "",
            muse_name: typeof j.muse_name === "string" ? j.muse_name : "",
          }));
        callbacks?.onStarted?.(jobs, jobId);
        return;
      }

      if (eventName === "result") {
        sawResultEvent = true;
        const item = appendGenerateResultEntry(parsed, items, dropbox_paths, jobErrors);
        if (item) {
          recordMeta(item);
          callbacks?.onResult?.(item);
        }
        return;
      }

      if (eventName === "done" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        sawDoneEvent = true;
        const obj = parsed as Record<string, unknown>;
        if (!jobId && typeof obj.job_id === "string" && obj.job_id.trim()) {
          jobId = obj.job_id.trim();
        }
        recordMeta(obj);
        if (typeof obj.notes === "string") {
          doneNotes = obj.notes;
        }
        if (typeof obj.error === "string" && obj.error.trim()) {
          streamError = obj.error.trim();
        }
        if (!sawResultEvent && Array.isArray(obj.results)) {
          for (const entry of obj.results) {
            const item = appendGenerateResultEntry(entry, items, dropbox_paths, jobErrors);
            if (item) {
              recordMeta(item);
              callbacks?.onResult?.(item);
            }
          }
        }
        callbacks?.onDone?.({
          ...(jobId ? { job_id: jobId } : {}),
          ...(latestUpdatedAt ? { updated_at: latestUpdatedAt } : {}),
          ...(latestStateRevision !== undefined ? { state_revision: latestStateRevision } : {}),
        });
        return;
      }

      if (eventName === "error" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        sawErrorEvent = true;
        const obj = parsed as Record<string, unknown>;
        const msg = extractGatewayError(obj, res.status);
        if (msg) streamError = msg;
      }
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          processSseFrame(frame);
        }
      }
      if (done) break;
    }

    buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
    if (buffer.trim()) {
      for (const frame of buffer.split("\n\n")) {
        processSseFrame(frame);
      }
    }

    const streamIncomplete =
      !sawDoneEvent && !sawErrorEvent && !callbacks?.signal?.aborted;

    const notes =
      doneNotes ??
      (items.length > 0 && jobErrors.length > 0
        ? jobErrors.join("; ")
        : !sawDoneEvent && items.length > 0
          ? "SSE stream closed before done event"
          : null);

    return {
      ...(jobId ? { job_id: jobId } : {}),
      ...(latestUpdatedAt ? { updated_at: latestUpdatedAt } : {}),
      ...(latestStateRevision !== undefined ? { state_revision: latestStateRevision } : {}),
      ...(streamIncomplete ? { stream_incomplete: true } : {}),
      items,
      dropbox_paths,
      muse_recipient: items[0]?.muse_recipient,
      muse_name: items[0]?.muse_name,
      notes,
      error:
        items.length === 0 ? streamError ?? jobErrors[0] ?? tNow("api.invalidJson") : null,
    };
  } catch (err) {
    return {
      ...(jobId ? { job_id: jobId } : {}),
      ...(!callbacks?.signal?.aborted && jobId ? { stream_incomplete: true } : {}),
      items: [],
      dropbox_paths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchToolProjectJobs(
  projectId: string,
  ids?: string[],
): Promise<{ jobs: ToolGenerationJob[]; project: ToolProject | null; error: string | null }> {
  const query =
    ids && ids.length > 0 ? `?ids=${encodeURIComponent(ids.join(","))}` : "";
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs${query}`,
  );
  if (error) return { jobs: [], project: null, error };
  const jobs = parseToolGenerationJobs(
    payload?.jobs ?? (Array.isArray(payload) ? payload : []),
  );
  const project = payload?.project
    ? parseToolProject(payload.project, payload?.active_jobs)
    : null;
  return { jobs, project, error: null };
}

export async function cancelToolProjectJob(
  projectId: string,
  jobId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
  );
  if (error) return { ok: false, error };
  return { ok: payload?.ok !== false, error: null };
}

export async function cancelAllToolProjectJobs(
  projectId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs/cancel-all`,
    { method: "POST" },
  );
  if (error) return { ok: false, error };
  return { ok: payload?.ok !== false, error: null };
}

// ---- Fleet Patch Migrations ------------------------------------------------

export async function fetchMigrationOverview(): Promise<{
  overview: MigrationOverview | null;
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/patches/migrations");
  if (error) return { overview: null, error };
  if (
    !payload ||
    !Array.isArray(payload.migrations) ||
    !Array.isArray(payload.muses) ||
    !Array.isArray(payload.runs)
  ) {
    return { overview: null, error: tNow("api.invalidJson") };
  }
  return {
    overview: {
      migrations: payload.migrations as RelayMigration[],
      muses: payload.muses as MigrationOverview["muses"],
      runs: payload.runs as MigrationOverview["runs"],
      signingReady: Boolean(payload.signingReady),
      publicKeyBase64:
        typeof payload.publicKeyBase64 === "string" ? payload.publicKeyBase64 : null,
    },
    error: null,
  };
}

export async function createAndDispatchMigration(input: {
  semver: string;
  direction: PatchDirection;
  prompt: string;
  notes?: string;
  target_migration_seq?: number | null;
  target_semver?: string | null;
}): Promise<{
  migration: RelayMigration | null;
  sync: MigrationSyncSummary | null;
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/patches/migrations", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { migration: null, sync: null, error };
  return {
    migration: (payload?.migration as RelayMigration | undefined) ?? null,
    sync: (payload?.sync as MigrationSyncSummary | undefined) ?? null,
    error: null,
  };
}

export async function syncFleetMigrations(): Promise<{
  sync: MigrationSyncSummary | null;
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/patches/sync", {
    method: "POST",
  });
  if (error) return { sync: null, error };
  return {
    sync: (payload?.sync as MigrationSyncSummary | undefined) ?? null,
    error: null,
  };
}

export async function retryMigrationPatch(input: {
  migration_id: string;
  recipient?: string;
}): Promise<{ queued: number; errors: string[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/patches/retry", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { queued: 0, errors: [], error };
  return {
    queued: typeof payload?.queued === "number" ? payload.queued : 0,
    errors: Array.isArray(payload?.errors) ? (payload.errors as string[]) : [],
    error: null,
  };
}

export async function deleteMigration(
  id: string,
): Promise<{ error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/patches/migrations/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return { error };
}

export async function clearAllMigrations(): Promise<{ error: string | null }> {
  const { error } = await gatewayRequest("/api/patches/migrations", {
    method: "DELETE",
  });
  return { error };
}
