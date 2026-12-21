import type { Response } from "express";

const SSE_KEEPALIVE_INTERVAL_MS = 15_000;

interface SseStream {
  writeEvent: (event: string, data: unknown) => void;
  isClosed: () => boolean;
  close: () => void;
}

/**
 * Configures HTTP headers for Server-Sent Events, sends periodic keepalive
 * comments, and cleans up resources on completion or client disconnect.
 */
export function openSseStream(
  res: Response,
  opts?: { onClientDisconnect?: () => void; keepaliveIntervalMs?: number },
): SseStream {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  let closed = false;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

  const cleanup = (notifyDisconnect: boolean): void => {
    const wasClosed = closed;
    closed = true;
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
    if (!wasClosed && notifyDisconnect) {
      opts?.onClientDisconnect?.();
    }
  };

  // Listen on `res` rather than `req`: in Node 22+, `req` emits `close` as soon
  // as `express.json()` finishes reading the POST body, before work finishes.
  res.on("close", () => {
    cleanup(!res.writableEnded);
  });
  res.on("error", () => {
    cleanup(true);
  });

  const writeRaw = (chunk: string): void => {
    if (closed || res.writableEnded || res.destroyed) return;
    try {
      res.write(chunk);
    } catch {
      cleanup(true);
    }
  };

  const writeEvent = (event: string, data: unknown): void => {
    writeRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  keepaliveTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) {
      cleanup(!res.writableEnded);
      return;
    }
    writeRaw(": keepalive\n\n");
  }, opts?.keepaliveIntervalMs ?? SSE_KEEPALIVE_INTERVAL_MS);

  const close = (): void => {
    const shouldEnd = !closed && !res.writableEnded && !res.destroyed;
    cleanup(false);
    if (shouldEnd) {
      try {
        res.end();
      } catch {
        // Ignore socket errors during final SSE close
      }
    }
  };

  return {
    writeEvent,
    isClosed: () => closed || res.writableEnded || res.destroyed,
    close,
  };
}
