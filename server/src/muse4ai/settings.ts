import { json, type Express, type Request, type Response } from "express";
import { getOwnerAuth, requireAdminAuth, requireOwnerAuth } from "../auth.js";
import { legacyHelperEnabled } from "../env.js";
import { getMuse4aiStatus, listMuse4aiAccounts, Muse4aiApiError, type Muse4aiAccount } from "./client.js";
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

function sendConnectionError(res: Response, error: unknown): void {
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
