import { gatewayRequest, getAuthToken } from "./api";
import type { ActionMode } from "../types";

export type Muse4aiModes = Record<ActionMode, boolean>;

export interface Muse4aiSettings {
  configured: boolean;
  endpoint: string | null;
  source: "settings" | "environment" | null;
  studio_provider?: "muse4ai" | "relay_helper";
}

export interface Muse4aiAccount {
  id: string;
  alias: string;
  avatar?: number;
  last_active_at?: number;
  group: string;
  modes?: Muse4aiModes;
  configured_modes?: Muse4aiModes;
  supported_modes?: Muse4aiModes;
  state?: string;
  proxy_id?: string | null;
  proxy_label?: string | null;
  is_direct?: boolean;
  media_rotation?: boolean;
  media_when_staffed?: boolean;
  max_concurrent?: number;
  waiting_until: string | null;
  available?: boolean;
  employee?: { id: string; handle: string; name: string } | null;
  quota?: {
    plan: string | null;
    weekly_used_percent: number | null;
    weekly_resets_at: string | null;
    additional_remaining_label: string | null;
    additional_used_percent?: number | null;
    stale: boolean;
  } | null;
  execution?: {
    mode: "auto" | "http" | "ui" | string;
    active_path: "http" | "ui" | "none" | string | null;
    http_state: "unknown" | "healthy" | "degraded" | "down" | "off" | string;
    reason?: string | null;
    since?: string | null;
    next_probe_at?: string | null;
    running_http: number;
    running_ui: number;
    max_concurrent: number;
    ui_max_concurrent?: number;
  } | null;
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
  region?: string | null;
  latency_ms: number | null;
  last_tested_at: string | null;
  last_error: string | null;
  account_count: number;
  is_direct: boolean;
  created_at: string | null;
}

