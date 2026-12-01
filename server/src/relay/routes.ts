import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { IncomingHttpHeaders } from "node:http";
import { relayEvents } from "../events.js";
import { claimPatch, resolvePatchMuse, submitPatchResult } from "./patches.js";
import { claimMessage, resolveMuse, submitResult } from "./queue.js";

const RELAY_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-relay-token, x-patch-token, x-relay-version, x-patch-seq",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const AUTH_FLOOD_WINDOW_MS = 60_000;
const AUTH_FLOOD_MAX_FAILURES = 30;
const MAX_LONG_POLL_SECONDS = 25;
const failedAuthByIp = new Map<string, number[]>();

let shuttingDown = false;

/** Returns true once graceful relay shutdown has begun. */
export function isRelayShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Transitions the relay HTTP & WebSocket endpoints into graceful shutdown mode:
 * `claim_message`, `claim_patch`, and new WS claims immediately reject with
 * 503 `{ error: "server_shutting_down" }`, wakes any active long-poll waiters,
 * while `submit_result` and `submit_patch_result` keep accepting in-flight
 * completions during the grace window.
 */
export function beginRelayShutdown(): void {
  shuttingDown = true;
  relayEvents.emitRelayShutdown();
}

function setCorsHeaders(res: Response): void {
  for (const [k, v] of Object.entries(RELAY_CORS_HEADERS)) {
    res.setHeader(k, v);
  }
}

function sendJson(res: Response, status: number, body: unknown): void {
  if (res.writableEnded) return;
  setCorsHeaders(res);
  res.status(status).json(body);
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

/**
 * Records an unauthorized attempt from `ip` and returns true when the per-IP
 * flood limit (>30 failures per 60s) is exceeded.
 */
export function recordAuthFailureAndCheckLimit(ip: string): boolean {
  const nowMs = Date.now();
  const cutoff = nowMs - AUTH_FLOOD_WINDOW_MS;

  if (failedAuthByIp.size > 1024) {
    for (const [key, stamps] of failedAuthByIp) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        failedAuthByIp.delete(key);
      } else {
        failedAuthByIp.set(key, fresh);
      }
    }
  }

  const existing = failedAuthByIp.get(ip) ?? [];
  const recent = existing.filter((t) => t > cutoff);
  recent.push(nowMs);
  failedAuthByIp.set(ip, recent);

  return recent.length > AUTH_FLOOD_MAX_FAILURES;
}

export function readSingleHeader(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const val = headers[name.toLowerCase()];
  if (typeof val === "string") return val;
  if (Array.isArray(val)) return val[0];
  return undefined;
}

export function parseClaimHeaders(headers: IncomingHttpHeaders): {
  relayVersion: string | null;
  patchSeq: number | null;
} {
  const rawVerHeader = (readSingleHeader(headers, "x-relay-version") ?? "").trim();
  const relayVersion = /^[0-9A-Za-z._+-]{1,64}$/.test(rawVerHeader)
    ? rawVerHeader
    : null;

  const rawSeqHeader = (readSingleHeader(headers, "x-patch-seq") ?? "").trim();
  const parsedSeq = /^\d{1,7}$/.test(rawSeqHeader) ? Number(rawSeqHeader) : NaN;
  const patchSeq =
    Number.isInteger(parsedSeq) && parsedSeq >= 0 ? parsedSeq : null;

  return { relayVersion, patchSeq };
}

function parseJsonBody(
  req: Request,
): { ok: true; value: unknown } | { ok: false } {
  if (typeof req.body === "string") {
    const trimmed = req.body.trim();
    if (!trimmed) return { ok: true, value: {} };
    try {
      return { ok: true, value: JSON.parse(trimmed) };
    } catch {
      return { ok: false };
    }
  }
  if (req.body !== undefined) {
    return { ok: true, value: req.body };
  }
  return { ok: false };
}

function parseWaitSeconds(bodyValue: unknown): number {
  if (!bodyValue || typeof bodyValue !== "object" || Array.isArray(bodyValue)) {
    return 0;
  }
  const obj = bodyValue as Record<string, unknown>;
  const raw = obj.wait_seconds ?? obj.wait;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(MAX_LONG_POLL_SECONDS, Math.floor(raw));
}

function rejectNonPost(req: Request, res: Response): boolean {
  if (req.method === "OPTIONS") {
    setCorsHeaders(res);
    res.status(204).end();
    return true;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }
  return false;
}

function sendUnauthorized(req: Request, res: Response): void {
  const limited = recordAuthFailureAndCheckLimit(getClientIp(req));
  if (limited) {
    sendJson(res, 429, { error: "too_many_requests" });
    return;
  }
  sendJson(res, 401, { error: "unauthorized" });
}

/**
 * Shared long-poll loop for `claim_message` and `claim_patch`: tries an
 * immediate claim, and when `waitSeconds > 0` holds the response until an
 * event fires on `waitForEvent` or the deadline elapses.
 */
