import { sha256HexPure } from "./sha256";
import { directResourceUrl, resourceKind } from "./resources";
import { parseDeskProduction } from "./deskProduction";
import type {
  ImageAgentConfig,
  ImageJob,
  CinemaFlowAssetKind,
  CinemaFlowAssetPlan,
  CinemaFlowEdge,
  CinemaFlowMediaRef,
  CinemaFlowProjectState,
  CinemaFlowScenePlan,
  CinemaFlowSceneRole,
  CinemaFlowStoryboard,
  Conversation,
  ConversationMode,
  ConversationParticipant,
  DeskProduction,
  DeskProductionAction,
  FleetActivityItem,
  GroupBubble,
  GroupPost,
  Koc,
  KocImage,
  MessageParams,
  MigrationOverview,
  MigrationSyncSummary,
  Muse,
  MuseNotification,
  OfficeMember,
  OfficeRoomSnapshot,
  OfficeTask,
  OfficeZone,
  OpenAIAgent,
  OpenAIMessage,
  OpenAIWireApi,
  PatchDirection,
  ProgressEntry,
  Project,
  ProjectAgent,
  ProjectAgentKind,
  RelayMessageAction,
  RelayMigration,
  RelayResult,
  ReplyToMeta,
  RuntimeSettingMeta,
  SpeakerContext,
  ThreadItem,
  ToolGenerationJob,
  ToolGenerationJobSlot,
  ToolGenerationSlotError,
  ToolGenerationSlotStatus,
  ToolProject,
  ToolProjectDeskOperator,
  ToolProjectOrchestrator,
  ToolProjectStatus,
  WatcherReport,
  WorkerProgressProbe,
} from "../types";
import { MAX_UPLOAD_BYTES, stripReplyPrefix } from "./resources";
import { ownerState, type OwnerState } from "./format";
import type { CalendarTask } from "./calendarTransfer";
import { tNow } from "./i18n";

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

// ---- local owner auth & shared request helpers -----------------------------

const AUTH_TOKEN_KEY = "mr_auth_token";
let memoryAuthToken: string | null = null;

export type MuseApiMode = "muse4ai" | "muse2api";

export interface OwnerUser {
  id: string;
  email: string;
  displayName: string;
  role: "admin" | "user";
  workspaceOwnerId: string;
  apiMode: MuseApiMode;
}

export function setAuthToken(token: string | null): void {
  memoryAuthToken = token;
  try {
    if (token) sessionStorage.setItem(AUTH_TOKEN_KEY, token);
    else sessionStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getAuthToken(): string | null {
  if (memoryAuthToken) return memoryAuthToken;
  try {
    const stored = sessionStorage.getItem(AUTH_TOKEN_KEY);
    if (stored) {
      memoryAuthToken = stored;
      return stored;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Requested-With": "fetch",
    ...(extra ?? {}),
  };
  const token = getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchMessageVerbose(conversationId: string, messageId: string): Promise<string> {
  const res = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/verbose`, {
    headers: buildAuthHeaders(), credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`Verbose: HTTP ${res.status}`);
  const payload = await res.json() as { content: string };
  return payload.content;
}

function parseOwnerUser(raw: unknown): OwnerUser | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  if (typeof u.id !== "string" || typeof u.email !== "string") return null;
  return {
    id: u.id,
    email: u.email,
    displayName: typeof u.displayName === "string" && u.displayName ? u.displayName : u.email,
    role: u.role === "admin" ? "admin" : "user",
    workspaceOwnerId: typeof u.workspaceOwnerId === "string" ? u.workspaceOwnerId : u.id,
    apiMode: u.apiMode === "muse2api" ? "muse2api" : "muse4ai",
  };
}

export async function loginOwner(
  email: string,
  password: string,
  apiMode: MuseApiMode,
): Promise<{ user: OwnerUser | null; error: string | null }> {
  try {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: JSON.stringify({ email, password, apiMode }),
    });
    const payload = await readJsonPayload(res);
    if (!res.ok) {
      const errCode =
        typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : `HTTP ${res.status}`;
      return { user: null, error: errCode };
    }
    const token = typeof payload?.token === "string" && payload.token ? payload.token : null;
    const user = parseOwnerUser(payload?.user);
    if (!user) {
      return { user: null, error: tNow("api.invalidJson") };
    }
    if (token) setAuthToken(token);
    return { user, error: null };
  } catch (err) {
    return { user: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function fetchMe(): Promise<{ user: OwnerUser | null; error: string | null }> {
  try {
    const res = await fetch("/api/auth/me", {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: buildAuthHeaders(),
    });
    if (res.status === 401) {
      setAuthToken(null);
      return { user: null, error: null };
    }
    const payload = await readJsonPayload(res);
    if (!res.ok) {
      const errCode =
        typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : `HTTP ${res.status}`;
      return { user: null, error: errCode };
    }
    return { user: parseOwnerUser(payload?.user), error: null };
  } catch (err) {
    return { user: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function logoutOwner(): Promise<void> {
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders(),
    });
  } catch {
    // ignore network errors during logout; always clear client token
  } finally {
    setAuthToken(null);
  }
}

export async function changeOwnerPassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest("/api/auth/password", {
    method: "POST",
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  return { ok: !error, error };
}

export interface DashboardUser extends Omit<OwnerUser, "workspaceOwnerId" | "apiMode"> {
  disabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardUserInput {
  email: string;
  displayName: string;
  password: string;
  role: "admin" | "user";
}

export async function listDashboardUsers(): Promise<{ users: DashboardUser[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/admin/users");
  return { users: Array.isArray(payload?.users) ? payload.users as DashboardUser[] : [], error };
}

export async function createDashboardUser(input: DashboardUserInput): Promise<string | null> {
  const { error } = await gatewayRequest("/api/admin/users", {
    method: "POST", body: JSON.stringify(input),
  });
  return error;
}

export async function updateDashboardUser(
  id: string,
  input: Partial<Omit<DashboardUserInput, "email">> & { disabled?: boolean },
): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/admin/users/${encodeURIComponent(id)}`, {
    method: "PATCH", body: JSON.stringify(input),
  });
  return error;
}

export async function deleteDashboardUser(id: string): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" });
  return error;
}

// ---- muse registry ---------------------------------------------------------

export async function listMuses(): Promise<{ data: Muse[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/muses");
  if (error) return { data: [], error };
  const rows = Array.isArray(payload?.data) ? (payload.data as Muse[]) : [];
  return { data: rows, error: null };
}

export async function createMuse(row: {
  owner_id?: string;
  recipient: string;
  name: string;
  token_hash: string;
  email_owner?: string;
  cap_chat?: boolean;
  cap_image?: boolean;
  cap_video?: boolean;
}): Promise<string | null> {
  const { owner_id: _ignoredOwnerId, ...body } = row;
  const { error } = await gatewayRequest("/api/muses", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return error;
}

export async function updateMuse(
  recipient: string,
  patch: {
    name?: string;
    email_owner?: string | null;
    cap_chat?: boolean;
    cap_image?: boolean;
    cap_video?: boolean;
  },
): Promise<string | null> {
  if (Object.keys(patch).length === 0) return null;
  const { error } = await gatewayRequest(`/api/muses/${encodeURIComponent(recipient)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return error;
}

export async function rotateMuseToken(
  recipient: string,
  tokenHash: string,
): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/muses/${encodeURIComponent(recipient)}/rotate-token`,
    {
      method: "POST",
      body: JSON.stringify({ token_hash: tokenHash }),
    },
  );
  return error;
}

export async function deleteMuse(recipient: string): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/agents/muses/${encodeURIComponent(recipient)}`,
    { method: "DELETE" },
  );
  return error;
}

export async function resetMuseGenerationCounters(
  recipient: string,
): Promise<{ data: Muse | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/muses/${encodeURIComponent(recipient)}/reset-counters`,
    { method: "POST" },
  );
  if (error) return { data: null, error };
  const raw = payload?.data ?? payload;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    typeof (raw as Record<string, unknown>).recipient !== "string"
  ) {
    return { data: null, error: tNow("api.invalidJson") };
  }
  return { data: raw as Muse, error: null };
}

// ---- groups ----------------------------------------------------------------

export async function createGroup(
  name: string,
  members: { muse_recipient: string; name: string }[],
  rules?: string,
): Promise<{ id?: string; error: string | null }> {
  const trimmedRules = rules?.trim() ?? "";
  const { payload, error } = await gatewayRequest("/api/groups", {
    method: "POST",
    body: JSON.stringify({
      name,
      members,
      ...(trimmedRules.length > 0 ? { rules: trimmedRules } : {}),
    }),
  });
  if (error) return { error };
  if (typeof payload?.id !== "string" || !payload.id) {
    return { error: tNow("api.invalidJson") };
  }
  return { id: payload.id, error: null };
}

export async function deleteGroup(id: string): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/groups/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return error;
}

export async function updateGroupRules(
  groupId: string,
  rules: string | null,
): Promise<string | null> {
  const trimmed = rules?.trim() ?? "";
  const { error } = await gatewayRequest(`/api/groups/${encodeURIComponent(groupId)}/rules`, {
    method: "PATCH",
    body: JSON.stringify({ rules: trimmed.length > 0 ? trimmed : null }),
  });
  return error;
}

export async function clearMuseThread(
  recipient: string,
  threadId?: string,
): Promise<string | null> {
  const qs = threadId ? `?thread_id=${encodeURIComponent(threadId)}` : "";
  const { error } = await gatewayRequest(
    `/api/muses/${encodeURIComponent(recipient)}/thread${qs}`,
    { method: "DELETE" },
  );
  return error;
}

// ---- sending ---------------------------------------------------------------

export async function sendMessage(input: {
  recipient: string;
  action: RelayMessageAction;
  params: MessageParams;
  clientRequestId?: string;
}): Promise<{ data: { message_id: string; expires_at: string } | null; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/messages/submit", {
    method: "POST",
    body: JSON.stringify({
      recipient: input.recipient,
      action: input.action,
      params: input.params,
      client_request_id: input.clientRequestId,
    }),
  });
  if (error) return { data: null, error };
  return {
    data: (payload as { message_id: string; expires_at: string } | null) ?? null,
    error: null,
  };
}