export interface CreateMuse4aiAccountInput {
  alias: string;
  mode: "browser" | "cookie";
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

export interface Muse4aiFile {
  id: string;
  name: string;
  mime?: string;
}

export interface Muse4aiTurn {
  id: string;
  kind?: ActionMode;
  prompt: string;
  status: string;
  text: string | null;
  error: string | null;
  created_at: string;
  files: Muse4aiFile[];
}

export async function loadMuse4aiSettings() {
  const { payload, error } = await gatewayRequest("/api/muse4ai/settings");
  return { settings: error ? null : payload as unknown as Muse4aiSettings | null, error };
}

export async function listMuse4aiAccounts() {
  const { payload, error } = await gatewayRequest("/api/muse4ai/accounts");
  return {
    accounts: Array.isArray(payload?.accounts) ? payload.accounts as Muse4aiAccount[] : [],
    error,
  };
}

export async function refreshMuse4aiAccountQuota(accountId: string) {
  const { payload, error } = await gatewayRequest(
    `/api/muse4ai/accounts/${encodeURIComponent(accountId)}/quota/refresh`,
    { method: "POST" },
  );
  return { account: (payload?.account as Muse4aiAccount | undefined) ?? null, error };
}

export async function saveMuse4aiAccountModes(accountId: string, modes: Muse4aiModes) {
  const { payload, error } = await gatewayRequest(
    `/api/muse4ai/accounts/${encodeURIComponent(accountId)}/modes`,
    { method: "PUT", body: JSON.stringify(modes) },
  );
  return { account: (payload?.account as Muse4aiAccount | undefined) ?? null, error };
}

export async function createMuse4aiAccount(input: CreateMuse4aiAccountInput) {
  const { payload, error } = await gatewayRequest("/api/muse4ai/accounts", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return { account: (payload?.account as Muse4aiAccount | undefined) ?? null, error };
}

export async function updateMuse4aiAccount(accountId: string, input: UpdateMuse4aiAccountInput) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/accounts/${encodeURIComponent(accountId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return { account: (payload?.account as Muse4aiAccount | undefined) ?? null, error };
}

export async function deleteMuse4aiAccount(accountId: string, force = false) {
  const query = force ? "?force=true" : "";
  const { payload, error } = await gatewayRequest(`/api/muse4ai/accounts/${encodeURIComponent(accountId)}${query}`, {
    method: "DELETE",
  });
  return { deleted: Boolean(payload?.deleted), id: String(payload?.id ?? accountId), error };
}

export async function listMuse4aiProxies() {
  const { payload, error } = await gatewayRequest("/api/muse4ai/proxies");
  return {
    proxies: Array.isArray(payload?.proxies) ? payload.proxies as Muse4aiProxy[] : [],
    error,
  };
}

export async function createMuse4aiProxy(input: CreateMuse4aiProxyInput) {
  const { payload, error } = await gatewayRequest("/api/muse4ai/proxies", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return { proxy: (payload?.proxy as Muse4aiProxy | undefined) ?? null, error };
}

export async function updateMuse4aiProxy(proxyId: string, input: UpdateMuse4aiProxyInput) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/proxies/${encodeURIComponent(proxyId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return { proxy: (payload?.proxy as Muse4aiProxy | undefined) ?? null, error };
}

export async function deleteMuse4aiProxy(proxyId: string) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/proxies/${encodeURIComponent(proxyId)}`, {
    method: "DELETE",
  });
  return { deleted: Boolean(payload?.deleted), id: String(payload?.id ?? proxyId), error };
}

export async function testMuse4aiProxy(proxyId: string) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/proxies/${encodeURIComponent(proxyId)}/test`, {
    method: "POST",
  });
  return { proxy: (payload?.proxy as Muse4aiProxy | undefined) ?? null, error };
}

export async function listMuse4aiEmployees() {
  const { payload, error } = await gatewayRequest("/api/muse4ai/employees");
  return {
    employees: Array.isArray(payload?.employees) ? payload.employees as Muse4aiEmployee[] : [],
    error,
  };
}

export async function createMuse4aiEmployee(input: CreateMuse4aiEmployeeInput) {
  const { payload, error } = await gatewayRequest("/api/muse4ai/employees", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return { employee: (payload?.employee as Muse4aiEmployee | undefined) ?? null, error };
}

export async function updateMuse4aiEmployee(ref: string, input: UpdateMuse4aiEmployeeInput) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/employees/${encodeURIComponent(ref)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  return { employee: (payload?.employee as Muse4aiEmployee | undefined) ?? null, error };
}

export async function deleteMuse4aiEmployee(ref: string) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/employees/${encodeURIComponent(ref)}`, {
    method: "DELETE",
  });
  return { deleted: Boolean(payload?.deleted), id: String(payload?.id ?? ref), error };
}

export async function syncMuse4aiEmployee(ref: string) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/employees/${encodeURIComponent(ref)}/sync`, {
    method: "POST",
  });
  return {
    changed: Boolean(payload?.changed),
    changed_files: Number(payload?.changed_files ?? 0),
    files: Number(payload?.files ?? 0),
    employee: (payload?.employee as Muse4aiEmployee | undefined) ?? null,
    error,
  };
}

export async function setMuse4aiEmployeeAccount(ref: string, input: SetMuse4aiEmployeeAccountInput) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/employees/${encodeURIComponent(ref)}/account`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  return {
    swap: (payload?.swap as Record<string, unknown> | undefined) ?? null,
    employee: (payload?.employee as Muse4aiEmployee | undefined) ?? null,
    error,
  };
}

export async function detachMuse4aiEmployeeAccount(ref: string) {
  const { payload, error } = await gatewayRequest(`/api/muse4ai/employees/${encodeURIComponent(ref)}/account`, {
    method: "DELETE",
  });
  return { employee: (payload?.employee as Muse4aiEmployee | undefined) ?? null, error };
}

function directUrl(accountId: string) {
  return `/api/m4a/direct/${encodeURIComponent(accountId)}`;
}

export async function readDirectTurns(accountId: string) {
  const { payload, error } = await gatewayRequest(directUrl(accountId));
  return { turns: Array.isArray(payload?.items) ? payload.items as Muse4aiTurn[] : [], error };
}

export async function sendDirectTurn(
  accountId: string, prompt: string, requestId: string, files: Muse4aiFile[], kind: ActionMode = "chat",
) {
  return gatewayRequest(directUrl(accountId), {
    method: "POST",
    body: JSON.stringify({ kind, prompt, request_id: requestId, attachments: files.map((file) => file.id) }),
  });
}

export function directAssetUrl(accountId: string, assetId: string) {
  return `${directUrl(accountId)}/assets/${encodeURIComponent(assetId)}`;
}

export async function uploadDirectFile(accountId: string, file: File) {
  const body = new FormData();
  body.append("file", file);
  try {
    const token = getAuthToken();
    const response = await fetch(`${directUrl(accountId)}/references`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Requested-With": "fetch", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body,
    });
    const payload = await response.json();
    if (!response.ok) return { file: null, error: String(payload?.error ?? response.status) };
    if (typeof payload?.id !== "string") return { file: null, error: "invalid_reference" };
    return { file: { id: payload.id, name: payload.name ?? file.name } as Muse4aiFile, error: null };
  } catch (err) {
    return { file: null, error: err instanceof Error ? err.message : String(err) };
  }
}
