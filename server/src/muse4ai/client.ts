import { setTimeout as delay } from "node:timers/promises";
import { muse4aiEnvironmentConnection, type Muse4aiConnection } from "./settingsStore.js";

export interface Muse4aiOutput {
  asset_id: string;
  filename: string | null;
  mime: string;
  bytes: number;
  sha256: string;
  available: boolean;
}

export type Muse4aiJobStatus =
  | "queued"
  | "running"
  | "needs_review"
  | "succeeded"
  | "failed"
  | "cancelled";

export type Muse4aiJobState =
  | "queued"
  | "held"
  | "retry_wait"
  | "preparing"
  | "submitting"
  | "submitted"
  | "generating"
  | "checking_history"
  | "downloading"
  | "download_retry"
  | "needs_review"
  | "completed"
  | "failed"
  | "cancelled";

export const MUSE4AI_STATE_TO_STATUS: Record<Muse4aiJobState, Muse4aiJobStatus> = {
  queued: "queued",
  held: "queued",
  retry_wait: "queued",
  preparing: "queued",
  submitting: "running",
  submitted: "running",
  generating: "running",
  checking_history: "running",
  downloading: "running",
  download_retry: "running",
  needs_review: "needs_review",
  completed: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

export function resolveMuse4aiJobStatus(
  job: Pick<Muse4aiJob, "status" | "state">,
): Muse4aiJobStatus {
  if (job.state && job.state in MUSE4AI_STATE_TO_STATUS) {
    return MUSE4AI_STATE_TO_STATUS[job.state];
  }
  return job.status;
}

export interface Muse4aiJob {
  id: string;
  kind: "chat" | "image" | "video";
  status: Muse4aiJobStatus;
  state?: Muse4aiJobState;
  account?: string | null;
  conversation_id: string | null;
  result: { text: string } | null;
  error: { code: string; message: string } | null;
  note: string | null;
  outputs: Muse4aiOutput[];
}

const accountMap = new Map<string, string>();
const configuredAccounts = process.env.MUSE4AI_ACCOUNT_MAP?.trim();

if (configuredAccounts) {
  const entries: unknown = JSON.parse(configuredAccounts);
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new Error("MUSE4AI_ACCOUNT_MAP must be a JSON object");
  }
  const aliases = new Set<string>();
  for (const [recipient, value] of Object.entries(entries)) {
    const normalizedRecipient = recipient.trim().toLowerCase();
    const alias = typeof value === "string" ? value.trim() : "";
    const normalizedAlias = alias.toLocaleLowerCase("vi");
    if (!normalizedRecipient || !alias || alias.length > 100 || normalizedAlias === "auto" ||
      accountMap.has(normalizedRecipient) || aliases.has(normalizedAlias)) {
      throw new Error("MUSE4AI_ACCOUNT_MAP requires distinct recipients and explicit account aliases");
    }
    accountMap.set(normalizedRecipient, alias);
    aliases.add(normalizedAlias);
  }
}

export function muse4aiConfigured(): boolean {
  return muse4aiEnvironmentConnection !== null;
}

/** Persisted alongside a job to prevent a retry using a different account server or credential. */
export const muse4aiConnectionId = muse4aiEnvironmentConnection?.id ?? null;

export function muse4aiAccountFor(recipient: string): string | undefined {
  return accountMap.get(recipient.trim().toLowerCase());
}

export function muse4aiJobMatchesAccount(job: Muse4aiJob, alias: string): boolean {
  return typeof job.account === "string"
    ? job.account.toLocaleLowerCase("vi") === alias.toLocaleLowerCase("vi")
    : job.status !== "succeeded";
}

export class Muse4aiApiError extends Error {
  readonly retryAfterMs?: number;
  readonly busyOnly?: boolean;

  constructor(
    readonly status: number,
    readonly code: string,
    options?: { retryAfterMs?: number; busyOnly?: boolean },
  ) {
    super(code);
    this.retryAfterMs = options?.retryAfterMs;
    this.busyOnly = options?.busyOnly;
  }
}

const MAX_429_RETRIES = 2;
const MAX_429_WAIT_MS = 15_000;

function parseRetryAfterMs(response: Response, body: unknown): number | undefined {
  const header = response.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1_000);
    const parsedDate = Date.parse(header);
    if (Number.isFinite(parsedDate)) return Math.max(0, parsedDate - Date.now());
  }
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const raw = record.retryAfterS ?? record.retry_after_s;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      return Math.ceil(raw * 1_000);
    }
  }
  return undefined;
}

