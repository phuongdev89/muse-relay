import { mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Express } from "express";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db, dbPath } from "./db.js";

const fingerprints = new Map<string, string>();
let journalInstalled = false;
let detailsInstalled = false;
function ensureVerboseDetails(): void {
  if (detailsInstalled) return;
  db.exec(`CREATE TABLE IF NOT EXISTS relay_verbose_details (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
    message_id TEXT, exchange_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS relay_verbose_details_message ON relay_verbose_details(owner_id, conversation_id, message_id);
  CREATE INDEX IF NOT EXISTS relay_verbose_details_exchange ON relay_verbose_details(owner_id, conversation_id, exchange_id);`);
  detailsInstalled = true;
}

/** Transactional journal: every committed chat mutation survives a process restart. */
export function installProductionVerboseJournal(): void {
  if (journalInstalled) return;
  ensureVerboseDetails();
  db.exec(`CREATE TABLE IF NOT EXISTS relay_production_verbose (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    record TEXT NOT NULL,
    exported INTEGER NOT NULL DEFAULT 0
  )`);
  const sources = [
    { table: "relay_messages", scope: `(json_extract(NEW.params, '$.thread_id') IN (cm.conversation_id, cm.group_id)
        OR NEW.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = cm.group_id))` },
    { table: "relay_results", scope: `NEW.message_id IN (
        SELECT m.id FROM relay_messages m WHERE m.owner_id = cm.owner_id AND
        (json_extract(m.params, '$.thread_id') IN (cm.conversation_id, cm.group_id)
        OR m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = cm.group_id)))` },
    { table: "relay_openai_messages", scope: "NEW.conversation_id = cm.conversation_id" },
    { table: "relay_group_posts", scope: "NEW.group_id = cm.group_id" },
  ];
  for (const { table, scope } of sources) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const fields = columns.map(({ name }) => `'${name}', NEW."${name}"`).join(", ");
    for (const operation of ["INSERT", "UPDATE"]) {
      db.exec(`CREATE TRIGGER IF NOT EXISTS verbose_${table}_${operation.toLowerCase()}
        AFTER ${operation} ON ${table} BEGIN
          INSERT INTO relay_production_verbose (project_id, record)
          SELECT cm.project_id, json_object(
            'ts', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
            'type', '${table}_${operation.toLowerCase()}',
            'conversationId', cm.conversation_id,
            'data', json_object(${fields}))
          FROM relay_cinema_managers cm WHERE cm.owner_id = NEW.owner_id AND ${scope};
        END`);
    }
  }
  journalInstalled = true;
}

export function flushProductionVerboseJournal(): void {
  installProductionVerboseJournal();
  const records = db.prepare(
    "SELECT id, project_id, record FROM relay_production_verbose WHERE exported = 0 ORDER BY id LIMIT 1000",
  ).all() as Array<{ id: number; project_id: string; record: string }>;
  for (const record of records) {
    appendProductionVerbose(record.project_id, { eventId: record.id, ...JSON.parse(record.record) });
    db.prepare("UPDATE relay_production_verbose SET exported = 1 WHERE id = ?").run(record.id);
  }
}

export function appendProductionVerbose(projectId: string, record: unknown): void {
  const project = db
    .prepare("SELECT owner_id FROM relay_tool_projects WHERE id = ?")
    .get(projectId) as { owner_id: string } | undefined;
  if (!project) return;
  const dir = path.join(path.dirname(dbPath), "studio-projects", projectId);
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "verbose.jsonl"), `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  if (record && typeof record === "object") {
    const event = record as Record<string, unknown>;
    if (typeof event.conversationId === "string" &&
      (typeof event.messageId === "string" || typeof event.exchangeId === "string")) {
      ensureVerboseDetails();
      db.prepare(`INSERT INTO relay_verbose_details
        (id, owner_id, conversation_id, message_id, exchange_id, kind, payload) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), project.owner_id, event.conversationId,
          typeof event.messageId === "string" ? event.messageId : null,
          typeof event.exchangeId === "string" ? event.exchangeId : null,
          String(event.type || "exchange"), JSON.stringify(record));
    }
  }
}

export function linkProductionExchange(conversationId: string, ownerId: string, messageId: string, exchangeId: unknown): void {
  if (typeof exchangeId !== "string" || !/^[a-f0-9-]{36}$/i.test(exchangeId)) return;
  const project = db.prepare(
    "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
  ).get(conversationId, ownerId) as { project_id: string } | undefined;
  if (project) appendProductionVerbose(project.project_id, {
    ts: new Date().toISOString(), type: "message_link", conversationId, messageId, exchangeId,
  });
}

export function recordProductionMessageExchange(
  messageId: string, ownerId: string, type: string, payload: unknown,
): void {
  try {
    const manager = db.prepare(`SELECT cm.project_id, cm.conversation_id
      FROM relay_cinema_managers cm JOIN relay_messages m ON m.owner_id = cm.owner_id
      WHERE cm.owner_id = ? AND m.id = ? AND
        (json_extract(m.params, '$.thread_id') IN (cm.conversation_id, cm.group_id)
        OR m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = cm.group_id))
      LIMIT 1`).get(ownerId, messageId) as { project_id: string; conversation_id: string } | undefined;
    if (manager) appendProductionVerbose(manager.project_id, {
      ts: new Date().toISOString(), type, conversationId: manager.conversation_id, messageId, payload,
    });
  } catch (error) {
    console.error("[production-verbose]", error);
  }
}

