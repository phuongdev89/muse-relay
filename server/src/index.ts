import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { mountAgents } from "./agents.js";
import { mountCalendarRoutes } from "./calendar.js";
import { mountImageJobs, startImageJobs, stopImageJobs } from "./imageJobs.js";
import { mountApiKeys } from "./apikeys.js";
import {
  bootstrapOwnerUser,
  isAuthConfigured,
  mountAuth,
  requireOwnerAuth,
  requireAdminAuth,
} from "./auth.js";
import { closeDb, startMaintenance } from "./db.js";
import {
  handleResourceDistribute,
  handleResourceRaw,
  handleResourceTempLink,
  handleResourceThumb,
  handleResourceUpload,
} from "./resources.js";
import { env } from "./env.js";
import { mountFiles } from "./files.js";
import { mountKocs } from "./kocLibrary.js";
import { mountGateway } from "./gateway.js";
import {
  deskCapabilities,
  deskUsageMiddleware,
  handleDeskError,
  mountDeskCredentials,
  requireDeskCredential,
  requireDeskProject,
  requireDeskProjectCreate,
} from "./deskAuth.js";
import { mountDeskProduction, mountOwnerDeskProduction } from "./deskProductionRoutes.js";
import { mountDeskStudio, startDeskStudioJobs } from "./deskStudio.js";
import { mountDeskResources, mountStudioResources } from "./deskResources.js";
import { handleOpenAIChat, handleOpenAITest } from "./openai.js";
import { mountOwnerApi } from "./ownerApi.js";
import { startMuse4aiPrivateChat, stopMuse4aiPrivateChat } from "./muse4ai/privateChat.js";
import { startMuse4aiRoomWorker } from "./muse4ai/rooms.js";
import {
  getPatchPublicKey,
  mountPatches,
  startPatchSyncLoop,
  stopPatchSyncLoop,
} from "./patches.js";
import {
  attachRelayWebSocket,
  beginRelayShutdown,
  closeRelayWebSockets,
  mountRelayRoutes,
  startLeaseSweeper,
  stopLeaseSweeper,
} from "./relay/index.js";
import { mountTools } from "./tools.js";
import { registerOfficeRoutes } from "./office.js";
import { mountCinemaManagers, startCinemaManagers, stopCinemaManagers } from "./cinemaManager.js";
import { startUsageScheduler, stopUsageScheduler } from "./usageScheduler.js";
import { mountProductionVerbose, startProductionVerbose } from "./productionVerbose.js";

const app = express();
app.disable("x-powered-by");

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/config", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const host = req.get("host");
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string" && protoHeader.trim()
      ? protoHeader.split(",")[0]!.trim()
      : req.protocol;
  const inferredBaseUrl = host ? `${proto}://${host}` : undefined;
  res.json({
    publicBaseUrl: env.publicBaseUrl ?? inferredBaseUrl ?? null,
    ownerDisplayName: env.ownerDisplayName,
    fileStorage: "gateway",
    patchPublicKey: getPatchPublicKey(),
    authConfigured: isAuthConfigured(),
  });
});

// Muse black-box HTTP endpoints (/functions/v1/*)
mountRelayRoutes(app);

mountAuth(app);

// Signed-token raw media proxy — <img>/<video> src cannot send auth headers,
// so this GET authenticates via the HMAC query minted by the temp-link call.
app.get("/api/resources/raw", handleResourceRaw);

// Raw binary upload must run before JSON body parsing so octet-stream stays a Buffer.
app.post(
  "/api/resources/upload",
  requireOwnerAuth,
  express.raw({ type: "application/octet-stream", limit: "50mb" }),
  handleResourceUpload,
);

const jsonParser = express.json({ limit: "2mb" });

app.post(
  "/api/resources/temp-link",
  requireOwnerAuth,
  jsonParser,
  handleResourceTempLink,
);

app.post(
  "/api/resources/thumb",
  requireOwnerAuth,
  jsonParser,
  handleResourceThumb,
);

app.post(
  "/api/resources/distribute",
  requireOwnerAuth,
  jsonParser,
  handleResourceDistribute,
);

