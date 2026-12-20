import { json, type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireAdminAuth, requireOwnerAuth } from "../auth.js";
import { legacyHelperEnabled } from "../env.js";
import {
  createMuse4aiAccount,
  createMuse4aiProxy,
  deleteMuse4aiAccount,
  deleteMuse4aiProxy,
  getMuse4aiStatus,
  hydrateMuse4aiAccount,
  listMuse4aiAccounts,
  listMuse4aiProxies,
  Muse4aiApiError,
  testMuse4aiProxy,
  updateMuse4aiAccount,
  updateMuse4aiProxy,
  type CreateMuse4aiAccountInput,
  type CreateMuse4aiProxyInput,
  type Muse4aiAccount,
  type UpdateMuse4aiAccountInput,
  type UpdateMuse4aiProxyInput,
} from "./client.js";
import { getConfiguredMuse4aiModes, getEffectiveMuse4aiModes, saveMuse4aiAccountModes } from "./accountModes.js";
import {
  describeMuse4aiSettings,
  getMuse4aiConnection,
  muse4aiConnection,
  saveMuse4aiSettings,
  type Muse4aiConnection,
} from "./settingsStore.js";

function validateEndpoint(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Muse4aiApiError(400, "invalid_muse4ai_endpoint");
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Muse4aiApiError(400, "invalid_muse4ai_endpoint");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Muse4aiApiError(400, "invalid_muse4ai_endpoint");
  }
  return url.origin;
}

function parseConnection(ownerId: string, body: unknown): Muse4aiConnection {
  if (!body || typeof body !== "object" || Array.isArray(body) || !("endpoint" in body)) {
    throw new Muse4aiApiError(400, "invalid_muse4ai_endpoint");
  }
  const endpoint = validateEndpoint(body.endpoint);
  if ("apiKey" in body && body.apiKey !== undefined && body.apiKey !== "") {
    if (typeof body.apiKey !== "string" || !/^[!-~]{1,512}$/.test(body.apiKey.trim())) {
      throw new Muse4aiApiError(400, "invalid_muse4ai_api_key");
    }
    return muse4aiConnection(endpoint, body.apiKey.trim());
  }
  const previous = getMuse4aiConnection(ownerId);
  if (!previous || previous.origin !== endpoint) {
    throw new Muse4aiApiError(400, "muse4ai_api_key_required");
  }
  return previous;
}

function sendConnectionError(res: Response, error: unknown, passthroughUpstream = false): void {
  if (error instanceof Muse4aiApiError) {
    if (error.status === 401) {
      res.status(422).json({ error: "muse4ai_key_rejected" });
      return;
    }
    if (error.status === 403) {
      res.status(422).json({ error: "muse4ai_staff_scope_required" });
      return;
    }
    if (["invalid_muse4ai_endpoint", "invalid_muse4ai_api_key", "muse4ai_api_key_required"].includes(error.code)) {
      res.status(400).json({ error: error.code });
      return;
    }
    if (error.code === "muse4ai_unconfigured") {
      res.status(503).json({ error: error.code });
      return;
    }
    if (passthroughUpstream && [400, 404, 409, 413, 415, 429].includes(error.status)) {
      res.status(error.status).json({ error: error.code });
      return;
    }
  }
  res.status(502).json({ error: "muse4ai_connection_failed" });
}

function accountWithModes(ownerId: string, connection: Muse4aiConnection, account: Muse4aiAccount) {
  const configured_modes = getConfiguredMuse4aiModes(ownerId, connection, account.id);
  return {
    ...account,
    configured_modes,
    modes: getEffectiveMuse4aiModes(ownerId, connection, account, configured_modes),
  };
}