export async function sendGroupMessage(input: {
  groupId: string;
  prompt: string;
  ownerName: string;
  referenceFilePaths?: string[];
  referenceFilePathsByRecipient?: Record<string, string[]>;
  replyTo?: ReplyToMeta;
  /** v10 cross-tag: set when an OpenAI collaborator (not the owner) is the
   * speaker of this utterance — the server validates the agent against the
   * owner registry + conversation participants and enforces the 1-tag chain
   * discipline on its behalf. */
  speaker?: SpeakerContext;
  ownerApprove?: boolean;
  structuredMessages?: {
    chat_type: "single" | "multiple";
    messages: Array<{ recipient: string | null; content: string }>;
  };
}): Promise<{ error: string | null }> {
  const params: Record<string, unknown> = { prompt: input.prompt };
  if (input.referenceFilePaths && input.referenceFilePaths.length > 0) {
    params.reference_file_paths = input.referenceFilePaths;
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
  if (input.ownerApprove) {
    body.owner_approve = true;
  }
  if (input.structuredMessages) {
    body.structured_messages = input.structuredMessages;
  }
  if (
    input.referenceFilePathsByRecipient &&
    Object.keys(input.referenceFilePathsByRecipient).length > 0
  ) {
    body.reference_file_paths_by_recipient = input.referenceFilePathsByRecipient;
  }
  const { error } = await gatewayRequest("/api/messages/submit", {
    method: "POST",
    body: JSON.stringify(body),
  });
  return { error };
}

// ---- gateway resources (temp-link cache + upload + distribute) -------------

export interface ResourceTempLinkResult {
  link: string | null;
  name?: string;
  size?: number | null;
  mime_type?: string;
  path?: string;
  notConfigured?: boolean;
  error?: string;
}

const TEMP_LINK_TTL_MS = 30 * 60 * 1000;
const NOT_CONFIGURED_TTL_MS = 30 * 1000;

const tempLinkCache = new Map<string, { res: ResourceTempLinkResult; expiresAt: number }>();
const inflightTempLinks = new Map<string, Promise<ResourceTempLinkResult>>();

// ---- resource thumbs (cached JPEG variants) --------------------------------

export type ResourceThumbVariant = "card" | "preview";

const thumbCache = new Map<string, { url: string | null; expiresAt: number }>();
const inflightThumbs = new Map<string, Promise<string | null>>();
const THUMB_TTL_MS = 60 * 60 * 1000;
const THUMB_MISS_TTL_MS = 5 * 60 * 1000;

/** Cached thumbnail preview (`card` for grids/cards, `preview` for modals/lightbox).
 * Null = no thumbnail exists for this path (docs/audio) — cached briefly so cards stop retrying. */
export async function getResourceThumbUrl(
  path: string,
  variant: ResourceThumbVariant = "card",
  opts?: { force?: boolean },
): Promise<string | null> {
  const key = path.trim();
  if (!key) return null;
  const directUrl = directResourceUrl(key);
  if (directUrl && resourceKind(key) !== "image") return null;
  const cacheKey = `${directUrl ? `direct:${variant}` : variant}:${key}`;
  if (!opts?.force) {
    const cached = thumbCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.url;
    const existing = inflightThumbs.get(cacheKey);
    if (existing) return existing;
  }

  const task = (async (): Promise<string | null> => {
    try {
      const response = directUrl ? await fetch(`${directUrl}&thumb=${variant}`, {
        credentials: "same-origin",
        headers: buildAuthHeaders(),
      }) : await fetch("/api/resources/thumb", {
        method: "POST",
        credentials: "same-origin",
        headers: buildAuthHeaders({
          "Content-Type": "application/json",
        }),
        body: JSON.stringify({ path: key, variant }),
      });
      if (!response.ok) {
        thumbCache.set(cacheKey, { url: null, expiresAt: Date.now() + THUMB_MISS_TTL_MS });
        return null;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      thumbCache.set(cacheKey, { url, expiresAt: Date.now() + THUMB_TTL_MS });
      return url;
    } catch {
      return null;
    } finally {
      inflightThumbs.delete(cacheKey);
    }
  })();

  inflightThumbs.set(cacheKey, task);
  return task;
}

async function readJsonPayload(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw = (await res.json()) as unknown;
    return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function getResourceTempLink(path: string): Promise<ResourceTempLinkResult> {
  const key = path.trim();
  const directUrl = directResourceUrl(key);
  if (directUrl) return Promise.resolve({ link: directUrl });
  const cached = tempLinkCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return Promise.resolve(cached.res);
  }
  const existing = inflightTempLinks.get(key);
  if (existing) return existing;

  const task = (async (): Promise<ResourceTempLinkResult> => {
    try {
      const response = await fetch("/api/resources/temp-link", {
        method: "POST",
        credentials: "same-origin",
        headers: buildAuthHeaders({
          "Content-Type": "application/json",
        }),
        body: JSON.stringify({ path: key }),
      });

      const payload = await readJsonPayload(response);
      const errCode = typeof payload?.error === "string" ? payload.error : "";

      if (response.status === 401) {
        return { link: null, error: tNow("api.sessionExpired") };
      }

      if (response.status === 503 || errCode === "storage_not_configured") {
        const res: ResourceTempLinkResult = { link: null, notConfigured: true };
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

      // Prefer the same-origin signed proxy URL (/api/resources/raw) when
      // provided so embedded previews and CORS fetches work consistently.
      const proxied =
        typeof payload.proxy === "string" && payload.proxy
          ? payload.proxy
          : null;
      const res: ResourceTempLinkResult = {
        link: proxied ?? payload.link,
        name: typeof payload.name === "string" ? payload.name : undefined,
        size: typeof payload.size === "number" ? payload.size : null,
        mime_type: typeof payload.mime_type === "string" ? payload.mime_type : undefined,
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

export async function uploadGatewayFile(input: {
  recipient: string;
  threadId?: string | null;
  file: File;
}): Promise<{
  file_path: string | null;
  path?: string;
  name?: string;
  size?: number;
  mime_type?: string;
  error: string | null;
}> {
  if (input.file.size <= 0 || input.file.size > MAX_UPLOAD_BYTES) {
    return {
      file_path: null,
      error: tNow("composer.fileSizeErr", { name: input.file.name }),
    };
  }
  try {
    const headers: Record<string, string> = buildAuthHeaders({
      "Content-Type": "application/octet-stream",
      "x-recipient": input.recipient,
      "x-file-name": encodeURIComponent(input.file.name),
    });
    const trimmedThread = input.threadId?.trim();
    if (trimmedThread) {
      headers["x-thread-id"] = trimmedThread;
    }

    const response = await fetch("/api/resources/upload", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: input.file,
    });

    const payload = await readJsonPayload(response);
    const errCode = typeof payload?.error === "string" ? payload.error : "";

    if (response.status === 401) {
      return { file_path: null, error: tNow("api.sessionExpired") };
    }

    if (response.status === 503 || errCode === "storage_not_configured") {
      return { file_path: null, error: tNow("res.notConfiguredErr") };
    }

    if (!response.ok) {
      return { file_path: null, error: errCode || `HTTP ${response.status}` };
    }

    const filePath =
      typeof payload?.file_path === "string" && payload.file_path
        ? payload.file_path
        : typeof payload?.path === "string" && payload.path
          ? payload.path
          : "";
    if (!filePath) {
      return {
        file_path: null,
        error: errCode || tNow("api.failed"),
      };
    }

    return {
      file_path: filePath,
      path: typeof payload?.path === "string" ? payload.path : filePath,
      name: typeof payload?.name === "string" ? payload.name : input.file.name,
      size: typeof payload?.size === "number" ? payload.size : input.file.size,
      mime_type: typeof payload?.mime_type === "string" ? payload.mime_type : undefined,
      error: null,
    };
  } catch (err) {
    return {
      file_path: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function distributeGatewayFiles(input: {
  threadId?: string | null;
  sourcePaths: string[];
  targetRecipients: string[];
}): Promise<{ paths_by_recipient: Record<string, string[]>; error: string | null }> {
  try {
    const trimmedThread = input.threadId?.trim();
    const response = await fetch("/api/resources/distribute", {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        ...(trimmedThread ? { thread_id: trimmedThread } : {}),
        source_paths: input.sourcePaths,
        target_recipients: input.targetRecipients,
      }),
    });
    const payload = await readJsonPayload(response);
    const errCode = typeof payload?.error === "string" ? payload.error : "";

    if (response.status === 401) {
      return { paths_by_recipient: {}, error: tNow("api.sessionExpired") };
    }
    if (response.status === 503 || errCode === "storage_not_configured") {
      return { paths_by_recipient: {}, error: tNow("res.notConfiguredErr") };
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

export const CHAT_PAGE_SIZE = 40;

export interface ThreadPageCursor {
  before: string;
  before_id?: string | null;
}

function buildThreadPageQuery(
  opts?: { limit?: number; cursor?: ThreadPageCursor | null },
  extra?: Record<string, string | undefined>,
): string {
  const qs = new URLSearchParams();
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v) qs.set(k, v);
    }
  }
  qs.set("limit", String(opts?.limit ?? CHAT_PAGE_SIZE));
  if (opts?.cursor?.before) {
    qs.set("before", opts.cursor.before);
    if (opts.cursor.before_id) qs.set("before_id", opts.cursor.before_id);
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

function parseThreadPageMeta(payload: Record<string, unknown> | null | undefined): {
  hasMore: boolean;
  nextCursor: ThreadPageCursor | null;
} {
  const hasMore = payload?.has_more === true;
  const rawCursor = payload?.next_cursor;
  if (
    hasMore &&
    rawCursor &&
    typeof rawCursor === "object" &&
    !Array.isArray(rawCursor) &&
    typeof (rawCursor as Record<string, unknown>).before === "string"
  ) {
    const c = rawCursor as Record<string, unknown>;
    return {
      hasMore: true,
      nextCursor: {
        before: c.before as string,
        before_id: typeof c.before_id === "string" ? c.before_id : null,
      },
    };
  }
  return { hasMore: false, nextCursor: null };
}

export async function fetchMuseThread(
  recipient: string,
  threadId?: string,
  opts?: { limit?: number; cursor?: ThreadPageCursor | null },
): Promise<{
  items: ThreadItem[];
  notifications: MuseNotification[];
  hasMore: boolean;
  nextCursor: ThreadPageCursor | null;
  error: string | null;
}> {
  const qs = buildThreadPageQuery(opts, { thread_id: threadId });
  const { payload, error } = await gatewayRequest(
    `/api/muses/${encodeURIComponent(recipient)}/thread${qs}`,
  );
  if (error) return { items: [], notifications: [], hasMore: false, nextCursor: null, error };
  const items = Array.isArray(payload?.items) ? (payload.items as ThreadItem[]) : [];
  const notifications = Array.isArray(payload?.notifications)
    ? (payload.notifications as MuseNotification[])
    : [];
  const { hasMore, nextCursor } = parseThreadPageMeta(payload);
  return { items, notifications, hasMore, nextCursor, error: null };
}

/** Page size for the Overview "Recent activity" infinite scroll feed. */
export const FLEET_ACTIVITY_PAGE_SIZE = 30;

export async function fetchFleetActivity(
  limit: number = FLEET_ACTIVITY_PAGE_SIZE,
  offset = 0,
): Promise<{
  items: FleetActivityItem[];
  notifications: MuseNotification[];
  error: string | null;
}> {
  const qs = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  const { payload, error } = await gatewayRequest(`/api/fleet/activity?${qs.toString()}`);
  if (error) return { items: [], notifications: [], error };
  const items = Array.isArray(payload?.items) ? (payload.items as FleetActivityItem[]) : [];
  const notifications = Array.isArray(payload?.notifications)
    ? (payload.notifications as MuseNotification[])
    : [];
  return { items, notifications, error: null };
}

// ---- v9: AI usage quota reports ---------------------------------------------
// Owner asks a muse for its AI account quota via params.command = "usage"
// (prompt "/usage"). The muse answers with a human summary in output.text and
// a machine JSON in output.notes (submit_result only allows
// file_paths/notes/text, so the JSON rides in notes, ≤ 2000 chars).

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
    const { payload, error } = await gatewayRequest("/api/fleet/usage-reports");
    if (error) return { reports, error };
    const rows = Array.isArray(payload?.rows)
      ? (payload.rows as Array<{
          recipient?: unknown;
          created_at?: unknown;
          result_created_at?: unknown;
          output?: { notes?: string | null; text?: string | null } | null;
        }>)
      : [];
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const recipient = typeof r.recipient === "string" ? r.recipient : "";
      if (!recipient) continue;
      const resultAt =
        typeof r.result_created_at === "string" && r.result_created_at
          ? r.result_created_at
          : typeof r.created_at === "string"
            ? r.created_at
            : "";
      const notesRaw = r.output?.notes ?? "";
      const textRaw = r.output?.text ?? "";
      const parsed =
        parseNotesJson(notesRaw) ??
        parseTextJsonBlock(notesRaw) ??
        parseNotesJson(textRaw) ??
        parseTextJsonBlock(textRaw);
      if (!parsed) continue;
      const report = toUsageReport(parsed, resultAt);
      if (!report) continue;

      const key = recipient.toLowerCase();
      const prev = reports.get(key);
      const thisMs = new Date(resultAt).getTime();
      const prevMs = prev ? new Date(prev.resultAt).getTime() : NaN;
      if (!prev || (Number.isFinite(thisMs) && (!Number.isFinite(prevMs) || thisMs > prevMs))) {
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

export type RelayCommandKind = "usage" | "version" | "watcher";

export interface RelayCommandState {
  command: RelayCommandKind;
  status: OwnerState;
  createdAt: string;
}

/** Latest `usage`, `version`, and `watcher` command row per lowercase muse recipient.
 * Used to disable re-sending until the previous command is done/failed (or
 * expired so an offline muse never permanently locks the control). */
export async function fetchCommandStates(): Promise<{
  states: Map<string, Partial<Record<RelayCommandKind, RelayCommandState>>>;
  error: string | null;
}> {
  const states = new Map<string, Partial<Record<RelayCommandKind, RelayCommandState>>>();
  try {
    const { payload, error } = await gatewayRequest("/api/fleet/command-states");
    if (error) return { states, error };
    const rows = Array.isArray(payload?.rows)
      ? (payload.rows as Array<{
          id?: unknown;
          recipient?: unknown;
          status?: unknown;
          params?: { command?: unknown } | null;
          created_at?: unknown;
          expires_at?: unknown;
          claim_expires_at?: unknown;
        }>)
      : [];
    for (const row of rows) {
      const recipient = typeof row.recipient === "string" ? row.recipient.toLowerCase() : "";
      if (!recipient) continue;
      const cmdRaw = row.params?.command;
      if (cmdRaw !== "usage" && cmdRaw !== "version" && cmdRaw !== "watcher") continue;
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

export async function sendWatcherRequest(recipient: string) {
  return sendMessage({
    recipient,
    action: "command",
    params: { command: "watcher", prompt: "/watcher" },
  });
}

export async function askMessageProgress(messageId: string): Promise<WorkerProgressProbe> {
  const { payload, error } = await gatewayRequest(
    `/api/messages/${encodeURIComponent(messageId)}/ask-progress`,
    { method: "POST" },
  );
  if (payload && typeof payload === "object" && "timed_out" in payload) {
    return payload as unknown as WorkerProgressProbe;
  }
  if (error) {
    return { ok: false, timed_out: false, error };
  }
  if (!payload || typeof payload !== "object") {
    return { ok: false, timed_out: false, error: tNow("api.invalidJson") };
  }
  return payload as unknown as WorkerProgressProbe;
}

export interface WatcherReportEntry {
  report: WatcherReport;
  resultAt: string;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toWatcherReport(raw: unknown): WatcherReport | null {
  const obj = asObj(raw);
  if (!obj) return null;
  const msgs = asObj(obj.messages);
  const runners = asObj(obj.runners);
  const workers = asObj(obj.workers);
  if (!msgs || !runners || !workers) return null;
  return {
    messages: {
      total: numOr(msgs.total, 0),
      "0_exception": numOr(msgs["0_exception"], 0),
      "1_pending": numOr(msgs["1_pending"], 0),
      "2_processing": numOr(msgs["2_processing"], 0),
      "3_responded": numOr(msgs["3_responded"], 0),
      "4_failed": numOr(msgs["4_failed"], 0),
      inbox_held: numOr(msgs.inbox_held, 0),
    },
    runners: {
      total: numOr(runners.total, 0),
      booting: numOr(runners.booting, 0),
      idle: numOr(runners.idle, 0),
      processing: numOr(runners.processing, 0),
      stuck: numOr(runners.stuck, 0),
      gone: numOr(runners.gone, 0),
      done: numOr(runners.done, 0),
    },
    workers: {
      total: numOr(workers.total, 0),
      booting: numOr(workers.booting, 0),
      idle: numOr(workers.idle, 0),
      processing: numOr(workers.processing, 0),
      stuck: numOr(workers.stuck, 0),
      gone: numOr(workers.gone, 0),
      done: numOr(workers.done, 0),
    },
  };
}

function parseWatcherJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function fetchWatcherReports(): Promise<{
  reports: Map<string, WatcherReportEntry>;
  error: string | null;
}> {
  const reports = new Map<string, WatcherReportEntry>();
  try {
    const { payload, error } = await gatewayRequest("/api/fleet/watcher-reports");
    if (error) return { reports, error };
    const rows = Array.isArray(payload?.rows)
      ? (payload.rows as Array<{
          recipient?: unknown;
          created_at?: unknown;
          result_created_at?: unknown;
          report?: unknown;
          output?: { notes?: string | null; text?: string | null } | null;
        }>)
      : [];
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const recipient = typeof r.recipient === "string" ? r.recipient : "";
      if (!recipient) continue;
      const resultAt =
        typeof r.result_created_at === "string" && r.result_created_at
          ? r.result_created_at
          : typeof r.created_at === "string"
            ? r.created_at
            : "";
      const parsed =
        toWatcherReport(r.report) ??
        toWatcherReport(parseWatcherJson(r.output?.text ?? "")) ??
        toWatcherReport(parseWatcherJson(r.output?.notes ?? ""));
      if (!parsed) continue;
      const key = recipient.toLowerCase();
      const prev = reports.get(key);
      const thisMs = new Date(resultAt).getTime();
      const prevMs = prev ? new Date(prev.resultAt).getTime() : NaN;
      if (!prev || (Number.isFinite(thisMs) && (!Number.isFinite(prevMs) || thisMs > prevMs))) {
        reports.set(key, { report: parsed, resultAt });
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
export async function fetchGroupThread(
  groupId: string,
  opts?: { limit?: number; cursor?: ThreadPageCursor | null },
): Promise<{
  bubbles: GroupBubble[];
  rules: string | null;
  hasMore: boolean;
  nextCursor: ThreadPageCursor | null;
  error: string | null;
}> {
  const qs = buildThreadPageQuery(opts);
  const { payload, error } = await gatewayRequest(
    `/api/groups/${encodeURIComponent(groupId)}/thread${qs}`,
    { cache: "no-store" },
  );
  if (error) return { bubbles: [], rules: null, hasMore: false, nextCursor: null, error };
  if (!payload) {
    return {
      bubbles: [],
      rules: null,
      hasMore: false,
      nextCursor: null,
      error: tNow("api.invalidJson"),
    };
  }

  const { hasMore, nextCursor } = parseThreadPageMeta(payload);
  const rules = typeof payload.rules === "string" && payload.rules.length > 0 ? payload.rules : null;
  const postRows = (Array.isArray(payload.posts) ? payload.posts : []) as GroupPost[];
  const memberRows = Array.isArray(payload.members)
    ? (payload.members as Array<{ muse_recipient: string; name: string }>)
    : [];
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const results = Array.isArray(payload.results) ? payload.results : [];
  const museRows = Array.isArray(payload.muses)
    ? (payload.muses as Array<{ recipient: string; name: string }>)
    : [];
  const rawProgressByMsg = asObj(payload.progress_by_message);
  const notifications = Array.isArray(payload.notifications)
    ? (payload.notifications as MuseNotification[])
    : [];

  const nameByRecipient = new Map<string, string>();
  for (const m of memberRows) {
    nameByRecipient.set(String(m.muse_recipient).toLowerCase(), String(m.name));
  }
  // Registry names fill gaps for members removed after they replied.
  for (const m of museRows) {
    const key = String(m.recipient).toLowerCase();
    if (!nameByRecipient.has(key)) nameByRecipient.set(key, String(m.name));
  }

  if (postRows.length === 0 && notifications.length === 0) {
    return { bubbles: [], rules, hasMore, nextCursor, error: null };
  }

  // Group bubbles only need a narrow slice of each message row.
  type MsgRow = {
    id: string;
    recipient: string;
    action?: string;
    status: string;
    params: { prompt?: string; reference_file_paths?: unknown; reply_to?: unknown; desk_agent?: unknown; transport?: unknown };
  };
  const msgMap = new Map<string, MsgRow>(
    (msgs as MsgRow[])
      .filter((m) => m.action !== "command")
      .map((m) => [m.id, m]),
  );
  const resMap = new Map<string, RelayResult>(
    (results as RelayResult[]).map((r) => [r.message_id, r]),
  );

  const bubbles: GroupBubble[] = [];

  // Bridge hand-off refs ride in fan-out row params — keep string entries only
  // (the server already caps at 4 and validates prefix, this is just type guard).
  const readRefPaths = (params: MsgRow["params"] | undefined): string[] => {
    const raw = params?.reference_file_paths;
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
      transport: first.params.transport === "muse4ai" ? "muse4ai" : undefined,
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
    const isDesk = p.from_kind === "openai" && msg.params?.desk_agent === true;
    const state: GroupBubble["state"] = result
      ? result.status === "failed"
        ? "failed"
        : "done"
      : "processing";
    const rawProgress = rawProgressByMsg?.[p.message_id];
    const progress = Array.isArray(rawProgress)
      ? [...(rawProgress as ProgressEntry[])].sort((a, b) => a.seq - b.seq)
      : undefined;
    const latestProgressMuseId =
      progress && progress.length > 0 ? progress[progress.length - 1]?.muse_id ?? null : null;
    bubbles.push({
      batchId: p.message_id,
      originBatchId: p.batch_id,
      recipient: isDesk ? undefined : String(msg.recipient),
      transport: msg.params.transport === "muse4ai" ? "muse4ai" : undefined,
      kind: isDesk ? "openai" : "muse",
      name: isDesk ? p.from_name : nameByRecipient.get(String(msg.recipient).toLowerCase()) ?? "Muse",
      time: result?.created_at ?? p.created_at,
      state,
      text: result?.output?.text ?? "",
      paths: result?.output?.file_paths ?? [],
      refPaths: readRefPaths(msg.params),
      notes: result?.output?.notes ?? null,
      museId: result?.muse_id ?? latestProgressMuseId ?? null,
      workerChatId: result?.worker_chat_id ?? null,
      runnerId: result?.runner_id ?? null,
      error: state === "failed" ? result?.error ?? tNow("api.failed") : null,
      ...(progress && progress.length > 0 ? { progress } : {}),
    });
  }

  for (const n of notifications) {
    bubbles.push({
      batchId: `notify-${n.id}`,
      recipient: n.recipient,
      kind: "muse",
      name: nameByRecipient.get(String(n.recipient).toLowerCase()) ?? "Muse",
      time: n.created_at,
      state: "done",
      text: n.text,
      paths: [],
      refPaths: [],
      notes: null,
      museId: n.muse_id ?? null,
      workerChatId: n.worker_chat_id ?? null,
      runnerId: n.runner_id ?? null,
      error: null,
      notifyKind: n.kind,
    });
  }

  bubbles.sort((a, b) => a.time.localeCompare(b.time));
  return { bubbles, rules, hasMore, nextCursor, error: null };
}

// ---- v7: OpenAI Compatible Agents ------------------------------------------

export async function listOpenAIAgents(): Promise<{
  data: OpenAIAgent[];
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/openai-agents");
  if (error) return { data: [], error };
  const data = Array.isArray(payload?.data) ? (payload.data as OpenAIAgent[]) : [];
  return { data, error: null };
}

export async function createOpenAIAgent(input: {
  name: string;
  base_url: string;
  model: string;
  api_key: string;
  wire_api?: OpenAIWireApi;
  system_prompt: string;
  modality?: "chat" | "image";
  image_config?: ImageAgentConfig;
}): Promise<{ data?: OpenAIAgent; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/openai-agents", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { error };
  return { data: payload?.data as OpenAIAgent | undefined, error: null };
}

export async function updateOpenAIAgent(
  id: string,
  input: {
    name: string;
    base_url: string;
    model: string;
    api_key: string;
    wire_api?: OpenAIWireApi;
    system_prompt: string;
    modality?: "chat" | "image";
    image_config?: ImageAgentConfig;
    archived_at?: string | null;
  },
): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/openai-agents/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return error;
}

export async function deleteOpenAIAgent(id: string): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/agents/openai/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
  return error;
}

export function buildOpenAITargetUrl(
  baseUrl: string,
  wireApi: OpenAIWireApi = "chat_completions",
): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  const lower = clean.toLowerCase();
  if (wireApi === "responses") {
    return lower.endsWith("/responses") ? clean : `${clean}/responses`;
  }
  if (wireApi === "anthropic") {
    if (lower.endsWith("/messages")) return clean;
    return lower.endsWith("/v1") ? `${clean}/messages` : `${clean}/v1/messages`;
  }
  if (lower.endsWith("/chat/completions")) return clean;
  return `${clean}/chat/completions`;
}

export function buildChatCompletionsUrl(
  baseUrl: string,
  wireApi: OpenAIWireApi = "chat_completions",
): string {
  return buildOpenAITargetUrl(baseUrl, wireApi);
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
    case "timeout_300s":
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
  agent: Pick<OpenAIAgent, "base_url" | "model" | "api_key"> & {
    id?: string;
    wire_api?: OpenAIWireApi;
  },
): Promise<{ ok: boolean; latencyMs: number; reply?: string; error?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 50000);
  const started = performance.now();

  try {
    const res = await fetch("/api/openai/test", {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        ...(agent.id ? { agent_id: agent.id } : {}),
        base_url: agent.base_url,
        model: agent.model,
        api_key: agent.api_key,
        ...(agent.wire_api ? { wire_api: agent.wire_api } : {}),
      }),
      signal: controller.signal,
    });
    const fallbackLatency = Math.round(performance.now() - started);
    const payload = await readJsonPayload(res);
    const latencyMs =
      typeof payload?.latencyMs === "number" ? payload.latencyMs : fallbackLatency;

    if (res.status === 401) {
      return { ok: false, latencyMs, error: tNow("api.sessionExpired") };
    }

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
  status?: "pending" | "done" | "failed";
}

export interface OpenAIChatOptions {
  signal?: AbortSignal;
  conversationId?: string;
  attachmentFilePaths?: string[];
  messageId?: string;
  replyMessageId?: string;
  onDelta?: (text: string) => void;
}

export interface OpenAIStructuredMessageItem {
  recipient: string | null;
  recipient_kind?: "muse" | "openai" | null;
  recipient_ref?: string | null;
  content: string;
}

export async function callOpenAIChatCompletion(
  agent: Pick<OpenAIAgent, "id">,
  history: OpenAIChatHistoryTurn[],
  prompt: string,
  options?: AbortSignal | OpenAIChatOptions,
): Promise<{
  content?: string;
  chatType?: "single" | "multiple";
  messages?: OpenAIStructuredMessageItem[];
  error?: string;
  isTransportError?: boolean;
  verboseExchangeId?: string;
}> {
  const opts: OpenAIChatOptions =
    options && options instanceof AbortSignal ? { signal: options } : (options ?? {});
  const signal = opts.signal;

  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const resetTimeout = () => {
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(), 310_000);
  };
  resetTimeout();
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
      credentials: "same-origin",
      headers: buildAuthHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        agent_id: agent.id,
        ...(opts.onDelta ? { stream: true } : {}),
        messages,
        ...(opts.conversationId ? { conversation_id: opts.conversationId } : {}),
        ...(opts.messageId ? { message_id: opts.messageId } : {}),
        ...(opts.replyMessageId ? { reply_message_id: opts.replyMessageId } : {}),
        ...(opts.attachmentFilePaths && opts.attachmentFilePaths.length > 0
          ? { attachment_file_paths: opts.attachmentFilePaths }
          : {}),
      }),
      signal: controller.signal,
    });

    if (res.status === 401) {
      return { error: tNow("api.sessionExpired") };
    }

    let payload: Record<string, unknown> | null = null;
    if (res.ok && res.body && res.headers.get("content-type")?.includes("text/event-stream")) {
      await readSseJsonStream(res.body, (event, parsed) => {
        if (!parsed || typeof parsed !== "object") return;
        resetTimeout();
        const frame = parsed as Record<string, unknown>;
        if (event === "delta" && typeof frame.text === "string") opts.onDelta?.(frame.text);
        if (event === "done") payload = frame;
      });
    } else {
      payload = await readJsonPayload(res);
    }
    if (!payload) {
      return {
        error: res.ok ? tNow("api.invalidJson") : `HTTP ${res.status}`,
        isTransportError: res.ok || res.status >= 502,
      };
    }

    const rawErr = typeof payload.error === "string" && payload.error ? payload.error : "";
    const verboseExchangeId = typeof payload.verbose_exchange_id === "string" ? payload.verbose_exchange_id : undefined;
    if (!res.ok || rawErr) {
      return { error: mapOpenAIProxyError(rawErr || `HTTP ${res.status}`), verboseExchangeId };
    }

    const chatType =
      payload.chat_type === "single" || payload.chat_type === "multiple"
        ? payload.chat_type
        : undefined;
    const parsedMessages = Array.isArray(payload.messages)
      ? payload.messages
          .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object")
          .map((m) => ({
            recipient: typeof m.recipient === "string" && m.recipient.trim() ? m.recipient.trim() : null,
            recipient_kind:
              m.recipient_kind === "muse" || m.recipient_kind === "openai"
                ? (m.recipient_kind as "muse" | "openai")
                : m.recipient_kind === null
                  ? null
                  : undefined,
            recipient_ref:
              typeof m.recipient_ref === "string"
                ? m.recipient_ref
                : m.recipient_ref === null
                  ? null
                  : undefined,
            content: typeof m.content === "string" ? m.content : "",
          }))
          .filter((m) => m.content.trim().length > 0)
      : undefined;

    const rawContent = typeof payload.content === "string" ? payload.content : "";
    const content = rawContent.trim()
      ? rawContent
      : parsedMessages && parsedMessages.length > 0
        ? parsedMessages.map((m) => m.content).join("\n\n")
        : "";
    if (!content.trim()) {
      return { error: tNow("api.emptyReply"), verboseExchangeId };
    }
    return {
      content,
      ...(chatType ? { chatType } : {}),
      ...(parsedMessages && parsedMessages.length > 0 ? { messages: parsedMessages } : {}),
      verboseExchangeId,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return { error: tNow("api.timeoutChat"), isTransportError: true };
    }
    return { error: err instanceof Error ? err.message : String(err), isTransportError: true };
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
  const { payload, error } = await gatewayRequest("/api/projects");
  if (error) return { data: [], error };
  const data = Array.isArray(payload?.data) ? (payload.data as Project[]) : [];
  return { data, error: null };
}

export async function createProject(input: {
  name: string;
  description: string;
}): Promise<{ data?: Project; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/projects", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { error };
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
  }
  return { data: payload?.data as Project | undefined, error: null };
}

export async function updateProject(
  id: string,
  input: { name: string; description: string },
): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/projects/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  if (!error && typeof window !== "undefined") {
    window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
  }
  return error;
}

export async function deleteProject(id: string): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/projects/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!error && typeof window !== "undefined") {
    window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
  }
  return error;
}

export async function listProjectAgents(): Promise<{
  data: ProjectAgent[];
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/project-agents");
  if (error) return { data: [], error };
  const data = Array.isArray(payload?.data) ? (payload.data as ProjectAgent[]) : [];
  return { data, error: null };
}

export async function syncProjectAgents(
  projectId: string,
  desired: { agent_kind: ProjectAgentKind; agent_ref: string; agent_name: string }[],
  m4aAccountIds?: string[],
): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/projects/${encodeURIComponent(projectId)}/agents`,
    {
      method: "PUT",
      body: JSON.stringify({ desired: desired.filter((agent) => agent.agent_kind !== "m4a"), m4a_account_ids: m4aAccountIds }),
    },
  );
  return error;
}

export async function removeProjectAgent(
  projectId: string,
  agentKind: ProjectAgentKind,
  agentRef: string,
): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentKind)}/${encodeURIComponent(agentRef)}`,
    { method: "DELETE" },
  );
  return error;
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
    m4a_group: row.m4a_group === true,
    participants,
    system_prompt:
      typeof row.system_prompt === "string" && row.system_prompt.length > 0
        ? row.system_prompt
        : null,
    is_production: Boolean(row.is_production),
    production_project_id:
      typeof row.production_project_id === "string" && row.production_project_id.trim().length > 0
        ? row.production_project_id.trim()
        : null,
    production_tool_id:
      typeof row.production_tool_id === "string" && row.production_tool_id.trim().length > 0
        ? row.production_tool_id.trim()
        : null,
    production_manager_enabled: Boolean(row.production_manager_enabled),
    desk_production_group: row.desk_production_group === true,
    production_manager_status:
      typeof row.production_manager_status === "string" &&
      row.production_manager_status.trim().length > 0
        ? row.production_manager_status.trim()
        : null,
    created_at: String(row.created_at),
  };
}

export async function listConversations(): Promise<{
  data: Conversation[];
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/conversations");
  if (error) return { data: [], error };
  const rawList = Array.isArray(payload?.data) ? payload.data : [];
  return {
    data: rawList.map((r) => normalizeConversation(r as Record<string, unknown>)),
    error: null,
  };
}

export async function createConversation(input: {
  project_id: string;
  title: string;
  mode: ConversationMode;
  group_id: string | null;
  participants: ConversationParticipant[];
  m4a_account_ids?: string[];
  m4a_rules?: string;
}): Promise<{ data?: Conversation; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/conversations", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { error };
  const row = payload?.data;
  if (!row || typeof row !== "object") return { error: tNow("api.createConvFailed") };
  return { data: normalizeConversation(row as Record<string, unknown>), error: null };
}

export async function setConversationM4aMembers(
  conversationId: string,
  selection: { account_ids: string[] } | { auto: true },
): Promise<{ data?: Conversation; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/conversations/${encodeURIComponent(conversationId)}/m4a-members`,
    { method: "PATCH", body: JSON.stringify(selection) },
  );
  if (error) return { error };
  const row = payload?.data;
  if (!row || typeof row !== "object") return { error: tNow("api.failed") };
  return { data: normalizeConversation(row as Record<string, unknown>), error: null };
}

export async function sendM4aGroupMessage(input: {
  groupId: string;
  prompt: string;
  paths: string[];
  replyTo?: ReplyToMeta;
  recordOnly?: boolean;
  requestId: string;
}): Promise<{ error: string | null }> {
  const { error } = await gatewayRequest(`/api/m4a/groups/${encodeURIComponent(input.groupId)}/messages`, {
    method: "POST",
    body: JSON.stringify({
      prompt: input.prompt,
      reference_file_paths: input.paths,
      reply_to: input.replyTo,
      record_only: input.recordOnly,
      request_id: input.requestId,
    }),
  });
  return { error };
}

export async function renameConversation(id: string, title: string): Promise<Conversation> {
  const trimmed = title.trim();
  const { payload, error } = await gatewayRequest(
    `/api/conversations/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ title: trimmed }),
    },
  );
  if (error) throw new Error(error);
  const row = payload?.data;
  if (!row || typeof row !== "object") {
    throw new Error(tNow("api.failed"));
  }
  return normalizeConversation(row as Record<string, unknown>);
}

