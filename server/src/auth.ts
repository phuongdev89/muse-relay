import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { env } from "./env.js";

export interface OwnerAuthContext {
  userId: string;
  jwt: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: OwnerAuthContext;
    }
  }
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

// ---- local JWT verification (lô 1 DB local) ----------------------------------
// Replaces the per-request GET /auth/v1/user round-trip. Tokens are verified
// locally against the project's signing keys: ES256 via the JWKS endpoint
// (Settings → API — the project's ES256 key is "in_use"; HS256 is legacy) and
// HS256 via SUPABASE_JWT_SECRET when set (fallback). Accepted tradeoff (29/11):
// no instant revocation — a token stays valid until exp (jwt_exp = 1h).

interface Jwk {
  kty?: string;
  alg?: string;
  kid?: string;
  crv?: string;
  x?: string;
  y?: string;
}

const JWKS_CACHE_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_LEEWAY_SEC = 30;
let jwksCache: { keys: Map<string, Jwk>; fetchedAtMs: number } | null = null;

async function fetchJwks(): Promise<Map<string, Jwk>> {
  const response = await fetch(
    `${env.supabaseUrl}/auth/v1/.well-known/jwks.json`,
    {
      headers: { apikey: env.supabasePublishableKey },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) {
    throw new Error(`jwks_http_${response.status}`);
  }
  const body = (await response.json()) as { keys?: Jwk[] };
  const keys = new Map<string, Jwk>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty === "EC" && jwk.alg === "ES256" && jwk.kid && jwk.x && jwk.y) {
      keys.set(jwk.kid, jwk);
    }
  }
  return keys;
}

async function getSigningJwk(kid: string | undefined): Promise<Jwk | undefined> {
  if (!jwksCache || Date.now() - jwksCache.fetchedAtMs > JWKS_CACHE_TTL_MS) {
    jwksCache = { keys: await fetchJwks(), fetchedAtMs: Date.now() };
  }
  if (kid && jwksCache.keys.has(kid)) {
    return jwksCache.keys.get(kid);
  }
  if (kid) {
    // Unknown kid — the project may have rotated keys mid-flight; refresh once.
    jwksCache = { keys: await fetchJwks(), fetchedAtMs: Date.now() };
    return jwksCache.keys.get(kid);
  }
  if (jwksCache.keys.size === 1) {
    return [...jwksCache.keys.values()][0];
  }
  return undefined;
}

function verifyHs256(signingInput: string, signature: Buffer): boolean {
  if (!env.supabaseJwtSecret) return false;
  const expected = createHmac("sha256", env.supabaseJwtSecret)
    .update(signingInput)
    .digest();
  return (
    expected.length === signature.length && timingSafeEqual(expected, signature)
  );
}

async function verifyEs256(
  signingInput: string,
  signature: Buffer,
  kid: string | undefined,
): Promise<boolean> {
  const jwk = await getSigningJwk(kid);
  if (!jwk) return false;
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      crv: "P-256",
      ext: true,
      key_ops: ["verify"],
      kty: "EC",
      x: jwk.x,
      y: jwk.y,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  // JWT ES256 signatures are the raw r||s concat — exactly WebCrypto's format.
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new Uint8Array(signature),
    new TextEncoder().encode(signingInput),
  );
}

function decodeJwtPart(part: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(part, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Verifies the caller's Supabase JWT locally (ES256 via JWKS / HS256 via
 * secret) and enforces the optional `RELAY_OWNER_ID` allowlist before
 * attaching `req.auth`.
 */
export async function requireOwnerAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const jwt = extractBearerToken(req.headers.authorization);
  if (!jwt) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const [headerPart, payloadPart, signaturePart] = parts;
    if (!headerPart || !payloadPart || !signaturePart) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    const header = decodeJwtPart(headerPart);
    const payload = decodeJwtPart(payloadPart);
    if (!header || !payload) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const alg = typeof header.alg === "string" ? header.alg : "";
    const kid = typeof header.kid === "string" ? header.kid : undefined;
    const signature = Buffer.from(signaturePart, "base64url");
    const signingInput = `${headerPart}.${payloadPart}`;
    const verified =
      alg === "ES256"
        ? await verifyEs256(signingInput, signature, kid)
        : alg === "HS256"
          ? verifyHs256(signingInput, signature)
          : false;
    if (!verified) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    if (
      typeof payload.exp !== "number" ||
      payload.exp + CLOCK_SKEW_LEEWAY_SEC < Date.now() / 1000
    ) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    const userId = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!userId) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }

    if (
      env.relayOwnerId &&
      userId.toLowerCase() !== env.relayOwnerId.toLowerCase()
    ) {
      res.status(403).json({ error: "forbidden" });
      return;
    }

    req.auth = { userId, jwt };
    next();
  } catch {
    // JWKS fetch failures land here — same contract as the old upstream path.
    res.status(502).json({ error: "auth_upstream_error" });
  }
}

/** Returns the verified owner context attached by `requireOwnerAuth`. */
export function getOwnerAuth(req: Request): OwnerAuthContext {
  if (!req.auth) {
    throw new Error("Missing authenticated owner context on request");
  }
  return req.auth;
}
