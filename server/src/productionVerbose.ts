import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import type { Express } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db, dbPath } from "./db.js";

export const MAX_VERBOSE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_VERBOSE_ROTATED_FILES = 5;
const MAX_VERBOSE_READ_BYTES = 10 * 1024 * 1024;
const MAX_FINGERPRINT_ENTRIES = 500;

const fingerprints = new Map<string, string>();
let legacyCleaned = false;

function getProjectVerbosePath(projectId: string): string {
  return path.join(path.dirname(dbPath), "studio-projects", projectId, "verbose.jsonl");
}

function getDebugLogPath(): string {
  return path.join(path.dirname(dbPath), "logs", "debug.jsonl");
}

function rotateJsonlFile(filePath: string): void {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);

  const oldest = path.join(dir, `${base}.${MAX_VERBOSE_ROTATED_FILES}${ext}`);
  rmSync(oldest, { force: true });

  for (let i = MAX_VERBOSE_ROTATED_FILES - 1; i >= 1; i--) {
    const src = path.join(dir, `${base}.${i}${ext}`);
    const dst = path.join(dir, `${base}.${i + 1}${ext}`);
    if (existsSync(src)) {
      renameSync(src, dst);
    }
  }

  if (existsSync(filePath)) {
    renameSync(filePath, path.join(dir, `${base}.1${ext}`));
  }
}

function appendRotatingJsonl(filePath: string, record: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const line = `${JSON.stringify(record)}\n`;
  const lineBytes = Buffer.byteLength(line, "utf8");

  let currentSize = 0;
  try {
    currentSize = statSync(filePath).size;
  } catch {
    currentSize = 0;
  }

  if (currentSize > 0 && currentSize + lineBytes > MAX_VERBOSE_FILE_BYTES) {
    rotateJsonlFile(filePath);
  }

  appendFileSync(filePath, line, { encoding: "utf8", mode: 0o600 });
}

function listRotatingJsonlFiles(filePath: string): string[] {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const files: string[] = [];

  for (let i = MAX_VERBOSE_ROTATED_FILES; i >= 1; i--) {
    const rotated = path.join(dir, `${base}.${i}${ext}`);
    if (existsSync(rotated)) {
      files.push(rotated);
    }
  }
  if (existsSync(filePath)) {
    files.push(filePath);
  }
  return files;
}

function readTailBounded(files: string[], maxBytes: number): string {
  const chunks: string[] = [];
  let remaining = maxBytes;

  for (let i = files.length - 1; i >= 0 && remaining > 0; i--) {
    const file = files[i]!;
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      continue;
    }
    if (size <= 0) continue;

    const toRead = Math.min(size, remaining);
    const offset = size - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    const fd = openSync(file, "r");
    try {
      let totalRead = 0;
      while (totalRead < toRead) {
        const bytesRead = readSync(fd, buf, totalRead, toRead - totalRead, offset + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      let slice = buf.subarray(0, totalRead);
      if (offset > 0) {
        const firstNewlineByte = slice.indexOf(0x0a);
        if (firstNewlineByte >= 0) {
          slice = slice.subarray(firstNewlineByte + 1);
        } else {
          // Single line exceeds remaining budget; advance past any mid-codepoint continuation bytes.
          let start = 0;
          while (start < slice.length && (slice[start]! & 0xc0) === 0x80) {
            start++;
          }
          slice = slice.subarray(start);
        }
      }
      chunks.unshift(slice.toString("utf8"));
      remaining -= totalRead;
    } finally {
      closeSync(fd);
    }
  }

  return chunks.join("");
}

/**
 * Drops any legacy `verbose_*` triggers and obsolete verbose DB tables so
 * debug/verbose logs never accumulate in SQLite.
 */
export function installProductionVerboseJournal(): void {
  if (legacyCleaned) return;
  try {
    const triggers = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'verbose\\_%' ESCAPE '\\'",
      )
      .all() as Array<{ name: string }>;
    for (const trg of triggers) {
      db.exec(`DROP TRIGGER IF EXISTS "${trg.name.replace(/"/g, "\"\"")}"`);
    }
    db.exec("DROP TABLE IF EXISTS relay_verbose_details");
    db.exec("DROP TABLE IF EXISTS relay_production_verbose");
  } catch (err) {
    console.error("[production-verbose] legacy cleanup failed:", err);
  }
  legacyCleaned = true;
}

/** Retained as a no-op for caller compatibility; logs are written directly to rotating JSONL files. */
export function flushProductionVerboseJournal(): void {
  // No-op: verbose logs no longer buffer in SQLite.
}

export function appendDebugVerbose(record: unknown): void {
  appendRotatingJsonl(getDebugLogPath(), record);
}

export function appendProductionVerbose(projectId: string, record: unknown): void {
  const project = db
    .prepare("SELECT owner_id FROM relay_tool_projects WHERE id = ?")
    .get(projectId) as { owner_id: string } | undefined;
  if (!project) return;
  appendRotatingJsonl(getProjectVerbosePath(projectId), record);
}