export function captureProductionConversation(conversationId: string, ownerId: string) {
  const manager = db.prepare(
    "SELECT project_id, group_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
  ).get(conversationId, ownerId) as { project_id: string; group_id: string } | undefined;
  if (!manager) return null;
  const requests = db.prepare(
    `SELECT m.*, r.id AS result_id, r.status AS result_status, r.output AS result_output,
            r.error AS result_error, r.created_at AS result_created_at
     FROM relay_messages m LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
     WHERE m.owner_id = ? AND
       (json_extract(m.params, '$.thread_id') IN (?, ?)
        OR m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = ? AND owner_id = ?))
     ORDER BY m.created_at, m.id`,
  ).all(ownerId, conversationId, manager.group_id, manager.group_id, ownerId);
  const chat = db.prepare(
    "SELECT * FROM relay_openai_messages WHERE conversation_id = ? AND owner_id = ? ORDER BY created_at, id",
  ).all(conversationId, ownerId);
  const record = { ts: new Date().toISOString(), type: "conversation_snapshot", conversationId, requests, chat };
  const fingerprint = createHash("sha256").update(JSON.stringify({ requests, chat })).digest("hex");
  if (fingerprints.get(conversationId) !== fingerprint) {
    appendProductionVerbose(manager.project_id, record);
    fingerprints.set(conversationId, fingerprint);
  }
  return record;
}

export function mountProductionVerbose(app: Express): void {
  installProductionVerboseJournal();
  app.get("/api/conversations/:id/messages/:messageId/verbose", requireOwnerAuth, (req, res) => {
    const id = String(req.params.id);
    const messageId = String(req.params.messageId);
    const ownerId = getOwnerAuth(req).userId;
    const conversation = db.prepare(
      "SELECT group_id FROM relay_conversations WHERE id = ? AND owner_id = ?",
    ).get(id, ownerId) as { group_id: string | null } | undefined;
    if (!conversation) { res.status(404).json({ error: "conversation_not_found" }); return; }
    const messages = db.prepare(`SELECT DISTINCT m.* FROM relay_messages m
      LEFT JOIN relay_group_posts gp ON gp.message_id = m.id AND gp.owner_id = m.owner_id
      WHERE m.owner_id = ? AND (m.id = ? OR gp.batch_id = ?) AND
        (gp.group_id = ? OR json_extract(m.params, '$.thread_id') IN (?, ?))`)
      .all(ownerId, messageId, messageId, conversation.group_id, id, conversation.group_id) as Array<Record<string, unknown>>;
    const chat = db.prepare(
      "SELECT * FROM relay_openai_messages WHERE id = ? AND conversation_id = ? AND owner_id = ?",
    ).get(messageId, id, ownerId);
    if (!messages.length && !chat) { res.status(404).json({ error: "message_not_found" }); return; }
    const ids = [messageId, ...messages.map((message) => String(message.id))];
    const placeholders = ids.map(() => "?").join(",");
    const results = db.prepare(`SELECT * FROM relay_results WHERE owner_id = ? AND message_id IN (${placeholders})`)
      .all(ownerId, ...ids);
    const details = db.prepare(`SELECT payload FROM relay_verbose_details
      WHERE owner_id = ? AND conversation_id = ? AND
        (message_id IN (${placeholders}) OR exchange_id IN (
          SELECT exchange_id FROM relay_verbose_details WHERE owner_id = ? AND conversation_id = ? AND message_id IN (${placeholders})
        )) ORDER BY rowid`).all(ownerId, id, ...ids, ownerId, id, ...ids) as Array<{ payload: string }>;
    res.setHeader("Cache-Control", "no-store");
    res.json({ content: JSON.stringify({
      message_id: messageId, request: chat ?? messages, response: results,
      exchanges: details.map((detail) => JSON.parse(detail.payload)),
    }, null, 2) });
  });
  app.get("/api/conversations/:id/verbose", requireOwnerAuth, (req, res) => {
    const id = String(req.params.id);
    const ownerId = getOwnerAuth(req).userId;
    const manager = db.prepare(
      "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ?",
    ).get(id, ownerId) as { project_id: string } | undefined;
    if (!manager) { res.status(404).json({ error: "production_conversation_not_found" }); return; }
    try {
      flushProductionVerboseJournal();
      captureProductionConversation(id, ownerId);
      const filename = path.join(path.dirname(dbPath), "studio-projects", manager.project_id, "verbose.jsonl");
      res.setHeader("Cache-Control", "no-store");
      res.json({ content: existsSync(filename) ? readFileSync(filename, "utf8") : "" });
    } catch (error) {
      console.error("[production-verbose]", error);
      res.status(500).json({ error: "verbose_log_unavailable" });
    }
  });
}

export function startProductionVerbose(): () => void {
  installProductionVerboseJournal();
  const flush = () => {
    try {
      flushProductionVerboseJournal();
    } catch (error) {
      console.error("[production-verbose]", error);
    }
  };
  const managers = db.prepare("SELECT conversation_id, owner_id FROM relay_cinema_managers")
    .all() as Array<{ conversation_id: string; owner_id: string }>;
  for (const manager of managers) {
    try { captureProductionConversation(manager.conversation_id, manager.owner_id); }
    catch (error) { console.error("[production-verbose]", error); }
  }
  flush();
  const timer = setInterval(flush, 1000);
  timer.unref();
  return () => { clearInterval(timer); flush(); };
}