app.post("/api/openai/test", requireAdminAuth, jsonParser, handleOpenAITest);
app.post("/api/openai/chat", requireOwnerAuth, jsonParser, handleOpenAIChat);
mountOwnerDeskProduction(app);
mountTools(app);
registerOfficeRoutes(app);
mountCinemaManagers(app);
mountAgents(app);
mountPatches(app);
mountCalendarRoutes(app);
mountOwnerApi(app);
mountImageJobs(app);
mountProductionVerbose(app);
mountFiles(app);
mountKocs(app);

// API key management (/api/keys, /api/usage/*) and the OpenAI-compatible /v1
// gateway — both must be mounted before the /api 404 catch-all below and
// before the static dashboard fallback.
mountApiKeys(app);
mountGateway(app);
mountDeskCredentials(app);
mountStudioResources(app);

const desk = express.Router();
desk.use(requireDeskCredential);
desk.use(deskUsageMiddleware);
desk.get("/capabilities", deskCapabilities);
desk.post("/projects", requireDeskProjectCreate);
desk.use("/projects/:id", requireDeskProject);
desk.use(express.json({ limit: "2mb" }));
mountDeskProduction(desk);
mountDeskStudio(desk);
mountDeskResources(desk);
desk.use(handleDeskError);
app.use("/api/desk/v1", desk);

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
    if (
      req.method !== "GET" ||
      /^\/(?:api|v1|functions)(?:\/|$)/.test(req.path)
    ) {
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

await bootstrapOwnerUser();
startMaintenance();
startMuse4aiPrivateChat();
const stopMuse4aiRooms = startMuse4aiRoomWorker();
startPatchSyncLoop();
startLeaseSweeper();
startUsageScheduler();
startCinemaManagers();
startImageJobs();
startDeskStudioJobs();
const stopProductionVerbose = startProductionVerbose();

const server = app.listen(env.port, () => {
  console.log(
    `[muse-relay-server] listening on http://localhost:${env.port} ` +
      `(fileStorage=gateway, staticDashboard=${hasStaticDashboard})`,
  );
});
server.requestTimeout = 0;
attachRelayWebSocket(server);

const rawGraceMs = Number(process.env.SHUTDOWN_GRACE_MS);
const SHUTDOWN_GRACE_MS =
  Number.isFinite(rawGraceMs) && rawGraceMs >= 0 ? rawGraceMs : 15_000;

let shuttingDown = false;

function handleShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(
    `[muse-relay-server] received ${signal}, beginning 2-phase shutdown (grace=${SHUTDOWN_GRACE_MS}ms)`,
  );

  // Phase 1: reject new claim_message / claim_patch polls immediately and stop background timers.
  beginRelayShutdown();
  const privateChatDrain = stopMuse4aiPrivateChat().catch((error: unknown) => {
    console.error("[muse4ai] private chat shutdown", error instanceof Error ? error.name : "unknown");
  });
  stopMuse4aiRooms();
  stopLeaseSweeper();
  stopPatchSyncLoop();
  stopUsageScheduler();
  stopCinemaManagers();
  stopImageJobs();
  stopProductionVerbose();

  // Phase 2: keep HTTP/WS server open during grace window so in-flight
  // submit_result / submit_patch_result completions can land, then close cleanly.
  const drainTimer = setTimeout(() => {
    closeRelayWebSockets();
    server.close(() => {
      void privateChatDrain.then(() => {
        closeDb();
        process.exit(0);
      });
    });
    setTimeout(() => {
      closeDb();
      process.exit(0);
    }, 2_000).unref();
  }, SHUTDOWN_GRACE_MS);
  drainTimer.unref();
}

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));
// Windows does not deliver POSIX signals cross-process (child.kill('SIGTERM')
// terminates abruptly via TerminateProcess); support parent-only Node IPC
// signal forwarding when spawned with an IPC channel.
process.on("message", (msg) => {
  if (msg === "SIGTERM" || msg === "SIGINT") {
    handleShutdown(msg);
  }
});
