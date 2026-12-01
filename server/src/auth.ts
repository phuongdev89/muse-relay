import {
  createHash,
  randomBytes,
  randomUUID,
  scrypt as scryptCb,
  timingSafeEqual,
} from "node:crypto";
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { db } from "./db.js";
import { env } from "./env.js";

export interface OwnerAuthContext {
  userId: string;
  email: string;
  displayName: string;
  /** Session token alias kept temporarily until Phase 3 removes legacy callers. */
  jwt: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: OwnerAuthContext;
    }
  }
}

const SESSION_COOKIE_NAME = "mr_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LAST_SEEN_THROTTLE_MS = 60_000;

const LOGIN_RATE_LIMIT_MAX_FAILURES = 5;
const LOGIN_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

interface LoginFailureRecord {
  failures: number;
  windowStartMs: number;
}

interface OwnerUserRow {
  id: string;
  email: string;
  password_hash: string;
  display_name: string;
}

interface SessionLookupRow {
  session_id: string;
  expires_at: string;
  user_id: string;
  email: string;
  display_name: string;
}

const loginFailuresByIp = new Map<string, LoginFailureRecord>();
const lastSeenWrites = new Map<string, number>();

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/** Hashes a password with a random 16-byte salt using scrypt (64-byte output). */
export async function hashPassword(password: string): Promise<string> {
  const saltHex = randomBytes(16).toString("hex");
  const derived = await scryptAsync(password, saltHex, 64);
  return `scrypt$${saltHex}$${derived.toString("hex")}`;
}

/** Verifies a plaintext password against a stored `scrypt$<salt>$<hash>` string. */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") {
    return false;
  }
  const saltHex = parts[1];
  const keyHex = parts[2];
  if (
    !saltHex ||
    !keyHex ||
    !/^[0-9a-f]{32}$/i.test(saltHex) ||
    !/^[0-9a-f]{128}$/i.test(keyHex)
  ) {
    return false;
  }
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scryptAsync(password, saltHex, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function extractRequestToken(
  req: Request,
): { token: string; source: "bearer" | "cookie" } | null {
  const bearer = extractBearerToken(req.headers.authorization);
  if (bearer) {
    return { token: bearer, source: "bearer" };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME]?.trim();
  if (cookieToken) {
    return { token: cookieToken, source: "cookie" };
  }
  return null;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const protoHeader = req.headers["x-forwarded-proto"];
  if (typeof protoHeader === "string") {
    const first = protoHeader.split(",")[0]?.trim().toLowerCase();
    if (first === "https") return true;
  }
  return false;
}

function setSessionCookie(res: Response, req: Request, rawToken: string): void {
  const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res: Response, req: Request): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function checkLoginRateLimit(ip: string): number | null {
  const entry = loginFailuresByIp.get(ip);
  if (!entry) return null;
  const elapsed = Date.now() - entry.windowStartMs;
  if (elapsed >= LOGIN_RATE_LIMIT_WINDOW_MS) {
    loginFailuresByIp.delete(ip);
    return null;
  }
  if (entry.failures >= LOGIN_RATE_LIMIT_MAX_FAILURES) {
    return Math.max(
      1,
      Math.ceil((LOGIN_RATE_LIMIT_WINDOW_MS - elapsed) / 1000),
    );
  }
  return null;
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const entry = loginFailuresByIp.get(ip);
  if (!entry || now - entry.windowStartMs >= LOGIN_RATE_LIMIT_WINDOW_MS) {
    loginFailuresByIp.set(ip, { failures: 1, windowStartMs: now });
  } else {
    entry.failures += 1;
  }
}

function clearLoginFailures(ip: string): void {
  loginFailuresByIp.delete(ip);
}

function isSafeMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD" || upper === "OPTIONS";
}

