import { json, type Express, type Response } from "express";
import { getOwnerAuth, isMuseApiWorkspace, requireAdminAuth, requireOwnerAuth } from "../auth.js";
import { legacyHelperEnabled } from "../env.js";
import {
  createMuse4aiAccount,
  createMuse4aiEmployee,
  createMuse4aiProxy,
  deleteMuse4aiAccount,
  deleteMuse4aiEmployee,
  deleteMuse4aiProxy,
  detachMuse4aiEmployeeAccount,
  getMuse4aiStatus,
  hydrateMuse4aiAccount,
  listMuse4aiAccounts,
  listMuse4aiEmployees,
  listMuse4aiProxies,
  Muse4aiApiError,
  setMuse4aiEmployeeAccount,
  syncMuse4aiEmployee,
  testMuse4aiProxy,
  updateMuse4aiAccount,
  updateMuse4aiEmployee,
  updateMuse4aiProxy,
  type CreateMuse4aiAccountInput,
  type CreateMuse4aiEmployeeInput,
  type CreateMuse4aiProxyInput,
  type Muse4aiAccount,
  type SetMuse4aiEmployeeAccountInput,
  type UpdateMuse4aiAccountInput,
  type UpdateMuse4aiEmployeeInput,
  type UpdateMuse4aiProxyInput,
} from "./client.js";
import { getConfiguredMuse4aiModes, getEffectiveMuse4aiModes, saveMuse4aiAccountModes } from "./accountModes.js";
import { getDesktopAccountDetails, Muse4aiQuotaError, refreshMuse4aiQuota } from "./quotaRefresh.js";
import { normalizeMuseCookiesInput } from "./cookies.js";
import {
  describeMuse4aiSettings,
  getMuse4aiConnection,
  type Muse4aiConnection,
} from "./settingsStore.js";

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

  const settingsJson = json({ limit: "16kb" });

  app.get("/api/muse4ai/accounts", requireOwnerAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = getMuse4aiConnection(ownerId);
      if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
      const status = await getMuse4aiStatus(connection);
      const [accounts, desktopDetails, employees] = await Promise.all([
        listMuse4aiAccounts(connection, status),
        isMuseApiWorkspace(ownerId) ? getDesktopAccountDetails() : null,
        listMuse4aiEmployees(connection).catch(() => []),
      ]);
      const employeeAvatarById = new Map(employees.map((e) => [e.id, e.avatar]));
      res.json({
        accounts: accounts.map((account) => {
          const details = desktopDetails?.get(account.id);
          const record = accountWithModes(ownerId, connection, account);
          const merged = details?.alias === account.alias ? { ...record, ...details } : record;
          if (merged.avatar === undefined && account.employee?.id) {
            const empAvatar = employeeAvatarById.get(account.employee.id);
            if (typeof empAvatar === "number" && Number.isSafeInteger(empAvatar) && empAvatar >= 0) {
              return { ...merged, avatar: empAvatar };
            }
          }
          return merged;
        }),
        version: status.version,
        capabilities: status.capabilities,
        limits: status.limits,
      });
    } catch (error) {
      sendConnectionError(res, error);
    }
  });

  const accountCreateJson = json({ limit: "2mb" });
  const requireConnection = (ownerId: string): Muse4aiConnection => {
    const connection = getMuse4aiConnection(ownerId);
    if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
    return connection;
  };

  app.post("/api/muse4ai/accounts/:accountId/quota/refresh", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    if (!isMuseApiWorkspace(ownerId)) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    try {
      const connection = requireConnection(ownerId);
      const accountId = String(req.params.accountId);
      if (!(await listMuse4aiAccounts(connection)).some((account) => account.id === accountId)) {
        res.status(404).json({ error: "not_found" });
        return;
      }

      await refreshMuse4aiQuota(accountId);
      const account = (await listMuse4aiAccounts(connection)).find((item) => item.id === accountId);
      if (!account || getMuse4aiConnection(ownerId)?.id !== connection.id) {
        res.status(409).json({ error: "muse4ai_connection_changed" });
        return;
      }
      res.json({ account: accountWithModes(ownerId, connection, account) });
    } catch (error) {
      if (error instanceof Muse4aiQuotaError) {
        res.status(error.status).json({
          error: error.code,
          ...(error.message && error.message !== error.code ? { message: error.message } : {}),
        });
      } else {
        sendConnectionError(res, error, true);
      }
    }
  });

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
    try {
      const normalizedCookies = mode === "cookie" ? normalizeMuseCookiesInput(String(body.cookies)) : undefined;
      const payload: CreateMuse4aiAccountInput = {
        alias,
        mode,
        ...(normalizedCookies ? { cookies: normalizedCookies } : {}),
        ...(typeof body.proxy === "string" && body.proxy.trim() ? { proxy: body.proxy.trim() } : {}),
        ...(typeof body.avatar === "number" && Number.isInteger(body.avatar) ? { avatar: body.avatar } : {}),
        ...(typeof body.media_when_staffed === "boolean" ? { media_when_staffed: body.media_when_staffed } : {}),
      };
      const connection = requireConnection(ownerId);
      if (payload.proxy && !["direct", "random"].includes(payload.proxy.toLowerCase())) {
        const proxies = await listMuse4aiProxies(connection);
        const proxy = proxies.find((item) => item.id === payload.proxy) ??
          proxies.find((item) => item.label.toLocaleLowerCase("vi") === payload.proxy?.toLocaleLowerCase("vi"));
        if (!proxy) throw new Muse4aiApiError(404, "not_found");
        const checked = proxy.health === "healthy" ? proxy : await testMuse4aiProxy(connection, proxy.id);
        if (checked.health !== "healthy") throw new Muse4aiApiError(409, "muse4ai_selected_proxy_unhealthy");
        payload.proxy = proxy.id;
      }
      const created = await createMuse4aiAccount(connection, payload);
      const status = await getMuse4aiStatus(connection).catch(() => undefined);
      res.status(201).json({ account: accountWithModes(ownerId, connection, hydrateMuse4aiAccount(created, status)) });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.patch("/api/muse4ai/accounts/:accountId", requireAdminAuth, accountCreateJson, async (req, res) => {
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
      if (body.max_concurrent !== undefined) {
        if (typeof body.max_concurrent !== "number" || !Number.isInteger(body.max_concurrent) || body.max_concurrent < 1 || body.max_concurrent > 20) {
          res.status(400).json({ error: "invalid_muse4ai_account_input" });
          return;
        }
        payload.max_concurrent = body.max_concurrent;
      }
      if (body.ui_max_concurrent !== undefined) {
        if (typeof body.ui_max_concurrent !== "number" || !Number.isInteger(body.ui_max_concurrent) || body.ui_max_concurrent < 1 || body.ui_max_concurrent > 5) {
          res.status(400).json({ error: "invalid_muse4ai_account_input" });
          return;
        }
        payload.ui_max_concurrent = body.ui_max_concurrent;
      }
      if ("cookies" in body && body.cookies !== undefined) {
        if (typeof body.cookies !== "string" || !body.cookies.trim()) {
          res.status(400).json({ error: "muse4ai_cookies_required" });
          return;
        }
        payload.cookies = normalizeMuseCookiesInput(body.cookies);
      }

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

  const proxyRegionCache = new Map<string, string>();

  function isPrivateOrLocalHost(host: string): boolean {
    const clean = host.trim().toLowerCase();
    if (!clean || clean === "localhost" || clean === "::1" || clean.startsWith("127.") || clean.startsWith("10.") || clean.startsWith("192.168.")) {
      return true;
    }
    const match172 = clean.match(/^172\.(\d+)\./);
    if (match172) {
      const second = Number(match172[1]);
      if (second >= 16 && second <= 31) return true;
    }
    return false;
  }

  async function lookupProxyRegion(host: string): Promise<string | null> {
    const clean = host.trim();
    if (!clean || isPrivateOrLocalHost(clean)) return null;
    try {
      const response = await fetch(
        `http://ip-api.com/json/${encodeURIComponent(clean)}?fields=status,country,regionName,city`,
        { signal: AbortSignal.timeout(3_500) },
      );
      if (!response.ok) return null;
      const data = await response.json() as { status?: string; country?: string; regionName?: string; city?: string };
      if (data?.status !== "success") return null;
      const parts = [data.city?.trim(), data.country?.trim()].filter(Boolean) as string[];
      if (parts.length > 0) return parts.join(", ");
      return data.regionName?.trim() || null;
    } catch {
      return null;
    }
  }

  app.get("/api/muse4ai/proxies", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const rawProxies = await listMuse4aiProxies(connection);
      const proxies = rawProxies.map((proxy) => ({
        ...proxy,
        region: proxyRegionCache.get(proxy.id) ?? proxy.country ?? null,
      }));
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
      // Desktop only tests saved proxy IDs. Remove a newly created, unused proxy if its test fails.
      const created = await createMuse4aiProxy(connection, payload);
      const checked = await testMuse4aiProxy(connection, created.id).catch(() => null);
      if (checked?.health === "healthy") {
        res.status(201).json({ proxy: checked });
        return;
      }
      const current = await listMuse4aiProxies(connection)
        .then((proxies) => proxies.find((proxy) => proxy.id === created.id))
        .catch(() => null);
      if (current === undefined) throw new Muse4aiApiError(409, "muse4ai_proxy_test_failed");
      if (current && current.account_count === 0 && ["failed", "untested"].includes(current.health)) {
        const removed = await deleteMuse4aiProxy(connection, created.id).catch(() => null);
        if (removed?.deleted) throw new Muse4aiApiError(409, "muse4ai_proxy_test_failed");
      }
      throw new Muse4aiApiError(409, "muse4ai_proxy_test_unconfirmed");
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
      if (payload.host) proxyRegionCache.delete(proxy.id);
      res.json({ proxy: { ...proxy, region: proxyRegionCache.get(proxy.id) ?? proxy.country ?? null } });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.delete("/api/muse4ai/proxies/:proxyId", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const proxyId = String(req.params.proxyId ?? "");
      const result = await deleteMuse4aiProxy(connection, proxyId);
      proxyRegionCache.delete(proxyId);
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
      const resolvedRegion = await lookupProxyRegion(proxy.host);
      const region = resolvedRegion ?? proxy.country ?? null;
      if (region) proxyRegionCache.set(proxy.id, region);
      res.json({ proxy: { ...proxy, region } });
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

  app.get("/api/muse4ai/employees", requireOwnerAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const employees = await listMuse4aiEmployees(connection);
      res.json({ employees });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.post("/api/muse4ai/employees", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 60) {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 280)) {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    if (body.swap_mode !== undefined && body.swap_mode !== "merge" && body.swap_mode !== "clean") {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    const payload: CreateMuse4aiEmployeeInput = {
      name,
      ...(typeof body.handle === "string" && body.handle.trim() ? { handle: body.handle.trim() } : {}),
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(typeof body.avatar === "number" && Number.isInteger(body.avatar) ? { avatar: body.avatar } : {}),
      ...(body.swap_mode === "merge" || body.swap_mode === "clean" ? { swap_mode: body.swap_mode } : {}),
      ...(typeof body.auto_swap === "boolean" ? { auto_swap: body.auto_swap } : {}),
      ...(typeof body.account === "string" && body.account.trim() ? { account: body.account.trim() } : {}),
    };
    try {
      const connection = requireConnection(ownerId);
      const employee = await createMuse4aiEmployee(connection, payload);
      res.status(201).json({ employee });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.patch("/api/muse4ai/employees/:ref", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    const payload: UpdateMuse4aiEmployeeInput = {};
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 60) {
        res.status(400).json({ error: "invalid_muse4ai_employee_input" });
        return;
      }
      payload.name = body.name.trim();
    }
    if (typeof body.handle === "string" && body.handle.trim()) payload.handle = body.handle.trim();
    if (body.description !== undefined) {
      if (typeof body.description !== "string" || body.description.length > 280) {
        res.status(400).json({ error: "invalid_muse4ai_employee_input" });
        return;
      }
      payload.description = body.description;
    }
    if (typeof body.avatar === "number" && Number.isInteger(body.avatar)) payload.avatar = body.avatar;
    if (body.swap_mode !== undefined) {
      if (body.swap_mode !== "merge" && body.swap_mode !== "clean") {
        res.status(400).json({ error: "invalid_muse4ai_employee_input" });
        return;
      }
      payload.swap_mode = body.swap_mode;
    }
    if (typeof body.auto_swap === "boolean") payload.auto_swap = body.auto_swap;
    try {
      const connection = requireConnection(ownerId);
      const employee = await updateMuse4aiEmployee(connection, String(req.params.ref ?? ""), payload);
      res.json({ employee });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.delete("/api/muse4ai/employees/:ref", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const result = await deleteMuse4aiEmployee(connection, String(req.params.ref ?? ""));
      res.json(result);
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.post("/api/muse4ai/employees/:ref/sync", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const result = await syncMuse4aiEmployee(connection, String(req.params.ref ?? ""));
      res.json(result);
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.post("/api/muse4ai/employees/:ref/account", requireAdminAuth, settingsJson, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const account = typeof body.account === "string" ? body.account.trim() : "";
    if (!account) {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    if (body.mode !== undefined && body.mode !== "merge" && body.mode !== "clean") {
      res.status(400).json({ error: "invalid_muse4ai_employee_input" });
      return;
    }
    const payload: SetMuse4aiEmployeeAccountInput = {
      account,
      ...(body.mode === "merge" || body.mode === "clean" ? { mode: body.mode } : {}),
    };
    try {
      const connection = requireConnection(ownerId);
      const result = await setMuse4aiEmployeeAccount(connection, String(req.params.ref ?? ""), payload);
      res.json(result);
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });

  app.delete("/api/muse4ai/employees/:ref/account", requireAdminAuth, async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ownerId = getOwnerAuth(req).userId;
    try {
      const connection = requireConnection(ownerId);
      const employee = await detachMuse4aiEmployeeAccount(connection, String(req.params.ref ?? ""));
      res.json({ employee });
    } catch (error) {
      sendConnectionError(res, error, true);
    }
  });
}
