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
  group: string;
  modes?: Muse4aiModes;
  configured_modes?: Muse4aiModes;
  supported_modes?: Muse4aiModes;
  state?: string;
  media_rotation?: boolean;
  waiting_until: string | null;
  available?: boolean;
  employee?: { id: string; handle: string; name: string } | null;
  quota?: {
    plan: string | null;
    weekly_used_percent: number | null;
    weekly_resets_at: string | null;
    additional_remaining_label: string | null;
    stale: boolean;
  } | null;
  execution?: {
    mode: string;
    active_path: string | null;
    http_state: string;
    running_http: number;
    running_ui: number;
    max_concurrent: number;
  } | null;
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

export async function configureMuse4ai(endpoint: string, apiKey: string, testOnly: boolean) {
  const { payload, error } = await gatewayRequest(
    testOnly ? "/api/muse4ai/settings/test" : "/api/muse4ai/settings",
    {
      method: testOnly ? "POST" : "PUT",
      body: JSON.stringify({ endpoint, ...(apiKey ? { apiKey } : {}) }),
    },
  );
  return { settings: error ? null : payload as unknown as Muse4aiSettings | null, error };
}

export async function listMuse4aiAccounts() {
  const { payload, error } = await gatewayRequest("/api/muse4ai/accounts");
  return {
    accounts: Array.isArray(payload?.accounts) ? payload.accounts as Muse4aiAccount[] : [],
    error,
  };
}

export async function saveMuse4aiAccountModes(accountId: string, modes: Muse4aiModes) {
  const { payload, error } = await gatewayRequest(
    `/api/muse4ai/accounts/${encodeURIComponent(accountId)}/modes`,
    { method: "PUT", body: JSON.stringify(modes) },
  );
  return { account: (payload?.account as Muse4aiAccount | undefined) ?? null, error };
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
