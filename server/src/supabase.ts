import { env } from "./env.js";

export interface SupabaseSingleResult<T> {
  data: T | null;
  status: number;
  error?: string;
}

/**
 * Queries a single row from Supabase PostgREST using the owner's JWT and
 * publishable key so Postgres RLS enforces row ownership directly.
 */
export async function supabaseRestSelectSingle<T>(
  pathWithQuery: string,
  jwt: string,
): Promise<SupabaseSingleResult<T>> {
  const url = `${env.supabaseUrl}/rest/v1/${pathWithQuery}`;
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        apikey: env.supabasePublishableKey,
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      return {
        data: null,
        status: res.status,
        error: `supabase_http_${res.status}`,
      };
    }

    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows) || rows.length === 0) {
      return { data: null, status: 404 };
    }
    return { data: rows[0] as T, status: 200 };
  } catch {
    return {
      data: null,
      status: 502,
      error: "supabase_upstream_error",
    };
  }
}

// ---- service-role PostgREST helpers -----------------------------------------
// The gateway and key management run outside a browser session, so they use
// SUPABASE_SECRET_KEY (service role, bypasses RLS) and scope every query by
// owner_id explicitly. No table names are interpolated from user input.

const PAGE_SIZE = 1000;
// Hard stop for pagination — 50k rows is far beyond owner-private volume.
const PAGE_LIMIT = 50;

export interface ServiceRestResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

export async function serviceRest<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  pathWithQuery: string,
  body?: unknown,
  prefer?: string,
): Promise<ServiceRestResult<T>> {
  if (!env.supabaseSecretKey) {
    return { ok: false, status: 503, data: null, error: "service_role_missing" };
  }
  const headers: Record<string, string> = {
    apikey: env.supabaseSecretKey,
    Authorization: `Bearer ${env.supabaseSecretKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (prefer) headers.Prefer = prefer;
  try {
    const res = await fetch(`${env.supabaseUrl}/rest/v1/${pathWithQuery}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: `supabase_http_${res.status}`,
      };
    }
    if (res.status === 204) return { ok: true, status: 204, data: null };
    const text = await res.text();
    if (!text) return { ok: true, status: res.status, data: null };
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) as T };
    } catch {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: "supabase_invalid_response",
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      data: null,
      error: err instanceof Error ? err.message : "supabase_upstream_error",
    };
  }
}

/**
 * GETs every row of a filtered query, following PostgREST offset pagination.
 * Returns null when any page fails so callers can distinguish a partial read.
 */
export async function serviceRestAllRows<T>(
  pathWithQuery: string,
): Promise<T[] | null> {
  const rows: T[] = [];
  for (let page = 0; page < PAGE_LIMIT; page++) {
    const sep = pathWithQuery.includes("?") ? "&" : "?";
    const result = await serviceRest<T[]>(
      "GET",
      `${pathWithQuery}${sep}limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
    );
    if (!result.ok || !Array.isArray(result.data)) return null;
    rows.push(...result.data);
    if (result.data.length < PAGE_SIZE) return rows;
  }
  return rows;
}
