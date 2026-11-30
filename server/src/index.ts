import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { mountAgents } from "./agents.js";
import { mountApiKeys } from "./apikeys.js";
import { requireOwnerAuth } from "./auth.js";
import { mountGateway } from "./gateway.js";
import {
  handleDropboxDistribute,
  handleDropboxRaw,
  handleDropboxTempLink,
  handleDropboxThumb,
  handleDropboxUpload,
  isDropboxConfigured,
} from "./dropbox.js";
import { startMaintenance, syncFromSupabase } from "./db.js";
import { env } from "./env.js";
import { handleOpenAIChat, handleOpenAITest } from "./openai.js";
import { getPatchPublicKey, mountPatches, startPatchSyncLoop } from "./patches.js";
import { mountTools } from "./tools.js";

const app = express();
app.disable("x-powered-by");

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/config", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    supabaseUrl: env.supabaseUrl,
    supabasePublishableKey: env.supabasePublishableKey,
    ownerDisplayName: env.ownerDisplayName,
    dropboxConfigured: isDropboxConfigured(),
    patchPublicKey: getPatchPublicKey(),
  });
});

// Signed-token raw media proxy — <img>/<video> src cannot send auth headers,
// so this GET authenticates via the HMAC query minted by the temp-link call.
app.get("/api/dropbox/raw", handleDropboxRaw);

// Raw binary upload must run before JSON body parsing so octet-stream stays a Buffer.
app.post(
  "/api/dropbox/upload",
  requireOwnerAuth,
  express.raw({ type: "application/octet-stream", limit: "50mb" }),
  handleDropboxUpload,
);

const jsonParser = express.json({ limit: "2mb" });

app.post(
  "/api/dropbox/temp-link",
  requireOwnerAuth,
  jsonParser,
  handleDropboxTempLink,
);

app.post(
  "/api/dropbox/thumb",
  requireOwnerAuth,
  jsonParser,
  handleDropboxThumb,
);

app.post(
  "/api/dropbox/distribute",
  requireOwnerAuth,
  jsonParser,
  handleDropboxDistribute,
);

app.post("/api/openai/test", requireOwnerAuth, jsonParser, handleOpenAITest);
app.post("/api/openai/chat", requireOwnerAuth, jsonParser, handleOpenAIChat);
mountTools(app);
mountAgents(app);
mountPatches(app);

// API key management (/api/keys, /api/usage/*) and the OpenAI-compatible /v1
// gateway — both must be mounted before the /api 404 catch-all below and
// before the static dashboard fallback.
mountApiKeys(app);
mountGateway(app);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "not_found" });
});

const dashboardDistDir = path.resolve(
  import.meta.dirname,
  "../../dashboard/dist",
);
const indexHtmlPath = path.join(dashboardDistDir, "index.html");
const hasStaticDashboard = fs.existsSync(indexHtmlPath);

if (hasStaticDashboard) {
  app.use(express.static(dashboardDistDir));
  app.use((req, res, next) => {
    if (req.method !== "GET" || req.path.startsWith("/api/")) {
      next();
      return;
    }
    res.sendFile(indexHtmlPath);
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) return;
  const errObj = err as { type?: unknown; status?: unknown } | null;
  if (errObj?.type === "entity.too.large" || errObj?.status === 413) {
    res.status(413).json({ error: "payload_too_large" });
    return;
  }
  if (err instanceof SyntaxError && errObj?.status === 400) {
    res.status(400).json({ error: "invalid_json" });
    return;
  }
  res.status(500).json({ error: "internal_error" });
});

// Lô 1 DB local: snapshot-import the frozen Supabase keys/usage once per boot
// (blocking — keys must exist before /v1 traffic), then start the nightly
// prune + backup loop. Both are failure-tolerant by design.
await syncFromSupabase();
startMaintenance();
startPatchSyncLoop();

app.listen(env.port, () => {
  console.log(
    `[muse-relay-server] listening on http://localhost:${env.port} ` +
      `(dropbox=${isDropboxConfigured()}, staticDashboard=${hasStaticDashboard})`,
  );
});
