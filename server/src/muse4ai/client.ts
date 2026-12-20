import "../env.js";
import { createHash } from "node:crypto";

export interface Muse4aiOutput {
  asset_id: string;
  filename: string | null;
  mime: string;
  bytes: number;
  sha256: string;
  available: boolean;
}

export interface Muse4aiJob {
  id: string;
  kind: "chat" | "image" | "video";
  status: "queued" | "running" | "needs_review" | "succeeded" | "failed" | "cancelled";
  account?: string | null;
  conversation_id: string | null;
  result: { text: string } | null;
  error: { code: string; message: string } | null;
  note: string | null;
  outputs: Muse4aiOutput[];
}

const base = process.env.MUSE4AI_BASE_URL?.trim();
const key = process.env.MUSE4AI_API_KEY?.trim();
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

if (base) {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("MUSE4AI_BASE_URL must be an HTTP(S) origin");
  }
}

export function muse4aiConfigured(): boolean {
  return Boolean(base && key);
}

/** Persisted alongside a job to prevent a retry using a different account server or credential. */
export const muse4aiConnectionId = base && key
  ? createHash("sha256").update(JSON.stringify([new URL(base).origin, key])).digest("hex")
  : null;

export function muse4aiAccountFor(recipient: string): string | undefined {
  return accountMap.get(recipient.trim().toLowerCase());
}

export function muse4aiJobMatchesAccount(job: Muse4aiJob, alias: string): boolean {
  return typeof job.account === "string"
    ? job.account.toLocaleLowerCase("vi") === alias.toLocaleLowerCase("vi")
    : job.status !== "succeeded";
}

export class Muse4aiApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  if (!base || !key) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${key}`);
  const response = await fetch(new URL(path, base), {
    ...init,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    const code = typeof detail?.code === "string" ? detail.code : "request_failed";
    throw new Muse4aiApiError(response.status, code);
  }
  return response;
}

export async function createMuse4aiChat(input: {
  prompt: string;
  conversationId?: string;
  account: string;
  attachments?: string[];
  idempotencyKey: string;
}): Promise<Muse4aiJob> {
  const response = await request("/v1/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
    body: JSON.stringify({
      kind: "chat",
      prompt: input.prompt,
      account: input.account,
      conversation_id: input.conversationId,
      attachments: input.attachments,
    }),
  });
  const result = await response.json() as { jobs: Muse4aiJob[] };
  const job = result.jobs?.[0];
  if (!job?.id || job.kind !== "chat") throw new Error("muse4ai_invalid_job");
  return job;
}

export async function getMuse4aiJob(id: string): Promise<Muse4aiJob> {
  const response = await request(`/v1/jobs/${encodeURIComponent(id)}`);
  const job = await response.json() as Muse4aiJob;
  if (job?.id !== id) throw new Error("muse4ai_invalid_job");
  return job;
}

export async function uploadMuse4aiReference(bytes: Buffer, filename: string): Promise<string> {
  const response = await request("/v1/references", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-File-Name": encodeURIComponent(filename),
    },
    body: new Uint8Array(bytes),
  });
  const result = await response.json() as { reference_id?: string };
  if (!result.reference_id) throw new Error("muse4ai_invalid_reference");
  return result.reference_id;
}

export function downloadMuse4aiAsset(id: string): Promise<Response> {
  return request(`/v1/assets/${encodeURIComponent(id)}/content`);
}
