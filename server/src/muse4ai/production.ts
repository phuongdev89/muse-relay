import { setTimeout as delay } from "node:timers/promises";
import { db } from "../db.js";
import { getGatewayFileForOwner, readGatewayFileBuffer } from "../files.js";
import {
  consumeProjectConsecutiveExclusions, filterEligibleByProjectFailureExclusion,
  getActiveProductionLoadMap, getAgentLatestSpeedMap, isNonGmailEmail,
  isWorkerInCooldown, MAX_ACTIVE_TASKS_PER_AGENT, parseTokenMagnitude,
  reserveInFlightDispatchSlots, sortByDispatchPolicy,
} from "../productionQuota.js";
import { getEffectiveMuse4aiModes } from "./accountModes.js";
import {
  cancelMuse4aiJob, createMuse4aiJob, ensureFilenameExtension, getMuse4aiJob, getMuse4aiStatus,
  listMuse4aiAccounts, Muse4aiApiError, muse4aiJobMatchesAccount, uploadMuse4aiReference,
  type Muse4aiAccount, type Muse4aiJob,
} from "./client.js";
import { getMuse4aiConnection, type Muse4aiConnection } from "./settingsStore.js";

export function studioAccountIds(raw: string | null | undefined): Set<string> | null {
  if (raw == null) return null;
  const values: unknown = JSON.parse(raw);
  return new Set(Array.isArray(values) ? values.filter((id): id is string => typeof id === "string") : []);
}

export async function reserveM4aProduction(
  ownerId: string, assigned: Set<string> | null, kind: "chat" | "image" | "video", count: number,
  hasReferences = false, project?: { id: string; contentHash: string },
  slot?: {
    excluded: ReadonlySet<string>;
    preferred?: string;
    usedInJob: () => ReadonlySet<string>;
    onSelected: (account: Muse4aiAccount, connection: Muse4aiConnection) => void;
  },
  options?: {
    preferred?: string;
    excluded?: ReadonlySet<string>;
    usedInJob?: ReadonlySet<string>;
  },
) {
  const connection = getMuse4aiConnection(ownerId);
  if (!connection) throw new Muse4aiApiError(503, "muse4ai_unconfigured");
  const status = await getMuse4aiStatus(connection);
  const capability = kind === "image" ? (hasReferences ? "image_edit" : "image_from_text")
    : kind === "video" ? (hasReferences ? "video_from_image" : "video_from_text") : "chat";
  if (status.capabilities?.[capability] !== true) throw new Muse4aiApiError(422, "capability_unavailable");
  const accounts = await listMuse4aiAccounts(connection, status);
  assertM4aConnection(ownerId, connection);
  if (assigned?.size === 0) throw new Muse4aiApiError(409, "m4a_roster_required");
  const preferredId = slot?.preferred ?? options?.preferred;
  const excludedSet = slot?.excluded ?? options?.excluded;
  if (preferredId && !accounts.some(account => account.id === preferredId && (!assigned || assigned.has(account.id)))) {
    throw new Muse4aiApiError(400, "invalid_preferred_agent");
  }
  const loads = getActiveProductionLoadMap(ownerId);
  const speeds = kind === "chat" ? new Map<string, number>() : getAgentLatestSpeedMap(ownerId, kind);
  const filtered = project ? filterEligibleByProjectFailureExclusion(
    project.id, accounts.map(account => ({ recipient: account.id, account })), project.contentHash,
  ) : null;
  const eligible = filtered ? filtered.eligible.map(({ account }) => account) : accounts;
  const recent = db.prepare(`
    SELECT LOWER(json_extract(r.value, '$.recipient')) AS recipient,
      json_extract(r.value, '$.duration_ms') AS duration
    FROM relay_tool_generation_jobs j, json_each(j.results_json) r
    WHERE j.owner_id = ? AND j.kind = ? AND json_extract(r.value, '$.duration_ms') IS NOT NULL
    ORDER BY j.updated_at DESC, j.rowid DESC
  `).all(ownerId, kind) as { recipient: string; duration: number }[];
  const recentSpeeds = new Map<string, number>();
  for (const row of recent) if (!recentSpeeds.has(row.recipient)) recentSpeeds.set(row.recipient, row.duration);
  const scores = new Map((db.prepare(`
    SELECT LOWER(recipient) AS recipient, last_qa_score AS score FROM relay_muses
    WHERE owner_id = ? AND last_qa_score IS NOT NULL
  `).all(ownerId) as { recipient: string; score: number }[]).map(row => [row.recipient, row.score]));
  const candidates = eligible.flatMap(account => {
    const { id, alias, quota, execution } = account;
    if ((assigned && !assigned.has(id)) || excludedSet?.has(id.toLowerCase()) ||
        alias.toLowerCase() === "auto" || !["ready", "busy"].includes(account.group) ||
        (kind !== "chat" && !account.media_rotation) ||
        !getEffectiveMuse4aiModes(ownerId, connection, account)[kind] || isWorkerInCooldown(ownerId, id)) return [];
    const free = quota && !quota.stale && quota.weekly_used_percent !== null
      ? Math.max(0, Math.min(100, 100 - quota.weekly_used_percent)) : 0;
    const extra = quota && !quota.stale ? parseTokenMagnitude(quota.additional_remaining_label) ?? 0 : 0;
    if (!(free > 0 || extra > 0) || quota?.tier === "exhausted") return [];
    return [{
      item: account,
      freeQuotaPercent: free,
      nonGmailEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alias) && isNonGmailEmail(alias),
      additionalTokens: extra,
      latestSpeedMs: recentSpeeds.get(id.toLowerCase()) ?? speeds.get(id.toLowerCase()) ?? Infinity,
      latestQaScore: scores.get(id.toLowerCase()) ?? -1,
      activeLoad: Math.max(loads.get(id.toLowerCase()) ?? 0, (execution?.running_http ?? 0) + (execution?.running_ui ?? 0)),
      preferred: preferredId?.toLowerCase() === id.toLowerCase(),
      cap: Math.min(MAX_ACTIVE_TASKS_PER_AGENT, account.max_concurrent || MAX_ACTIVE_TASKS_PER_AGENT),
      randomOrder: Math.random(),
    }];
  });
  const selected: Muse4aiAccount[] = [];
  const used = new Set(slot?.usedInJob() ?? options?.usedInJob);
  while (selected.length < count) {
    const available = candidates.filter(candidate => candidate.activeLoad < candidate.cap);
    const fresh = count > 1 || slot || options?.usedInJob ? available.filter(candidate => !used.has(candidate.item.id.toLowerCase())) : [];
    const first = sortByDispatchPolicy(fresh.length ? fresh : available)[0];
    if (!first) {
      throw new Muse4aiApiError(409, "no_m4a_production_slot", {
        busyOnly: candidates.length > 0,
      });
    }
    first.activeLoad = (first.activeLoad ?? 0) + 1;
    selected.push(first.item);
    used.add(first.item.id.toLowerCase());
  }
  if (project && filtered) consumeProjectConsecutiveExclusions(project.id, filtered.skippedConsecutive);
  if (slot) slot.onSelected(selected[0]!, connection);
  const inFlight = reserveInFlightDispatchSlots(ownerId, slot ? [] : selected.map(account => account.id));
  return { connection, selected, inFlight };
}

