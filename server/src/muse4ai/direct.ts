import { randomUUID } from "node:crypto";
import type { Express, Request, RequestHandler, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import multer from "multer";
import sharp from "sharp";
import { getOwnerAuth, requireOwnerAuth } from "../auth.js";
import { db } from "../db.js";
import { isSubmitFrozen } from "../env.js";
import {
  createMuse4aiJob,
  downloadMuse4aiAsset,
  getMuse4aiJob,
  listMuse4aiAccounts,
  Muse4aiApiError,
  muse4aiJobMatchesAccount,
  uploadMuse4aiReference,
} from "./client.js";
import { getEffectiveMuse4aiModes } from "./accountModes.js";
import { getMuse4aiConnection } from "./settingsStore.js";

interface Channel {
  connection_id: string;
  conversation_id: string | null;
}

type DirectKind = "chat" | "image" | "video";

interface Turn {
  id: string;
  owner_id: string;
  agent_id: string;
  account: string;
  prompt: string;
  kind: DirectKind;
  attachments: string;
  remote_job_id: string | null;
  connection_id: string;
  conversation_id: string | null;
}

interface OutputFile {
  id: string;
  name: string;
  mime: string;
}

const inlineMediaTypes = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/webm", "audio/ogg", "audio/flac",
]);

const baseRoute = "/api/m4a/direct/:id";
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 0 },
}).single("file");
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;

function agentId(req: Request): string {
  return String(req.params.id ?? "");
}

function channel(ownerId: string, agent: string): Channel | undefined {
  return db.prepare("SELECT * FROM relay_m4a_direct_channels WHERE owner_id = ? AND agent_id = ?")
    .get(ownerId, agent) as Channel | undefined;
}

function reportError(res: Response, error: unknown): void {
  const status = error instanceof Muse4aiApiError && error.status < 500 ? error.status : 502;
  res.status(status).json({ error: error instanceof Muse4aiApiError ? error.code : "m4a_unavailable" });
}