export function linkProductionExchange(
  conversationId: string,
  ownerId: string,
  messageId: string,
  exchangeId: unknown,
): void {
  if (typeof exchangeId !== "string" || !/^[a-f0-9-]{36}$/i.test(exchangeId)) return;
  const project = db
    .prepare(
      "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
    )
    .get(conversationId, ownerId) as { project_id: string } | undefined;
  if (project) {
    appendProductionVerbose(project.project_id, {
      ts: new Date().toISOString(),
      type: "message_link",
      conversationId,
      messageId,
      exchangeId,
    });
  }
}

export function recordProductionMessageExchange(
  messageId: string,
  ownerId: string,
  type: string,
  payload: unknown,
): void {
  try {
    const manager = db
      .prepare(
        `SELECT cm.project_id, cm.conversation_id
         FROM relay_cinema_managers cm JOIN relay_messages m ON m.owner_id = cm.owner_id
         WHERE cm.owner_id = ? AND m.id = ? AND
           (json_extract(m.params, '$.thread_id') IN (cm.conversation_id, cm.group_id)
           OR m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = cm.group_id))
         LIMIT 1`,
      )
      .get(ownerId, messageId) as
      | { project_id: string; conversation_id: string }
      | undefined;
    if (manager) {
      appendProductionVerbose(manager.project_id, {
        ts: new Date().toISOString(),
        type,
        conversationId: manager.conversation_id,
        messageId,
        payload,
      });
    }
  } catch (error) {
    console.error("[production-verbose]", error);
  }
}

export function captureProductionConversation(conversationId: string, ownerId: string) {
  const manager = db
    .prepare(
      "SELECT project_id, group_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
    )
    .get(conversationId, ownerId) as
    | { project_id: string; group_id: string }
    | undefined;
  if (!manager) return null;

  const requests = db
    .prepare(
      `SELECT m.*, r.id AS result_id, r.status AS result_status, r.output AS result_output,
              r.error AS result_error, r.created_at AS result_created_at
       FROM relay_messages m LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
       WHERE m.owner_id = ? AND
         (json_extract(m.params, '$.thread_id') IN (?, ?)
          OR m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = ? AND owner_id = ?))
       ORDER BY m.created_at, m.id`,
    )
    .all(ownerId, conversationId, manager.group_id, manager.group_id, ownerId);
  const chat = db
    .prepare(
      "SELECT * FROM relay_openai_messages WHERE conversation_id = ? AND owner_id = ? ORDER BY created_at, id",
    )
    .all(conversationId, ownerId);

  if (requests.length === 0 && chat.length === 0) {
    return null;
  }

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ requests, chat }))
    .digest("hex");
  if (fingerprints.get(conversationId) === fingerprint) {
    return null;
  }

  const record = {
    ts: new Date().toISOString(),
    type: "conversation_snapshot",
    conversationId,
    requests,
    chat,
  };
  appendProductionVerbose(manager.project_id, record);
  if (fingerprints.size >= MAX_FINGERPRINT_ENTRIES) {
    const oldestKey = fingerprints.keys().next().value;
    if (oldestKey !== undefined) fingerprints.delete(oldestKey);
  }
  fingerprints.set(conversationId, fingerprint);
  return record;
}

const MAX_EXCHANGES_RETURNED = 500;

async function scanJsonlFile(
  file: string,
  onLine: (line: string) => boolean | void,
): Promise<boolean> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (onLine(line) === false) return false;
    }
    return true;
  } finally {
    rl.close();
    stream.destroy();
  }
}

function lineContainsAny(line: string, needles: string[]): boolean {
  for (const needle of needles) {
    if (needle && line.includes(needle)) return true;
  }
  return false;
}

function parseMatchingEvent(
  line: string,
  conversationId: string,
): Record<string, unknown> | null {
  if (!line || !line.includes(conversationId) || line.includes('"conversation_snapshot"')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const ev = parsed as Record<string, unknown>;
  return ev.conversationId === conversationId ? ev : null;
}

async function readConversationExchangesFromFiles(
  projectId: string,
  conversationId: string,
  messageIds: Set<string>,
): Promise<Array<Record<string, unknown>>> {
  if (messageIds.size === 0) return [];
  const files = listRotatingJsonlFiles(getProjectVerbosePath(projectId));
  if (files.length === 0) return [];

  const msgNeedles = Array.from(messageIds);
  const matchedExchangeIds = new Set<string>();

  // Pass 1: discover exchangeIds linked to the target messageIds without retaining events in RAM.
  for (const file of files) {
    await scanJsonlFile(file, (line) => {
      if (!lineContainsAny(line, msgNeedles)) return;
      const ev = parseMatchingEvent(line, conversationId);
      if (!ev) return;
      if (
        typeof ev.messageId === "string" &&
        messageIds.has(ev.messageId) &&
        typeof ev.exchangeId === "string"
      ) {
        matchedExchangeIds.add(ev.exchangeId);
      }
    });
  }

  // Pass 2: collect only events matching messageIds or discovered exchangeIds, bounded to MAX_EXCHANGES_RETURNED.
  const targetNeedles = [...msgNeedles, ...matchedExchangeIds];
  const matched: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const keepGoing = await scanJsonlFile(file, (line) => {
      if (!lineContainsAny(line, targetNeedles)) return;
      const ev = parseMatchingEvent(line, conversationId);
      if (!ev) return;
      const matchesMsg = typeof ev.messageId === "string" && messageIds.has(ev.messageId);
      const matchesExch =
        typeof ev.exchangeId === "string" && matchedExchangeIds.has(ev.exchangeId);
      if (!matchesMsg && !matchesExch) return;

      matched.push(ev);
      if (matched.length >= MAX_EXCHANGES_RETURNED) return false;
    });
    if (!keepGoing) break;
  }

  return matched;
}