async function request(
  path: string,
  init: RequestInit & { retryOn429?: boolean } = {},
  connection = muse4aiEnvironmentConnection,
): Promise<Response> {
  if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
  const { retryOn429, ...fetchInit } = init;
  const headers = new Headers(fetchInit.headers);
  headers.set("Authorization", `Bearer ${connection.apiKey}`);
  const method = (fetchInit.method ?? "GET").toUpperCase();
  const canRetry429 = method === "GET" || method === "HEAD" || headers.has("Idempotency-Key") || Boolean(retryOn429);
  const url = new URL(path, connection.origin);

  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(url, {
      ...fetchInit,
      headers,
      redirect: "error",
      signal: fetchInit.signal ?? AbortSignal.timeout(30_000),
    });
    if (response.ok) return response;
    const body = await response.json().catch(() => null);
    const code = typeof body?.code === "string" && /^[a-z0-9_]{1,80}$/.test(body.code) ? body.code : "request_failed";
    const retryAfterMs = parseRetryAfterMs(response, body);
    if (response.status === 429 && canRetry429 && attempt < MAX_429_RETRIES) {
      const baseWaitMs = Math.min(Math.max(250, retryAfterMs ?? 1_000), MAX_429_WAIT_MS);
      const waitMs = Math.min(baseWaitMs + Math.floor(Math.random() * 250), MAX_429_WAIT_MS);
      await delay(waitMs, undefined, { signal: fetchInit.signal ?? undefined });
      continue;
    }
    throw new Muse4aiApiError(response.status, code, { retryAfterMs });
  }
}

interface Muse4aiNewJob {
  prompt: string;
  account: string;
  attachments?: string[];
  idempotencyKey: string;
}

type Muse4aiJobInput = Muse4aiNewJob & (
  | { kind: "chat"; conversationId?: string }
  | { kind: "image" | "video" }
);

export function createMuse4aiChat(input: Muse4aiNewJob & {
  conversationId?: string;
}, connection?: Muse4aiConnection): Promise<Muse4aiJob> {
  return createMuse4aiJob({ ...input, kind: "chat" }, connection);
}

export async function createMuse4aiJob(input: Muse4aiJobInput, connection?: Muse4aiConnection): Promise<Muse4aiJob> {
  const providerOptions = input.kind === "chat"
    ? { conversation_id: input.conversationId, attachments: input.attachments }
    : { reference_ids: input.attachments?.length ? input.attachments : undefined };
  const response = await request("/v1/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
    body: JSON.stringify({ kind: input.kind, prompt: input.prompt, account: input.account, ...providerOptions }),
  }, connection);
  const result = await response.json() as { jobs: Muse4aiJob[] };
  const job = result.jobs?.[0];
  if (!job?.id || job.kind !== input.kind) throw new Error("muse4ai_invalid_job");
  return job;
}

export async function getMuse4aiJob(id: string, connection?: Muse4aiConnection): Promise<Muse4aiJob> {
  const response = await request(`/v1/jobs/${encodeURIComponent(id)}`, {}, connection);
  const job = await response.json() as Muse4aiJob;
  if (job?.id !== id) throw new Error("muse4ai_invalid_job");
  return job;
}

