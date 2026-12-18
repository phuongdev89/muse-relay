import type { Server as HttpServer, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { relayEvents } from "../events.js";
import {
  listPendingPatchIdsForRecipient,
  resolvePatchMuse,
  submitPatchResult,
} from "./patches.js";
import {
  listPendingMessageIdsForRecipient,
  recordClaimHeartbeat,
  resolveMuse,
  submitResult,
  type ResolvedMuse,
} from "./queue.js";
import {
  isRelayShuttingDown,
  logRelayEvent,
  parseClaimHeaders,
  parseMuseIdFromHeaders,
  parseResultMetaHeaders,
  readSingleHeader,
  recordAuthFailureAndCheckLimit,
} from "./routes.js";
import { normalizeResultMetaValue, parseMuseIdHeader } from "./validation.js";
import { recordReportedStatus } from "./progress.js";

const WS_PATH = "/functions/v1/ws";
const WS_MAX_PAYLOAD_BYTES = 1024 * 1024;
const WS_KEEPALIVE_INTERVAL_MS = 30_000;
const WS_MAX_BELL_BATCH = 50;

interface SocketState {
  ws: WebSocket;
  isAlive: boolean;
  token: string;
  recipient: string;
  museId: string | null;
  claimHeaders: { relayVersion: string | null; patchSeq: number | null };
  resultMeta: { workerChatId: string | null; runnerId: string | null };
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

function recordPingTelemetry(
  state: SocketState,
  frame: Record<string, unknown>,
): boolean {
  const muse = refreshMuseOrClose(state);
  if (!muse) return false;
  updateOptionalClaimHeaders(state, frame);
  recordClaimHeartbeat(
    muse,
    state.claimHeaders.relayVersion,
    state.claimHeaders.patchSeq,
    false,
    state.museId,
  );
  try {
    recordReportedStatus(muse.id, frame);
  } catch (err) {
    console.error("[relay-ws] status telemetry failed:", err);
  }
  return true;
}

function emitBellFrame(
  state: SocketState,
  kind: "message" | "patch",
  id: string,
): void {
  if (kind === "message") {
    safeSendJson(state.ws, {
      type: "message_available",
      recipient: state.recipient,
      message_id: id,
    });
    return;
  }
  safeSendJson(state.ws, {
    type: "patch_available",
    recipient: state.recipient,
    patch_id: id,
  });
}

function sendBell(
  state: SocketState,
  kind: "message" | "patch",
  id: string,
): void {
  if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
  if (!refreshMuseOrClose(state)) return;
  emitBellFrame(state, kind, id);
}

function sendPendingBellsBatch(
  state: SocketState,
  items: Array<{ kind: "message" | "patch"; id: string }>,
  offset = 0,
): void {
  if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
  if (offset >= items.length) return;
  if (!refreshMuseOrClose(state)) return;

  const end = Math.min(items.length, offset + WS_MAX_BELL_BATCH);
  for (let i = offset; i < end; i++) {
    if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
    const item = items[i]!;
    emitBellFrame(state, item.kind, item.id);
  }

  if (end < items.length) {
    setImmediate(() => sendPendingBellsBatch(state, items, end));
  }
}

function sendPendingBellsOnConnect(state: SocketState): void {
  if (isRelayShuttingDown() || state.ws.readyState !== WebSocket.OPEN) return;
  try {
    const items: Array<{ kind: "message" | "patch"; id: string }> = [
      ...listPendingMessageIdsForRecipient(state.recipient).map((id) => ({
        kind: "message" as const,
        id,
      })),
      ...listPendingPatchIdsForRecipient(state.recipient).map((id) => ({
        kind: "patch" as const,
        id,
      })),
    ];
    if (items.length > 0) {
      sendPendingBellsBatch(state, items);
    }
  } catch (err) {
    console.error("[relay-ws] sendPendingBellsOnConnect failed:", err);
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
    if (!recordPingTelemetry(state, frame)) return;
    safeSendJson(
      state.ws,
      withId({
        type: "pong",
        server_time: new Date().toISOString(),
      }),
    );
    return;
  }

  if (type === "submit_result") {
    const freshMuse = refreshMuseOrClose(state);
    if (!freshMuse) return;
    const bodyObj = { ...frame };
    delete bodyObj.type;
    delete bodyObj.id;
    const frameWorkerChatId = normalizeResultMetaValue(bodyObj.worker_chat_id);
    const frameRunnerId = normalizeResultMetaValue(bodyObj.runner_id);
    let frameMuseId: string | null = state.museId;
    if ("muse_id" in bodyObj) {
      const parsedFrameMuseId = parseMuseIdHeader(bodyObj.muse_id);
      if (!parsedFrameMuseId.ok) {
        safeSendJson(
          state.ws,
          withId({
            type: "submit_result_ack",
            status: 400,
            body: { error: parsedFrameMuseId.error },
          }),
        );
        return;
      }
      frameMuseId = parsedFrameMuseId.museId;
    }
    delete bodyObj.worker_chat_id;
    delete bodyObj.runner_id;
    delete bodyObj.muse_id;
    const meta = {
      workerChatId: frameWorkerChatId ?? state.resultMeta.workerChatId,
      runnerId: frameRunnerId ?? state.resultMeta.runnerId,
      museId: frameMuseId,
    };
    try {
      const res = await submitResult(freshMuse, bodyObj, meta);
      if (
        frameMuseId ||
        res.body?.status === "progress" ||
        res.body?.status === "notify"
      ) {
        logRelayEvent("ws_submit_result", {
          recipient: freshMuse.recipient,
          muse_id: frameMuseId,
          http_status: res.status,
          result_status: res.body?.status ?? null,
          message_id: res.body?.message_id ?? null,
        });
      }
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
 * `relayEvents` pure bell notifications (`message_available` / `patch_available`
 * without claiming), and 2-phase graceful shutdown.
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

    const parsedMuseId = parseMuseIdFromHeaders(req.headers);
    if (!parsedMuseId.ok) {
      writeUpgradeHttpError(socket, 400, "Bad Request", parsedMuseId.error);
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const claimHeaders = parseClaimHeaders(req.headers);
      const resultMeta = parseResultMetaHeaders(req.headers);

      const state: SocketState = {
        ws,
        isAlive: true,
        token,
        recipient: muse.recipient,
        museId: parsedMuseId.museId,
        claimHeaders,
        resultMeta,
        cleanup: () => {},
      };

      const unsubMsg = relayEvents.onMessageQueued(
        muse.recipient,
        (messageId) => {
          sendBell(state, "message", messageId);
        },
      );
      const unsubPatch = relayEvents.onPatchQueued(
        muse.recipient,
        (patchId) => {
          sendBell(state, "patch", patchId);
        },
      );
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

      // ws automatically answers control pings with a native pong.
      // Some clients carry telemetry in that ping's payload instead of a message.
      ws.on("ping", (data: Buffer) => {
        let frame: unknown;
        try {
          frame = JSON.parse(data.toString("utf8"));
        } catch {
          return;
        }
        if (!frame || typeof frame !== "object" || Array.isArray(frame)) return;
        recordPingTelemetry(state, frame as Record<string, unknown>);
      });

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

      recordClaimHeartbeat(
        muse,
        claimHeaders.relayVersion,
        claimHeaders.patchSeq,
        false,
        parsedMuseId.museId,
      );
      if (parsedMuseId.museId) {
        logRelayEvent("ws_connect", {
          recipient: muse.recipient,
          muse_id: parsedMuseId.museId,
        });
      }

      // Ring bells for any pending messages/patches without claiming them.
      sendPendingBellsOnConnect(state);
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
