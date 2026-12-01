import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { env } from "../env.js";
import { relayEvents } from "../events.js";
import { claimPatch, resolvePatchMuse, submitPatchResult } from "./patches.js";
import {
  claimMessage,
  recordClaimHeartbeat,
  resolveMuse,
  submitResult,
  type ResolvedMuse,
} from "./queue.js";
import {
  isRelayShuttingDown,
  parseClaimHeaders,
  readSingleHeader,
  recordAuthFailureAndCheckLimit,
} from "./routes.js";

const WS_PATH = "/functions/v1/ws";
const WS_MAX_PAYLOAD_BYTES = 1024 * 1024;
const WS_KEEPALIVE_INTERVAL_MS = 30_000;
const WS_MAX_DRAIN_PER_PASS = 50;

interface SocketState {
  ws: WebSocket;
  isAlive: boolean;
  token: string;
  recipient: string;
  baseUrl: string | undefined;
  claimHeaders: { relayVersion: string | null; patchSeq: number | null };
  pushingMessage: boolean;
  messageDirty: boolean;
  pushingPatch: boolean;
  patchDirty: boolean;
  cleanup: () => void;
}

const activeSockets = new Set<SocketState>();
let wssInstance: WebSocketServer | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

function writeUpgradeHttpError(
  socket: Duplex,
  status: number,
  reason: string,
  errorCode: string,
): void {
  const payload = JSON.stringify({ error: errorCode });
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Content-Type: application/json\r\n" +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      "Connection: close\r\n\r\n" +
      payload,
  );
  socket.destroy();
}

function getUpgradeClientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0]!.trim();
  }
  return req.socket.remoteAddress || "unknown";
}

function inferUpgradeBaseUrl(req: IncomingMessage): string | undefined {
  if (env.publicBaseUrl) return env.publicBaseUrl;
  const host = readSingleHeader(req.headers, "host")?.trim();
  if (!host) return undefined;
  const fwdProto = readSingleHeader(req.headers, "x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  let httpProto: string;
  if (fwdProto === "https" || fwdProto === "wss") {
    httpProto = "https";
  } else if (fwdProto === "http" || fwdProto === "ws") {
    httpProto = "http";
  } else {
    const encrypted = (req.socket as { encrypted?: boolean }).encrypted === true;
    httpProto = encrypted ? "https" : "http";
  }
  return `${httpProto}://${host}`;
}

function safeSendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    console.error("[relay-ws] send failed:", err);
  }
}

function updateOptionalClaimHeaders(
  state: SocketState,
  frame: Record<string, unknown>,
): void {
  if (
    typeof frame.relay_version === "string" &&
    /^[0-9A-Za-z._+-]{1,64}$/.test(frame.relay_version.trim())
  ) {
    state.claimHeaders.relayVersion = frame.relay_version.trim();
  }
  if (
    typeof frame.patch_seq === "number" &&
    Number.isInteger(frame.patch_seq) &&
    frame.patch_seq >= 0 &&
    frame.patch_seq <= 9_999_999
  ) {
    state.claimHeaders.patchSeq = frame.patch_seq;
  }
}

function refreshMuseOrClose(state: SocketState): ResolvedMuse | null {
  const fresh = resolveMuse(state.token);
  if (!fresh || fresh.recipient !== state.recipient) {
    state.ws.close(4001, "unauthorized");
    return null;
  }
  return fresh;
}

function pushPendingMessage(state: SocketState): void {
  if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.pushingMessage) {
    state.messageDirty = true;
    return;
  }

  state.pushingMessage = true;
  let hitDrainLimit = false;
  try {
    do {
      state.messageDirty = false;
      hitDrainLimit = false;
      let drained = 0;
      for (; drained < WS_MAX_DRAIN_PER_PASS; drained++) {
        if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) {
          break;
        }
        const freshMuse = refreshMuseOrClose(state);
        if (!freshMuse) {
          state.messageDirty = false;
          return;
        }

        const payload = claimMessage(freshMuse, state.claimHeaders, state.baseUrl);
        if (payload["message"] === null || payload["message"] === undefined) {
          break;
        }
        safeSendJson(state.ws, {
          type: "message",
          ...payload,
        });
      }
      if (drained >= WS_MAX_DRAIN_PER_PASS) {
        hitDrainLimit = true;
        break;
      }
    } while (state.messageDirty);
  } catch (err) {
    console.error("[relay-ws] pushPendingMessage failed:", err);
  } finally {
    state.pushingMessage = false;
  }

  if (
    hitDrainLimit &&
    !isRelayShuttingDown() &&
    state.ws.readyState === WebSocket.OPEN
  ) {
    setImmediate(() => pushPendingMessage(state));
  }
}