export function mountProductionVerbose(app: Express): void {
  installProductionVerboseJournal();

  app.get(
    "/api/conversations/:id/messages/:messageId/verbose",
    requireOwnerAuth,
    async (req, res) => {
      const id = String(req.params.id);
      const messageId = String(req.params.messageId);
      const ownerId = getOwnerAuth(req).userId;
      const conversation = db
        .prepare("SELECT group_id FROM relay_conversations WHERE id = ? AND owner_id = ?")
        .get(id, ownerId) as { group_id: string | null } | undefined;
      if (!conversation) {
        res.status(404).json({ error: "conversation_not_found" });
        return;
      }

      const dispatchLog = db
        .prepare(
          `SELECT job_ids_json
           FROM relay_project_dispatch_logs
           WHERE openai_message_id = ? AND conversation_id = ? AND owner_id = ?
           LIMIT 1`,
        )
        .get(messageId, id, ownerId) as { job_ids_json: string } | undefined;
      let groupedJobIds: string[] = [];
      if (dispatchLog?.job_ids_json) {
        try {
          const parsed = JSON.parse(dispatchLog.job_ids_json) as unknown;
          if (Array.isArray(parsed)) {
            groupedJobIds = parsed.filter((v): v is string => typeof v === "string" && v.length > 0);
          }
        } catch {
          groupedJobIds = [];
        }
      }

      const idPlaceholders =
        groupedJobIds.length > 0 ? groupedJobIds.map(() => "?").join(",") : null;
      const messages = db
        .prepare(
          `SELECT DISTINCT m.* FROM relay_messages m
           LEFT JOIN relay_group_posts gp ON gp.message_id = m.id AND gp.owner_id = m.owner_id
           WHERE m.owner_id = ? AND (
             m.id = ? OR gp.batch_id = ?
             ${idPlaceholders ? `OR m.id IN (${idPlaceholders})` : ""}
           ) AND (
             gp.group_id = ? OR json_extract(m.params, '$.thread_id') IN (?, ?)
             ${idPlaceholders ? `OR m.id IN (${idPlaceholders})` : ""}
           )`,
        )
        .all(
          ownerId,
          messageId,
          messageId,
          ...groupedJobIds,
          conversation.group_id,
          id,
          conversation.group_id,
          ...groupedJobIds,
        ) as Array<Record<string, unknown>>;

      const chat = db
        .prepare(
          "SELECT * FROM relay_openai_messages WHERE id = ? AND conversation_id = ? AND owner_id = ?",
        )
        .get(messageId, id, ownerId);
      if (!messages.length && !chat) {
        res.status(404).json({ error: "message_not_found" });
        return;
      }

      const ids = Array.from(
        new Set([messageId, ...groupedJobIds, ...messages.map((message) => String(message.id))]),
      );
      const placeholders = ids.map(() => "?").join(",");
      const results = db
        .prepare(`SELECT * FROM relay_results WHERE owner_id = ? AND message_id IN (${placeholders})`)
        .all(ownerId, ...ids);

      const manager = db
        .prepare(
          "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
        )
        .get(id, ownerId) as { project_id: string } | undefined;

      const exchanges = manager
        ? await readConversationExchangesFromFiles(manager.project_id, id, new Set(ids))
        : [];

      res.setHeader("Cache-Control", "no-store");
      res.json({
        content: JSON.stringify(
          {
            message_id: messageId,
            request:
              groupedJobIds.length > 0 && messages.length > 0
                ? messages
                : (chat ?? messages),
            response: results,
            exchanges,
          },
          null,
          2,
        ),
      });
    },
  );

  app.get("/api/conversations/:id/verbose", requireOwnerAuth, (req, res) => {
    const id = String(req.params.id);
    const ownerId = getOwnerAuth(req).userId;
    const manager = db
      .prepare(
        "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
      )
      .get(id, ownerId) as { project_id: string } | undefined;
    if (!manager) {
      res.status(404).json({ error: "production_conversation_not_found" });
      return;
    }
    try {
      captureProductionConversation(id, ownerId);
      const files = listRotatingJsonlFiles(getProjectVerbosePath(manager.project_id));
      res.setHeader("Cache-Control", "no-store");
      res.json({ content: readTailBounded(files, MAX_VERBOSE_READ_BYTES) });
    } catch (error) {
      console.error("[production-verbose]", error);
      res.status(500).json({ error: "verbose_log_unavailable" });
    }
  });
}

export function startProductionVerbose(): () => void {
  installProductionVerboseJournal();
  return () => {};
}