export async function updateConversationSystemPrompt(
  conversationId: string,
  systemPrompt: string | null,
): Promise<string | null> {
  const trimmed = systemPrompt?.trim() ?? "";
  const { error } = await gatewayRequest(
    `/api/conversations/${encodeURIComponent(conversationId)}/system-prompt`,
    {
      method: "PATCH",
      body: JSON.stringify({ system_prompt: trimmed.length > 0 ? trimmed : null }),
    },
  );
  return error;
}

export async function deleteConversation(
  id: string,
  _groupId?: string | null,
): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/conversations/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return error;
}

function normalizeOpenAIMessage(row: Record<string, unknown>): OpenAIMessage {
  const rawPaths = row.file_paths;
  const file_paths = Array.isArray(rawPaths)
    ? rawPaths.filter((p): p is string => typeof p === "string" && p.length > 0)
    : [];
  return {
    id: String(row.id),
    conversation_id: String(row.conversation_id),
    role: row.role === "owner" ? "owner" : "agent",
    agent_ref: row.agent_ref ? String(row.agent_ref) : null,
    agent_name: String(row.agent_name ?? ""),
    content: String(row.content ?? ""),
    file_paths,
    reply_to: parseReplyTo(row.reply_to),
    // v10 cross-tag: "pending" rows are dispatch requests and must survive
    // normalization untouched (they render as typing bubbles, never text).
    status: row.status === "failed" ? "failed" : row.status === "pending" ? "pending" : "done",
    error: typeof row.error === "string" ? row.error : null,
    turn: typeof row.turn === "number" && Number.isInteger(row.turn) ? row.turn : null,
    created_at: String(row.created_at),
  };
}