function pushPendingPatch(state: SocketState): void {
  if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
  if (state.pushingPatch) {
    state.patchDirty = true;
    return;
  }

  state.pushingPatch = true;
  try {
    do {
      state.patchDirty = false;
      if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) {
        break;
      }
      const freshPatchMuse = resolvePatchMuse({ relayToken: state.token });
      if (!freshPatchMuse || freshPatchMuse.recipient !== state.recipient) {
        state.ws.close(4001, "unauthorized");
        break;
      }

      const result = claimPatch(freshPatchMuse);
      if (result.body["patch"] !== null && result.body["patch"] !== undefined) {
        safeSendJson(state.ws, {
          type: "patch",
          ...result.body,
        });
      }
    } while (state.patchDirty);
  } catch (err) {
    console.error("[relay-ws] pushPendingPatch failed:", err);
  } finally {
    state.pushingPatch = false;
  }
}

async function handleClientFrame(
  state: SocketState,
  rawText: string,
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    safeSendJson(state.ws, { type: "error", error: "invalid_json" });
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    safeSendJson(state.ws, { type: "error", error: "invalid_frame" });
    return;
  }

  const frame = parsed as Record<string, unknown>;
  const type = typeof frame.type === "string" ? frame.type : "";
  const id = typeof frame.id === "string" ? frame.id : undefined;
  const withId = (obj: Record<string, unknown>): Record<string, unknown> =>
    id !== undefined ? { ...obj, id } : obj;

  if (type === "ping") {
    updateOptionalClaimHeaders(state, frame);
    const freshMuse = refreshMuseOrClose(state);
    if (!freshMuse) return;
    recordClaimHeartbeat(
      freshMuse,
      state.claimHeaders.relayVersion,
      state.claimHeaders.patchSeq,
      false,
    );
    safeSendJson(
      state.ws,
      withId({
        type: "pong",
        server_time: new Date().toISOString(),
      }),
    );
    return;
  }

  if (type === "claim_message") {
    updateOptionalClaimHeaders(state, frame);
    if (isRelayShuttingDown()) {
      safeSendJson(
        state.ws,
        withId({
          type: "error",
          status: 503,
          error: "server_shutting_down",
        }),
      );
      return;
    }
    const freshMuse = refreshMuseOrClose(state);
    if (!freshMuse) return;
    const payload = claimMessage(freshMuse, state.claimHeaders, state.baseUrl);
    safeSendJson(state.ws, withId({ type: "message", ...payload }));
    return;
  }

  if (type === "submit_result") {
    const freshMuse = refreshMuseOrClose(state);
    if (!freshMuse) return;
    const bodyObj = { ...frame };
    delete bodyObj.type;
    delete bodyObj.id;
    try {
      const res = await submitResult(freshMuse, bodyObj);
      safeSendJson(
        state.ws,
        withId({
          type: "submit_result_ack",
          status: res.status,
          body: res.body,
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "internal_error";
      const status =
        message.includes("must be") ||
        message.includes("must stay") ||
        message.includes("is required") ||
        message.startsWith("Unknown ")
          ? 400
          : 500;
      safeSendJson(
        state.ws,
        withId({
          type: "submit_result_ack",
          status,
          body: { error: message },
        }),
      );
    }
    return;
  }

  if (type === "claim_patch") {
    updateOptionalClaimHeaders(state, frame);
    if (isRelayShuttingDown()) {
      safeSendJson(
        state.ws,
        withId({
          type: "error",
          status: 503,
          error: "server_shutting_down",
        }),
      );
      return;
    }
    const freshPatchMuse = resolvePatchMuse({ relayToken: state.token });
    if (!freshPatchMuse || freshPatchMuse.recipient !== state.recipient) {
      state.ws.close(4001, "unauthorized");
      return;
    }
    const res = claimPatch(freshPatchMuse);
    safeSendJson(
      state.ws,
      withId({
        type: "patch",
        status: res.status,
        ...res.body,
      }),
    );
    return;
  }

  if (type === "submit_patch_result") {
    const freshPatchMuse = resolvePatchMuse({ relayToken: state.token });
    if (!freshPatchMuse || freshPatchMuse.recipient !== state.recipient) {
      state.ws.close(4001, "unauthorized");
      return;
    }
    const bodyObj = { ...frame };
    delete bodyObj.type;
    delete bodyObj.id;
    try {
      const res = submitPatchResult(freshPatchMuse, bodyObj);
      safeSendJson(
        state.ws,
        withId({
          type: "submit_patch_result_ack",
          status: res.status,
          body: res.body,
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      const status =
        message.includes("must be") ||
        message.includes("is required") ||
        message.includes("Unknown ")
          ? 400
          : 500;
      safeSendJson(
        state.ws,
        withId({
          type: "submit_patch_result_ack",
          status,
          body: { error: message },
        }),
      );
    }
    return;
  }

  safeSendJson(
    state.ws,
    withId({ type: "error", error: "unknown_message_type" }),
  );
}

/**
 * Attaches the Muse WebSocket endpoint (`GET /functions/v1/ws`) to the HTTP
 * server, sharing `x-relay-token` authentication, the 401 flood limiter,
 * `relayEvents` instant push, and 2-phase graceful shutdown.
 */
export function attachRelayWebSocket(server: HttpServer): void {
  if (wssInstance) return;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
  });
  wssInstance = wss;

  keepaliveTimer = setInterval(() => {
    for (const state of activeSockets) {
      if (!state.isAlive) {
        state.ws.terminate();
        continue;
      }
      state.isAlive = false;
      try {
        state.ws.ping();
      } catch {
        state.ws.terminate();
      }
    }
  }, WS_KEEPALIVE_INTERVAL_MS);
  keepaliveTimer.unref();

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== WS_PATH) {
      socket.destroy();
      return;
    }

    if (isRelayShuttingDown()) {
      writeUpgradeHttpError(
        socket,
        503,
        "Service Unavailable",
        "server_shutting_down",
      );
      return;
    }

    const token = readSingleHeader(req.headers, "x-relay-token");
    const muse = resolveMuse(token);
    if (!muse || !token) {
      const limited = recordAuthFailureAndCheckLimit(getUpgradeClientIp(req));
      if (limited) {
        writeUpgradeHttpError(
          socket,
          429,
          "Too Many Requests",
          "too_many_requests",
        );
      } else {
        writeUpgradeHttpError(socket, 401, "Unauthorized", "unauthorized");
      }
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const claimHeaders = parseClaimHeaders(req.headers);
      const baseUrl = inferUpgradeBaseUrl(req);

      const state: SocketState = {
        ws,
        isAlive: true,
        token,
        recipient: muse.recipient,
        baseUrl,
        claimHeaders,
        pushingMessage: false,
        messageDirty: false,
        pushingPatch: false,
        patchDirty: false,
        cleanup: () => {},
      };

      const unsubMsg = relayEvents.onMessageQueued(muse.recipient, () => {
        pushPendingMessage(state);
      });
      const unsubPatch = relayEvents.onPatchQueued(muse.recipient, () => {
        pushPendingPatch(state);
      });
      const unsubShutdown = relayEvents.onRelayShutdown(() => {
        safeSendJson(ws, {
          type: "shutting_down",
          server_time: new Date().toISOString(),
        });
      });

      state.cleanup = () => {
        unsubMsg();
        unsubPatch();
        unsubShutdown();
        activeSockets.delete(state);
      };

      activeSockets.add(state);

      ws.on("pong", () => {
        state.isAlive = true;
      });

      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          safeSendJson(ws, {
            type: "error",
            error: "binary_frames_not_supported",
          });
          return;
        }
        const text =
          typeof data === "string" ? data : Buffer.from(data as Buffer).toString("utf8");
        void handleClientFrame(state, text);
      });

      ws.on("close", () => {
        state.cleanup();
      });

      ws.on("error", () => {
        state.cleanup();
      });

      safeSendJson(ws, {
        type: "welcome",
        recipient: muse.recipient,
        server_time: new Date().toISOString(),
      });

      // Drain any pending work immediately (also stamps initial heartbeat).
      pushPendingMessage(state);
      pushPendingPatch(state);
    });
  });
}

/**
 * Closes all active relay WebSocket connections and stops the keepalive timer
 * during phase-2 server shutdown.
 */
export function closeRelayWebSockets(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  for (const state of activeSockets) {
    try {
      state.ws.close(1001, "server_shutting_down");
    } catch {
      state.ws.terminate();
    }
    state.cleanup();
  }
  if (wssInstance) {
    try {
      wssInstance.close();
    } catch {
      // ignore close errors
    }
    wssInstance = null;
  }
}
