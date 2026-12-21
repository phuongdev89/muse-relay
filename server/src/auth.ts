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
  type RequestHandler,
  type Response,
} from "express";
import { db } from "./db.js";
import { env } from "./env.js";
import { muse2apiConfig } from "./muse2apiConfig.js";

export type MuseApiMode = "muse4ai" | "muse2api";
const MUSE2API_SESSION_PREFIX = "m2a.";

export interface OwnerAuthContext {
  /** Workspace owner used by existing dashboard data handlers. */
  userId: string;
  /** The account that authenticated; used for credentials and authorization. */
  actorId: string;
  role: DashboardRole;
  email: string;
  displayName: string;
  /** Session token alias kept temporarily until Phase 3 removes legacy callers. */
  jwt: string;
  apiMode: MuseApiMode;
  sessionId: string;
}

export type DashboardRole = "admin" | "user";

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
  role: DashboardRole;
  disabled: number;
  workspace_owner_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionLookupRow {
  session_id: string;
  expires_at: string;
  user_id: string;
  email: string;
  display_name: string;
  role: DashboardRole;
  disabled: number;
  workspace_owner_id: string | null;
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

/** Environment credentials belong to the configured workspace or the sole root workspace. */
export function isMuseApiWorkspace(ownerId: string): boolean {
  if (env.relayOwnerId) return env.relayOwnerId.toLowerCase() === ownerId.toLowerCase();
  const roots = db.prepare(`
    SELECT id FROM owner_users
    WHERE role = 'admin' AND (workspace_owner_id IS NULL OR workspace_owner_id = id)
    LIMIT 2
  `).all() as { id: string }[];
  return roots.length === 1 && roots[0]?.id === ownerId;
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
 * optional `RELAY_OWNER_ID` workspace allowlist, and attaches `req.auth`.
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
      `SELECT s.id AS session_id, s.expires_at, u.id AS user_id, u.email, u.display_name,
              u.role, u.disabled, u.workspace_owner_id
       FROM owner_sessions s
       JOIN owner_users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as SessionLookupRow | undefined;

  if (!row || row.disabled || (row.role !== "admin" && row.role !== "user")) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare("DELETE FROM owner_sessions WHERE id = ?").run(row.session_id);
    lastSeenWrites.delete(row.session_id);
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  const workspaceOwnerId = row.workspace_owner_id ?? row.user_id;
  if (
    env.relayOwnerId &&
    workspaceOwnerId.toLowerCase() !== env.relayOwnerId.toLowerCase()
  ) {
    res.status(403).json({ error: "forbidden" });
    return;
  }

  touchSessionLastSeen(row.session_id);
  req.auth = {
    userId: workspaceOwnerId,
    actorId: row.user_id,
    role: row.role,
    email: row.email,
    displayName: row.display_name,
    jwt: extracted.token,
    apiMode: extracted.token.startsWith(MUSE2API_SESSION_PREFIX) ? "muse2api" : "muse4ai",
    sessionId: row.session_id,
  };
  next();
}

/** Authorizes Mission Control and account administration on the server. */
export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  requireOwnerAuth(req, res, () => {
    if (req.auth?.role !== "admin") {
      res.status(403).json({ error: "admin_required" });
      return;
    }
    next();
  });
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
        apiMode?: unknown;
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
          "SELECT * FROM owner_users WHERE email = ?",
        )
        .get(email) as OwnerUserRow | undefined;

      const passwordOk = user
        ? await verifyPassword(password, user.password_hash)
        : false;

      // Re-read after password hashing: account access may have been revoked
      // while scrypt yielded to another request.
      const currentUser = user ? db.prepare("SELECT * FROM owner_users WHERE id = ?")
        .get(user.id) as OwnerUserRow | undefined : undefined;
      if (!user || !passwordOk || !currentUser || currentUser.disabled ||
          currentUser.password_hash !== user.password_hash ||
          (currentUser.role !== "admin" && currentUser.role !== "user")) {
        recordLoginFailure(clientIp);
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }

      if (
        env.relayOwnerId &&
        (currentUser.workspace_owner_id ?? currentUser.id).toLowerCase() !== env.relayOwnerId.toLowerCase()
      ) {
        res.status(403).json({ error: "forbidden" });
        return;
      }

      clearLoginFailures(clientIp);

      const apiMode = body.apiMode ?? "muse4ai";
      if (apiMode !== "muse4ai" && apiMode !== "muse2api") {
        res.status(400).json({ error: "invalid_muse_api_mode" });
        return;
      }
      if (apiMode === "muse2api") {
        if (currentUser.role !== "admin" || (currentUser.workspace_owner_id ?? currentUser.id) !== currentUser.id ||
            !isMuseApiWorkspace(currentUser.id)) {
          res.status(403).json({ error: "muse2api_owner_required" });
          return;
        }
        if (!muse2apiConfig) {
          res.status(503).json({ error: "muse2api_unconfigured" });
          return;
        }
      }


      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + SESSION_TTL_MS).toISOString();
      const rawToken = (apiMode === "muse2api" ? MUSE2API_SESSION_PREFIX : "") + randomBytes(32).toString("base64url");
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
          email: currentUser.email,
          displayName: currentUser.display_name,
          role: currentUser.role,
          workspaceOwnerId: currentUser.workspace_owner_id ?? currentUser.id,
          apiMode,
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
        id: auth.actorId,
        email: auth.email,
        displayName: auth.displayName,
        role: auth.role,
        workspaceOwnerId: auth.userId,
        apiMode: auth.apiMode,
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
        .get(auth.actorId) as { password_hash: string } | undefined;

      if (!user || !(await verifyPassword(currentPassword, user.password_hash))) {
        res.status(401).json({ error: "invalid_current_password" });
        return;
      }

      const newHash = await hashPassword(newPassword);
      const nowIso = new Date().toISOString();
      const currentTokenHash = sha256Hex(auth.jwt);

      const changed = db.transaction(() => {
        // A concurrent administrator reset, logout, or account revocation must
        // win over a password change that was already hashing in the background.
        const current = db.prepare(
          `SELECT u.password_hash FROM owner_users u
           JOIN owner_sessions s ON s.user_id = u.id
           WHERE u.id = ? AND u.disabled = 0 AND s.token_hash = ? AND s.expires_at > ?`,
        ).get(auth.actorId, currentTokenHash, new Date().toISOString()) as
          { password_hash: string } | undefined;
        if (!current || current.password_hash !== user.password_hash) return false;
        db.prepare(
          "UPDATE owner_users SET password_hash = ?, updated_at = ? WHERE id = ?",
        ).run(newHash, nowIso, auth.actorId);
        db.prepare(
          "DELETE FROM owner_sessions WHERE user_id = ? AND token_hash != ?",
        ).run(auth.actorId, currentTokenHash);
        return true;
      })();

      if (!changed) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      res.json({ ok: true });
    },
  );

  mountUserAdministration(app, authJsonParser);
}

function dashboardUser(user: OwnerUserRow): Record<string, unknown> {
  return {
    id: user.id,
    email: user.email,
    displayName: user.display_name,
    role: user.role,
    disabled: Boolean(user.disabled),
    createdAt: user.created_at,
    updatedAt: user.updated_at,
  };
}

class UserAdministrationError extends Error {
  constructor(readonly status: number, code: string) {
    super(code);
  }
}

function rejectUserAdministration(status: number, code: string): never {
  throw new UserAdministrationError(status, code);
}

function userAdministrationHandler(
  handler: (req: Request, res: Response) => void | Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve().then(() => handler(req, res)).catch((err: unknown) => {
      if (err instanceof UserAdministrationError) {
        res.status(err.status).json({ error: err.message });
      } else {
        next(err);
      }
    });
  };
}

function userBody(req: Request): Record<string, unknown> {
  if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
    rejectUserAdministration(400, "invalid_body");
  }
  return req.body as Record<string, unknown>;
}

function validateUserPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < 8 || value.length > 256) {
    rejectUserAdministration(400, "invalid_password");
  }
  return value;
}

function validateDisplayName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100) {
    rejectUserAdministration(400, "invalid_display_name");
  }
  return value.trim();
}

function validateRole(value: unknown): DashboardRole {
  if (value !== "admin" && value !== "user") {
    rejectUserAdministration(400, "invalid_role");
  }
  return value;
}

/** Revalidate access after asynchronous password hashing and before writing. */
function assertCurrentAdmin(auth: OwnerAuthContext): void {
  const row = db.prepare(
    `SELECT u.id FROM owner_users u JOIN owner_sessions s ON s.user_id = u.id
     WHERE u.id = ? AND u.role = 'admin' AND u.disabled = 0
       AND COALESCE(u.workspace_owner_id, u.id) = ?
       AND s.token_hash = ? AND s.expires_at > ?`,
  ).get(auth.actorId, auth.userId, sha256Hex(auth.jwt), new Date().toISOString());
  if (!row) rejectUserAdministration(403, "admin_required");
}

function findWorkspaceUser(auth: OwnerAuthContext, id: string): OwnerUserRow {
  const user = db.prepare(
    "SELECT * FROM owner_users WHERE id = ? AND COALESCE(workspace_owner_id, id) = ?",
  ).get(id, auth.userId) as OwnerUserRow | undefined;
  if (!user) rejectUserAdministration(404, "user_not_found");
  return user;
}

function guardAccessRemoval(auth: OwnerAuthContext, user: OwnerUserRow): void {
  if (user.id === auth.actorId) {
    rejectUserAdministration(409, "cannot_modify_self_access");
  }
  // The original owner is the stable workspace identity used by relay data.
  if (user.id === auth.userId) {
    rejectUserAdministration(409, "workspace_owner_protected");
  }
  if (user.role === "admin" && !user.disabled) {
    const { count } = db.prepare(
      `SELECT COUNT(*) AS count FROM owner_users
       WHERE COALESCE(workspace_owner_id, id) = ? AND role = 'admin' AND disabled = 0`,
    ).get(auth.userId) as { count: number };
    if (count <= 1) rejectUserAdministration(409, "last_admin_required");
  }
}

/** Dashboard accounts are explicitly provisioned by an administrator. */
function mountUserAdministration(app: Express, jsonParser: RequestHandler): void {
  app.get("/api/admin/users", requireAdminAuth, (req, res) => {
    const auth = getOwnerAuth(req);
    const users = db.prepare(
      `SELECT id, email, display_name, role, disabled, created_at, updated_at
       FROM owner_users WHERE COALESCE(workspace_owner_id, id) = ?
       ORDER BY created_at, id`,
    ).all(auth.userId) as OwnerUserRow[];
    res.setHeader("Cache-Control", "no-store");
    res.json({ users: users.map(dashboardUser) });
  });

  app.post("/api/admin/users", requireAdminAuth, jsonParser, userAdministrationHandler(async (req, res) => {
    const auth = getOwnerAuth(req);
    const body = userBody(req);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      rejectUserAdministration(400, "invalid_email");
    }
    const password = validateUserPassword(body.password);
    const displayName = validateDisplayName(body.displayName);
    const role = body.role === undefined ? "user" : validateRole(body.role);
    const passwordHash = await hashPassword(password);
    const id = randomUUID();
    const now = new Date().toISOString();
    db.transaction(() => {
      assertCurrentAdmin(auth);
      if (db.prepare("SELECT id FROM owner_users WHERE LOWER(email) = ?").get(email)) {
        rejectUserAdministration(409, "email_exists");
      }
      db.prepare(
        `INSERT INTO owner_users
         (id, email, password_hash, display_name, role, disabled, workspace_owner_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).run(id, email, passwordHash, displayName, role, auth.userId, now, now);
    })();
    res.status(201).json({ user: dashboardUser(findWorkspaceUser(auth, id)) });
  }));

  app.patch("/api/admin/users/:id", requireAdminAuth, jsonParser, userAdministrationHandler(async (req, res) => {
    const auth = getOwnerAuth(req);
    const id = String(req.params.id);
    const body = userBody(req);
    const allowedFields = new Set(["displayName", "role", "disabled", "password"]);
    if (!Object.keys(body).length || Object.keys(body).some((key) => !allowedFields.has(key))) {
      rejectUserAdministration(400, "invalid_body");
    }
    findWorkspaceUser(auth, id);
    const displayName = body.displayName === undefined ? undefined : validateDisplayName(body.displayName);
    const role = body.role === undefined ? undefined : validateRole(body.role);
    if (body.disabled !== undefined && typeof body.disabled !== "boolean") {
      rejectUserAdministration(400, "invalid_disabled");
    }
    const disabled = body.disabled as boolean | undefined;
    const passwordHash = body.password === undefined ? undefined : await hashPassword(validateUserPassword(body.password));
    db.transaction(() => {
      assertCurrentAdmin(auth);
      const user = findWorkspaceUser(auth, id);
      if ((role === "user" && user.role === "admin") || disabled === true) {
        guardAccessRemoval(auth, user);
      }
      db.prepare(
        `UPDATE owner_users SET display_name = ?, role = ?, disabled = ?, password_hash = ?, updated_at = ?
         WHERE id = ?`,
      ).run(displayName ?? user.display_name, role ?? user.role,
        disabled === undefined ? user.disabled : Number(disabled),
        passwordHash ?? user.password_hash, new Date().toISOString(), id);
      if (passwordHash !== undefined || (role !== undefined && role !== user.role) ||
          (disabled !== undefined && Number(disabled) !== user.disabled)) {
        db.prepare("DELETE FROM owner_sessions WHERE user_id = ?").run(id);
      }
    })();
    res.json({ user: dashboardUser(findWorkspaceUser(auth, id)) });
  }));

  app.delete("/api/admin/users/:id", requireAdminAuth, userAdministrationHandler((req, res) => {
    const auth = getOwnerAuth(req);
    db.transaction(() => {
      assertCurrentAdmin(auth);
      const user = findWorkspaceUser(auth, String(req.params.id));
      guardAccessRemoval(auth, user);
      // Session rows are removed by the foreign-key cascade.
      db.prepare("DELETE FROM owner_users WHERE id = ?").run(user.id);
    })();
    res.json({ ok: true });
  }));
}