export function mountMuse4aiSettings(app: Express): void {
  app.get("/api/muse4ai/settings", requireOwnerAuth, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ...describeMuse4aiSettings(getOwnerAuth(req).userId),
      studio_provider: legacyHelperEnabled ? "relay_helper" : "muse4ai",
    });
  });

  const validateSettings = (save: boolean) => async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = parseConnection(ownerId, req.body);
      const status = await getMuse4aiStatus(connection);
      const accounts = await listMuse4aiAccounts(connection, status);
      if (save) {
        saveMuse4aiSettings(ownerId, connection);
        res.json(describeMuse4aiSettings(ownerId));
      } else {
        res.json({
          ...describeMuse4aiSettings(ownerId),
          endpoint: connection.origin,
          scope: status.key.scope,
          accounts: accounts.length,
        });
      }
    } catch (error) {
      sendConnectionError(res, error);
    }
  };
  const settingsJson = json({ limit: "16kb" });
  app.put("/api/muse4ai/settings", requireAdminAuth, settingsJson, validateSettings(true));
  app.post("/api/muse4ai/settings/test", requireAdminAuth, settingsJson, validateSettings(false));

  app.get("/api/muse4ai/accounts", requireOwnerAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = getMuse4aiConnection(ownerId);
      if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
      const status = await getMuse4aiStatus(connection);
      const accounts = await listMuse4aiAccounts(connection, status);
      res.json({
        accounts: accounts.map((account) => accountWithModes(ownerId, connection, account)),
        version: status.version,
        capabilities: status.capabilities,
        limits: status.limits,
      });
    } catch (error) {
      sendConnectionError(res, error);
    }
  });

  const accountCreateJson = json({ limit: "256kb" });
  const requireConnection = (ownerId: string): Muse4aiConnection => {
    const connection = getMuse4aiConnection(ownerId);
    if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
    return connection;
  };

  app.post("/api/muse4ai/accounts", requireAdminAuth, accountCreateJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    const mode = body.mode === undefined ? "browser" : body.mode;
    if (!alias || (mode !== "browser" && mode !== "cookie")) {
      res.status(400).json({ error: "invalid_muse4ai_account_input" });
      return;
    }
    if (mode === "cookie" && (typeof body.cookies !== "string" || !body.cookies.trim())) {
      res.status(400).json({ error: "muse4ai_cookies_required" });
      return;
    }
    if (mode === "browser" && body.cookies !== undefined && body.cookies !== "") {
      res.status(400).json({ error: "muse4ai_cookies_not_allowed_in_browser_mode" });
      return;
    }
    if ("proxy" in body && body.proxy !== undefined && (typeof body.proxy !== "string" || !body.proxy.trim())) {
      res.status(400).json({ error: "invalid_muse4ai_account_input" });
      return;
    }
    const payload: CreateMuse4aiAccountInput = {
      alias,
      mode,
      ...(mode === "cookie" ? { cookies: String(body.cookies).trim() } : {}),
      ...(typeof body.proxy === "string" && body.proxy.trim() ? { proxy: body.proxy.trim() } : {}),
      ...(typeof body.avatar === "number" && Number.isInteger(body.avatar) ? { avatar: body.avatar } : {}),
      ...(typeof body.media_when_staffed === "boolean" ? { media_when_staffed: body.media_when_staffed } : {}),
    };
    try {
      const connection = requireConnection(ownerId);
      const created = await createMuse4aiAccount(connection, payload);
      const status = await getMuse4aiStatus(connection).catch(() => undefined);
      res.status(201).json({ account: accountWithModes(ownerId, connection, hydrateMuse4aiAccount(created, status)) });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.patch("/api/muse4ai/accounts/:accountId", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "invalid_muse4ai_account_input" });
      return;
    }
    try {
      const connection = requireConnection(ownerId);
      const payload: UpdateMuse4aiAccountInput = {};
      if (typeof body.alias === "string") {
        const alias = body.alias.trim();
        if (!alias) {
          res.status(400).json({ error: "invalid_muse4ai_account_input" });
          return;
        }
        payload.alias = alias;
      }
      if (typeof body.avatar === "number" && Number.isInteger(body.avatar)) payload.avatar = body.avatar;
      if (typeof body.force === "boolean") payload.force = body.force;
      if (typeof body.media_when_staffed === "boolean") payload.media_when_staffed = body.media_when_staffed;
      if (typeof body.paused === "boolean") payload.paused = body.paused;
      if (body.exec_mode === "auto" || body.exec_mode === "http" || body.exec_mode === "ui") payload.exec_mode = body.exec_mode;
      if (typeof body.max_concurrent === "number" && Number.isInteger(body.max_concurrent)) payload.max_concurrent = body.max_concurrent;
      if (typeof body.ui_max_concurrent === "number" && Number.isInteger(body.ui_max_concurrent)) payload.ui_max_concurrent = body.ui_max_concurrent;

      const accountId = String(req.params.accountId ?? "");
      if ("proxy" in body && body.proxy !== undefined) {
        if (typeof body.proxy !== "string" || !body.proxy.trim()) {
          res.status(400).json({ error: "invalid_muse4ai_account_input" });
          return;
        }
        payload.proxy = body.proxy.trim();
      } else {
        const accounts = await listMuse4aiAccounts(connection);
        const current = accounts.find((entry) => entry.id === accountId || entry.alias === accountId);
        if (!current) {
          res.status(404).json({ error: "muse4ai_account_not_found" });
          return;
        }
        payload.proxy = current.proxy_id || "direct";
      }

      const updated = await updateMuse4aiAccount(connection, accountId, payload);
      const status = await getMuse4aiStatus(connection).catch(() => undefined);
      res.json({ account: accountWithModes(ownerId, connection, hydrateMuse4aiAccount(updated, status)) });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.delete("/api/muse4ai/accounts/:accountId", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const force = req.query.force === "true" || req.query.force === "1";
    try {
      const connection = requireConnection(ownerId);
      const result = await deleteMuse4aiAccount(connection, String(req.params.accountId ?? ""), force);
      res.json(result);
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.get("/api/muse4ai/proxies", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const proxies = await listMuse4aiProxies(connection);
      res.json({ proxies });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.post("/api/muse4ai/proxies", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const host = typeof body.host === "string" ? body.host.trim() : "";
    const port = typeof body.port === "number" ? body.port : Number(body.port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).json({ error: "invalid_muse4ai_proxy_input" });
      return;
    }
    const scheme = body.scheme === "http" || body.scheme === "https" || body.scheme === "socks5" ? body.scheme : "http";
    const payload: CreateMuse4aiProxyInput = {
      scheme,
      host,
      port,
      ...(typeof body.label === "string" && body.label.trim() ? { label: body.label.trim() } : {}),
      ...(typeof body.username === "string" && body.username !== "" ? { username: body.username } : {}),
      ...(typeof body.password === "string" && body.password !== "" ? { password: body.password } : {}),
    };
    try {
      const connection = requireConnection(ownerId);
      const proxy = await createMuse4aiProxy(connection, payload);
      res.status(201).json({ proxy });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.patch("/api/muse4ai/proxies/:proxyId", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const payload: UpdateMuse4aiProxyInput = {};
    if (body.scheme === "http" || body.scheme === "https" || body.scheme === "socks5") payload.scheme = body.scheme;
    if (typeof body.host === "string" && body.host.trim()) payload.host = body.host.trim();
    if (body.port !== undefined) {
      const port = typeof body.port === "number" ? body.port : Number(body.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        res.status(400).json({ error: "invalid_muse4ai_proxy_input" });
        return;
      }
      payload.port = port;
    }
    if (typeof body.label === "string") payload.label = body.label.trim();
    if (typeof body.username === "string" && body.username !== "") payload.username = body.username;
    if (typeof body.password === "string" && body.password !== "") payload.password = body.password;
    if (typeof body.clear_auth === "boolean") payload.clear_auth = body.clear_auth;
    try {
      const connection = requireConnection(ownerId);
      const proxy = await updateMuse4aiProxy(connection, String(req.params.proxyId ?? ""), payload);
      res.json({ proxy });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.delete("/api/muse4ai/proxies/:proxyId", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const result = await deleteMuse4aiProxy(connection, String(req.params.proxyId ?? ""));
      res.json(result);
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.post("/api/muse4ai/proxies/:proxyId/test", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const proxy = await testMuse4aiProxy(connection, String(req.params.proxyId ?? ""));
      res.json({ proxy });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.put("/api/muse4ai/accounts/:accountId/modes", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const { chat, image, video } = req.body ?? {};
    if (typeof chat !== "boolean" || typeof image !== "boolean" || typeof video !== "boolean") {
      res.status(400).json({ error: "invalid_muse4ai_account_modes" });
      return;
    }
    try {
      const connection = getMuse4aiConnection(ownerId);
      if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
      const accounts = await listMuse4aiAccounts(connection);
      const account = accounts.find((entry) => entry.id === req.params.accountId);
      if (!account) {
        res.status(404).json({ error: "muse4ai_account_not_found" });
        return;
      }
      saveMuse4aiAccountModes(ownerId, connection, account.id, { chat, image, video });
      res.json({ account: accountWithModes(ownerId, connection, account) });
    } catch (error) {
      sendConnectionError(res, error);
    }
  });
}