async function handleLongPollClaim(
  res: Response,
  waitSeconds: number,
  tryClaim: () => { hit: boolean; status: number; body: Record<string, unknown> },
  waitForEvent: (timeoutMs: number, signal: AbortSignal) => Promise<boolean>,
): Promise<void> {
  const first = tryClaim();
  if (first.hit || waitSeconds <= 0 || shuttingDown) {
    sendJson(res, first.status, first.body);
    return;
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      ac.abort();
    }
  };
  res.on("close", onClose);

  try {
    const deadlineMs = Date.now() + waitSeconds * 1000;
    while (!ac.signal.aborted && !res.writableEnded) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        sendJson(res, first.status, first.body);
        return;
      }

      const woken = await waitForEvent(remainingMs, ac.signal);
      if (ac.signal.aborted || res.writableEnded) {
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, { error: "server_shutting_down" });
        return;
      }

      const next = tryClaim();
      if (next.hit || !woken) {
        sendJson(res, next.status, next.body);
        return;
      }
    }
  } finally {
    res.removeListener("close", onClose);
  }
}

/**
 * Mounts the 4 Muse black-box HTTP endpoints under `/functions/v1`:
 * - `POST /functions/v1/claim_message` (supports optional `wait_seconds: 0..25`)
 * - `POST /functions/v1/submit_result`
 * - `POST /functions/v1/claim_patch` (supports optional `wait_seconds: 0..25`)
 * - `POST /functions/v1/submit_patch_result`
 */
export function mountRelayRoutes(app: Express): void {
  const router = express.Router();

  router.use(express.text({ type: "*/*", limit: "2mb" }));

  router.all("/claim_message", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;
    if (shuttingDown) {
      sendJson(res, 503, { error: "server_shutting_down" });
      return;
    }

    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    try {
      const headers = parseClaimHeaders(req.headers);
      const parsedBody = parseJsonBody(req);
      const waitSeconds = parsedBody.ok ? parseWaitSeconds(parsedBody.value) : 0;

      await handleLongPollClaim(
        res,
        waitSeconds,
        () => {
          const payload = claimMessage(muse, headers);
          return {
            hit: payload["message"] !== null && payload["message"] !== undefined,
            status: 200,
            body: payload,
          };
        },
        (timeoutMs, signal) =>
          relayEvents.waitForRecipientMessage(muse.recipient, timeoutMs, signal),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "internal_error";
      sendJson(res, 500, { error: message });
    }
  });

  router.all("/submit_result", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;

    const muse = resolveMuse(readSingleHeader(req.headers, "x-relay-token"));
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    try {
      const parsedBody = parseJsonBody(req);
      const bodyValue = parsedBody.ok ? parsedBody.value : null;
      const result = await submitResult(muse, bodyValue);
      sendJson(res, result.status, result.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "internal_error";
      const status =
        message.includes("must be") ||
        message.includes("must stay") ||
        message.includes("is required") ||
        message.startsWith("Unknown ")
          ? 400
          : 500;
      sendJson(res, status, { error: message });
    }
  });

  router.all("/claim_patch", async (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;
    if (shuttingDown) {
      sendJson(res, 503, { error: "server_shutting_down" });
      return;
    }

    const muse = resolvePatchMuse({
      patchToken: readSingleHeader(req.headers, "x-patch-token"),
      relayToken: readSingleHeader(req.headers, "x-relay-token"),
    });
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    try {
      const parsedBody = parseJsonBody(req);
      const waitSeconds = parsedBody.ok ? parseWaitSeconds(parsedBody.value) : 0;

      await handleLongPollClaim(
        res,
        waitSeconds,
        () => {
          const result = claimPatch(muse);
          return {
            hit:
              result.body["patch"] !== null &&
              result.body["patch"] !== undefined,
            status: result.status,
            body: result.body,
          };
        },
        (timeoutMs, signal) =>
          relayEvents.waitForRecipientPatch(muse.recipient, timeoutMs, signal),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      sendJson(res, 500, { error: message });
    }
  });

  router.all("/submit_patch_result", (req: Request, res: Response) => {
    if (rejectNonPost(req, res)) return;

    const muse = resolvePatchMuse({
      patchToken: readSingleHeader(req.headers, "x-patch-token"),
      relayToken: readSingleHeader(req.headers, "x-relay-token"),
    });
    if (!muse) {
      sendUnauthorized(req, res);
      return;
    }

    const parsedBody = parseJsonBody(req);
    if (!parsedBody.ok) {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    try {
      const result = submitPatchResult(muse, parsedBody.value);
      sendJson(res, result.status, result.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      const status =
        message.includes("must be") ||
        message.includes("is required") ||
        message.includes("Unknown ")
          ? 400
          : 500;
      sendJson(res, status, { error: message });
    }
  });

  router.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (res.headersSent) return;
      const errObj = err as { type?: unknown; status?: unknown } | null;
      if (errObj?.type === "entity.too.large" || errObj?.status === 413) {
        sendJson(res, 413, { error: "payload_too_large" });
        return;
      }
      if (err instanceof SyntaxError && errObj?.status === 400) {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }
      sendJson(res, 500, { error: "internal_error" });
    },
  );

  app.use("/functions/v1", router);
}