export async function fetchOpenAIMessages(
  conversationId: string,
  opts?: { limit?: number; cursor?: ThreadPageCursor | null },
): Promise<{
  data: OpenAIMessage[];
  hasMore: boolean;
  nextCursor: ThreadPageCursor | null;
  error: string | null;
}> {
  const qs = buildThreadPageQuery(opts);
  const { payload, error } = await gatewayRequest(
    `/api/conversations/${encodeURIComponent(conversationId)}/openai-messages${qs}`,
  );
  if (error) return { data: [], hasMore: false, nextCursor: null, error };
  const rawList = Array.isArray(payload?.data) ? payload.data : [];
  const { hasMore, nextCursor } = parseThreadPageMeta(payload);
  return {
    data: rawList.map((r) => normalizeOpenAIMessage(r as Record<string, unknown>)),
    hasMore,
    nextCursor,
    error: null,
  };
}

export async function fetchOpenAIMessageById(
  messageId: string,
): Promise<{ data?: OpenAIMessage; error: string | null; status?: number }> {
  const { payload, error, status } = await gatewayRequest(
    `/api/openai-messages/${encodeURIComponent(messageId)}`,
  );
  if (error || !payload?.data || typeof payload.data !== "object") {
    return { error: error ?? "missing_message", status };
  }
  return {
    data: normalizeOpenAIMessage(payload.data as Record<string, unknown>),
    error: null,
    status,
  };
}

export async function insertOpenAIMessage(input: {
  conversation_id: string;
  role: "owner" | "agent";
  agent_ref: string | null;
  agent_name: string;
  content: string;
  file_paths?: string[];
  reply_to?: ReplyToMeta | null;
  status?: "pending" | "done" | "failed";
  error?: string | null;
  verbose_exchange_id?: string;
}): Promise<{ data?: OpenAIMessage; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/conversations/${encodeURIComponent(input.conversation_id)}/openai-messages`,
    {
      method: "POST",
      body: JSON.stringify({
        role: input.role,
        agent_ref: input.agent_ref,
        agent_name: input.agent_name,
        content: input.content,
        ...(input.file_paths !== undefined ? { file_paths: input.file_paths } : {}),
        ...(input.reply_to !== undefined ? { reply_to: input.reply_to } : {}),
        status: input.status ?? "done",
        error: input.error ?? null,
        verbose_exchange_id: input.verbose_exchange_id,
      }),
    },
  );
  if (error) return { error };
  const row = payload?.data;
  return {
    data: row && typeof row === "object"
      ? normalizeOpenAIMessage(row as Record<string, unknown>)
      : undefined,
    error: null,
  };
}

/** v10 cross-tag: flips a pending dispatch-request row to done/failed after
 * the dashboard dispatched the tagged collaborator. */
export async function updateOpenAIMessage(
  id: string,
  patch: { status: "done" | "failed" | "pending"; content?: string; error?: string | null; verbose_exchange_id?: string },
): Promise<string | null> {
  if (Object.keys(patch).length === 0) return null;
  const { error } = await gatewayRequest(`/api/openai-messages/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return error;
}

/** Atomic dispatch claim for a pending row. */
export async function claimPendingOpenAIMessage(id: string): Promise<boolean> {
  const { payload, error } = await gatewayRequest(
    `/api/openai-messages/${encodeURIComponent(id)}/claim`,
    { method: "POST" },
  );
  return !error && payload?.claimed === true;
}

// ---- v1 gateway: API keys & usage analytics (server /api/*, owner JWT) ------

export type ApiKeyKind = "openai" | "desk";