export async function reserveM4aProductionWithWait(
  ownerId: string,
  assigned: Set<string> | null,
  kind: "chat" | "image" | "video",
  count: number,
  hasReferences = false,
  project?: { id: string; contentHash: string },
  options?: {
    waitTimeoutMs?: number;
    signal?: AbortSignal;
    waitForSlot?: (maxWaitMs: number, signal?: AbortSignal) => Promise<unknown>;
  },
) {
  const waitTimeoutMs = options?.waitTimeoutMs ?? 15_000;
  const deadline = Date.now() + waitTimeoutMs;
  for (;;) {
    try {
      return await reserveM4aProduction(ownerId, assigned, kind, count, hasReferences, project);
    } catch (error) {
      if (
        !(error instanceof Muse4aiApiError) ||
        error.code !== "no_m4a_production_slot" ||
        !error.busyOnly ||
        !options?.waitForSlot
      ) {
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw error;
      options.signal?.throwIfAborted();
      await options.waitForSlot(Math.min(2_000, remaining), options.signal);
    }
  }
}

function assertM4aConnection(ownerId: string, connection: Muse4aiConnection): void {
  if (getMuse4aiConnection(ownerId)?.id !== connection.id) {
    throw new Muse4aiApiError(409, "muse4ai_connection_changed");
  }
}

export interface M4aProductionRequest {
  prompt: string;
  attachments: string[];
  idempotencyKey: string;
}

export class M4aTerminalJobError extends Muse4aiApiError {}

export async function runM4aProduction(input: {
  ownerId: string; connection: Muse4aiConnection; account: Pick<Muse4aiAccount, "id" | "alias">; kind: "chat" | "image" | "video";
  projectId: string; prompt: string; paths?: string[]; idempotencyKey: string; signal: AbortSignal;
  onJobCreated?: (id: string) => void;
  onStatusChange?: (job: Muse4aiJob) => void;
  waitWhileNeedsReview?: (job: Muse4aiJob, signal: AbortSignal) => Promise<void>;
  cancelRemoteOnAbort?: boolean | (() => boolean);
  referenceCache?: Map<string, Promise<string>>;
  durable?: {
    request?: M4aProductionRequest;
    jobId?: string;
    prepare: (request: M4aProductionRequest) => void;
  };
}) {
  const { ownerId, connection, account, kind, idempotencyKey, signal } = input;
  let job: Muse4aiJob;
  if (input.durable?.jobId) {
    assertM4aConnection(ownerId, connection);
    job = await getMuse4aiJob(input.durable.jobId, connection);
  } else if (input.durable?.request) {
    signal.throwIfAborted();
    assertM4aConnection(ownerId, connection);
    // An alias can be reassigned after a restart. Never submit a replay to another account.
    const current = (await listMuse4aiAccounts(connection)).find(candidate => candidate.id === account.id);
    if (!current || current.alias !== account.alias) {
      throw new Muse4aiApiError(409, "m4a_production_account_changed");
    }
    signal.throwIfAborted();
    assertM4aConnection(ownerId, connection);
    job = await createMuse4aiJob({ kind, account: account.alias, ...input.durable.request }, connection);
  } else {
    const attachments: string[] = [];
    for (const path of input.paths ?? []) {
      signal.throwIfAborted();
      assertM4aConnection(ownerId, connection);
      if (!getGatewayFileForOwner(path, ownerId)) throw new Muse4aiApiError(404, "file_not_found");
      const cached = input.referenceCache?.get(path);
      if (cached) {
        attachments.push(await cached);
        continue;
      }
      const { buffer, name, mimeType } = readGatewayFileBuffer(path);
      const uploadPromise = uploadMuse4aiReference(buffer, ensureFilenameExtension(name, mimeType), connection);
      input.referenceCache?.set(path, uploadPromise);
      try {
        attachments.push(await uploadPromise);
      } catch (err) {
        input.referenceCache?.delete(path);
        throw err;
      }
    }
    signal.throwIfAborted();
    assertM4aConnection(ownerId, connection);
    const current = (await listMuse4aiAccounts(connection)).find(candidate => candidate.id === account.id);
    const roster = db.prepare("SELECT m4a_account_ids_json FROM relay_tool_projects WHERE id = ? AND owner_id = ?")
      .get(input.projectId, ownerId) as { m4a_account_ids_json: string | null } | undefined;
    if (!current || current.alias !== account.alias || !roster ||
        (studioAccountIds(roster.m4a_account_ids_json)?.has(account.id) === false) ||
        !getEffectiveMuse4aiModes(ownerId, connection, current)[kind] ||
        (kind !== "chat" && !current.media_rotation)) {
      throw new Muse4aiApiError(409, "m4a_production_account_changed");
    }
    signal.throwIfAborted();
    assertM4aConnection(ownerId, connection);
    const request = { prompt: input.prompt, attachments, idempotencyKey };
    input.durable?.prepare(request);
    job = await createMuse4aiJob({ kind, account: account.alias, ...request }, connection);
  }
  try {
    if (!muse4aiJobMatchesAccount(job, account.alias)) throw new Muse4aiApiError(502, "muse4ai_job_mismatch");
    input.onJobCreated?.(job.id);
    let lastStatusKey = "";
    const notifyStatus = (currentJob: Muse4aiJob) => {
      const nextKey = `${currentJob.status}:${currentJob.state ?? ""}:${currentJob.error?.code ?? ""}:${currentJob.error?.message ?? ""}`;
      if (nextKey === lastStatusKey) return;
      lastStatusKey = nextKey;
      input.onStatusChange?.(currentJob);
    };
    for (;;) {
      signal.throwIfAborted();
      assertM4aConnection(ownerId, connection);
      if (job.kind !== kind || ((job.account || job.status === "succeeded") && !muse4aiJobMatchesAccount(job, account.alias))) {
        throw new Muse4aiApiError(502, "muse4ai_job_mismatch");
      }
      notifyStatus(job);
      if (job.status === "succeeded") return job;
      if (job.status === "needs_review" && input.waitWhileNeedsReview) {
        await input.waitWhileNeedsReview(job, signal);
        signal.throwIfAborted();
        job = await getMuse4aiJob(job.id, connection);
        continue;
      }
      if (job.status !== "queued" && job.status !== "running") {
        throw new M4aTerminalJobError(502, job.error?.code ?? `m4a_${job.status}`);
      }
      await delay(1_500, undefined, { signal });
      job = await getMuse4aiJob(job.id, connection);
    }
  } catch (error) {
    const allowCancel = typeof input.cancelRemoteOnAbort === "function"
      ? input.cancelRemoteOnAbort()
      : (input.cancelRemoteOnAbort ?? true);
    if (!input.durable && allowCancel && (job.status === "running" || job.status === "queued") && muse4aiJobMatchesAccount(job, account.alias)) {
      await cancelMuse4aiJob(job.id, connection).catch(() => {});
    }
    throw error;
  }
}
