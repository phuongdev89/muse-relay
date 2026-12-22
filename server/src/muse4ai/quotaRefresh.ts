export class Muse4aiQuotaError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) {
    super(message);
  }
}

const HOUR_MS = 60 * 60_000;
// At most one quota read each minute, even when every account is overdue.
const POLL_MS = 60_000;

interface DesktopAccount {
  id: string;
  alias?: string;
  avatar?: number;
  state: string;
  lastActiveAt?: number | null;
  currentJobId?: string | null;
  quotaReading?: boolean;
  profileLoading?: boolean;
  quota?: { readAt?: number; checkedAt?: number } | null;
}

export function selectAccountForQuotaRefresh(
  accounts: DesktopAccount[],
  now: number,
  lastAttempts: ReadonlyMap<string, number>,
): DesktopAccount | undefined {
  let next: DesktopAccount | undefined;
  let oldest = Infinity;
  for (const account of accounts) {
    if (account.state !== "ready" || !account.id || account.currentJobId || account.quotaReading || account.profileLoading) continue;
    const anchor = Math.max(
      account.lastActiveAt ?? 0,
      account.quota?.readAt ?? 0,
      account.quota?.checkedAt ?? 0,
      lastAttempts.get(account.id) ?? 0,
    );
    if (now - anchor >= HOUR_MS && anchor < oldest) {
      next = account;
      oldest = anchor;
    }
  }
  return next;
}

export type DesktopQuotaConfigResult =
  | { ok: true; origin: URL; key: string }
  | { ok: false; code: "muse4ai_quota_desktop_unconfigured" | "muse4ai_quota_desktop_invalid_url"; reason: string };

export function resolveDesktopQuotaConfig(): DesktopQuotaConfigResult {
  const endpoint = process.env.MUSE4AI_DESKTOP_URL?.trim();
  const key = process.env.MUSE4AI_DESKTOP_MIRROR_KEY?.trim();
  if (!endpoint && !key) {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_unconfigured",
      reason: "MUSE4AI_DESKTOP_URL and MUSE4AI_DESKTOP_MIRROR_KEY are not configured",
    };
  }
  if (!endpoint) {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_unconfigured",
      reason: "MUSE4AI_DESKTOP_URL is not configured",
    };
  }
  if (!key) {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_unconfigured",
      reason: "MUSE4AI_DESKTOP_MIRROR_KEY is not configured",
    };
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_invalid_url",
      reason: "MUSE4AI_DESKTOP_URL is not a valid URL; expected an http:// or https:// origin",
    };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_invalid_url",
      reason: `MUSE4AI_DESKTOP_URL must use http:// or https:// (got ${url.protocol}//)`,
    };
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return {
      ok: false,
      code: "muse4ai_quota_desktop_invalid_url",
      reason: "MUSE4AI_DESKTOP_URL must be an http:// or https:// origin without path, query, hash, or credentials",
    };
  }
  return { ok: true, origin: url, key };
}

function desktopQuotaClient() {
  const config = resolveDesktopQuotaConfig();
  if (!config.ok) return null;

  const commandUrl = new URL("/v1/desktop/command", config.origin);
  return async function command(name: "app.snapshot" | "account.readQuota", input: { id?: string }, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(90_000);
    try {
      const response = await fetch(commandUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ command: name, input }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) throw new Muse4aiQuotaError(502, "muse4ai_quota_desktop_unavailable");
      const result = await response.json() as { ok?: boolean; code?: string; data?: unknown };
      if (result.ok !== true) {
        if (result.code === "busy") throw new Muse4aiQuotaError(409, "muse4ai_quota_account_busy");
        throw new Muse4aiQuotaError(409, "muse4ai_quota_read_failed");
      }
      return result.data;
    } catch (error) {
      if (error instanceof Muse4aiQuotaError) throw error;
      throw new Muse4aiQuotaError(502, "muse4ai_quota_desktop_unavailable");
    }
  };
}

export async function getDesktopAccountDetails() {
  const command = desktopQuotaClient();
  const details = new Map<string, { alias: string; avatar?: number; last_active_at?: number }>();
  if (!command) return details;

  const snapshot = await command("app.snapshot", {}, AbortSignal.timeout(3_000))
    .catch(() => null) as { accounts?: DesktopAccount[] } | null;
  if (!Array.isArray(snapshot?.accounts)) return details;
  for (const account of snapshot.accounts) {
    if (typeof account.id !== "string" || typeof account.alias !== "string") continue;
    details.set(account.id, {
      alias: account.alias,
      ...(typeof account.avatar === "number" && Number.isSafeInteger(account.avatar) && account.avatar >= 0 ? { avatar: account.avatar } : {}),
      ...(typeof account.lastActiveAt === "number" && Number.isFinite(account.lastActiveAt) &&
        account.lastActiveAt > 0 ? { last_active_at: account.lastActiveAt } : {}),
    });
  }
  return details;
}

export async function refreshMuse4aiQuota(accountId: string): Promise<void> {
  const config = resolveDesktopQuotaConfig();
  if (!config.ok) throw new Muse4aiQuotaError(503, config.code, config.reason);
  const command = desktopQuotaClient();
  if (!command) throw new Muse4aiQuotaError(503, "muse4ai_quota_desktop_unconfigured");
  await command("account.readQuota", { id: accountId });
}

export function startMuse4aiQuotaRefresh(): () => void {
  const config = resolveDesktopQuotaConfig();
  if (!config.ok) {
    if (process.env.MUSE4AI_DESKTOP_URL || process.env.MUSE4AI_DESKTOP_MIRROR_KEY) {
      console.warn(`[muse4ai] quota refresh disabled (${config.code}): ${config.reason}`);
    }
    return () => {};
  }
  const command = desktopQuotaClient();
  if (!command) return () => {};
  const stop = new AbortController();
  const attempts = new Map<string, number>();

  let timer: ReturnType<typeof setTimeout>;
  const check = async (): Promise<void> => {
    try {
      const snapshot = await command("app.snapshot", {}, stop.signal) as { accounts?: DesktopAccount[] } | undefined;
      if (!Array.isArray(snapshot?.accounts)) throw new Error("invalid_snapshot");
      const ids = new Set(snapshot.accounts.map((account) => account.id));
      for (const id of attempts.keys()) if (!ids.has(id)) attempts.delete(id);
      const now = Date.now();
      const account = selectAccountForQuotaRefresh(snapshot.accounts, now, attempts);
      if (account) {
        attempts.set(account.id, now);
        await command("account.readQuota", { id: account.id }, stop.signal);
      }
    } catch {
      if (!stop.signal.aborted) console.warn("[muse4ai] scheduled quota check failed");
    } finally {
      if (!stop.signal.aborted) timer = setTimeout(() => void check(), POLL_MS).unref();
    }
  };
  timer = setTimeout(() => void check(), POLL_MS).unref();
  return () => {
    clearTimeout(timer);
    stop.abort();
  };
}