export interface ApiKeyRow {
  kind?: ApiKeyKind;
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
  kind?: ApiKeyKind;
  id: string;
  name: string;
  prefix: string;
  /** Full secret returned by the credential creation endpoint. */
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

/** Shared JSON call to the local owner API (`mr_session` cookie + optional Bearer token). */
export async function gatewayRequest(
  url: string,
  init?: RequestInit,
): Promise<{ payload: Record<string, unknown> | null; error: string | null; status?: number }> {
  try {
    const extraHeaders =
      init?.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
        ? (init.headers as Record<string, string>)
        : {};
    const res = await fetch(url, {
      ...init,
      credentials: "same-origin",
      headers: buildAuthHeaders({
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
        ...extraHeaders,
      }),
    });
    const payload = await readJsonPayload(res);
    if (!res.ok) {
      if (res.status === 401) {
        setAuthToken(null);
        window.dispatchEvent(new Event("mr:session-expired"));
        return { payload, error: tNow("api.sessionExpired"), status: res.status };
      }
      const errMsg =
        typeof payload?.message === "string" && payload.message.trim()
          ? payload.message.trim()
          : "";
      const errCode =
        typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : "";
      return { payload, error: errMsg || errCode || `HTTP ${res.status}`, status: res.status };
    }
    return { payload, error: null, status: res.status };
  } catch (err) {
    return { payload: null, error: err instanceof Error ? err.message : String(err), status: 0 };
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

export async function fetchManagedApiKeys(): Promise<{ keys: ApiKeyRow[]; canIssueDesk: boolean; error: string | null }> {
  const [openai, desk] = await Promise.all([
    fetchApiKeys(),
    gatewayRequest("/api/desk/credentials"),
  ]);
  const error = openai.error ?? desk.error;
  if (error) return { keys: [], canIssueDesk: false, error };
  const rows = desk.payload?.credentials;
  if (!Array.isArray(rows)) return { keys: [], canIssueDesk: false, error: tNow("api.invalidJson") };
  const desktopKeys = rows.flatMap((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const { token, ...metadata } = item as Record<string, unknown>;
    const row = apiKeyFromRow({ ...metadata, prefix: "sk-desk-", key: token });
    return row ? [{ ...row, kind: "desk" as const }] : [];
  });
  return { keys: [...openai.keys, ...desktopKeys], canIssueDesk: desk.payload?.can_issue !== false, error: null };
}

export async function createDesktopApiKey(
  name: string,
  canCreateProjects: boolean,
): Promise<{ key: CreatedApiKey | null; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/desk/credentials", {
    method: "POST",
    body: JSON.stringify({ name, can_create_projects: canCreateProjects }),
  });
  if (error) return { key: null, error };
  if (typeof payload?.id !== "string" || typeof payload.name !== "string" ||
      typeof payload.token !== "string" || typeof payload.created_at !== "string") {
    return { key: null, error: tNow("api.invalidJson") };
  }
  return {
    key: { kind: "desk", id: payload.id, name: payload.name, key: payload.token,
      prefix: "sk-desk-", created_at: payload.created_at, expires_at: null },
    error: null,
  };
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
  kind: ApiKeyKind = "openai",
): Promise<{ ok: boolean; error: string | null }> {
  const endpoint = kind === "desk" ? "/api/desk/credentials" : "/api/keys";
  const { payload, error } = await gatewayRequest(`${endpoint}/${encodeURIComponent(id)}/revoke`, {
    method: "POST",
  });
  if (error) return { ok: false, error };
  return { ok: payload?.ok === true, error: null };
}

export async function deleteApiKey(
  id: string,
  kind: ApiKeyKind = "openai",
): Promise<{ ok: boolean; error: string | null }> {
  const endpoint = kind === "desk" ? "/api/desk/credentials" : "/api/keys";
  const { payload, error } = await gatewayRequest(`${endpoint}/${encodeURIComponent(id)}`, {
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

function parseSlotStatus(raw: unknown, rawState?: unknown): ToolGenerationSlotStatus | undefined {
  if (
    raw === "queued" ||
    raw === "running" ||
    raw === "needs_review" ||
    raw === "succeeded" ||
    raw === "failed" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  switch (rawState) {
    case "queued":
    case "held":
    case "retry_wait":
    case "preparing":
      return "queued";
    case "submitting":
    case "submitted":
    case "generating":
    case "checking_history":
    case "downloading":
    case "download_retry":
      return "running";
    case "needs_review":
      return "needs_review";
    case "completed":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return undefined;
  }
}

function parseSlotError(raw: unknown): ToolGenerationSlotError | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const code = typeof obj.code === "string" ? obj.code.trim() : "";
  const message = typeof obj.message === "string" ? obj.message.trim() : "";
  if (!code && !message) return null;
  return { code, message };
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
  const jobs: ToolGenerationJobSlot[] = rawJobs
    .filter((j): j is Record<string, unknown> => Boolean(j) && typeof j === "object")
    .map((j, idx) => {
      const messageId = typeof j.message_id === "string" && j.message_id.trim()
        ? j.message_id.trim()
        : undefined;
      const m4aJobId = typeof j.m4a_job_id === "string" && j.m4a_job_id.trim()
        ? j.m4a_job_id.trim()
        : undefined;
      const state = typeof j.state === "string" && j.state.trim() ? j.state.trim() : undefined;
      const status = parseSlotStatus(j.status, state);
      const error = parseSlotError(j.error);
      return {
        index: typeof j.index === "number" && Number.isFinite(j.index) ? j.index : idx,
        recipient: typeof j.recipient === "string" ? j.recipient : "",
        muse_name: typeof j.muse_name === "string" ? j.muse_name : "",
        ...(messageId ? { message_id: messageId } : {}),
        ...(m4aJobId ? { m4a_job_id: m4aJobId } : {}),
        ...(status ? { status } : {}),
        ...(state ? { state } : {}),
        ...(error ? { error } : {}),
        ...(j.local_cancelled === true ? { local_cancelled: true } : {}),
      };
    });
  const results = Array.isArray(r.results)
    ? r.results
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item, idx) => ({
          index:
            typeof item.index === "number" && Number.isFinite(item.index) ? item.index : idx,
          recipient: typeof item.recipient === "string" ? item.recipient : "",
          muse_name: typeof item.muse_name === "string" ? item.muse_name : "",
          file_paths: Array.isArray(item.file_paths)
            ? item.file_paths.filter(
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

function parseToolProjectManager(raw: unknown): ToolProject["manager"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const m = raw as Record<string, unknown>;
  return {
    enabled: Number(m.enabled ?? 0),
    status: typeof m.status === "string" ? m.status : "idle",
    conversation_id: typeof m.conversation_id === "string" ? m.conversation_id : "",
    group_id: typeof m.group_id === "string" ? m.group_id : "",
    chat_project_id: typeof m.chat_project_id === "string" ? m.chat_project_id : "",
    ...(typeof m.controller_recipient === "string"
      ? { controller_recipient: m.controller_recipient }
      : m.controller_recipient === null
        ? { controller_recipient: null }
        : {}),
    ...(typeof m.secondary_openai_agent_id === "string"
      ? { secondary_openai_agent_id: m.secondary_openai_agent_id }
      : m.secondary_openai_agent_id === null
        ? { secondary_openai_agent_id: null }
        : {}),
    ...(typeof m.secondary_controller_recipient === "string"
      ? { secondary_controller_recipient: m.secondary_controller_recipient }
      : m.secondary_controller_recipient === null
        ? { secondary_controller_recipient: null }
        : {}),
    ...(m.active_controller_slot === 1 || m.active_controller_slot === 2
      ? { active_controller_slot: m.active_controller_slot }
      : {}),
    ...(typeof m.secondary_turns_remaining === "number" &&
    Number.isFinite(m.secondary_turns_remaining)
      ? { secondary_turns_remaining: m.secondary_turns_remaining }
      : {}),
    ...(Array.isArray(m.active_targets)
      ? {
          active_targets: m.active_targets.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0,
          ),
        }
      : {}),
  };
}

function parseToolProjectDeskOperator(raw: unknown): ToolProjectDeskOperator | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const readNullableStr = (val: unknown): string | null =>
    typeof val === "string" && val.trim() ? val.trim() : null;
  return {
    credential_id: readNullableStr(o.credential_id),
    credential_name: readNullableStr(o.credential_name),
    agent_name: readNullableStr(o.agent_name),
    model: readNullableStr(o.model),
  };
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
  const manager = parseToolProjectManager(r.manager);
  const orchestrator =
    r.orchestrator === "desk"
      ? "desk"
      : r.orchestrator === "cinema_manager"
        ? "cinema_manager"
        : undefined;
  const deskOperator = parseToolProjectDeskOperator(r.desk_operator);
  const deskProduction = parseDeskProduction(r.desk_production);
  return {
    id: r.id,
    tool_id: typeof r.tool_id === "string" ? r.tool_id : "cinemaflow",
    name: r.name,
    description: typeof r.description === "string" ? r.description : "",
    openai_agent_id: typeof r.openai_agent_id === "string" ? r.openai_agent_id : "",
    ...(orchestrator ? { orchestrator } : {}),
    ...(deskOperator !== undefined ? { desk_operator: deskOperator } : {}),
    ...(deskProduction ? { desk_production: deskProduction } : {}),
    ...(manager ? { manager } : {}),
    muse_recipients: museRecipients,
    ...(r.m4a_account_ids === null ? { m4a_account_ids: null } : Array.isArray(r.m4a_account_ids) ? {
      m4a_account_ids: r.m4a_account_ids.filter((id): id is string => typeof id === "string"),
    } : {}),
    production_dispatch_available: typeof r.production_dispatch_available === "boolean"
      ? r.production_dispatch_available : undefined,
    status: r.status === "done" ? "done" : "active",
    state: parseToolProjectState(r.state ?? r.state_json),
    topic: typeof r.topic === "string" ? r.topic : undefined,
    scene_count:
      typeof r.scene_count === "number" && Number.isFinite(r.scene_count)
        ? r.scene_count
        : undefined,
    thumbnail_path:
      typeof r.thumbnail_path === "string" && r.thumbnail_path.trim()
        ? r.thumbnail_path.trim()
        : null,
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
  if (idx === total - 1 && total > 1) return "reward";
  if (idx === 1) return "setup";
  return "body";
}

function normalizeAssetKind(raw: unknown): CinemaFlowAssetKind {
  if (
    raw === "product" ||
    raw === "prop" ||
    raw === "background" ||
    raw === "character" ||
    raw === "setting" ||
    raw === "other"
  ) {
    return raw;
  }
  return "other";
}

function parseStoryboardImageEdges(
  raw: unknown,
  numScenes: number,
  numAssets: number,
  assetIdAliases: Map<string, string>,
): CinemaFlowEdge[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parseFrameKey = (key: string): number | null => {
    const m = /^(?:start|end)_(\d+)$/.exec(key);
    if (!m) return null;
    const idx = Number(m[1]);
    return idx >= 0 && idx < numScenes ? idx : null;
  };
  const parseAssetKey = (key: string): number | null => {
    const m = /^asset_(\d+)$/.exec(key);
    if (!m) return null;
    const idx = Number(m[1]);
    return idx >= 0 && idx < numAssets ? idx : null;
  };
  const isValidFrom = (key: string): boolean =>
    parseFrameKey(key) !== null || parseAssetKey(key) !== null;
  const isValidTo = (key: string): boolean => parseFrameKey(key) !== null;

  const seen = new Set<string>();
  const adj = new Map<string, string[]>();
  const out: CinemaFlowEdge[] = [];

  const canReach = (start: string, target: string): boolean => {
    if (start === target) return true;
    const visited = new Set<string>([start]);
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of adj.get(cur) ?? []) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawFrom = typeof obj.from === "string" ? obj.from.trim() : "";
    const rawTo = typeof obj.to === "string" ? obj.to.trim() : "";
    const from = assetIdAliases.get(rawFrom) ?? rawFrom;
    const to = rawTo;
    if (!from || !to || from === to) continue;
    if (!isValidFrom(from) || !isValidTo(to)) continue;
    const pairKey = `${from}->${to}`;
    if (seen.has(pairKey)) continue;
    if (canReach(to, from)) continue;
    seen.add(pairKey);
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
    const id =
      typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `sb_${out.length}_${from}_${to}`;
    out.push({ id, from, to });
  }
  return out;
}

function parseCinemaFlowStoryboard(raw: unknown, fallbackTopic = ""): CinemaFlowStoryboard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.scenes) || r.scenes.length === 0) return null;

  const assets: CinemaFlowAssetPlan[] = [];
  const assetIdAliases = new Map<string, string>();
  if (Array.isArray(r.assets)) {
    for (const item of r.assets) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const a = item as Record<string, unknown>;
      const normalizedId = `asset_${assets.length}`;
      assetIdAliases.set(normalizedId, normalizedId);
      if (typeof a.id === "string" && a.id.trim()) {
        const rawId = a.id.trim();
        if (!assetIdAliases.has(rawId) && !/^(start|end|video)_\d+$/.test(rawId)) {
          assetIdAliases.set(rawId, normalizedId);
        }
      }
      assets.push({
        ...(typeof a.uid === "string" && a.uid.trim() ? { uid: a.uid.trim() } : {}),
        id: normalizedId,
        nameVi:
          typeof a.nameVi === "string" && a.nameVi.trim()
            ? a.nameVi.trim()
            : `Tài sản ${assets.length + 1}`,
        kind: normalizeAssetKind(a.kind),
        prompt: typeof a.prompt === "string" ? a.prompt : "",
        ...(typeof a.usesCharacterRef === "boolean"
          ? { usesCharacterRef: a.usesCharacterRef }
          : {}),
      });
    }
  }

  const total = r.scenes.length;
  const scenes: CinemaFlowScenePlan[] = [];
  for (let idx = 0; idx < total; idx++) {
    const item = r.scenes[idx];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    const dur =
      typeof s.durationSeconds === "number" && Number.isFinite(s.durationSeconds)
        ? Math.max(4, Math.min(10, Math.round(s.durationSeconds)))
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
  const imageEdges = parseStoryboardImageEdges(
    r.imageEdges,
    scenes.length,
    assets.length,
    assetIdAliases,
  );
  const totalDurationSeconds =
    typeof r.totalDurationSeconds === "number" && Number.isFinite(r.totalDurationSeconds)
      ? r.totalDurationSeconds
      : scenes.reduce((acc, s) => acc + s.durationSeconds, 0);
  return {
    topic: typeof r.topic === "string" && r.topic.trim() ? r.topic : fallbackTopic,
    category: typeof r.category === "string" && r.category.trim() ? r.category : "creative",
    totalDurationSeconds,
    ...(Array.isArray(r.assets) ? { assets } : {}),
    scenes,
    ...(imageEdges !== undefined ? { imageEdges } : {}),
    dependencyExplanation:
      typeof r.dependencyExplanation === "string" ? r.dependencyExplanation : "",
  };
}

export async function listToolProjects(
  toolId: string,
): Promise<{ projects: ToolProject[]; error: string | null }> {
  let { payload, error } = await gatewayRequest(
    `/api/tools/projects?tool_id=${encodeURIComponent(toolId)}`,
  );
  if (toolId === "ingredients" && error === "invalid_tool_id") {
    ({ payload, error } = await gatewayRequest("/api/tools/projects"));
  }
  if (error) return { projects: [], error };
  const rawList = Array.isArray(payload?.projects)
    ? payload.projects
    : Array.isArray(payload)
      ? (payload as unknown[])
      : null;
  if (!rawList) return { projects: [], error: tNow("api.invalidJson") };
  const projects = rawList
    .map(parseToolProject)
    .filter((p): p is ToolProject => p !== null && p.tool_id === toolId);
  return { projects, error: null };
}

export async function createToolProject(input: {
  production_settings?: Record<string, unknown>;
  llm_managed?: boolean;
  controller_recipient?: string | null;
  secondary_openai_agent_id?: string | null;
  secondary_controller_recipient?: string | null;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients?: string[];
  m4a_account_ids?: string[] | null;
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

export async function controlDeskProduction(
  projectId: string,
  action: DeskProductionAction,
  target: Pick<DeskProduction, "session_id" | "command_sequence">,
): Promise<{ production: DeskProduction | undefined; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/production`,
    {
      method: "POST",
      body: JSON.stringify({ action, session_id: target.session_id, command_sequence: target.command_sequence }),
    },
  );
  const production = parseDeskProduction(payload?.production);
  return { production, error: error ?? (production ? null : tNow("api.invalidJson")) };
}

export async function getToolMediaObjective(
  projectId: string,
  mediaKey: string,
  signal: AbortSignal,
  promptSha1?: string,
) {
  const query = new URLSearchParams({
    media_key: mediaKey,
    ...(promptSha1 ? { prompt_sha1: promptSha1 } : {}),
  });
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/media-objective?${query}`,
    { signal },
  );
  return {
    description: typeof payload?.description === "string" ? payload.description : null,
    pending: payload?.pending === true,
    error,
  };
}

export async function describeToolMediaObjective(
  projectId: string,
  input: {
    media_key: string;
    prompt: string;
    prompt_sha1?: string;
    kind: "image" | "video";
    language: "vi" | "en";
    has_character_reference: boolean;
    force?: boolean;
  },
  signal: AbortSignal,
) {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/media-objective`,
    { method: "POST", body: JSON.stringify(input), signal },
  );
  const description = typeof payload?.description === "string" ? payload.description : null;
  const objectiveError = payload?.error === "media_objective_failed"
    ? tNow("cf.objectiveFailed")
    : error;
  return { description, error: objectiveError ?? (description ? null : tNow("api.invalidJson")) };
}

export async function updateToolProject(
  id: string,
  patch: {
    production_settings?: Record<string, unknown>;
    name?: string;
    description?: string;
    openai_agent_id?: string;
    muse_recipients?: string[];
    m4a_account_ids?: string[] | null;
    llm_managed?: boolean;
    orchestrator?: ToolProjectOrchestrator;
    controller_recipient?: string | null;
    secondary_openai_agent_id?: string | null;
    secondary_controller_recipient?: string | null;
    status?: ToolProjectStatus;
    state?: CinemaFlowProjectState | Record<string, unknown>;
    deleted_candidate_paths?: string[];
    deleted_node_paths?: Record<string, string[]>;
    deleted_asset_ids?: string[];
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

export async function controlCinemaManager(
  projectId: string,
  action: "start" | "stop",
  opts?: {
    timeout_seconds?: number;
    controller_recipient?: string | null;
    secondary_openai_agent_id?: string | null;
    secondary_controller_recipient?: string | null;
  },
): Promise<{ manager?: ToolProject["manager"]; error: string | null }> {
  const body: Record<string, unknown> = { action };
  if (opts?.timeout_seconds !== undefined) {
    body.timeout_seconds = opts.timeout_seconds;
  }
  if (opts?.controller_recipient !== undefined) {
    body.controller_recipient = opts.controller_recipient;
  }
  if (opts?.secondary_openai_agent_id !== undefined) {
    body.secondary_openai_agent_id = opts.secondary_openai_agent_id;
  }
  if (opts?.secondary_controller_recipient !== undefined) {
    body.secondary_controller_recipient = opts.secondary_controller_recipient;
  }
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/manager`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return { manager: parseToolProjectManager(payload?.manager), error };
}

export async function approveCinemaMessage(
  projectId: string,
  messageId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/manager/approve`,
    {
      method: "POST",
      body: JSON.stringify({ message_id: messageId }),
    },
  );
  if (error) return { ok: false, error };
  return { ok: payload?.ok !== false, error: null };
}

export interface ToolStoryboardProgress {
  chars: number;
  phase?: string;
}

export interface GenerateToolStoryboardCallbacks {
  onProgress?: (info: ToolStoryboardProgress) => void;
  signal?: AbortSignal;
}

/**
 * Reads an SSE ReadableStream, parses JSON data frames, and invokes `onEvent`
 * with the event name and parsed JSON payload.
 */
async function readSseJsonStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string, parsed: unknown) => void,
): Promise<void> {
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

    onEvent(eventName, parsed);
  };

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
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
  } finally {
    reader.releaseLock();
  }
}

export interface ToolProjectUpdateEvent {
  project_id: string;
  state_revision?: number;
  updated_at?: string;
}

/**
 * Subscribes to realtime project state/manager update events via authenticated
 * fetch SSE (`GET /api/tools/projects/:id/events`) with exponential reconnect
 * backoff. Returns an unsubscribe function that aborts the active stream.
 */
export function subscribeToolProjectEvents(
  projectId: string,
  callbacks: {
    onUpdate: (event: ToolProjectUpdateEvent) => void;
    onReconnect?: () => void;
    onError?: (err: unknown) => void;
  },
): () => void {
  return subscribeUpdates(
    `/api/tools/projects/${encodeURIComponent(projectId)}/events`,
    (obj) => callbacks.onUpdate({
      project_id: typeof obj.project_id === "string" ? obj.project_id : projectId,
      ...(typeof obj.state_revision === "number" && Number.isFinite(obj.state_revision)
        ? { state_revision: obj.state_revision }
        : {}),
      ...(typeof obj.updated_at === "string" ? { updated_at: obj.updated_at } : {}),
    }),
    callbacks.onError,
    callbacks.onReconnect,
  );
}

export function subscribeM4aGroupEvents(groupId: string, onUpdate: () => void): () => void {
  return subscribeUpdates(`/api/m4a/groups/${encodeURIComponent(groupId)}/events`, onUpdate);
}

function subscribeUpdates(
  path: string,
  onUpdate: (data: Record<string, unknown>) => void,
  onError?: (err: unknown) => void,
  onReconnect?: () => void,
): () => void {
  const controller = new AbortController();
  let stopped = false;
  let retryTimer: number | null = null;
  let backoffMs = 1000;
  let hasAttemptedConnect = false;

  const connect = async () => {
    if (stopped || controller.signal.aborted) return;
    const isReconnect = hasAttemptedConnect;
    hasAttemptedConnect = true;
    try {
      const res = await fetch(
        path,
        {
          method: "GET",
          credentials: "same-origin",
          headers: buildAuthHeaders({
            Accept: "text/event-stream",
          }),
          signal: controller.signal,
        },
      );
      if (stopped || controller.signal.aborted) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        onError?.(new Error(`HTTP ${res.status}`));
        return;
      }
      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      if (!res.ok || !res.body || !contentType.includes("text/event-stream")) {
        throw new Error(`Unexpected SSE response (${res.status})`);
      }

      backoffMs = 1500;
      if (isReconnect) {
        onReconnect?.();
      }
      await readSseJsonStream(res.body, (eventName, parsed) => {
        if (stopped || controller.signal.aborted) return;
        if (eventName !== "update") return;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        onUpdate(parsed as Record<string, unknown>);
      });
    } catch (err) {
      if (stopped || controller.signal.aborted) return;
      onError?.(err);
    }

    if (stopped || controller.signal.aborted) return;
    const waitMs = Math.max(1500, backoffMs);
    backoffMs = Math.min(15000, Math.round(backoffMs * 1.8));
    retryTimer = window.setTimeout(() => {
      void connect();
    }, waitMs);
  };

  void connect();

  return () => {
    stopped = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    controller.abort();
  };
}

/** Plans a CinemaFlow storyboard via SSE streaming with synchronous JSON fallback. */
export async function generateToolStoryboard(
  projectId: string,
  input: {
    topic: string;
    scene_count: number;
    aspect_ratio?: string;
    character_images?: string[];
  },
  callbacks?: GenerateToolStoryboardCallbacks,
): Promise<{ storyboard: CinemaFlowStoryboard | null; error: string | null }> {
  try {
    const res = await fetch(
      `/api/tools/projects/${encodeURIComponent(projectId)}/storyboard`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: buildAuthHeaders({
          "Content-Type": "application/json",
        }),
        body: JSON.stringify({ ...input, stream: true }),
        signal: callbacks?.signal,
      },
    );

    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (!res.ok || !contentType.includes("text/event-stream")) {
      if (res.status === 401) {
        return { storyboard: null, error: tNow("api.sessionExpired") };
      }
      const payload = await readJsonPayload(res);
      if (!res.ok) {
        return { storyboard: null, error: extractGatewayError(payload, res.status) };
      }
      const storyboard = parseCinemaFlowStoryboard(payload?.storyboard ?? payload, input.topic);
      if (!storyboard) return { storyboard: null, error: tNow("api.invalidJson") };
      return { storyboard, error: null };
    }

    if (!res.body) {
      return { storyboard: null, error: tNow("api.invalidJson") };
    }

    let storyboard: CinemaFlowStoryboard | null = null;
    let streamError: string | null = null;
    let sawDoneEvent = false;
    let sawErrorEvent = false;

    await readSseJsonStream(res.body, (eventName, parsed) => {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const obj = parsed as Record<string, unknown>;

      if (eventName === "progress") {
        const chars =
          typeof obj.chars === "number" && Number.isFinite(obj.chars) ? obj.chars : 0;
        const phase =
          typeof obj.phase === "string" && obj.phase.trim() ? obj.phase.trim() : undefined;
        callbacks?.onProgress?.({ chars, ...(phase ? { phase } : {}) });
        return;
      }

      if (eventName === "done") {
        sawDoneEvent = true;
        storyboard = parseCinemaFlowStoryboard(obj.storyboard ?? obj, input.topic);
        return;
      }

      if (eventName === "error") {
        sawErrorEvent = true;
        const errMsg =
          typeof obj.message === "string" && obj.message.trim() ? obj.message.trim() : "";
        const errCode =
          typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : "";
        streamError = errMsg || errCode || null;
      }
    });

    if (sawErrorEvent) {
      return { storyboard: null, error: streamError || tNow("api.failed") };
    }
    if (callbacks?.signal?.aborted) {
      return { storyboard: null, error: "Aborted" };
    }
    if (!sawDoneEvent) {
      return { storyboard: null, error: tNow("api.failed") };
    }
    if (!storyboard) {
      return { storyboard: null, error: tNow("api.invalidJson") };
    }
    return { storyboard, error: null };
  } catch (err) {
    if (callbacks?.signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) {
      return { storyboard: null, error: "Aborted" };
    }
    return { storyboard: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface ToolGeneratedMediaItem {
  file_path: string;
  muse_recipient?: string;
  muse_name?: string;
}

export interface ToolGenerateMediaInput {
  kind: "image" | "video";
  prompt: string;
  aspect_ratio?: string;
  count?: number;
  duration_seconds?: number;
  reference_file_paths?: string[];
  target?: { scene_index: number; node_type: "start" | "end" | "video" };
}

export interface ToolGenerateMediaResult {
  job_id?: string;
  updated_at?: string;
  state_revision?: number;
  stream_incomplete?: boolean;
  items: ToolGeneratedMediaItem[];
  file_paths: string[];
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
  file_paths: string[];
  error: string | null;
  updated_at?: string;
  state_revision?: number;
}

export interface ToolStreamDoneMeta {
  job_id?: string;
  updated_at?: string;
  state_revision?: number;
}

export interface ToolStreamSlotStatus {
  job_id?: string;
  index: number;
  m4a_job_id?: string;
  status: ToolGenerationSlotStatus;
  state?: string | null;
  error: ToolGenerationSlotError | null;
}

export interface GenerateToolMediaStreamCallbacks {
  waitForQuota?: boolean;
  onStarted?: (jobs: ToolStreamStartedJob[], jobId?: string) => void;
  onSlotStatus?: (event: ToolStreamSlotStatus) => void;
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
  filePaths: string[],
  jobErrors: string[],
): ToolStreamResultItem | null {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
  const entry = rawEntry as Record<string, unknown>;
  const recipient =
    typeof entry.recipient === "string" && entry.recipient.trim() ? entry.recipient.trim() : "";
  const museName =
    typeof entry.muse_name === "string" && entry.muse_name.trim() ? entry.muse_name.trim() : "";
  const paths = Array.isArray(entry.file_paths)
    ? entry.file_paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
    : [];
  const itemErr =
    typeof entry.error === "string" && entry.error.trim() ? entry.error.trim() : null;

  for (const p of paths) {
    items.push({
      file_path: p,
      muse_recipient: recipient || undefined,
      muse_name: museName || undefined,
    });
    filePaths.push(p);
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
    file_paths: paths,
    error: itemErr,
    ...(updatedAt ? { updated_at: updatedAt } : {}),
    ...(stateRevision !== undefined ? { state_revision: stateRevision } : {}),
  };
}

function parseToolGeneratePayload(payload: Record<string, unknown> | null): ToolGenerateMediaResult {
  const items: ToolGeneratedMediaItem[] = [];
  const file_paths: string[] = [];
  const jobErrors: string[] = [];

  if (Array.isArray(payload?.results)) {
    for (const rawItem of payload.results as unknown[]) {
      appendGenerateResultEntry(rawItem, items, file_paths, jobErrors);
    }
  } else {
    const rawPaths = payload?.file_paths ?? payload?.paths;
    const flatPaths = Array.isArray(rawPaths)
      ? rawPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    const fallbackRecipient =
      typeof payload?.muse_recipient === "string" ? payload.muse_recipient : undefined;
    const fallbackName =
      typeof payload?.muse_name === "string" ? payload.muse_name : undefined;
    for (const p of flatPaths) {
      items.push({
        file_path: p,
        muse_recipient: fallbackRecipient,
        muse_name: fallbackName,
      });
      file_paths.push(p);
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
    file_paths,
    muse_recipient: items[0]?.muse_recipient,
    muse_name: items[0]?.muse_name,
    notes,
    error: items.length === 0 ? jobErrors[0] ?? tNow("api.invalidJson") : null,
  };
}

export async function startToolMediaAsync(
  projectId: string,
  input: ToolGenerateMediaInput,
  opts?: { signal?: AbortSignal; waitForQuota?: boolean },
): Promise<{
  job_id?: string;
  jobs?: Array<{ index: number; recipient: string; muse_name: string; m4a_job_id?: string; status?: ToolGenerationSlotStatus; state?: string | null }>;
  error?: string;
}> {
  const quotaDeadline = Date.now() + 5 * 60_000;
  try {
    while (true) {
      opts?.signal?.throwIfAborted();
      const res = await fetch(
        `/api/tools/projects/${encodeURIComponent(projectId)}/generate`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: buildAuthHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ ...input, async: true }),
          signal: opts?.signal,
        },
      );
      if (res.status === 401) {
        return { error: tNow("api.sessionExpired") };
      }
      const payload = await readJsonPayload(res);
      if (res.ok && payload && typeof payload.job_id === "string") {
        const jobs = Array.isArray(payload.jobs)
          ? (payload.jobs as Array<{ index: number; recipient: string; muse_name: string; m4a_job_id?: string; status?: ToolGenerationSlotStatus; state?: string | null }>)
          : [];
        return { job_id: payload.job_id, jobs };
      }
      if (opts?.waitForQuota && res.status === 409 && payload?.error === "quota_check_pending") {
        const remaining = quotaDeadline - Date.now();
        if (remaining <= 0) {
          return { error: tNow("cf.quotaCheckTimeout") };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(3_000, remaining)));
        continue;
      }
      return { error: extractGatewayError(payload, res.status) };
    }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : tNow("api.failed"),
    };
  }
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
  if (error) return { items: [], file_paths: [], error };
  return parseToolGeneratePayload(payload);
}

/** Streams tool media generation via SSE (with clean JSON/error fallback). */
export async function generateToolMediaStream(
  projectId: string,
  input: ToolGenerateMediaInput,
  callbacks?: GenerateToolMediaStreamCallbacks,
): Promise<ToolGenerateMediaResult> {
  let jobId: string | undefined;
  try {
    const quotaDeadline = Date.now() + 5 * 60_000;
    let res: Response;
    while (true) {
      callbacks?.signal?.throwIfAborted();
      res = await fetch(
        `/api/tools/projects/${encodeURIComponent(projectId)}/generate`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: buildAuthHeaders({
            "Content-Type": "application/json",
          }),
          body: JSON.stringify({ ...input, stream: true }),
          signal: callbacks?.signal,
        },
      );

      const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
      if (res.ok && contentType.includes("text/event-stream")) break;
      if (res.status === 401) {
        return { items: [], file_paths: [], error: tNow("api.sessionExpired") };
      }
      const payload = await readJsonPayload(res);
      if (res.ok) return parseToolGeneratePayload(payload);
      if (callbacks?.waitForQuota && res.status === 409 && payload?.error === "quota_check_pending") {
        const remaining = quotaDeadline - Date.now();
        if (remaining <= 0) {
          return { items: [], file_paths: [], error: tNow("cf.quotaCheckTimeout") };
        }
        // This response is sent before a generation job is created.
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(3_000, remaining)));
        continue;
      }
      return {
        items: [],
        file_paths: [],
        error: extractGatewayError(payload, res.status),
      };
    }

    if (!res.body) {
      return { items: [], file_paths: [], error: tNow("api.invalidJson") };
    }

    const items: ToolGeneratedMediaItem[] = [];
    const file_paths: string[] = [];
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

    await readSseJsonStream(res.body, (eventName, parsed) => {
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

      if (eventName === "slot_status" && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const index = typeof obj.index === "number" && Number.isFinite(obj.index) ? obj.index : -1;
        const state = typeof obj.state === "string" && obj.state.trim() ? obj.state.trim() : null;
        const status = parseSlotStatus(obj.status, state);
        if (index >= 0 && status) {
          callbacks?.onSlotStatus?.({
            job_id: typeof obj.job_id === "string" && obj.job_id.trim() ? obj.job_id.trim() : jobId,
            index,
            m4a_job_id: typeof obj.m4a_job_id === "string" && obj.m4a_job_id.trim()
              ? obj.m4a_job_id.trim()
              : undefined,
            status,
            state,
            error: parseSlotError(obj.error),
          });
        }
        return;
      }

      if (eventName === "result") {
        sawResultEvent = true;
        const item = appendGenerateResultEntry(parsed, items, file_paths, jobErrors);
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
            const item = appendGenerateResultEntry(entry, items, file_paths, jobErrors);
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
    });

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
      file_paths,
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
      file_paths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchToolProjectJobs(
  projectId: string,
  ids?: string[],
  includeHistory = false,
): Promise<{ jobs: ToolGenerationJob[]; project: ToolProject | null; error: string | null }> {
  const query = new URLSearchParams();
  if (ids?.length) query.set("ids", ids.join(","));
  if (includeHistory) query.set("include_history", "1");
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs?${query}`,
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

export interface StudioAsset {
  id: string;
  filename: string;
  scene_id: string | null;
  kind: "reference" | "output" | "export";
}

export interface StudioGroup {
  id: string;
  name: string;
  rules: string | null;
  members: Array<{ muse_recipient: string; name: string }>;
}

export interface StudioGroupPost {
  id: string;
  batch_id: string;
  from_name: string;
  from_kind: string;
  text: string;
  status: string;
}

function studioResourcesUrl(projectId: string): string {
  return `/api/tools/projects/${encodeURIComponent(projectId)}`;
}

export async function listStudioProjectResources(projectId: string, signal?: AbortSignal) {
  const url = studioResourcesUrl(projectId);
  const [assets, groups] = await Promise.all([
    gatewayRequest(`${url}/assets`, { signal }),
    gatewayRequest(`${url}/groups`, { signal }),
  ]);
  return {
    assets: Array.isArray(assets.payload?.items) ? assets.payload.items as StudioAsset[] : [],
    groups: Array.isArray(groups.payload?.items) ? groups.payload.items as StudioGroup[] : [],
    error: assets.error || groups.error,
  };
}

export async function listStudioGroupPosts(projectId: string, groupId: string, signal?: AbortSignal) {
  const { payload, error } = await gatewayRequest(
    `${studioResourcesUrl(projectId)}/groups/${encodeURIComponent(groupId)}/messages`,
    { signal },
  );
  return {
    items: Array.isArray(payload?.items) ? payload.items as StudioGroupPost[] : [],
    error,
  };
}

export async function downloadStudioProjectAsset(projectId: string, asset: StudioAsset): Promise<void> {
  const res = await fetch(`${studioResourcesUrl(projectId)}/assets/${encodeURIComponent(asset.id)}`, {
    credentials: "same-origin",
    headers: buildAuthHeaders(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = asset.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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

export interface ToolJobSlotActionResult {
  ok: boolean;
  job: ToolGenerationJob | null;
  error: string | null;
  code: string | null;
}

function parseToolJobSlotActionResponse(
  payload: Record<string, unknown> | null,
  error: string | null,
): ToolJobSlotActionResult {
  const job = payload?.job ? parseToolGenerationJob(payload.job) : null;
  const code = typeof payload?.error === "string" && payload.error.trim() ? payload.error.trim() : null;
  if (error) return { ok: false, job, error, code };
  return { ok: payload?.ok !== false, job, error: null, code };
}

export async function stopTrackingToolProjectJobSlot(
  projectId: string,
  jobId: string,
  index: number,
): Promise<ToolJobSlotActionResult> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/slots/${index}/stop-tracking`,
    { method: "POST" },
  );
  return parseToolJobSlotActionResponse(payload, error);
}

export async function resubmitToolProjectJobSlot(
  projectId: string,
  jobId: string,
  index: number,
): Promise<ToolJobSlotActionResult> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/slots/${index}/resubmit`,
    { method: "POST" },
  );
  return parseToolJobSlotActionResponse(payload, error);
}

export async function cancelToolProjectJobSlot(
  projectId: string,
  jobId: string,
  index: number,
): Promise<ToolJobSlotActionResult> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/slots/${index}/cancel`,
    { method: "POST" },
  );
  return parseToolJobSlotActionResponse(payload, error);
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
  claim_ttl_minutes?: number;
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


// ---- Agent Office 3D API ---------------------------------------------------

export async function getOfficeFleet(): Promise<{
  snapshot: OfficeRoomSnapshot | null;
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/office/fleet");
  if (error || !payload) {
    return { snapshot: null, error: error ?? "Failed to load fleet office" };
  }
  return { snapshot: payload as unknown as OfficeRoomSnapshot, error: null };
}

export async function getOfficeRoom(projectId: string): Promise<{
  snapshot: OfficeRoomSnapshot | null;
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest(
    `/api/office/rooms/${encodeURIComponent(projectId)}`,
  );
  if (error || !payload) {
    return { snapshot: null, error: error ?? "Failed to load office room" };
  }
  return { snapshot: payload as unknown as OfficeRoomSnapshot, error: null };
}

export async function updateOfficeRoom(
  projectId: string,
  patch: {
    room_title?: string;
    conversation_id?: string | null;
    briefing_active?: boolean;
    sound_enabled?: boolean;
    zones?: OfficeZone[];
  },
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/office/rooms/${encodeURIComponent(projectId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return { ok: !error, error };
}

export async function addOfficeMember(
  projectId: string,
  body: {
    member_kind: "muse" | "openai" | "human";
    member_ref: string;
    display_name: string;
    login_handle?: string;
    role_label?: string;
    zone_id?: string;
    avatar_color?: string;
    desk_slot?: number;
    bunk_slot?: number;
  },
): Promise<{ member: OfficeMember | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/office/rooms/${encodeURIComponent(projectId)}/members`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  if (error || !payload) {
    return { member: null, error: error ?? "Failed to add member" };
  }
  return { member: (payload.member ?? payload) as unknown as OfficeMember, error: null };
}

export async function updateOfficeMember(
  memberId: string,
  patch: Partial<{
    display_name: string;
    login_handle: string;
    role_label: string;
    zone_id: string;
    avatar_color: string;
    desk_slot: number;
    bunk_slot: number;
    mood_state: "neutral" | "happy" | "sad";
    is_active: boolean;
  }>,
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/office/members/${encodeURIComponent(memberId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return { ok: !error, error };
}

export async function deleteOfficeMember(
  memberId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/office/members/${encodeURIComponent(memberId)}`,
    {
      method: "DELETE",
    },
  );
  return { ok: !error, error };
}

export async function createOfficeTask(
  projectId: string,
  body: {
    title: string;
    task_type?: string;
    urgent?: boolean;
    assigner_name?: string;
    assignee_member_id: string;
    total_count?: number;
    source_ref?: string;
    dest_ref?: string;
    deadline_at?: string | null;
    completion_rule?: string;
    dispatch_to_muse?: boolean;
    action?: "chat" | "image" | "video";
  },
): Promise<{ task: OfficeTask | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/office/rooms/${encodeURIComponent(projectId)}/tasks`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  if (error || !payload) {
    return { task: null, error: error ?? "Failed to create task" };
  }
  return { task: (payload.task ?? payload) as unknown as OfficeTask, error: null };
}

export async function reviewOfficeTask(
  taskId: string,
  body: {
    decision: "approve" | "reject";
    review_note?: string;
  },
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/office/tasks/${encodeURIComponent(taskId)}/review`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return { ok: !error, error };
}

export async function llmReviewOfficeTask(
  taskId: string,
): Promise<{ ok: boolean; suggestion?: string; decision?: "approve" | "reject"; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/office/tasks/${encodeURIComponent(taskId)}/llm-review`,
    {
      method: "POST",
    },
  );
  if (error) return { ok: false, error };
  return {
    ok: true,
    suggestion: typeof payload?.suggestion === "string" ? payload.suggestion : undefined,
    decision: payload?.decision === "approve" || payload?.decision === "reject" ? payload.decision : undefined,
    error: null,
  };
}

export async function remindOfficeTask(
  taskId: string,
): Promise<{ ok: boolean; error: string | null }> {
  const { error } = await gatewayRequest(
    `/api/office/tasks/${encodeURIComponent(taskId)}/remind`,
    {
      method: "POST",
    },
  );
  return { ok: !error, error };
}

function extractRuntimeSettingsList(payload: unknown): RuntimeSettingMeta[] {
  if (!payload || typeof payload !== "object") return [];
  const obj = payload as { data?: unknown; settings?: unknown };
  if (Array.isArray(obj.data)) return obj.data as RuntimeSettingMeta[];
  if (Array.isArray(obj.settings)) return obj.settings as RuntimeSettingMeta[];
  return [];
}

export async function fetchRuntimeSettings(): Promise<{
  settings: RuntimeSettingMeta[];
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/settings/runtime");
  if (error) return { settings: [], error };
  return { settings: extractRuntimeSettingsList(payload), error: null };
}

export async function updateRuntimeSettings(
  patch: Record<string, number>,
): Promise<{ settings: RuntimeSettingMeta[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/settings/runtime", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  if (error) return { settings: [], error };
  return { settings: extractRuntimeSettingsList(payload), error: null };
}

export async function resetRuntimeSettings(): Promise<{
  settings: RuntimeSettingMeta[];
  error: string | null;
}> {
  const { payload, error } = await gatewayRequest("/api/settings/runtime/reset", {
    method: "POST",
  });
  if (error) return { settings: [], error };
  return { settings: extractRuntimeSettingsList(payload), error: null };
}


// Server-owned image jobs; credentials and provider requests never enter the browser.
export interface CreateImageJobInput {
  agent_id: string; client_request_id: string; prompt: string; operation?: "auto" | "generate" | "edit";
  reference_file_paths?: string[]; options?: Record<string, string | number>; reply_to_message_id?: string;
}
export async function listImageJobs(conversationId: string, cursor?: string): Promise<{jobs: ImageJob[]; nextCursor: string | null; error: string | null}> {
  const {payload,error} = await gatewayRequest(`/api/conversations/${encodeURIComponent(conversationId)}/image-jobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
  return {jobs: Array.isArray(payload?.jobs) ? payload.jobs as ImageJob[] : [], nextCursor: typeof payload?.next_cursor === "string" ? payload.next_cursor : null, error};
}
export async function createImageJob(conversationId: string, input: CreateImageJobInput): Promise<{job: ImageJob | null; error: string | null}> {
  const {payload,error} = await gatewayRequest(`/api/conversations/${encodeURIComponent(conversationId)}/image-jobs`, {method:"POST",body:JSON.stringify(input)});
  return {job: payload?.job as ImageJob ?? null,error};
}
export async function cancelImageJob(id: string): Promise<string | null> {
  const {error}=await gatewayRequest(`/api/image-jobs/${encodeURIComponent(id)}/cancel`,{method:"POST"});return error;
}
export async function testImageAgent(input: CreateImageJobInput): Promise<{job: ImageJob | null;error:string|null}> {
  const {payload,error}=await gatewayRequest("/api/admin/image-agent-tests",{method:"POST",body:JSON.stringify(input)});return {job:payload?.job as ImageJob ?? null,error};
}
export async function fetchImageJob(id: string): Promise<{job: ImageJob | null;error:string|null}> {
  const {payload,error}=await gatewayRequest(`/api/image-jobs/${encodeURIComponent(id)}`);return {job:payload?.job as ImageJob ?? null,error};
}
export async function updateImageMembers(conversationId: string, add: string[], remove: string[], expected_revision: number) {
  const {payload,error}=await gatewayRequest(`/api/conversations/${encodeURIComponent(conversationId)}/image-agents`,{method:"PATCH",body:JSON.stringify({add,remove,expected_revision})});
  return {participants:payload?.participants as import("../types").ConversationParticipant[]|undefined,revision:payload?.image_membership_revision as number|undefined,error};
}

export async function retrySaveImageJob(id: string): Promise<string | null> {
  const {error} = await gatewayRequest(`/api/image-jobs/${encodeURIComponent(id)}/retry-save`, {method: "POST"});
  return error;
}

export async function approveCinemaResource(
  projectId: string,
  targetKey: string,
  filePath: string,
  manualUpload = false,
): Promise<{ error: string | null }> {
  const { error } = await gatewayRequest(`/api/tools/projects/${encodeURIComponent(projectId)}/manager/approve`, {
    method: "POST",
    body: JSON.stringify({ target_key: targetKey, file_path: filePath, manual_upload: manualUpload }),
  });
  return { error };
}

export interface GenerateNodeLlmImageInput {
  node_key: string;
  agent_id: string;
  prompt?: string;
}

export interface GenerateNodeLlmImageResult {
  project: ToolProject | null;
  candidate: CinemaFlowMediaRef | null;
  candidates?: CinemaFlowMediaRef[];
  state_revision?: number;
  updated_at?: string;
  error: string | null;
}

function parseMediaRefPayload(raw: unknown): CinemaFlowMediaRef | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const filePath = typeof r.file_path === "string" ? r.file_path.trim() : "";
  if (!filePath) return null;
  const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : `llm-${Date.now()}`;
  return {
    id,
    file_path: filePath,
    ...(typeof r.muse_recipient === "string" ? { muse_recipient: r.muse_recipient } : {}),
    ...(typeof r.muse_name === "string" ? { muse_name: r.muse_name } : {}),
    ...(typeof r.created_at === "string" ? { created_at: r.created_at } : {}),
  };
}

export async function generateNodeLlmImage(
  projectId: string,
  input: GenerateNodeLlmImageInput,
): Promise<GenerateNodeLlmImageResult> {
  const { payload, error } = await gatewayRequest(
    `/api/tools/projects/${encodeURIComponent(projectId)}/nodes/generate-llm-image`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  if (error) {
    return { project: null, candidate: null, error };
  }
  const project = parseToolProject(
    payload?.project ?? (payload?.id && payload?.state ? payload : null),
    payload?.active_jobs,
  );
  const candidate =
    parseMediaRefPayload(payload?.candidate ?? payload?.media_ref) ??
    (typeof payload?.file_path === "string" && payload.file_path.trim()
      ? {
          id: typeof payload.id === "string" && payload.id ? payload.id : `llm-${Date.now()}`,
          file_path: payload.file_path.trim(),
          ...(typeof payload.agent_name === "string" ? { muse_name: payload.agent_name } : {}),
          created_at: new Date().toISOString(),
        }
      : null);
  const candidates = Array.isArray(payload?.candidates)
    ? payload.candidates
        .map(parseMediaRefPayload)
        .filter((item): item is CinemaFlowMediaRef => Boolean(item))
    : undefined;
  return {
    project,
    candidate,
    ...(candidates ? { candidates } : {}),
    state_revision:
      typeof payload?.state_revision === "number"
        ? payload.state_revision
        : project?.state_revision,
    updated_at:
      typeof payload?.updated_at === "string" ? payload.updated_at : project?.updated_at,
    error: null,
  };
}

// ---- KOC management & character library materialization --------------------

function parseKocImage(raw: unknown): KocImage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const thumbUrl =
    typeof r.thumb_url === "string" && r.thumb_url.trim()
      ? r.thumb_url.trim()
      : typeof r.url === "string" && r.url.trim()
        ? r.url.trim()
        : "";
  if (!id || !thumbUrl) return null;
  const rawFilename =
    r.filename === null || typeof r.filename === "string"
      ? r.filename
      : r.original_name === null || typeof r.original_name === "string"
        ? r.original_name
        : undefined;
  return {
    id,
    thumb_url: thumbUrl,
    ...(typeof r.file_url === "string" && r.file_url.trim()
      ? { file_url: r.file_url.trim() }
      : {}),
    ...(typeof r.koc_id === "string" ? { koc_id: r.koc_id } : {}),
    ...(typeof r.file_path === "string" ? { file_path: r.file_path } : {}),
    ...(rawFilename !== undefined ? { filename: rawFilename } : {}),
    ...(r.mime_type === null || typeof r.mime_type === "string"
      ? { mime_type: r.mime_type }
      : {}),
    ...(r.size_bytes === null || typeof r.size_bytes === "number"
      ? { size_bytes: r.size_bytes }
      : {}),
    ...(typeof r.created_at === "string" ? { created_at: r.created_at } : {}),
  };
}

function parseKoc(raw: unknown): Koc | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const name = typeof r.name === "string" ? r.name : "";
  if (!id || !name) return null;
  const images = Array.isArray(r.images)
    ? r.images.map(parseKocImage).filter((img): img is KocImage => Boolean(img))
    : [];
  return {
    id,
    name,
    persona: typeof r.persona === "string" ? r.persona : "",
    avatar_image_id:
      typeof r.avatar_image_id === "string" && r.avatar_image_id.trim()
        ? r.avatar_image_id.trim()
        : null,
    images,
    created_at: typeof r.created_at === "string" ? r.created_at : "",
    updated_at: typeof r.updated_at === "string" ? r.updated_at : "",
  };
}

export async function listKocs(): Promise<{ kocs: Koc[]; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/kocs");
  if (error) return { kocs: [], error };
  const rawList = Array.isArray(payload?.kocs)
    ? payload.kocs
    : Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload)
        ? (payload as unknown[])
        : null;
  if (!rawList) return { kocs: [], error: tNow("api.invalidJson") };
  return {
    kocs: rawList.map(parseKoc).filter((item): item is Koc => Boolean(item)),
    error: null,
  };
}

export async function createKoc(input: {
  name: string;
  persona: string;
}): Promise<{ koc: Koc | null; error: string | null }> {
  const { payload, error } = await gatewayRequest("/api/kocs", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (error) return { koc: null, error };
  const koc = parseKoc(payload?.koc ?? payload?.data ?? payload);
  if (!koc) return { koc: null, error: tNow("api.invalidJson") };
  return { koc, error: null };
}

export async function updateKoc(
  id: string,
  patch: {
    name?: string;
    persona?: string;
    avatar_image_id?: string | null;
  },
): Promise<{ koc: Koc | null; error: string | null }> {
  const { payload, error } = await gatewayRequest(`/api/kocs/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  if (error) return { koc: null, error };
  const koc = parseKoc(payload?.koc ?? payload?.data ?? payload);
  if (!koc) return { koc: null, error: tNow("api.invalidJson") };
  return { koc, error: null };
}

export async function deleteKoc(id: string): Promise<string | null> {
  const { error } = await gatewayRequest(`/api/kocs/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  return error;
}

export async function uploadKocImage(
  kocId: string,
  file: File,
): Promise<{ image: KocImage | null; error: string | null }> {
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    return {
      image: null,
      error: tNow("composer.fileSizeErr", { name: file.name }),
    };
  }
  try {
    const res = await fetch(`/api/kocs/${encodeURIComponent(kocId)}/images`, {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders({
        "Content-Type": "application/octet-stream",
        "x-file-name": encodeURIComponent(file.name),
      }),
      body: file,
    });
    const payload = await readJsonPayload(res);
    if (res.status === 401) {
      setAuthToken(null);
      window.dispatchEvent(new Event("mr:session-expired"));
      return { image: null, error: tNow("api.sessionExpired") };
    }
    if (!res.ok) {
      const errMsg =
        typeof payload?.message === "string" && payload.message.trim()
          ? payload.message.trim()
          : "";
      const errCode =
        typeof payload?.error === "string" && payload.error.trim()
          ? payload.error.trim()
          : "";
      return { image: null, error: errMsg || errCode || `HTTP ${res.status}` };
    }
    const image = parseKocImage(payload?.image ?? payload?.data ?? payload);
    if (!image) return { image: null, error: tNow("api.invalidJson") };
    return { image, error: null };
  } catch (err) {
    return { image: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deleteKocImage(kocId: string, imageId: string): Promise<string | null> {
  const { error } = await gatewayRequest(
    `/api/kocs/${encodeURIComponent(kocId)}/images/${encodeURIComponent(imageId)}`,
    { method: "DELETE" },
  );
  return error;
}

export async function fetchCalendarTasks(): Promise<{
  tasks: CalendarTask[];
  error: string | null;
}> {
  try {
    const response = await fetch("/api/calendar/tasks", {
      method: "GET",
      headers: buildAuthHeaders(),
    });
    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const detail =
        typeof payload?.detail === "string"
          ? payload.detail
          : typeof payload?.error === "string"
            ? payload.error
            : text || response.statusText;
      return { tasks: [], error: `HTTP ${response.status}: ${detail}` };
    }
    const rawTasks = Array.isArray(payload?.tasks) ? payload.tasks : [];
    const tasks: CalendarTask[] = rawTasks
      .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === "object"))
      .map((t) => ({
        id: typeof t.id === "string" ? t.id : "",
        title: typeof t.title === "string" ? t.title : "",
        date: typeof t.date === "string" ? t.date : "",
        scheduled_date: typeof t.scheduled_date === "string" ? t.scheduled_date : "",
        status: typeof t.status === "string" ? t.status : "",
        koc: typeof t.koc === "string" ? t.koc : "",
      }))
      .filter((t) => t.id.length > 0);
    return { tasks, error: null };
  } catch (err) {
    return { tasks: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export interface CalendarClipUploadResult {
  ok: boolean;
  keptExisting: boolean;
  httpStatus: number;
  taskId: string;
  filename: string;
  detail: string;
}

export async function uploadCalendarClip(
  taskId: string,
  params: { file_path: string; filename: string },
): Promise<CalendarClipUploadResult> {
  try {
    const response = await fetch(`/api/calendar/tasks/${encodeURIComponent(taskId)}/upload`, {
      method: "POST",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(params),
    });
    const text = await response.text();
    let payload: Record<string, unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    const httpStatus =
      typeof payload?.httpStatus === "number" ? payload.httpStatus : response.status;
    const detail =
      typeof payload?.detail === "string"
        ? payload.detail
        : typeof payload?.error === "string"
          ? payload.error
          : text || response.statusText;
    const keptExisting = httpStatus === 409 || payload?.keptExisting === true;
    return {
      ok: response.ok && httpStatus === 200 && payload?.ok === true,
      keptExisting,
      httpStatus,
      taskId,
      filename: typeof payload?.filename === "string" ? payload.filename : params.filename,
      detail,
    };
  } catch (err) {
    return {
      ok: false,
      keptExisting: false,
      httpStatus: 0,
      taskId,
      filename: params.filename,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
export async function materializeKocRefs(
  kocId: string,
  imageIds: string[],
): Promise<{ refs: CinemaFlowMediaRef[]; error: string | null }> {
  const { payload, error } = await gatewayRequest(
    `/api/kocs/${encodeURIComponent(kocId)}/materialize`,
    {
      method: "POST",
      body: JSON.stringify({ image_ids: imageIds }),
    },
  );
  if (error) return { refs: [], error };
  const rawList = Array.isArray(payload?.refs)
    ? payload.refs
    : Array.isArray(payload?.media_refs)
      ? payload.media_refs
      : Array.isArray(payload?.data)
        ? payload.data
        : null;
  if (!rawList) return { refs: [], error: tNow("api.invalidJson") };
  return {
    refs: rawList
      .map(parseMediaRefPayload)
      .filter((item): item is CinemaFlowMediaRef => Boolean(item)),
    error: null,
  };
}

export async function createTimelineEmbedToken(projectId: string): Promise<{ token?: string; expiresAt?: number; error?: string }> {
  try {
    const response = await fetch(`/api/tools/projects/${encodeURIComponent(projectId)}/timeline-embed-token`, {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders(),
    });
    const payload = await readJsonPayload(response);
    if (!response.ok) {
      return { error: typeof payload?.error === "string" ? payload.error : `http_${response.status}` };
    }
    return {
      token: typeof payload?.token === "string" ? payload.token : undefined,
      expiresAt: typeof payload?.expiresAt === "number" ? payload.expiresAt : undefined,
    };
  } catch {
    return { error: "network_error" };
  }
}

export async function getTimelineEmbedNote(token: string): Promise<{ note?: string; updatedAt?: string | null; error?: string }> {
  try {
    const response = await fetch(`/api/timeline-embed/note?token=${encodeURIComponent(token)}`);
    const payload = await readJsonPayload(response);
    if (!response.ok) {
      return { error: typeof payload?.error === "string" ? payload.error : `http_${response.status}` };
    }
    return {
      note: typeof payload?.note === "string" ? payload.note : "",
      updatedAt: typeof payload?.updatedAt === "string" ? payload.updatedAt : null,
    };
  } catch {
    return { error: "network_error" };
  }
}

export async function saveTimelineEmbedNote(token: string, note: string): Promise<{ ok?: boolean; note?: string; updatedAt?: string; error?: string }> {
  try {
    const response = await fetch("/api/timeline-embed/note", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, note }),
    });
    const payload = await readJsonPayload(response);
    if (!response.ok) {
      return { error: typeof payload?.error === "string" ? payload.error : `http_${response.status}` };
    }
    return {
      ok: true,
      note: typeof payload?.note === "string" ? payload.note : note,
      updatedAt: typeof payload?.updatedAt === "string" ? payload.updatedAt : undefined,
    };
  } catch {
    return { error: "network_error" };
  }
}

export async function createTimelineShareLink(
  projectId: string,
  clips: Array<{ orderNumber: number; shortLabel: string; duration: number; filePath: string }>,
): Promise<{ code?: string; shortPath?: string; expiresAt?: number; error?: string }> {
  try {
    const response = await fetch(`/api/tools/projects/${encodeURIComponent(projectId)}/timeline-share`, {
      method: "POST",
      credentials: "same-origin",
      headers: buildAuthHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ clips }),
    });
    const payload = await readJsonPayload(response);
    if (!response.ok) {
      return { error: typeof payload?.error === "string" ? payload.error : `http_${response.status}` };
    }
    return {
      code: typeof payload?.code === "string" ? payload.code : undefined,
      shortPath: typeof payload?.shortPath === "string" ? payload.shortPath : undefined,
      expiresAt: typeof payload?.expiresAt === "number" ? payload.expiresAt : undefined,
    };
  } catch {
    return { error: "network_error" };
  }
}

export async function getTimelineShareByCode(code: string): Promise<{
  projectName?: string;
  clips?: Array<{
    sceneIndex: number;
    orderNumber: number;
    shortLabel: string;
    nodeName: string;
    filePath: string;
    fallbackDurationSec: number;
    isReady: boolean;
    isRendering: boolean;
    error: string | null;
  }>;
  shots?: Array<{
    orderNumber: number;
    shotIndex: number;
    filePath: string;
    ext: string;
  }>;
  noteToken?: string | null;
  expiresAt?: number;
  error?: string;
}> {
  try {
    const response = await fetch(`/api/timeline-embed/share/${encodeURIComponent(code)}`);
    const payload = await readJsonPayload(response);
    if (!response.ok) {
      return { error: typeof payload?.error === "string" ? payload.error : `http_${response.status}` };
    }
    return {
      projectName: typeof payload?.projectName === "string" ? payload.projectName : undefined,
      clips: Array.isArray(payload?.clips) ? (payload.clips as any[]) : [],
      shots: Array.isArray(payload?.shots) ? (payload.shots as any[]) : [],
      noteToken: typeof payload?.noteToken === "string" ? payload.noteToken : null,
      expiresAt: typeof payload?.expiresAt === "number" ? payload.expiresAt : undefined,
    };
  } catch {
    return { error: "network_error" };
  }
}
