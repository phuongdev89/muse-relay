const HOUR_MS = 60 * 60_000;
// At most one quota read each minute, even when every account is overdue.
const POLL_MS = 60_000;

interface DesktopAccount {
  id: string;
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

export function startMuse4aiQuotaRefresh(): () => void {
  const endpoint = process.env.MUSE4AI_DESKTOP_URL?.trim();
  const key = process.env.MUSE4AI_DESKTOP_MIRROR_KEY?.trim();
  if (!endpoint && !key) return () => {};

  let url: URL;
  try {
    if (!endpoint || !key) throw new Error();
    url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error();
  } catch {
    console.warn("[muse4ai] quota refresh requires a Desktop HTTPS origin and mirror key");
    return () => {};
  }

  const stop = new AbortController();
  const attempts = new Map<string, number>();
  const commandUrl = new URL("/v1/desktop/command", url);

  async function command(name: "app.snapshot" | "account.readQuota", input: { id?: string }): Promise<unknown> {
    const response = await fetch(commandUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command: name, input }),
      redirect: "error",
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(90_000)]),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json() as { ok?: boolean; data?: unknown };
    if (result.ok !== true) throw new Error("command_failed");
    return result.data;
  }

  let timer: ReturnType<typeof setTimeout>;
  async function check(): Promise<void> {
    try {
      const snapshot = await command("app.snapshot", {}) as { accounts?: DesktopAccount[] } | undefined;
      if (!Array.isArray(snapshot?.accounts)) throw new Error("invalid_snapshot");
      const ids = new Set(snapshot.accounts.map((account) => account.id));
      for (const id of attempts.keys()) if (!ids.has(id)) attempts.delete(id);
      const now = Date.now();
      const account = selectAccountForQuotaRefresh(snapshot.accounts, now, attempts);
      if (account) {
        attempts.set(account.id, now);
        await command("account.readQuota", { id: account.id });
      }
    } catch {
      if (!stop.signal.aborted) console.warn("[muse4ai] scheduled quota check failed");
    } finally {
      if (!stop.signal.aborted) timer = setTimeout(() => void check(), POLL_MS).unref();
    }
  }
  timer = setTimeout(() => void check(), POLL_MS).unref();
  return () => {
    clearTimeout(timer);
    stop.abort();
  };
}
