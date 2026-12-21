import { randomUUID } from "node:crypto";
import { json, type Express } from "express";
import { getOwnerAuth, isMuseApiWorkspace, requireAdminAuth } from "./auth.js";
import { muse2apiConfig } from "./muse2apiConfig.js";

const MAX_REPLY_BYTES = 2 * 1024 * 1024;
const THREAD_TTL_MS = 60 * 60 * 1000;
const MAX_THREADS = 256;
const THREAD_URL = /^https:\/\/muse\.ai\/threads?\/[\w-]{1,128}\/?$/i;

interface ChatThread {
  sessionId: string;
  upstreamThread: string;
  expiresAt: number;
}

async function readReply(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let received = 0;
  let pending = "";
  let reply = "";
  let finished = false;
  let thread: string | null = null;

  function readLine(line: string) {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      finished = true;
      return;
    }
    if (!data) return;
    const event = JSON.parse(data);
    if (!event || typeof event !== "object" || event.error) throw new Error("Invalid Muse2API event");
    if (typeof event.thread === "string" && THREAD_URL.test(event.thread)) thread = event.thread;
    const choice = event.choices?.[0];
    const content = choice?.delta?.content ?? choice?.message?.content;
    if (typeof content === "string") reply += content;
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_REPLY_BYTES) throw new Error("Muse2API reply exceeded limit");
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) readLine(line);
    }
    readLine(pending + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (!finished || !reply.trim()) throw new Error("Incomplete Muse2API reply");
  return { reply, thread };
}

export function mountMuse2api(app: Express): void {
  const threads = new Map<string, ChatThread>();
  const busySessions = new Set<string>();

  app.post("/api/muse2api/chat", requireAdminAuth, json({ limit: "64kb" }), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const auth = getOwnerAuth(req);
    if (auth.apiMode !== "muse2api" || auth.actorId !== auth.userId || !isMuseApiWorkspace(auth.userId)) {
      res.status(403).json({ error: "muse2api_session_required" });
      return;
    }
    if (!muse2apiConfig) {
      res.status(503).json({ error: "muse2api_unconfigured" });
      return;
    }

    const { message, conversationId } = req.body ?? {};
    const prompt = typeof message === "string" ? message.trim() : "";
    if (!prompt || prompt.length > 12000 || (conversationId != null && typeof conversationId !== "string")) {
      res.status(400).json({ error: "invalid_muse2api_message" });
      return;
    }

    const now = Date.now();
    for (const [id, thread] of threads) {
      if (thread.expiresAt <= now) threads.delete(id);
    }
    const current = conversationId == null ? undefined : threads.get(conversationId);
    if (conversationId != null && current?.sessionId !== auth.sessionId) {
      res.status(404).json({ error: "muse2api_conversation_not_found" });
      return;
    }
    if (busySessions.has(auth.sessionId)) {
      res.status(409).json({ error: "muse2api_conversation_busy" });
      return;
    }

    const { endpoint, apiKey, accountId } = muse2apiConfig;
    const abort = new AbortController();
    const disconnect = () => abort.abort();
    res.once("close", disconnect);
    busySessions.add(auth.sessionId);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...(accountId ? { "X-Account-ID": accountId } : {}),
        },
        body: JSON.stringify({
          model: "muse-chat",
          messages: [{ role: "user", content: prompt }],
          stream: true,
          thread: current?.upstreamThread ?? null,
        }),
        redirect: "error",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(180_000)]),
      });
      if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
        await response.body?.cancel();
        res.status(response.status === 429 ? 429 : 502).json({ error: "muse2api_upstream_failed" });
        return;
      }

      const { reply, thread } = await readReply(response.body);
      const upstreamThread = thread ?? current?.upstreamThread;
      const id = upstreamThread ? (conversationId ?? randomUUID()) : null;
      if (id && upstreamThread) {
        threads.delete(id);
        threads.set(id, { sessionId: auth.sessionId, upstreamThread, expiresAt: Date.now() + THREAD_TTL_MS });
        if (threads.size > MAX_THREADS) {
          const oldest = threads.keys().next().value;
          if (oldest) threads.delete(oldest);
        }
      }
      res.json({ reply, conversationId: id });
    } catch {
      if (!res.destroyed) res.status(502).json({ error: "muse2api_upstream_failed" });
    } finally {
      res.off("close", disconnect);
      busySessions.delete(auth.sessionId);
    }
  });
}