export function mountMuse4aiDirect(app: Express, jsonParser: RequestHandler): void {
  app.get(baseRoute, requireOwnerAuth, (req, res) => {
    const owner = getOwnerAuth(req).userId;
    const rows = db.prepare(`
      SELECT id, prompt, kind, state, result, error, created_at FROM relay_m4a_direct_turns
      WHERE owner_id = ? AND agent_id = ? ORDER BY rowid DESC LIMIT 200
    `).all(owner, agentId(req)) as Array<{
      id: string; prompt: string; kind: DirectKind; state: string; result: string | null; error: string | null; created_at: string;
    }>;
    res.setHeader("Cache-Control", "no-store");
    res.json({ items: rows.reverse().map(({ result, state, ...row }) => ({
      ...row, status: state, text: null, files: [], ...JSON.parse(result ?? "{}"),
    })) });
  });

  app.post(baseRoute, requireOwnerAuth, jsonParser, async (req, res) => {
    const owner = getOwnerAuth(req).userId;
    const agent = agentId(req);
    const connection = getMuse4aiConnection(owner);
    if (isSubmitFrozen() || !connection) {
      res.status(503).json({ error: "m4a_not_available" });
      return;
    }
    const { prompt, request_id: requestId, attachments = [], kind: requestedKind = "chat" } = req.body ?? {};
    const kind: unknown = requestedKind;
    if (!idPattern.test(agent) || typeof requestId !== "string" || !idPattern.test(requestId) ||
        (kind !== "chat" && kind !== "image" && kind !== "video") ||
        typeof prompt !== "string" || !prompt.trim() ||
        (kind === "chat" ? Array.from(prompt).length > 32_000 : prompt.length > 4_000) ||
        !Array.isArray(attachments) || attachments.length > (kind === "video" ? 2 : 10) ||
        attachments.some((id) => typeof id !== "string" || !idPattern.test(id))) {
      res.status(400).json({ error: "invalid_direct_message" });
      return;
    }
    try {
      const account = (await listMuse4aiAccounts(connection)).find((entry) => entry.id === agent);
      if (!account) {
        res.status(404).json({ error: "m4a_agent_not_found" });
        return;
      }
      const result = db.transaction(() => {
        const current = channel(owner, agent);
        if (getMuse4aiConnection(owner)?.id !== connection.id ||
            (current && current.connection_id !== connection.id)) {
          return { status: 409, error: "m4a_connection_changed" };
        }
        const file = db.prepare(`
          SELECT 1 FROM relay_m4a_direct_references WHERE id = ? AND owner_id = ?
          AND agent_id = ? AND connection_id = ?
        `);
        if (attachments.some((id) => !file.get(id, owner, agent, connection.id))) {
          return { status: 400, error: "invalid_reference" };
        }
        const serialized = JSON.stringify(attachments);
        const existing = db.prepare(`
          SELECT id, prompt, kind, attachments FROM relay_m4a_direct_turns
          WHERE owner_id = ? AND agent_id = ? AND request_id = ?
        `).get(owner, agent, requestId) as { id: string; prompt: string; kind: DirectKind; attachments: string } | undefined;
        if (existing) return existing.prompt === prompt && existing.kind === kind && existing.attachments === serialized
          ? { status: 201, id: existing.id } : { status: 409, error: "idempotency_conflict" };
        if (!getEffectiveMuse4aiModes(owner, connection, account)[kind]) return { status: 403, error: "m4a_mode_disabled" };
        if (!current) db.prepare("INSERT INTO relay_m4a_direct_channels VALUES (?, ?, ?, NULL)")
          .run(owner, agent, connection.id);
        const id = randomUUID();
        db.prepare(`
          INSERT INTO relay_m4a_direct_turns
            (id, owner_id, agent_id, request_id, prompt, kind, attachments, account, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, owner, agent, requestId, prompt, kind, serialized, account.account, new Date().toISOString());
        return { status: 201, id };
      }).immediate();
      const { status, ...body } = result;
      res.status(status).json(body);
    } catch (error) {
      reportError(res, error);
    }
  });

  const parseUpload: RequestHandler = (req, res, next) => {
    upload(req, res, (error: unknown) => {
      if (!error) next();
      else if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ error: "m4a_reference_too_large" });
      } else res.status(400).json({ error: "invalid_reference_upload" });
    });
  };
  app.post(`${baseRoute}/references`, requireOwnerAuth, parseUpload, async (req, res) => {
    const owner = getOwnerAuth(req).userId;
    const agent = agentId(req);
    const connection = getMuse4aiConnection(owner);
    if (isSubmitFrozen() || !connection) {
      res.status(503).json({ error: "m4a_not_available" });
      return;
    }
    if (!req.file?.size) {
      res.status(400).json({ error: "file_required" });
      return;
    }
    if (!idPattern.test(agent)) {
      res.status(404).json({ error: "m4a_agent_not_found" });
      return;
    }
    try {
      if (!(await listMuse4aiAccounts(connection)).some((entry) => entry.id === agent)) {
        res.status(404).json({ error: "m4a_agent_not_found" });
        return;
      }
      const name = req.file.originalname;
      const id = await uploadMuse4aiReference(req.file.buffer, name, connection);
      if (getMuse4aiConnection(owner)?.id !== connection.id) {
        res.status(409).json({ error: "m4a_connection_changed" });
        return;
      }
      db.prepare("INSERT OR IGNORE INTO relay_m4a_direct_references VALUES (?, ?, ?, ?)")
        .run(id, owner, agent, connection.id);
      res.status(201).json({ id, name });
    } catch (error) {
      reportError(res, error);
    }
  });

  app.get(`${baseRoute}/assets/:asset`, requireOwnerAuth, async (req, res) => {
    const owner = getOwnerAuth(req).userId;
    const agent = agentId(req);
    const connection = getMuse4aiConnection(owner);
    const asset = String(req.params.asset);
    const file = db.prepare(`
      SELECT f.value FROM relay_m4a_direct_turns t, json_each(t.result, '$.files') f
      WHERE t.owner_id = ? AND t.agent_id = ? AND json_extract(f.value, '$.id') = ? LIMIT 1
    `).get(owner, agent, asset) as { value: string } | undefined;
    if (!connection || channel(owner, agent)?.connection_id !== connection.id || !file) {
      res.status(404).json({ error: "asset_not_found" });
      return;
    }
    try {
      const preview = req.query.preview === "1";
      const thumbVariant = req.query.thumb === "card" || req.query.thumb === "preview" ? req.query.thumb : null;
      const remote = await downloadMuse4aiAsset(asset, connection, preview && !thumbVariant ? req.get("Range") : undefined);
      if (!remote.body) throw new Error("missing_asset_body");
      const metadata = JSON.parse(file.value) as OutputFile;
      const upstreamMime = remote.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      const storedMime = metadata.mime?.split(";")[0]?.trim().toLowerCase() ?? "";
      const mime = inlineMediaTypes.has(upstreamMime) ? upstreamMime : storedMime;
      if (thumbVariant && mime.startsWith("image/") && inlineMediaTypes.has(mime)) {
        const rawBuf = Buffer.from(await remote.arrayBuffer());
        const maxDim = thumbVariant === "preview" ? 1400 : 480;
        const quality = thumbVariant === "preview" ? 85 : 78;
        const webpBuf = await sharp(rawBuf, { failOn: "none" })
          .rotate()
          .resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true })
          .webp({ quality })
          .toBuffer();
        res.status(200);
        res.setHeader("Content-Type", "image/webp");
        res.setHeader("Content-Length", String(webpBuf.length));
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, max-age=604800, immutable");
        res.end(webpBuf);
        return;
      }
      const inline = preview && inlineMediaTypes.has(mime);
      if (!inline) res.attachment(metadata.name);
      res.setHeader("Content-Type", inline ? mime : "application/octet-stream");
      res.status(remote.status);
      for (const header of ["Accept-Ranges", "Content-Range", "Content-Length"]) {
        const value = remote.headers.get(header);
        if (value && !(header === "Content-Length" && remote.headers.has("Content-Encoding"))) res.setHeader(header, value);
      }
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      await pipeline(Readable.fromWeb(remote.body as import("node:stream/web").ReadableStream), res);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else reportError(res, error);
    }
  });
}

let inProgress = false;

export async function processMuse4aiDirectTick(): Promise<void> {
  if (inProgress) return;
  inProgress = true;
  try {
    const turn = db.prepare(`
      SELECT t.*, c.connection_id, c.conversation_id FROM relay_m4a_direct_turns t
      JOIN relay_m4a_direct_channels c USING (owner_id, agent_id)
      WHERE t.state = 'pending' AND t.next_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM relay_m4a_direct_turns prior WHERE prior.owner_id = t.owner_id
        AND prior.agent_id = t.agent_id AND prior.rowid < t.rowid AND prior.state = 'pending'
      )
      ORDER BY t.next_at, t.rowid LIMIT 1
    `).get(Date.now()) as Turn | undefined;
    if (!turn) return;
    // A crash can retry this turn using the same connection, request body and key.
    db.prepare("UPDATE relay_m4a_direct_turns SET next_at = ? WHERE id = ?")
      .run(Date.now() + 5_000, turn.id);
    const connection = getMuse4aiConnection(turn.owner_id);
    if (!connection || connection.id !== turn.connection_id) {
      db.prepare("UPDATE relay_m4a_direct_turns SET error = ?, next_at = ? WHERE id = ?")
        .run("m4a_connection_changed", Date.now() + 30_000, turn.id);
      return;
    }
    const fail = (error: string) => db.prepare("UPDATE relay_m4a_direct_turns SET state = 'failed', error = ? WHERE id = ?")
      .run(error, turn.id);
    try {
      if (!turn.remote_job_id) {
        const accounts = await listMuse4aiAccounts(connection);
        if (!accounts.some((account) => account.id === turn.agent_id && account.account === turn.account)) {
          fail("m4a_account_changed");
          return;
        }
        if (getMuse4aiConnection(turn.owner_id)?.id !== connection.id) return;
      }
      const mode = turn.kind === "chat"
        ? { kind: "chat" as const, conversationId: turn.conversation_id ?? undefined }
        : { kind: turn.kind };
      const job = turn.remote_job_id
        ? await getMuse4aiJob(turn.remote_job_id, connection)
        : await createMuse4aiJob({
            ...mode,
            account: turn.account,
            prompt: turn.prompt,
            attachments: JSON.parse(turn.attachments) as string[],
            idempotencyKey: `relay-direct-${turn.id}`,
          }, connection);
      if (getMuse4aiConnection(turn.owner_id)?.id !== connection.id) return;
      if (job.kind !== turn.kind) {
        fail("m4a_kind_mismatch");
        return;
      }
      if (!muse4aiJobMatchesAccount(job, turn.account)) {
        fail("m4a_account_mismatch");
        return;
      }
      if (turn.kind === "chat" && job.conversation_id && turn.conversation_id && turn.conversation_id !== job.conversation_id) {
        fail("m4a_conversation_mismatch");
        return;
      }
      db.transaction(() => {
        db.prepare("UPDATE relay_m4a_direct_turns SET remote_job_id = ?, error = NULL WHERE id = ?")
          .run(job.id, turn.id);
        if (turn.kind === "chat" && job.conversation_id && !turn.conversation_id) {
          db.prepare(`
            UPDATE relay_m4a_direct_channels SET conversation_id = ?
            WHERE owner_id = ? AND agent_id = ? AND connection_id = ? AND conversation_id IS NULL
          `).run(job.conversation_id, turn.owner_id, turn.agent_id, connection.id);
        }
        if (job.status === "failed" || job.status === "cancelled") fail(job.error?.code ?? `m4a_${job.status}`);
        if (job.status === "needs_review") {
          db.prepare("UPDATE relay_m4a_direct_turns SET error = ? WHERE id = ?").run("m4a_needs_review", turn.id);
        }
        if (job.status === "succeeded") {
          if (turn.kind === "chat" && !job.conversation_id && !turn.conversation_id) {
            fail("m4a_conversation_missing");
            return;
          }
          const files = job.outputs.filter((output) => output.available)
            .map((output) => ({ id: output.asset_id, name: output.filename ?? output.asset_id, mime: output.mime }));
          db.prepare("UPDATE relay_m4a_direct_turns SET state = 'done', result = ? WHERE id = ?")
            .run(JSON.stringify({ text: job.result?.text ?? "", files }), turn.id);
        }
      }).immediate();
    } catch (error) {
      if (error instanceof Muse4aiApiError && [400, 404, 410, 422].includes(error.status)) fail(error.code);
    }
  } finally {
    inProgress = false;
  }
}

export function startMuse4aiDirectWorker(): () => void {
  const timer = setInterval(() => {
    void processMuse4aiDirectTick().catch(() => console.error("[m4a] direct chat worker failed"));
  }, 1_000);
  timer.unref();
  return () => clearInterval(timer);
}