function isValidCsrfRequest(req: Request): boolean {
  if (isSafeMethod(req.method)) return true;

  const originHeader = req.headers.origin;
  if (typeof originHeader === "string" && originHeader.trim()) {
    let origin: string;
    try {
      origin = new URL(originHeader).origin;
    } catch {
      return false;
    }

    const allowedOrigins = new Set<string>();
    const host = req.get("host")?.trim();
    if (host) {
      allowedOrigins.add(`http://${host}`);
      allowedOrigins.add(`https://${host}`);
    }
    if (env.publicBaseUrl) {
      try {
        allowedOrigins.add(new URL(env.publicBaseUrl).origin);
      } catch {
        // Ignore malformed publicBaseUrl (already validated in env.ts).
      }
    }
    return allowedOrigins.has(origin);
  }

  const requestedWith = req.headers["x-requested-with"];
  if (typeof requestedWith === "string") {
    const normalized = requestedWith.trim().toLowerCase();
    return normalized === "fetch" || normalized === "xmlhttprequest";
  }

  return false;
}

function touchSessionLastSeen(sessionId: string): void {
  const nowMs = Date.now();
  if (nowMs - (lastSeenWrites.get(sessionId) ?? 0) < LAST_SEEN_THROTTLE_MS) {
    return;
  }
  lastSeenWrites.set(sessionId, nowMs);
  try {
    db.prepare("UPDATE owner_sessions SET last_seen_at = ? WHERE id = ?").run(
      new Date(nowMs).toISOString(),
      sessionId,
    );
  } catch (err) {
    console.warn("[auth] failed to update session last_seen_at:", err);
  }
}

/**
 * Seeds the initial `owner_users` row once when the table is empty and
 * `OWNER_EMAIL` + (`OWNER_PASSWORD` or `OWNER_PASSWORD_HASH`) are configured.
 */
