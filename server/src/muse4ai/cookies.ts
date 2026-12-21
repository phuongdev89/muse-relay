import { Muse4aiApiError } from "./client.js";

const COOKIE_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const COOKIE_VALUE_RE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
const COOKIE_PATH_RE = /^\/[^\x00-\x20\x7f;]*$/;
const VALID_SAME_SITE = new Set(["unspecified", "no_restriction", "none", "lax", "strict"]);
const MUSE_HOST = "muse.ai";

interface NormalizedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  hostOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "none" | "lax" | "strict";
}

/**
 * Normalizes a user-provided Muse cookie string (JSON export or `name=value; ...`
 * header) before forwarding it to Muse4AI: strips unrelated domains, expired
 * entries, null/extra attributes, and whitespace so valid exports stay compact
 * and pass M4A's strict 250-cookie / 64 KB schema checks.
 */
export function normalizeMuseCookiesInput(rawInput: string, nowSeconds = Date.now() / 1000): string {
  const source = rawInput.trim();
  if (!source) throw new Muse4aiApiError(400, "muse4ai_cookies_required");

  if (source.startsWith("[") || source.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Muse4aiApiError(400, "invalid_cookie");
    }
    const rawList = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies))
        ? (parsed as { cookies: unknown[] }).cookies
        : null;
    if (!rawList || rawList.length === 0) {
      throw new Muse4aiApiError(400, "invalid_cookie");
    }

    const cleaned: NormalizedCookie[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Muse4aiApiError(400, "invalid_cookie");
      }
      const entry = item as Record<string, unknown>;
      if (typeof entry.domain === "string") {
        const cleanDomain = entry.domain.trim().toLowerCase().replace(/^\./, "");
        if (cleanDomain && cleanDomain !== MUSE_HOST) continue;
      }

      const rawExp = typeof entry.expirationDate === "number"
        ? entry.expirationDate
        : (typeof entry.expires === "number" ? entry.expires : undefined);
      if (rawExp !== undefined && Number.isFinite(rawExp) && rawExp <= nowSeconds) {
        continue;
      }

      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      const value = typeof entry.value === "string" ? entry.value.trim() : "";
      if (!name || !COOKIE_NAME_RE.test(name) || !COOKIE_VALUE_RE.test(value)) {
        throw new Muse4aiApiError(400, "invalid_cookie");
      }

      const normalized: NormalizedCookie = { name, value };
      if (typeof entry.domain === "string" && entry.domain.trim()) {
        normalized.domain = entry.domain.trim();
      }
      if (typeof entry.path === "string" && COOKIE_PATH_RE.test(entry.path)) {
        normalized.path = entry.path;
      }
      if (typeof entry.secure === "boolean") normalized.secure = entry.secure;
      if (typeof entry.httpOnly === "boolean") normalized.httpOnly = entry.httpOnly;
      if (typeof entry.hostOnly === "boolean") normalized.hostOnly = entry.hostOnly;
      if (rawExp !== undefined && Number.isFinite(rawExp)) {
        normalized.expirationDate = rawExp;
      }
      if (typeof entry.sameSite === "string") {
        const ss = entry.sameSite.trim().toLowerCase();
        if (VALID_SAME_SITE.has(ss)) {
          normalized.sameSite = ss as NormalizedCookie["sameSite"];
        }
      }
      cleaned.push(normalized);
    }

    if (cleaned.length === 0 || cleaned.length > 250) {
      throw new Muse4aiApiError(400, "invalid_cookie");
    }
    return JSON.stringify(cleaned);
  }

  const parts = source
    .replace(/^Cookie:\s*/i, "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 250) {
    throw new Muse4aiApiError(400, "invalid_cookie");
  }
  const normalizedParts: string[] = [];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 1) throw new Muse4aiApiError(400, "invalid_cookie");
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!COOKIE_NAME_RE.test(name) || !COOKIE_VALUE_RE.test(value)) {
      throw new Muse4aiApiError(400, "invalid_cookie");
    }
    normalizedParts.push(`${name}=${value}`);
  }
  return normalizedParts.join("; ");
}
