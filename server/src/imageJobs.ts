import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type Express, type Request, type Response, type RequestHandler } from "express";
import { db, dbPath } from "./db.js";
import { getOwnerAuth, requireOwnerAuth, requireAdminAuth } from "./auth.js";
import { getGatewayFileForOwner, linkGatewayFilesToConversation, readGatewayFileBuffer, saveGatewayFile } from "./files.js";
import {
  decodeImageBase64, downloadImageOutput, getImageEndpoints, ImageProviderError,
  parseImageConfig, requestProviderImages, validateImageOptions, validateRasterImage,
  type ImageConfig, type ImageOperation, type ImageReference, type ProviderImageOutput,
} from "./imageProviders.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}[0-9a-f]{8}$/i;
const MAX_PROMPT = 20_000;
interface ImageAgentRow { id: string; owner_id: string; name: string; model: string; base_url: string; api_key: string; modality: string; image_config_json: string; archived_at: string | null; system_prompt: string; }
interface ConversationRow { id: string; owner_id: string; project_id: string; participants: string; mode: string; group_id: string | null; image_membership_revision: number; }
interface Participant { kind: string; ref: string; name: string; }
interface JobRow {
  id: string; owner_id: string; actor_id: string; conversation_id: string | null; agent_id: string;
  client_request_id: string; request_hash: string; owner_message_id: string | null; result_message_id: string | null;
  operation: ImageOperation; prompt: string; input_json: string; options_json: string; snapshot_json: string;
  status: string; stage: string; upstream_started_at: string | null; provider_request_id: string | null;
  output_json: string; error_code: string | null; error_message: string | null;
  created_at: string; started_at: string | null; completed_at: string | null; updated_at: string;
}
interface JobSnapshot { production_project_id?: string; name: string; model: string; base_url: string; config: ImageConfig; effective_prompt: string; provider_fingerprint: string; }
interface PersistedOutput { index: number; file_path: string; width: number; height: number; mime_type: string; revised_prompt?: string; }
interface StagedOutput { index: number; filename?: string; url?: string; revised_prompt?: string; error_code?: string; }
interface OutputManifest { outputs: StagedOutput[]; }
let interval: ReturnType<typeof setInterval> | null = null;
let stopped = true;
let ticking = false;
const active = new Map<string, { actor: string; owner: string; provider: string }>();
function now(): string { return new Date().toISOString(); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function parseJson<T>(value: string, fallback: T): T { try { return JSON.parse(value) as T; } catch { return fallback; } }
function reject(code: string, status = 400): never { throw new ImageProviderError(code, code, false, status); }
function uuid(value: unknown, code: string): string { if (typeof value !== "string" || !UUID_RE.test(value)) reject(code); return value.toLowerCase(); }
function bodyOf(req: Request): Record<string, unknown> { if (!object(req.body)) reject("invalid_body"); return req.body; }
function canonical(value: unknown): string { if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`; if (object(value)) return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`; return JSON.stringify(value) ?? "null"; }
function providerFingerprint(agent: ImageAgentRow): string {
  // Bind the queued destination and profile to this credential without retaining its plaintext.
  return createHash("sha256").update(canonical({ base_url: agent.base_url, model: agent.model, system_prompt: agent.system_prompt, config: parseImageConfig(agent.image_config_json), key_hash: createHash("sha256").update(agent.api_key).digest("hex") })).digest("hex");
}
function assertProviderUnchanged(agent: ImageAgentRow, snapshot: JobSnapshot): void {
  if (!snapshot.provider_fingerprint || providerFingerprint(agent) !== snapshot.provider_fingerprint) reject("image_agent_configuration_changed", 409);
}
function publicJob(row: JobRow) {
  const snapshot = parseJson<Partial<JobSnapshot>>(row.snapshot_json, {});
  const outputs = parseJson<PersistedOutput[]>(row.output_json, []);
  return {
    id: row.id, conversation_id: row.conversation_id, agent_id: row.agent_id,
    agent_name: snapshot.name ?? "Image agent", model: snapshot.model ?? "", operation: row.operation,
    prompt: row.prompt, options: parseJson(row.options_json, {}), reference_file_paths: parseJson(row.input_json, []),
    owner_message_id: row.owner_message_id, result_message_id: row.result_message_id,
    status: row.status, stage: row.stage, output_file_paths: outputs.map(x => x.file_path), outputs,
    error_code: row.error_code, error_message: row.error_message,
    created_at: row.created_at, started_at: row.started_at, completed_at: row.completed_at, updated_at: row.updated_at,
  };
}
const handler = (fn: (req: Request, res: Response) => unknown | Promise<unknown>): RequestHandler => (req, res, next) => {
  Promise.resolve().then(() => fn(req, res)).catch(err => {
    if (err instanceof ImageProviderError) res.status(err.status).json({ error: err.code, message: err.message });
    else next(err);
  });
};
function jobById(id: string): JobRow | undefined { return db.prepare("SELECT * FROM relay_image_jobs WHERE id = ?").get(id) as JobRow | undefined; }
function agentById(id: string, owner: string): ImageAgentRow {
  const row = db.prepare("SELECT * FROM relay_agents_openai WHERE id = ? AND owner_id = ?").get(id, owner) as ImageAgentRow | undefined;
  if (!row || row.modality !== "image" || row.archived_at) reject("image_agent_not_found", 404);
  return row;
}
function conversationById(id: string, owner: string): ConversationRow {
  const row = db.prepare("SELECT id, owner_id, project_id, participants, mode, group_id, image_membership_revision FROM relay_conversations WHERE id = ? AND owner_id = ?").get(id, owner) as ConversationRow | undefined;
  if (!row) reject("conversation_not_found", 404);
  return row;
}
function assertMembership(conv: ConversationRow, agentId: string, owner: string): void {
  const participants = parseJson<Participant[]>(conv.participants, []);
  if (!participants.some(x => x.kind === "openai" && x.ref.toLowerCase() === agentId)) reject("image_agent_not_in_conversation", 403);
  if (!db.prepare("SELECT 1 FROM relay_project_agents WHERE project_id = ? AND owner_id = ? AND agent_kind = 'openai' AND LOWER(agent_ref) = ?").get(conv.project_id, owner, agentId)) reject("image_agent_not_in_project", 403);
}
function actorActive(actor: string, owner: string): boolean {
  const row = db.prepare("SELECT id FROM owner_users WHERE id = ? AND disabled = 0 AND role IN ('admin','user') AND COALESCE(workspace_owner_id,id) = ?").get(actor, owner);
  return Boolean(row);
}
function assertReferenceMetadata(paths: string[], owner: string, config: ImageConfig): void {
  if (paths.length > config.max_input_images) reject("too_many_image_references");
  for (const ref of paths) {
    const file = getGatewayFileForOwner(ref, owner);
    if (!file) reject("image_reference_not_found", 404);
    if (!file.size_bytes || file.size_bytes > config.max_input_bytes) reject("image_file_too_large", 413);
  }
}
async function references(paths: string[], owner: string, config: ImageConfig): Promise<ImageReference[]> {
  assertReferenceMetadata(paths, owner, config);
  const result: ImageReference[] = [];
  for (const ref of paths) {
    let file: ReturnType<typeof readGatewayFileBuffer>;
    try { file = readGatewayFileBuffer(ref, config.max_input_bytes); }
    catch { reject("image_reference_unavailable", 404); }
    const raster = await validateRasterImage(file.buffer, config.max_input_bytes, config.max_pixels);
    result.push({ buffer: file.buffer, filename: `reference-${result.length + 1}.${raster.extension}`, mimeType: raster.mimeType });
  }
  return result;
}
function finishJob(id: string, status: string, code: string | null = null, message: string | null = null): void {
  db.transaction(() => {
    const row = jobById(id); if (!row || !["queued", "running", "persisting"].includes(row.status)) return;
    const stamp = now();
    db.prepare("UPDATE relay_image_jobs SET status = ?, stage = ?, error_code = ?, error_message = ?, completed_at = ?, updated_at = ? WHERE id = ?").run(status, status, code, message, stamp, stamp, id);
    if (row.result_message_id) {
      const paths = parseJson<PersistedOutput[]>(row.output_json, []).map(x => x.file_path);
      db.prepare("UPDATE relay_openai_messages SET status = ?, error = ?, content = ?, file_paths = ? WHERE id = ? AND image_job_id = ? AND execution_kind = 'image'")
        .run(status === "succeeded" ? "done" : "failed", code, status === "succeeded" ? "" : (message ?? code ?? ""), JSON.stringify(paths), row.result_message_id, id);
    }
  })();
}
function stageRoot(): string { const dir = path.join(path.dirname(dbPath), "image-job-staging"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
function jobDirectory(id: string): string { if (!UUID_RE.test(id)) reject("invalid_image_job_id"); const dir = path.join(stageRoot(), id); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; }
function writeJsonAtomic(filename: string, value: unknown): void { const tmp = `${filename}.tmp`; fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); fs.renameSync(tmp, filename); }
function removeStaging(id: string): void { try { fs.rmSync(path.join(stageRoot(), id), { recursive: true, force: true }); } catch { /* later maintenance may remove an orphan */ } }
function stageOutputs(id: string, outputs: ProviderImageOutput[], config: ImageConfig): void {
  const dir = jobDirectory(id);
  // Publish the complete count first. A crash midway preserves completed entries and
  // records the missing outputs rather than incorrectly reporting total success.
  const staged: StagedOutput[] = outputs.map((output, index) => ({ index, revised_prompt: output.revised_prompt, error_code: "image_output_not_staged" }));
  const manifest = path.join(dir, "manifest.json");
  writeJsonAtomic(manifest, { outputs: staged });
  for (let index = 0; index < outputs.length; index++) {
    const output = outputs[index]!;
    try {
      if (output.b64_json !== undefined) {
        const filename = `${index}.bin`;
        fs.writeFileSync(path.join(dir, filename), decodeImageBase64(output.b64_json, config.max_output_bytes), { mode: 0o600 });
        staged[index] = { index, filename, revised_prompt: output.revised_prompt };
      } else if (output.url) staged[index] = { index, url: output.url, revised_prompt: output.revised_prompt };
      else reject("unsupported_image_response");
    } catch (err) { staged[index] = { index, revised_prompt: output.revised_prompt, error_code: err instanceof ImageProviderError ? err.code : "image_output_stage_failed" }; }
    writeJsonAtomic(manifest, { outputs: staged });
  }
}
async function persistOutputs(row: JobRow): Promise<void> {
  const snapshot = parseJson<JobSnapshot>(row.snapshot_json, {} as JobSnapshot);
  const config = parseImageConfig(snapshot.config);
  const dir = jobDirectory(row.id);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) { finishJob(row.id, "unknown", "image_result_not_staged", "The provider may have completed the image request, but its result could not be recovered."); return; }
  const manifest = parseJson<OutputManifest>(fs.readFileSync(manifestPath, "utf8"), { outputs: [] });
  if (!manifest.outputs.length) { finishJob(row.id, "failed", "invalid_image_response"); return; }
  let outputs = parseJson<PersistedOutput[]>(row.output_json, []);
  let failed = 0;
  for (const item of manifest.outputs) {
    if (outputs.some(x => x.index === item.index)) continue;
    if (!jobById(row.id)) { removeStaging(row.id); return; }
    try {
      let bytes: Buffer;
      const filename = `${item.index}.bin`;
      if (fs.existsSync(path.join(dir, filename))) bytes = fs.readFileSync(path.join(dir, filename));
      else if (item.url) {
        bytes = await downloadImageOutput(item.url, config);
        fs.writeFileSync(path.join(dir, filename), bytes, { mode: 0o600 });
      } else reject("image_output_not_available");
      const raster = await validateRasterImage(bytes, config.max_output_bytes, config.max_pixels);
      // Conversation deletion wins over a late provider completion.
      if (row.conversation_id && !db.prepare("SELECT id FROM relay_conversations WHERE id = ? AND owner_id = ?").get(row.conversation_id, row.owner_id)) { removeStaging(row.id); return; }
      const saved = saveGatewayFile({ ownerId: row.owner_id, uploaderKind: "api", threadId: row.conversation_id, messageId: row.result_message_id, filename: `image-${row.id}-${item.index + 1}.${raster.extension}`, mimeType: raster.mimeType, buffer: bytes });
      outputs.push({ index: item.index, file_path: saved.gwPath, width: raster.width, height: raster.height, mime_type: raster.mimeType, ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {}) });
      outputs.sort((a, b) => a.index - b.index);
      db.transaction(() => {
        db.prepare("UPDATE relay_image_jobs SET output_json = ?, updated_at = ? WHERE id = ? AND status = 'persisting'").run(JSON.stringify(outputs), now(), row.id);
        if (row.result_message_id) db.prepare("UPDATE relay_openai_messages SET file_paths = ? WHERE id = ? AND image_job_id = ?").run(JSON.stringify(outputs.map(x => x.file_path)), row.result_message_id, row.id);
        if (row.conversation_id) linkGatewayFilesToConversation(row.owner_id, row.conversation_id, saved.id);
      })();
    } catch { failed++; }
  }
  if (failed) {
    finishJob(row.id, "failed", outputs.length ? "image_partial_output" : "image_output_save_failed", outputs.length ? "Some images were saved; another output could not be imported. Saved images are still available." : "The provider result was received, but image files could not be imported safely.");
  } else { finishJob(row.id, "succeeded"); removeStaging(row.id); }
}
function assertProductionAccess(row: JobRow, snapshot: JobSnapshot): boolean {
  if (!snapshot.production_project_id) return false;
  const project = db.prepare(`SELECT p.state_json FROM relay_tool_projects p JOIN relay_cinema_managers m ON m.project_id = p.id AND m.owner_id = p.owner_id WHERE p.id = ? AND p.owner_id = ? AND m.enabled = 1 AND m.status = 'running'`).get(snapshot.production_project_id, row.owner_id) as {state_json: string} | undefined;
  if (!project || parseJson<Record<string, unknown>>(project.state_json, {}).imageAgentId !== row.agent_id) reject("image_production_access_revoked", 403);
  return true;
}
async function runJob(id: string): Promise<void> {
  let row = jobById(id); if (!row) return;
  try {
    if (row.status === "persisting") { await persistOutputs(row); return; }
    const agent = agentById(row.agent_id, row.owner_id);
    if (!actorActive(row.actor_id, row.owner_id)) reject("image_actor_disabled", 403);
    const snapshot = parseJson<JobSnapshot>(row.snapshot_json, {} as JobSnapshot);
    if (row.conversation_id) assertMembership(conversationById(row.conversation_id, row.owner_id), agent.id, row.owner_id);
    else if (!assertProductionAccess(row, snapshot)) {
      const actor = db.prepare("SELECT role FROM owner_users WHERE id = ?").get(row.actor_id) as { role: string } | undefined;
      if (actor?.role !== "admin") reject("admin_required", 403);
    }
    assertProviderUnchanged(agent, snapshot);
    const refs = await references(parseJson<string[]>(row.input_json, []), row.owner_id, snapshot.config);
    if (stopped) { db.prepare("UPDATE relay_image_jobs SET status = 'queued', stage = 'queued', started_at = NULL WHERE id = ? AND status = 'running' AND upstream_started_at IS NULL").run(id); return; }
    // Revalidate after asynchronous image decoding; no paid work after access loss.
    if (!actorActive(row.actor_id, row.owner_id)) reject("image_actor_disabled", 403);
    const currentAgent = agentById(row.agent_id, row.owner_id);
    assertProviderUnchanged(currentAgent, snapshot);
    if (row.conversation_id) assertMembership(conversationById(row.conversation_id, row.owner_id), row.agent_id, row.owner_id);
    else if (!assertProductionAccess(row, snapshot) && !(db.prepare("SELECT 1 FROM owner_users WHERE id = ? AND role = 'admin'").get(row.actor_id))) reject("admin_required", 403);
    const stamp = now();
    const changed = db.prepare("UPDATE relay_image_jobs SET upstream_started_at = ?, stage = 'generating', updated_at = ? WHERE id = ? AND status = 'running'").run(stamp, stamp, id);
    if (!changed.changes) return;
    const response = await requestProviderImages({ baseUrl: snapshot.base_url, apiKey: currentAgent.api_key, model: snapshot.model, prompt: snapshot.effective_prompt, config: snapshot.config, options: parseJson(row.options_json, {}), operation: row.operation, references: refs });
    if (jobById(id)?.status !== "running") return;
    // Durable local staging is written before the DB moves to persisting.
    stageOutputs(id, response.outputs, snapshot.config);
    db.prepare("UPDATE relay_image_jobs SET status = 'persisting', stage = 'persisting', provider_request_id = ?, updated_at = ? WHERE id = ? AND status = 'running'").run(response.requestId, now(), id);
    row = jobById(id); if (row?.status === "persisting") await persistOutputs(row);
  } catch (err) {
    if (!jobById(id)) { removeStaging(id); return; }
    if (err instanceof ImageProviderError) finishJob(id, err.uncertain ? "unknown" : "failed", err.code, err.message);
    else finishJob(id, jobById(id)?.upstream_started_at ? "unknown" : "failed", "image_job_failed", "The image request could not be completed.");
  } finally { active.delete(id); }
}
async function pump(): Promise<void> {
  if (stopped || ticking) return;
  ticking = true;
  try {
    const candidates = db.prepare("SELECT * FROM relay_image_jobs WHERE status IN ('queued','persisting') ORDER BY created_at LIMIT 100").all() as JobRow[];
    for (const job of candidates) {
      if (active.has(job.id) || active.size >= 8) continue;
      const snapshot = parseJson<JobSnapshot>(job.snapshot_json, {} as JobSnapshot);
      const provider = snapshot.base_url ?? "";
      const running = [...active.values()];
      if (running.some(x => x.actor === job.actor_id) || running.filter(x => x.owner === job.owner_id).length >= 2 || running.filter(x => x.provider === provider).length >= (snapshot.config?.max_concurrency ?? 1)) continue;
      if (job.status === "queued") {
        if (!db.prepare("UPDATE relay_image_jobs SET status = 'running', stage = 'preparing', started_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(now(), now(), job.id).changes) continue;
      }
      active.set(job.id, { actor: job.actor_id, owner: job.owner_id, provider });
      void runJob(job.id);
    }
  } finally { ticking = false; }
}
/** Recovers only unsent work; an in-flight provider POST is never automatically repeated. */
export function startImageJobs(): void {
  if (interval) return;
  stopped = false;
  const running = db.prepare("SELECT * FROM relay_image_jobs WHERE status = 'running'").all() as JobRow[];
  for (const job of running) {
    if (fs.existsSync(path.join(stageRoot(), job.id, "manifest.json"))) db.prepare("UPDATE relay_image_jobs SET status = 'persisting', stage = 'persisting' WHERE id = ?").run(job.id);
    else if (!job.upstream_started_at) db.prepare("UPDATE relay_image_jobs SET status = 'queued', stage = 'queued', started_at = NULL WHERE id = ?").run(job.id);
    else finishJob(job.id, "unknown", "image_server_restarted", "The server restarted while the provider may have been generating. Creating again may incur another charge.");
  }
  interval = setInterval(() => { void pump(); }, 500);
  interval.unref();
  void pump();
}
export function stopImageJobs(): void { stopped = true; if (interval) clearInterval(interval); interval = null; }
function cancelQueued(row: JobRow, code = "image_job_cancelled"): boolean {
  const changed = db.prepare("UPDATE relay_image_jobs SET status = 'cancelled', stage = 'cancelled', error_code = ?, completed_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(code, now(), now(), row.id);
  if (!changed.changes) return false;
  if (row.result_message_id) db.prepare("UPDATE relay_openai_messages SET status = 'failed', error = ?, content = '' WHERE id = ? AND image_job_id = ?").run(code, row.result_message_id, row.id);
  return true;
}
function cancelConversationQueue(conversation: string, agentId: string): void {
  const jobs = db.prepare("SELECT * FROM relay_image_jobs WHERE conversation_id = ? AND agent_id = ? AND status = 'queued'").all(conversation, agentId) as JobRow[];
  for (const row of jobs) cancelQueued(row, "image_participant_removed");
}
async function enqueue(req: Request, conversationId: string | null, adminTest: boolean) {
  return enqueueImage(getOwnerAuth(req), bodyOf(req), conversationId, adminTest);
}
function enqueueImage(auth: {userId: string; actorId: string; displayName: string}, body: Record<string, unknown>, conversationId: string | null, adminTest: boolean, productionProjectId?: string) {
  const allowed = new Set(["agent_id", "client_request_id", "operation", "prompt", "reference_file_paths", "options", "reply_to_message_id"]);
  if (Object.keys(body).some(k => !allowed.has(k))) reject("unknown_image_job_field");
  const agentId = uuid(body.agent_id, "invalid_agent_id");
  const requestId = uuid(body.client_request_id, "invalid_client_request_id");
  if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.length > MAX_PROMPT) reject("invalid_image_prompt");
  const prompt = body.prompt.trim();
  const refsRaw = body.reference_file_paths ?? [];
  if (!Array.isArray(refsRaw) || refsRaw.length > 4 || refsRaw.some(v => typeof v !== "string" || !v.startsWith("gw://"))) reject("invalid_image_references");
  const refs = refsRaw as string[];
  if (new Set(refs).size !== refs.length) reject("duplicate_image_reference");
  const operationRaw = body.operation ?? "auto";
  if (!["auto", "generate", "edit"].includes(String(operationRaw))) reject("invalid_image_operation");
  const operation: ImageOperation = operationRaw === "auto" ? (refs.length ? "edit" : "generate") : operationRaw as ImageOperation;
  if ((operation === "edit" && !refs.length) || (operation === "generate" && refs.length)) reject("image_reference_operation_mismatch");
  const optionsRaw = body.options ?? {};
  if (!object(optionsRaw)) reject("invalid_image_options");
  const reply = body.reply_to_message_id === undefined ? null : uuid(body.reply_to_message_id, "invalid_reply_to_message_id");
  const hash = createHash("sha256").update(canonical({ agentId, conversationId, operation, prompt, refs, options: optionsRaw, reply, adminTest, ...(productionProjectId ? {productionProjectId} : {}) })).digest("hex");
  const previous = db.prepare("SELECT * FROM relay_image_jobs WHERE owner_id = ? AND client_request_id = ?").get(auth.userId, requestId) as JobRow | undefined;
  if (previous) { if (previous.request_hash !== hash) reject("image_idempotency_conflict", 409); return { job: publicJob(previous), reused: true }; }
  const agent = agentById(agentId, auth.userId);
  const config = parseImageConfig(agent.image_config_json);
  getImageEndpoints(agent.base_url);
  if ((operation === "generate" && !config.supports_generations) || (operation === "edit" && !config.supports_edits)) reject("image_operation_unsupported");
  const options = validateImageOptions(config, optionsRaw);
  if (adminTest && options.n !== undefined && options.n !== 1) reject("image_test_one_output_only");
  if (conversationId) assertMembership(conversationById(conversationId, auth.userId), agentId, auth.userId);
  if (reply && (!conversationId || !db.prepare("SELECT id FROM relay_openai_messages WHERE id = ? AND conversation_id = ? AND owner_id = ?").get(reply, conversationId, auth.userId))) reject("reply_message_not_found", 404);
  // Enqueue performs no decoding or provider work. The bounded worker validates
  // the actual bytes only after queue/rate/concurrency admission.
  assertReferenceMetadata(refs, auth.userId, config);
  const snapshot: JobSnapshot = { ...(productionProjectId ? {production_project_id: productionProjectId} : {}), name: agent.name, model: agent.model, base_url: agent.base_url, config, effective_prompt: [agent.system_prompt?.trim(), prompt].filter(Boolean).join("\n\n"), provider_fingerprint: providerFingerprint(agent) };
  const id = randomUUID(); const ownerMessage = conversationId ? randomUUID() : null; const resultMessage = conversationId ? randomUUID() : null; const stamp = now();
  const row = db.transaction(() => {
    const dup = db.prepare("SELECT * FROM relay_image_jobs WHERE owner_id = ? AND client_request_id = ?").get(auth.userId, requestId) as JobRow | undefined;
    if (dup) { if (dup.request_hash !== hash) reject("image_idempotency_conflict", 409); return dup; }
    if (!actorActive(auth.actorId, auth.userId)) reject("unauthorized", 401);
    agentById(agentId, auth.userId);
    if (conversationId) assertMembership(conversationById(conversationId, auth.userId), agentId, auth.userId);
    const pending = db.prepare("SELECT COUNT(*) AS n FROM relay_image_jobs WHERE owner_id = ? AND status IN ('queued','running','persisting')").get(auth.userId) as { n: number };
    if (pending.n >= 30) reject("image_queue_full", 429);
    const minute = new Date(Date.now() - 60_000).toISOString();
    const recent = db.prepare("SELECT COUNT(*) AS n FROM relay_image_jobs WHERE actor_id = ? AND created_at >= ?").get(auth.actorId, minute) as { n: number };
    if (recent.n >= 10) reject("image_rate_limited", 429);
    db.prepare(`INSERT INTO relay_image_jobs (id,owner_id,actor_id,conversation_id,agent_id,client_request_id,request_hash,owner_message_id,result_message_id,operation,prompt,input_json,options_json,snapshot_json,status,stage,output_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued','queued','[]',?,?)`)
      .run(id, auth.userId, auth.actorId, conversationId, agentId, requestId, hash, ownerMessage, resultMessage, operation, prompt, JSON.stringify(refs), JSON.stringify(options), JSON.stringify(snapshot), stamp, stamp);
    if (conversationId) {
      const insert = db.prepare(`INSERT INTO relay_openai_messages (id,conversation_id,owner_id,role,agent_ref,agent_name,content,status,file_paths,reply_to,created_at,execution_kind,image_job_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,'image',?)`);
      insert.run(ownerMessage, conversationId, auth.userId, "owner", null, auth.displayName.slice(0, 64) || "User", prompt, "done", JSON.stringify(refs), reply ? JSON.stringify({ message_id: reply }) : null, stamp, id);
      insert.run(resultMessage, conversationId, auth.userId, "agent", agentId, agent.name, "", "pending", "[]", null, stamp, id);
      linkGatewayFilesToConversation(auth.userId, conversationId, refs);
    }
    return jobById(id)!;
  })();
  queueMicrotask(() => { void pump(); });
  return { job: publicJob(row), reused: row.id !== id };
}
export function mountImageJobs(app: Express): void {
  const json = express.json({ limit: "128kb" });
  app.post("/api/conversations/:id/image-jobs", requireOwnerAuth, json, handler(async (req, res) => {
    const result = await enqueue(req, uuid(req.params.id, "invalid_conversation_id"), false);
    res.status(202).json(result);
  }));
  app.post("/api/admin/image-agent-tests", requireAdminAuth, json, handler(async (req, res) => res.status(202).json(await enqueue(req, null, true))));
  app.get("/api/image-jobs/:id", requireOwnerAuth, handler((req, res) => {
    const row = jobById(uuid(req.params.id, "invalid_image_job_id"));
    if (!row || row.owner_id !== getOwnerAuth(req).userId) reject("image_job_not_found", 404);
    res.setHeader("Cache-Control", "no-store"); res.json({ job: publicJob(row) });
  }));
  app.get("/api/conversations/:id/image-jobs", requireOwnerAuth, handler((req, res) => {
    const auth = getOwnerAuth(req); const convId = uuid(req.params.id, "invalid_conversation_id"); conversationById(convId, auth.userId);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) reject("invalid_limit");
    let cursor: { created_at: string; id: string } | null = null;
    if (req.query.cursor !== undefined) { try { cursor = JSON.parse(Buffer.from(String(req.query.cursor), "base64url").toString()); } catch { reject("invalid_cursor"); } if (!cursor || typeof cursor.created_at !== "string" || !UUID_RE.test(cursor.id)) reject("invalid_cursor"); }
    const rows = db.prepare(`SELECT * FROM relay_image_jobs WHERE owner_id = ? AND conversation_id = ? ${cursor ? "AND (created_at < ? OR (created_at = ? AND id < ?))" : ""} ORDER BY created_at DESC,id DESC LIMIT ?`)
      .all(auth.userId, convId, ...(cursor ? [cursor.created_at, cursor.created_at, cursor.id] : []), limit + 1) as JobRow[];
    const hasMore = rows.length > limit; const jobs = rows.slice(0, limit); const last = jobs.at(-1);
    res.setHeader("Cache-Control", "no-store");
    res.json({ jobs: jobs.map(publicJob), next_cursor: hasMore && last ? Buffer.from(JSON.stringify({ created_at: last.created_at, id: last.id })).toString("base64url") : null });
  }));
  app.post("/api/image-jobs/:id/cancel", requireOwnerAuth, handler((req, res) => {
    const row = jobById(uuid(req.params.id, "invalid_image_job_id"));
    if (!row || row.owner_id !== getOwnerAuth(req).userId) reject("image_job_not_found", 404);
    if (row.status !== "cancelled" && !db.transaction(() => cancelQueued(row))()) reject("job_already_running", 409);
    res.json({ job: publicJob(jobById(row.id)!) });
  }));
  app.post("/api/image-jobs/:id/retry-save", requireOwnerAuth, handler((req, res) => {
    const row = jobById(uuid(req.params.id, "invalid_image_job_id"));
    if (!row || row.owner_id !== getOwnerAuth(req).userId) reject("image_job_not_found", 404);
    if (row.status !== "failed" || !["image_partial_output", "image_output_save_failed"].includes(row.error_code ?? "")) reject("image_output_not_retryable", 409);
    if (!fs.existsSync(path.join(stageRoot(), row.id, "manifest.json"))) reject("image_output_not_available", 409);
    const changed = db.prepare("UPDATE relay_image_jobs SET status = 'persisting', stage = 'persisting', error_code = NULL, error_message = NULL, completed_at = NULL, updated_at = ? WHERE id = ? AND status = 'failed'").run(now(), row.id);
    if (!changed.changes) reject("image_output_not_retryable", 409);
    if (row.result_message_id) db.prepare("UPDATE relay_openai_messages SET status = 'pending', error = NULL WHERE id = ? AND image_job_id = ?").run(row.result_message_id, row.id);
    void pump(); res.status(202).json({ job: publicJob(jobById(row.id)!) });
  }));
  app.patch("/api/conversations/:id/image-agents", requireOwnerAuth, json, handler((req, res) => {
    const auth = getOwnerAuth(req); const convId = uuid(req.params.id, "invalid_conversation_id"); const body = bodyOf(req);
    if (Object.keys(body).some(k => !["add", "remove", "expected_revision"].includes(k))) reject("invalid_body");
    if (typeof body.expected_revision !== "number" || !Number.isInteger(body.expected_revision) || body.expected_revision < 0) reject("invalid_image_membership_revision");
    function ids(raw: unknown): string[] { if (raw === undefined) return []; if (!Array.isArray(raw) || raw.length > 32) reject("invalid_image_agents"); return raw.map(x => uuid(x, "invalid_agent_id")); }
    const add = ids(body.add); const remove = ids(body.remove);
    if (add.some(x => remove.includes(x)) || new Set(add).size !== add.length || new Set(remove).size !== remove.length) reject("invalid_image_agents");
    const result = db.transaction(() => {
      const conv = conversationById(convId, auth.userId);
      if ((conv.image_membership_revision ?? 0) !== body.expected_revision) reject("image_membership_conflict", 409);
      const participants = parseJson<Participant[]>(conv.participants, []);
      for (const id of add) {
        const agent = agentById(id, auth.userId);
        if (!db.prepare("SELECT 1 FROM relay_project_agents WHERE project_id = ? AND owner_id = ? AND agent_kind = 'openai' AND LOWER(agent_ref) = ?").get(conv.project_id, auth.userId, id)) reject("image_agent_not_in_project", 403);
        if (!participants.some(x => x.kind === "openai" && x.ref.toLowerCase() === id)) participants.push({ kind: "openai", ref: id, name: agent.name });
      }
      for (const id of remove) {
        const member = participants.find(x => x.kind === "openai" && x.ref.toLowerCase() === id);
        if (!member) continue;
        const row = db.prepare("SELECT modality FROM relay_agents_openai WHERE id = ? AND owner_id = ?").get(id, auth.userId) as { modality: string } | undefined;
        if (row?.modality !== "image") reject("cannot_modify_chat_participant");
      }
      const next = participants.filter(x => x.kind !== "openai" || !remove.includes(x.ref.toLowerCase()));
      if (next.length > 64) reject("too_many_participants");
      const revision = (conv.image_membership_revision ?? 0) + 1;
      db.prepare("UPDATE relay_conversations SET participants = ?, image_membership_revision = ? WHERE id = ? AND owner_id = ?").run(JSON.stringify(next), revision, convId, auth.userId);
      for (const id of remove) cancelConversationQueue(convId, id);
      return { participants: next, image_membership_revision: revision, mode: conv.mode, group_id: conv.group_id };
    })();
    res.json(result);
  }));
}

/** Internal production entry: verifies project ownership and its selected image model. */
export function enqueueProductionImage(ownerId: string, projectId: string, body: Record<string, unknown>) {
  const project = db.prepare("SELECT state_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?").get(projectId, ownerId) as {state_json: string} | undefined;
  if (!project || parseJson<Record<string, unknown>>(project.state_json, {}).imageAgentId !== body.agent_id) reject("image_agent_not_in_project", 403);
  return enqueueImage({userId: ownerId, actorId: ownerId, displayName: "Production"}, body, null, false, projectId).job;
}