export async function bootstrapOwnerUser(): Promise<void> {
  const existing = db.prepare("SELECT id FROM owner_users LIMIT 1").get() as
    | { id: string }
    | undefined;
  if (existing) {
    return;
  }

  if (!env.ownerEmail || (!env.ownerPassword && !env.ownerPasswordHash)) {
    console.warn(
      "[auth] owner_users is empty; set OWNER_EMAIL and OWNER_PASSWORD in .env to enable dashboard login",
    );
    return;
  }

  const userId = (env.relayOwnerId ?? randomUUID()).trim().toLowerCase();
  const email = env.ownerEmail.trim().toLowerCase();
  const passwordHash = env.ownerPasswordHash
    ? env.ownerPasswordHash.trim()
    : await hashPassword(env.ownerPassword!);
  const nowIso = new Date().toISOString();

  db.prepare(
    `INSERT INTO owner_users (id, email, password_hash, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(userId, email, passwordHash, env.ownerDisplayName, nowIso, nowIso);

  console.log(`[auth] bootstrapped owner user ${email} (${userId})`);
}

/** Returns true when at least one local owner account exists in `owner_users`. */
export function isAuthConfigured(): boolean {
  const row = db.prepare("SELECT 1 AS ok FROM owner_users LIMIT 1").get() as
    | { ok: number }
    | undefined;
  return Boolean(row);
}

/**
 * Verifies the local owner session (from `Authorization: Bearer` or `mr_session`
 * cookie), enforces CSRF protection on cookie-authenticated mutations and the
 * optional `RELAY_OWNER_ID` allowlist, and attaches `req.auth`.
 */
export function requireOwnerAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const extracted = extractRequestToken(req);
  if (!extracted) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  if (extracted.source === "cookie" && !isValidCsrfRequest(req)) {
    res.status(403).json({ error: "csrf_rejected" });
    return;
  }

  const tokenHash = sha256Hex(extracted.token);
  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.email, u.display_name
       FROM owner_sessions s
       JOIN owner_users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as SessionLookupRow | undefined;

  if (!row) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare("DELETE FROM owner_sessions WHERE id = ?").run(row.session_id);
    lastSeenWrites.delete(row.session_id);
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  if (
    env.relayOwnerId &&
    row.user_id.toLowerCase() !== env.relayOwnerId.toLowerCase()
  ) {
    res.status(403).json({ error: "forbidden" });
    return;
  }

  touchSessionLastSeen(row.session_id);
  req.auth = {
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    jwt: extracted.token,
  };
  next();
}

/** Returns the verified owner context attached by `requireOwnerAuth`. */
export function getOwnerAuth(req: Request): OwnerAuthContext {
  if (!req.auth) {
    throw new Error("Missing authenticated owner context on request");
  }
  return req.auth;
}

/** Mounts local owner auth endpoints (`/api/auth/*`). */
export function mountAuth(app: Express): void {
  const authJsonParser = express.json({ limit: "64kb" });

  app.post(
    "/api/auth/login",
    authJsonParser,
    async (req: Request, res: Response) => {
      const clientIp = getClientIp(req);
      const retryAfter = checkLoginRateLimit(clientIp);
      if (retryAfter !== null) {
        res.setHeader("Retry-After", String(retryAfter));
        res.status(429).json({
          error: "too_many_login_attempts",
          retry_after_seconds: retryAfter,
        });
        return;
      }

      const body = (req.body ?? {}) as {
        email?: unknown;
        password?: unknown;
      };
      const email =
        typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";

      if (!email || !password) {
        res.status(400).json({ error: "missing_credentials" });
        return;
      }

      const user = db
        .prepare(
          "SELECT id, email, password_hash, display_name FROM owner_users WHERE email = ?",
        )
        .get(email) as OwnerUserRow | undefined;

      const passwordOk = user
        ? await verifyPassword(password, user.password_hash)
        : false;

      if (!user || !passwordOk) {
        recordLoginFailure(clientIp);
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      if (
        env.relayOwnerId &&
        user.id.toLowerCase() !== env.relayOwnerId.toLowerCase()
      ) {
        res.status(403).json({ error: "forbidden" });
        return;
      }

      clearLoginFailures(clientIp);

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + SESSION_TTL_MS).toISOString();
      const rawToken = randomBytes(32).toString("base64url");
      const tokenHash = sha256Hex(rawToken);
      const sessionId = randomUUID();

      db.prepare("DELETE FROM owner_sessions WHERE expires_at <= ?").run(nowIso);
      db.prepare(
        `INSERT INTO owner_sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(sessionId, user.id, tokenHash, nowIso, expiresIso, nowIso);

      setSessionCookie(res, req, rawToken);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        token: rawToken,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.display_name,
        },
      });
    },
  );

  app.post("/api/auth/logout", (req: Request, res: Response) => {
    const extracted = extractRequestToken(req);
    if (extracted?.source === "cookie" && !isValidCsrfRequest(req)) {
      res.status(403).json({ error: "csrf_rejected" });
      return;
    }

    if (extracted) {
      const tokenHash = sha256Hex(extracted.token);
      db.prepare("DELETE FROM owner_sessions WHERE token_hash = ?").run(
        tokenHash,
      );
    }

    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.get("/api/auth/me", requireOwnerAuth, (req: Request, res: Response) => {
    const auth = getOwnerAuth(req);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      user: {
        id: auth.userId,
        email: auth.email,
        displayName: auth.displayName,
      },
    });
  });

  app.post(
    "/api/auth/password",
    requireOwnerAuth,
    authJsonParser,
    async (req: Request, res: Response) => {
      const auth = getOwnerAuth(req);
      const body = (req.body ?? {}) as {
        currentPassword?: unknown;
        newPassword?: unknown;
      };
      const currentPassword =
        typeof body.currentPassword === "string" ? body.currentPassword : "";
      const newPassword =
        typeof body.newPassword === "string" ? body.newPassword : "";

      if (!currentPassword || !newPassword) {
        res.status(400).json({ error: "missing_password_fields" });
        return;
      }
      if (newPassword.length < 8 || newPassword.length > 256) {
        res.status(400).json({ error: "invalid_new_password" });
        return;
      }

      const user = db
        .prepare("SELECT password_hash FROM owner_users WHERE id = ?")
        .get(auth.userId) as { password_hash: string } | undefined;

      if (!user || !(await verifyPassword(currentPassword, user.password_hash))) {
        res.status(401).json({ error: "invalid_current_password" });
        return;
      }

      const newHash = await hashPassword(newPassword);
      const nowIso = new Date().toISOString();
      const currentTokenHash = sha256Hex(auth.jwt);

      db.transaction(() => {
        db.prepare(
          "UPDATE owner_users SET password_hash = ?, updated_at = ? WHERE id = ?",
        ).run(newHash, nowIso, auth.userId);
        db.prepare(
          "DELETE FROM owner_sessions WHERE user_id = ? AND token_hash != ?",
        ).run(auth.userId, currentTokenHash);
      })();

      res.json({ ok: true });
    },
  );
}