export async function cancelMuse4aiJob(id: string, connection: Muse4aiConnection): Promise<void> {
  await request(`/v1/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }, connection);
}

export async function resubmitMuse4aiJob(id: string, connection: Muse4aiConnection): Promise<Muse4aiJob | null> {
  const response = await request(`/v1/jobs/${encodeURIComponent(id)}/resubmit`, { method: "POST" }, connection);
  const body = await response.json().catch(() => null);
  return body && typeof body === "object" && typeof (body as Muse4aiJob).id === "string" ? (body as Muse4aiJob) : null;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "application/pdf": "pdf",
  "application/json": "json",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
};

/** Appends a file extension derived from `mime` when `filename` lacks one. */
export function ensureFilenameExtension(filename: string, mime?: string | null): string {
  const trimmed = filename.trim();
  if (!trimmed) return trimmed;
  const lastSegment = trimmed.split("/").pop() ?? trimmed;
  if (/\.[a-z0-9]{1,10}$/i.test(lastSegment)) return trimmed;
  const normalizedMime = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const ext = MIME_TO_EXT[normalizedMime];
  return ext ? `${trimmed}.${ext}` : trimmed;
}

export async function uploadMuse4aiReference(bytes: Buffer, filename: string, connection?: Muse4aiConnection): Promise<string> {
  const response = await request("/v1/references", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(filename),
    },
    body: new Uint8Array(bytes),
    retryOn429: true,
  }, connection);
  const result = await response.json() as { reference_id?: string };
  if (!result.reference_id) throw new Error("muse4ai_invalid_reference");
  return result.reference_id;
}

export function downloadMuse4aiAsset(id: string, connection?: Muse4aiConnection, range?: string): Promise<Response> {
  return request(`/v1/assets/${encodeURIComponent(id)}/content`, range ? { headers: { Range: range } } : {}, connection);
}

interface Muse4aiQuota {
  plan: string | null;
  weekly_used_percent: number | null;
  weekly_resets_label: string | null;
  weekly_resets_at: string | null;
  additional_remaining_label: string | null;
  additional_used_percent: number | null;
  additional_expiry_label: string | null;
  observed_at: string | null;
  stale: boolean;
  tier: string;
}

interface Muse4aiExecution {
  mode: string;
  active_path: string | null;
  http_state: string;
  reason: string | null;
  since: string | null;
  next_probe_at: string | null;
  running_http: number;
  running_ui: number;
  max_concurrent: number;
  ui_max_concurrent: number;
}

interface Muse4aiAccountStatus {
  alias: string;
  group: string;
  waiting_until: string | null;
  quota: Muse4aiQuota;
  execution?: Muse4aiExecution;
}

interface Muse4aiAccountRecord {
  id: string;
  alias: string;
  avatar?: number;
  last_active_at?: number;
  group: string;
  state: string;
  proxy_id?: string | null;
  proxy_label?: string | null;
  is_direct?: boolean;
  employee: { id: string; handle: string; name: string } | null;
  available: boolean;
  media_rotation: boolean;
  media_when_staffed: boolean;
  max_concurrent: number;
}

export interface Muse4aiProxy {
  id: string;
  label: string;
  scheme: "http" | "https" | "socks5" | "direct";
  host: string;
  port: number;
  has_auth: boolean;
  health: "untested" | "testing" | "healthy" | "failed";
  exit_ip_masked: string | null;
  country: string | null;
  latency_ms: number | null;
  last_tested_at: string | null;
  last_error: string | null;
  account_count: number;
  is_direct: boolean;
  created_at: string | null;
}

export interface CreateMuse4aiAccountInput {
  alias: string;
  avatar?: number;
  mode?: "browser" | "cookie";
  cookies?: string;
  proxy?: string;
  media_when_staffed?: boolean;
}

export interface UpdateMuse4aiAccountInput {
  alias?: string;
  avatar?: number;
  proxy?: string;
  force?: boolean;
  media_when_staffed?: boolean;
  paused?: boolean;
  exec_mode?: "auto" | "http" | "ui";
  max_concurrent?: number;
  ui_max_concurrent?: number;
  cookies?: string;
}

export interface CreateMuse4aiProxyInput {
  scheme?: "http" | "https" | "socks5";
  host: string;
  port: number;
  username?: string;
  password?: string;
  label?: string;
}

export interface UpdateMuse4aiProxyInput {
  scheme?: "http" | "https" | "socks5";
  host?: string;
  port?: number;
  label?: string;
  username?: string;
  password?: string;
  clear_auth?: boolean;
}

export interface Muse4aiAccount extends Muse4aiAccountRecord {
  account: string;
  waiting_until: string | null;
  quota: Muse4aiQuota | null;
  execution: Muse4aiExecution | null;
  supported_modes: Muse4aiModes;
}

export interface Muse4aiModes {
  chat: boolean;
  image: boolean;
  video: boolean;
}

interface Muse4aiStatus {
  service: "muse4ai";
  version: string;
  accounts: { items: Muse4aiAccountStatus[] };
  capabilities: Record<string, boolean>;
  limits: Record<string, number>;
  key: { scope: string };
}

export async function getMuse4aiStatus(connection: Muse4aiConnection): Promise<Muse4aiStatus> {
  const response = await request("/v1/status", { signal: AbortSignal.timeout(8_000) }, connection);
  const status = await response.json() as Partial<Muse4aiStatus>;
  if (status?.service !== "muse4ai" || typeof status.version !== "string" ||
      !Array.isArray(status.accounts?.items) || typeof status.key?.scope !== "string") {
    throw new Muse4aiApiError(502, "muse4ai_invalid_status");
  }
  return status as Muse4aiStatus;
}

export async function listMuse4aiAccounts(
  connection: Muse4aiConnection,
  status?: Muse4aiStatus,
): Promise<Muse4aiAccount[]> {
  status ??= await getMuse4aiStatus(connection);
  if (status.key.scope !== "staff") throw new Muse4aiApiError(403, "muse4ai_staff_scope_required");
  const response = await request("/v1/accounts", { signal: AbortSignal.timeout(8_000) }, connection);
  const data = await response.json() as { accounts?: Muse4aiAccountRecord[] };
  if (!Array.isArray(data?.accounts)) throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
  const statusByAlias = new Map(status.accounts.items.map((item) => [item.alias, item]));
  const capabilities = status.capabilities;
  const supportedModes = {
    chat: capabilities?.chat !== false,
    image: capabilities?.image_from_text === true || capabilities?.image_edit === true,
    video: capabilities?.video_from_text === true || capabilities?.video_from_image === true,
  };
  return data.accounts.map((record) => {
    if (typeof record?.id !== "string" || !record.id ||
        typeof record.alias !== "string" || !record.alias) {
      throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
    }
    const info = statusByAlias.get(record.alias);
    return {
      id: record.id,
      alias: record.alias,
      avatar: record.avatar,
      last_active_at: record.last_active_at,
      account: record.alias,
      group: record.group,
      state: record.state,
      proxy_id: record.proxy_id ?? null,
      proxy_label: record.proxy_label ?? null,
      is_direct: Boolean(record.is_direct),
      employee: record.employee,
      available: record.available,
      media_rotation: record.media_rotation,
      media_when_staffed: record.media_when_staffed,
      max_concurrent: record.max_concurrent,
      waiting_until: info?.waiting_until ?? null,
      quota: info?.quota ?? null,
      execution: info?.execution ?? null,
      supported_modes: supportedModes,
    };
  });
}

function supportedModesFromStatus(status?: Muse4aiStatus): Muse4aiModes {
  const capabilities = status?.capabilities;
  return {
    chat: capabilities?.chat !== false,
    image: capabilities?.image_from_text === true || capabilities?.image_edit === true,
    video: capabilities?.video_from_text === true || capabilities?.video_from_image === true,
  };
}

export function hydrateMuse4aiAccount(record: Muse4aiAccountRecord, status?: Muse4aiStatus): Muse4aiAccount {
  if (typeof record?.id !== "string" || !record.id || typeof record.alias !== "string" || !record.alias) {
    throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
  }
  const info = status?.accounts.items.find((item) => item.alias === record.alias);
  return {
    id: record.id,
    alias: record.alias,
    account: record.alias,
    group: record.group,
    state: record.state,
    proxy_id: record.proxy_id ?? null,
    proxy_label: record.proxy_label ?? null,
    is_direct: Boolean(record.is_direct),
    employee: record.employee ?? null,
    available: record.available,
    media_rotation: record.media_rotation,
    media_when_staffed: record.media_when_staffed,
    max_concurrent: record.max_concurrent,
    waiting_until: info?.waiting_until ?? null,
    quota: info?.quota ?? null,
    execution: info?.execution ?? null,
    supported_modes: supportedModesFromStatus(status),
  };
}

export async function createMuse4aiAccount(
  connection: Muse4aiConnection,
  input: CreateMuse4aiAccountInput,
): Promise<Muse4aiAccountRecord> {
  const response = await request("/v1/accounts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { account?: Muse4aiAccountRecord };
  if (!data?.account?.id) throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
  return data.account;
}

export async function updateMuse4aiAccount(
  connection: Muse4aiConnection,
  ref: string,
  input: UpdateMuse4aiAccountInput,
): Promise<Muse4aiAccountRecord> {
  const response = await request(`/v1/accounts/${encodeURIComponent(ref)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { account?: Muse4aiAccountRecord };
  if (!data?.account?.id) throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
  return data.account;
}

export async function deleteMuse4aiAccount(
  connection: Muse4aiConnection,
  ref: string,
  force = false,
): Promise<{ deleted: boolean; id: string }> {
  const query = force ? "?force=true" : "";
  const response = await request(`/v1/accounts/${encodeURIComponent(ref)}${query}`, {
    method: "DELETE",
  }, connection);
  const data = await response.json() as { deleted?: boolean; id?: string };
  if (typeof data?.deleted !== "boolean" || typeof data?.id !== "string") {
    throw new Muse4aiApiError(502, "muse4ai_invalid_accounts");
  }
  return { deleted: data.deleted, id: data.id };
}

function assertValidProxy(proxy: Muse4aiProxy | undefined): Muse4aiProxy {
  if (!proxy || typeof proxy.id !== "string" || !proxy.id) {
    throw new Muse4aiApiError(502, "muse4ai_invalid_proxies");
  }
  return {
    id: proxy.id,
    label: typeof proxy.label === "string" ? proxy.label : "",
    scheme: proxy.scheme,
    host: typeof proxy.host === "string" ? proxy.host : "",
    port: Number(proxy.port),
    has_auth: Boolean(proxy.has_auth),
    health: proxy.health,
    exit_ip_masked: typeof proxy.exit_ip_masked === "string" ? proxy.exit_ip_masked : null,
    country: typeof proxy.country === "string" ? proxy.country : null,
    latency_ms: typeof proxy.latency_ms === "number" ? proxy.latency_ms : null,
    last_tested_at: typeof proxy.last_tested_at === "string" ? proxy.last_tested_at : null,
    last_error: typeof proxy.last_error === "string" ? proxy.last_error : null,
    account_count: typeof proxy.account_count === "number" ? proxy.account_count : 0,
    is_direct: Boolean(proxy.is_direct),
    created_at: typeof proxy.created_at === "string" ? proxy.created_at : null,
  };
}

export async function listMuse4aiProxies(connection: Muse4aiConnection): Promise<Muse4aiProxy[]> {
  const response = await request("/v1/proxies", { signal: AbortSignal.timeout(8_000) }, connection);
  const data = await response.json() as { proxies?: Muse4aiProxy[] };
  if (!Array.isArray(data?.proxies)) throw new Muse4aiApiError(502, "muse4ai_invalid_proxies");
  return data.proxies.map((proxy) => assertValidProxy(proxy));
}

export async function createMuse4aiProxy(
  connection: Muse4aiConnection,
  input: CreateMuse4aiProxyInput,
): Promise<Muse4aiProxy> {
  const response = await request("/v1/proxies", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { proxy?: Muse4aiProxy };
  return assertValidProxy(data?.proxy);
}

export async function updateMuse4aiProxy(
  connection: Muse4aiConnection,
  id: string,
  input: UpdateMuse4aiProxyInput,
): Promise<Muse4aiProxy> {
  const response = await request(`/v1/proxies/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { proxy?: Muse4aiProxy };
  return assertValidProxy(data?.proxy);
}

export async function deleteMuse4aiProxy(
  connection: Muse4aiConnection,
  id: string,
): Promise<{ deleted: boolean; id: string }> {
  const response = await request(`/v1/proxies/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }, connection);
  const data = await response.json() as { deleted?: boolean; id?: string };
  if (typeof data?.deleted !== "boolean" || typeof data?.id !== "string") {
    throw new Muse4aiApiError(502, "muse4ai_invalid_proxies");
  }
  return { deleted: data.deleted, id: data.id };
}

export async function testMuse4aiProxy(
  connection: Muse4aiConnection,
  id: string,
): Promise<Muse4aiProxy> {
  const response = await request(`/v1/proxies/${encodeURIComponent(id)}/test`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  }, connection);
  const data = await response.json() as { proxy?: Muse4aiProxy };
  return assertValidProxy(data?.proxy);
}

export interface Muse4aiEmployee {
  id: string;
  handle: string;
  name: string;
  description: string;
  avatar: number;
  status: string;
  label: string;
  has_account: boolean;
  open_tasks: number;
  running_tasks: number;
  current_task: { id: string; title: string; status: string } | null;
  last_backup_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  version: number;
  account?: string | null;
  account_trouble?: string | null;
  suggested_account?: { alias: string; reason: string } | null;
  swap_mode?: "merge" | "clean";
  auto_swap?: boolean;
  files?: number;
  bytes?: number;
  backup_error?: { message: string; at: string | null } | null;
  progress?: { kind: string; step: number | null; done: number; total: number } | null;
}

export interface CreateMuse4aiEmployeeInput {
  name: string;
  handle?: string;
  description?: string;
  avatar?: number;
  swap_mode?: "merge" | "clean";
  auto_swap?: boolean;
  account?: string;
}

export interface UpdateMuse4aiEmployeeInput {
  name?: string;
  handle?: string;
  description?: string;
  avatar?: number;
  swap_mode?: "merge" | "clean";
  auto_swap?: boolean;
}

export interface SetMuse4aiEmployeeAccountInput {
  account: string;
  mode?: "merge" | "clean";
}

function assertValidEmployee(employee: Muse4aiEmployee | undefined): Muse4aiEmployee {
  if (!employee || typeof employee.id !== "string" || !employee.id || typeof employee.name !== "string") {
    throw new Muse4aiApiError(502, "muse4ai_invalid_employees");
  }
  return employee;
}

export async function listMuse4aiEmployees(connection: Muse4aiConnection): Promise<Muse4aiEmployee[]> {
  const response = await request("/v1/employees", { signal: AbortSignal.timeout(8_000) }, connection);
  const data = await response.json() as { employees?: Muse4aiEmployee[] };
  if (!Array.isArray(data?.employees)) throw new Muse4aiApiError(502, "muse4ai_invalid_employees");
  return data.employees.map((employee) => assertValidEmployee(employee));
}

export async function createMuse4aiEmployee(
  connection: Muse4aiConnection,
  input: CreateMuse4aiEmployeeInput,
): Promise<Muse4aiEmployee> {
  const response = await request("/v1/employees", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { employee?: Muse4aiEmployee };
  return assertValidEmployee(data?.employee);
}

export async function updateMuse4aiEmployee(
  connection: Muse4aiConnection,
  ref: string,
  input: UpdateMuse4aiEmployeeInput,
): Promise<Muse4aiEmployee> {
  const response = await request(`/v1/employees/${encodeURIComponent(ref)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  }, connection);
  const data = await response.json() as { employee?: Muse4aiEmployee };
  return assertValidEmployee(data?.employee);
}

export async function deleteMuse4aiEmployee(
  connection: Muse4aiConnection,
  ref: string,
): Promise<{ deleted: boolean; id: string }> {
  const response = await request(`/v1/employees/${encodeURIComponent(ref)}`, {
    method: "DELETE",
  }, connection);
  const data = await response.json() as { deleted?: boolean; id?: string };
  if (typeof data?.deleted !== "boolean" || typeof data?.id !== "string") {
    throw new Muse4aiApiError(502, "muse4ai_invalid_employees");
  }
  return { deleted: data.deleted, id: data.id };
}

export async function syncMuse4aiEmployee(
  connection: Muse4aiConnection,
  ref: string,
): Promise<{
  changed: boolean;
  changed_files: number;
  files: number;
  files_read: number;
  snapshot_id: string | null;
  employee: Muse4aiEmployee;
}> {
  const response = await request(`/v1/employees/${encodeURIComponent(ref)}/sync`, {
    method: "POST",
    signal: AbortSignal.timeout(60_000),
  }, connection);
  const data = await response.json() as {
    changed?: boolean;
    changed_files?: number;
    files?: number;
    files_read?: number;
    snapshot_id?: string | null;
    employee?: Muse4aiEmployee;
  };
  return {
    changed: Boolean(data?.changed),
    changed_files: Number(data?.changed_files ?? 0),
    files: Number(data?.files ?? 0),
    files_read: Number(data?.files_read ?? 0),
    snapshot_id: typeof data?.snapshot_id === "string" ? data.snapshot_id : null,
    employee: assertValidEmployee(data?.employee),
  };
}

export async function setMuse4aiEmployeeAccount(
  connection: Muse4aiConnection,
  ref: string,
  input: SetMuse4aiEmployeeAccountInput,
): Promise<{ swap: Record<string, unknown> | null; employee: Muse4aiEmployee }> {
  const response = await request(`/v1/employees/${encodeURIComponent(ref)}/account`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(60_000),
  }, connection);
  const data = await response.json() as { swap?: Record<string, unknown> | null; employee?: Muse4aiEmployee };
  return {
    swap: data?.swap ?? null,
    employee: assertValidEmployee(data?.employee),
  };
}

export async function detachMuse4aiEmployeeAccount(
  connection: Muse4aiConnection,
  ref: string,
): Promise<Muse4aiEmployee> {
  const response = await request(`/v1/employees/${encodeURIComponent(ref)}/account`, {
    method: "DELETE",
  }, connection);
  const data = await response.json() as { employee?: Muse4aiEmployee };
  return assertValidEmployee(data?.employee);
}
