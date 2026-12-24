import { createHash, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { insertMuseJobSync, pollMuseResult, type MuseRow } from "./gateway.js";

type Obj = Record<string, any>;

export const PRODUCTION_QUOTA_MAX_AGE_MS = 5 * 60_000;
export const MAX_ACTIVE_TASKS_PER_AGENT = 3;
export const DISPATCH_SOFT_CAP_TASKS_PER_AGENT = MAX_ACTIVE_TASKS_PER_AGENT;
export interface AgentUsageMetrics {
  freePercent: number | null;
  additionalTokens: number | null;
  checkedAt?: number;
}

function parseFiniteNum(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseJsonObjectFromText(raw: string): Obj | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === "object" && !Array.isArray(direct)) return direct as Obj;
  } catch {
    // Fallback to fenced or embedded JSON extraction below.
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    try {
      const inner = JSON.parse(fenced[1].trim());
      if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner as Obj;
    } catch {
      // Ignore malformed fenced JSON.
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === "object" && !Array.isArray(sliced)) return sliced as Obj;
    } catch {
      // Ignore malformed slice.
    }
  }
  return null;
}

/** Parses human-readable token counts such as "31B", "500M tokens left", or "120K". */
export function parseTokenMagnitude(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? Math.max(0, val) : null;
  if (typeof val !== "string") return null;
  const cleaned = val.trim().replace(/,/g, "");
  if (!cleaned) return null;
  if (/^(?:none|n\/a|null|hết|-)$/i.test(cleaned)) return 0;
  const match = /^~?\s*([0-9]+(?:\.[0-9]+)?)\s*(trillion|t|billion|b|million|m|thousand|k)?(?:\b|[^a-z]|$)/i.exec(
    cleaned,
  );
  if (!match) return null;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return null;
  const suffix = (match[2] ?? "").toLowerCase();
  const multipliers: Record<string, number> = {
    k: 1e3,
    thousand: 1e3,
    m: 1e6,
    million: 1e6,
    b: 1e9,
    billion: 1e9,
    t: 1e12,
    trillion: 1e12,
  };
  return num * (multipliers[suffix] ?? 1);
}

/** Returns true only when emailOwner is present and its domain does not end with gmail.com. */
export function isNonGmailEmail(emailOwner: string | null | undefined): boolean {
  const email = typeof emailOwner === "string" ? emailOwner.trim() : "";
  if (!email) return false;
  return !/(?:^|[@.])gmail\.com$/i.test(email);
}

function parseUsageMetricsFromOutput(rawOutput: string): AgentUsageMetrics | null {
  let outer: Obj | null = null;
  try {
    const parsed = JSON.parse(rawOutput);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      outer = parsed as Obj;
    }
  } catch {
    return null;
  }
  if (!outer) return null;

  let payload: Obj | null = null;
  if (outer.notes && typeof outer.notes === "object" && !Array.isArray(outer.notes)) {
    payload = outer.notes as Obj;
  } else if (typeof outer.notes === "string") {
    payload = parseJsonObjectFromText(outer.notes);
  }
  if (!payload && typeof outer.text === "string") {
    payload = parseJsonObjectFromText(outer.text);
  }
  if (
    !payload &&
    ("weekly_remaining_percent" in outer ||
      "weekly_used_percent" in outer ||
      "additional_tokens_remaining" in outer)
  ) {
    payload = outer;
  }
  if (!payload) return null;

  const rawRemaining = parseFiniteNum(payload.weekly_remaining_percent);
  const rawUsed = parseFiniteNum(payload.weekly_used_percent);
  const freePercent =
    rawRemaining !== null
      ? Math.max(0, Math.min(100, rawRemaining))
      : rawUsed !== null
        ? Math.max(0, Math.min(100, 100 - rawUsed))
        : null;
  const additionalTokens = parseTokenMagnitude(payload.additional_tokens_remaining);
  if (freePercent === null && additionalTokens === null) return null;
  return { freePercent, additionalTokens };
}

export function getAgentUsageMetricsMap(ownerId: string): Map<string, AgentUsageMetrics> {
  const rows = db
    .prepare(
      `SELECT LOWER(m.recipient) AS recipient, r.output AS output, r.created_at AS checked_at
       FROM relay_messages m
       JOIN relay_results r ON r.message_id = m.id
       WHERE m.owner_id = ?
         AND m.action = 'command'
         AND json_extract(m.params, '$.command') = 'usage'
         AND r.status = 'done'
       ORDER BY julianday(r.created_at) DESC, julianday(m.created_at) DESC, r.rowid DESC
       LIMIT 500`,
    )
    .all(ownerId) as Array<{ recipient: string; output: string; checked_at: string }>;

  const map = new Map<string, AgentUsageMetrics>();
  const seen = new Set<string>();
  for (const row of rows) {
    const rec = row.recipient.toLowerCase();
    if (seen.has(rec)) continue;
    seen.add(rec);
    const metrics = parseUsageMetricsFromOutput(row.output);
    if (metrics) map.set(rec, {...metrics, checkedAt: Date.parse(row.checked_at.endsWith("Z") ? row.checked_at : row.checked_at.replace(" ", "T") + "Z")});
  }
  return map;
}

export function getAgentLatestSpeedMap(ownerId: string, kind: "image" | "video"): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT LOWER(recipient) AS recipient, claimed_at, created_at, completed_at
       FROM relay_messages
       WHERE owner_id = ?
         AND action = ?
         AND status = 'done'
         AND completed_at IS NOT NULL
       ORDER BY completed_at DESC, rowid DESC
       LIMIT 500`,
    )
    .all(ownerId, kind) as Array<{
    recipient: string;
    claimed_at: string | null;
    created_at: string;
    completed_at: string;
  }>;

  const map = new Map<string, number>();
  for (const row of rows) {
    const rec = row.recipient.toLowerCase();
    if (map.has(rec)) continue;
    const startRaw = row.claimed_at || row.created_at;
    const startMs = Date.parse(startRaw.endsWith("Z") ? startRaw : startRaw.replace(" ", "T") + "Z");
    const endMs = Date.parse(
      row.completed_at.endsWith("Z") ? row.completed_at : row.completed_at.replace(" ", "T") + "Z",
    );
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      map.set(rec, endMs - startMs);
    }
  }
  return map;
}

export interface DispatchPolicyCandidate<T> {
  item: T;
  freeQuotaPercent: number;
  nonGmailEmail: boolean;
  preferred?: boolean;
  unusedInRound?: boolean;
  activeLoad?: number;
  idle?: boolean;
  rejections?: number;
  rrOffset?: number;
  additionalTokens: number;
  latestSpeedMs: number;
  latestQaScore: number;
  randomOrder: number;
}

function candidateActiveLoad<T>(candidate: DispatchPolicyCandidate<T>): number {
  if (typeof candidate.activeLoad === "number" && Number.isFinite(candidate.activeLoad)) {
    return Math.max(0, candidate.activeLoad);
  }
  return candidate.idle === false ? 1 : 0;
}

export function sortByDispatchPolicy<T>(
  candidates: DispatchPolicyCandidate<T>[],
): DispatchPolicyCandidate<T>[] {
  return candidates.sort((a, b) => {
    // 1. Prefer agent with more free quota.
    if (a.freeQuotaPercent !== b.freeQuotaPercent) return b.freeQuotaPercent - a.freeQuotaPercent;
    // 2. Prefer agent whose email does not end with gmail.com.
    if (a.nonGmailEmail !== b.nonGmailEmail) return a.nonGmailEmail ? -1 : 1;
    // Secondary scheduling mechanisms (only after priorities 1-2, before priority 3).
    const aLoad = candidateActiveLoad(a);
    const bLoad = candidateActiveLoad(b);
    const aOverSoftCap = aLoad >= DISPATCH_SOFT_CAP_TASKS_PER_AGENT;
    const bOverSoftCap = bLoad >= DISPATCH_SOFT_CAP_TASKS_PER_AGENT;
    if (aOverSoftCap !== bOverSoftCap) return aOverSoftCap ? 1 : -1;
    if ((a.unusedInRound ?? false) !== (b.unusedInRound ?? false)) return a.unusedInRound ? -1 : 1;
    if ((a.preferred ?? false) !== (b.preferred ?? false)) return a.preferred ? -1 : 1;
    if (aLoad !== bLoad) return aLoad - bLoad;
    if ((a.rejections ?? 0) !== (b.rejections ?? 0)) return (a.rejections ?? 0) - (b.rejections ?? 0);
    if ((a.rrOffset ?? 0) !== (b.rrOffset ?? 0)) return (a.rrOffset ?? 0) - (b.rrOffset ?? 0);
    // 3. Prefer agent with more additional quota.
    if (a.additionalTokens !== b.additionalTokens) return b.additionalTokens - a.additionalTokens;
    // 4. Prefer agent with faster completion speed on its most recent task.
    if (a.latestSpeedMs !== b.latestSpeedMs) return a.latestSpeedMs < b.latestSpeedMs ? -1 : 1;
    // 5. Prefer agent with higher score on its most recent QA-reviewed task.
    if (a.latestQaScore !== b.latestQaScore) return b.latestQaScore - a.latestQaScore;
    // 6. Random tie-breaker.
    if (a.randomOrder !== b.randomOrder) return a.randomOrder < b.randomOrder ? -1 : 1;
    return 0;
  });
}

const selectActiveRelayMessageLoadStmt = db.prepare(`
  SELECT LOWER(recipient) AS recipient, COUNT(*) AS active_count
  FROM relay_messages
  WHERE owner_id = ?
    AND action IN ('image', 'video')
    AND (status = 'processing' OR (status = 'pending' AND expires_at_unix > ?))
  GROUP BY LOWER(recipient)
`);

const selectUnlinkedGenerationJobLoadStmt = db.prepare(`
  SELECT LOWER(json_extract(slot.value, '$.recipient')) AS recipient, COUNT(*) AS active_count
  FROM relay_tool_generation_jobs j, json_each(j.jobs_meta_json) slot
  WHERE j.owner_id = ?
    AND j.status IN ('queued', 'running')
    AND json_extract(slot.value, '$.message_id') IS NULL
    AND json_extract(slot.value, '$.image_job_id') IS NULL
    AND json_type(slot.value, '$.recipient') = 'text'
    AND length(trim(json_extract(slot.value, '$.recipient'))) > 0
    AND NOT EXISTS (
      SELECT 1 FROM json_each(j.results_json) res
      WHERE json_extract(res.value, '$.index') = json_extract(slot.value, '$.index')
    )
  GROUP BY LOWER(json_extract(slot.value, '$.recipient'))
`);

const selectActiveOpenAiMediaLoadStmt = db.prepare(`
  SELECT LOWER(account_id) AS recipient, COUNT(*) AS active_count
  FROM relay_openai_media_jobs
  WHERE owner_id = ?
    AND status IN ('queued', 'in_progress')
    AND account_id IS NOT NULL
    AND length(trim(account_id)) > 0
  GROUP BY LOWER(account_id)
`);

const inFlightDispatchReservations = new Map<string, { ownerId: string; counts: Map<string, number> }>();

export interface InFlightDispatchReservation {
  releaseRecipient: (recipient: string) => void;
  releaseAll: () => void;
}

/** Tracks in-flight dispatch selections before DB persistence to prevent concurrent double-picks. */
export function reserveInFlightDispatchSlots(
  ownerId: string,
  recipients: string[],
): InFlightDispatchReservation {
  const id = randomUUID();
  const counts = new Map<string, number>();
  for (const r of recipients) {
    const rec = r.trim().toLowerCase();
    if (!rec) continue;
    counts.set(rec, (counts.get(rec) ?? 0) + 1);
  }
  if (counts.size > 0) {
    inFlightDispatchReservations.set(id, { ownerId, counts });
  }
  return {
    releaseRecipient: (recipient: string) => {
      const entry = inFlightDispatchReservations.get(id);
      if (!entry) return;
      const rec = recipient.trim().toLowerCase();
      const next = (entry.counts.get(rec) ?? 0) - 1;
      if (next > 0) {
        entry.counts.set(rec, next);
      } else {
        entry.counts.delete(rec);
      }
      if (entry.counts.size === 0) {
        inFlightDispatchReservations.delete(id);
      }
    },
    releaseAll: () => {
      inFlightDispatchReservations.delete(id);
    },
  };
}

/** Returns per-agent queued + running + in-flight production task counts for an owner. */
export function getActiveProductionLoadMap(
  ownerId: string,
  nowUnix = Math.floor(Date.now() / 1000),
): Map<string, number> {
  const loadMap = new Map<string, number>();
  const addCount = (recipient: string | null | undefined, count: number) => {
    const rec = typeof recipient === "string" ? recipient.trim().toLowerCase() : "";
    if (!rec || count <= 0) return;
    loadMap.set(rec, (loadMap.get(rec) ?? 0) + count);
  };

  const msgRows = selectActiveRelayMessageLoadStmt.all(ownerId, nowUnix) as Array<{
    recipient: string;
    active_count: number;
  }>;
  for (const row of msgRows) addCount(row.recipient, row.active_count);

  const jobRows = selectUnlinkedGenerationJobLoadStmt.all(ownerId) as Array<{
    recipient: string;
    active_count: number;
  }>;
  for (const row of jobRows) addCount(row.recipient, row.active_count);

  const openAiRows = selectActiveOpenAiMediaLoadStmt.all(ownerId) as Array<{
    recipient: string;
    active_count: number;
  }>;
  for (const row of openAiRows) addCount(row.recipient, row.active_count);

  for (const reservation of inFlightDispatchReservations.values()) {
    if (reservation.ownerId !== ownerId) continue;
    for (const [rec, count] of reservation.counts) {
      addCount(rec, count);
    }
  }
  return loadMap;
}

export function clearInFlightDispatchReservationsForTest(): void {
  inFlightDispatchReservations.clear();
}


export function hasProductionQuota(usage: AgentUsageMetrics | undefined): boolean {
  return Boolean(usage && ((usage.freePercent ?? 0) > 0 || (usage.additionalTokens ?? 0) > 0));
}

/** Missing/stale reports never authorize dispatch. Read-only checks are deduplicated. */
export function checkProductionQuotas(ownerId: string, agents: MuseRow[], nowMs = Date.now()): Map<string, AgentUsageMetrics> {
  const reports = getAgentUsageMetricsMap(ownerId);
  const fresh = new Map<string, AgentUsageMetrics>();
  for (const agent of agents) {
    const recipient = agent.recipient.toLowerCase();
    const report = reports.get(recipient);
    const work = db.prepare(`SELECT MAX(julianday(COALESCE(completed_at, created_at))) AS last_work
      FROM relay_messages WHERE owner_id = ? AND LOWER(recipient) = ? AND action IN ('image','video','chat')`).get(ownerId, recipient) as {last_work: number | null};
    const usedSinceReport = report?.checkedAt !== undefined && work.last_work !== null && (work.last_work - 2440587.5) * 86400000 > report.checkedAt + 1;
    const age = report?.checkedAt === undefined || usedSinceReport ? Infinity : nowMs - report.checkedAt;
    if (age >= 0 && age <= PRODUCTION_QUOTA_MAX_AGE_MS && report) fresh.set(recipient, report);
    if (fresh.has(recipient) && (hasProductionQuota(report) || age < 60_000)) continue;
    const previous = db.prepare(`SELECT status, expires_at_unix, created_at FROM relay_messages
      WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command' AND json_extract(params, '$.command') = 'usage'
      ORDER BY rowid DESC LIMIT 1`).get(ownerId, recipient) as {status: string; expires_at_unix: number; created_at: string} | undefined;
    if (previous && ((['pending','processing'].includes(previous.status) && previous.expires_at_unix * 1000 > nowMs)
      || (previous.status !== "done" && nowMs - Date.parse(previous.created_at.endsWith('Z') ? previous.created_at : previous.created_at.replace(' ', 'T')+'Z') < 60_000))) continue;
    insertMuseJobSync({ownerId, recipient: agent.recipient, action: "command", params: {command: "usage", prompt: "/usage"}});
  }
  return fresh;
}

export function selectNonExhaustedAgents(
  ownerId: string,
  agents: MuseRow[],
): { eligible: MuseRow[]; exhausted: MuseRow[] } {
  const latestQuotas = getAgentUsageMetricsMap(ownerId);
  const eligible: MuseRow[] = [];
  const exhausted: MuseRow[] = [];
  for (const agent of agents) {
    const latest = latestQuotas.get(agent.recipient.toLowerCase());
    if (latest && !hasProductionQuota(latest)) {
      exhausted.push(agent);
    } else {
      eligible.push(agent);
    }
  }
  return { eligible, exhausted };
}

export async function requireProductionQuota(ownerId: string, agent: MuseRow, signal?: AbortSignal): Promise<void> {
  if (hasProductionQuota(checkProductionQuotas(ownerId, [agent]).get(agent.recipient.toLowerCase()))) return;
  const check = db.prepare(`SELECT id FROM relay_messages WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command'
    AND json_extract(params, '$.command') = 'usage' AND status IN ('pending','processing') ORDER BY rowid DESC LIMIT 1`)
    .get(ownerId, agent.recipient.toLowerCase()) as {id: string} | undefined;
  if (check) await pollMuseResult(check.id, 60_000, signal);
  if (!hasProductionQuota(checkProductionQuotas(ownerId, [agent]).get(agent.recipient.toLowerCase()))) throw new Error("agent_quota_unavailable");
}

export const WORKER_COOLDOWN_MS = 2 * 60_000;
let workerCooldownTtlOverrideForTest: number | null = null;

export function getDefaultWorkerCooldownMs(): number {
  return workerCooldownTtlOverrideForTest ?? WORKER_COOLDOWN_MS;
}

export function setWorkerCooldownTtlForTest(ttlMs: number | null): void {
  workerCooldownTtlOverrideForTest = ttlMs === null ? null : Math.max(50, ttlMs);
}

interface WorkerCooldownEntry {
  consecutiveFailures: number;
  cooldownUntil: number;
  recentFailureKeys: Set<string>;
}

const workerCooldowns = new Map<string, WorkerCooldownEntry>();

function cooldownKey(ownerId: string, recipient: string): string {
  return `${ownerId}:${recipient.toLowerCase()}`;
}

export function isRetryableWorkerError(rawError: string | null | undefined): boolean {
  const lower = typeof rawError === "string" ? rawError.trim().toLowerCase() : "";
  if (!lower) return false;
  if (
    /content_policy_rejected|safety_check_failed|safety_check|content_policy|policy_rejected|policy violation|blocked by safety|unsafe content|prohibited content|\bnsfw\b|\bmoderation\b/.test(
      lower,
    )
  ) {
    return false;
  }
  if (
    /invalid_input|invalid_params|invalid_prompt|invalid_aspect_ratio|invalid_reference|asset_not_found|out_of_scope|unsupported_media|bad_request|400 bad request/.test(
      lower,
    )
  ) {
    return false;
  }
  return (
    /worker_quota_exceeded|agent_quota_unavailable|agent_quota_exhausted|quota_exceeded|quota exhausted|insufficient quota|rate_limit|rate limit|too many requests|\b429\b|credit_exhausted|out of credits/.test(
      lower,
    ) ||
    /worker_timeout|job_timeout_\d+s|lease_expired|\btimeout\b|timed out|etimedout|deadline exceeded|504 gateway timeout/.test(
      lower,
    ) ||
    /upstream_error|server_restarted|generation_worker_failed|muse_job_insert_failed|agent_unavailable|client_disconnected|econnreset|econnrefused|enotfound|\b502\b|\b503\b|\b500\b|internal server error|service unavailable|bad gateway|network error|fetch failed|\bupstream\b/.test(
      lower,
    )
  );
}

/** Records a retryable infra/quota/timeout failure and places the worker into a time-bounded cooldown. */
export function recordWorkerInfraFailure(
  ownerId: string,
  recipient: string,
  nowMs = Date.now(),
  ttlMs = getDefaultWorkerCooldownMs(),
  failureKey?: string,
): { consecutiveFailures: number; cooldownUntil: number } {
  const key = cooldownKey(ownerId, recipient);
  const existing = workerCooldowns.get(key);
  if (failureKey && existing?.recentFailureKeys.has(failureKey)) {
    return {
      consecutiveFailures: existing.consecutiveFailures,
      cooldownUntil: existing.cooldownUntil,
    };
  }
  const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
  const boundedTtl = Math.max(50, ttlMs);
  const cooldownUntil = nowMs + boundedTtl;
  const recentFailureKeys = existing?.recentFailureKeys ?? new Set<string>();
  if (failureKey) {
    if (recentFailureKeys.size >= 64) {
      const oldest = recentFailureKeys.values().next().value;
      if (oldest !== undefined) recentFailureKeys.delete(oldest);
    }
    recentFailureKeys.add(failureKey);
  }
  workerCooldowns.set(key, {
    consecutiveFailures,
    cooldownUntil,
    recentFailureKeys,
  });
  return { consecutiveFailures, cooldownUntil };
}

/** Clears consecutive failure count and cooldown when a worker completes a job successfully. */
export function recordWorkerSuccess(ownerId: string, recipient: string): void {
  workerCooldowns.delete(cooldownKey(ownerId, recipient));
}

export function isWorkerInCooldown(ownerId: string, recipient: string, nowMs = Date.now()): boolean {
  const entry = workerCooldowns.get(cooldownKey(ownerId, recipient));
  if (!entry) return false;
  if (nowMs >= entry.cooldownUntil) {
    return false;
  }
  return true;
}

export function getWorkerCooldownState(
  ownerId: string,
  recipient: string,
  nowMs = Date.now(),
): { consecutiveFailures: number; cooldownUntil: number | null; inCooldown: boolean } {
  const entry = workerCooldowns.get(cooldownKey(ownerId, recipient));
  if (!entry) {
    return { consecutiveFailures: 0, cooldownUntil: null, inCooldown: false };
  }
  const inCooldown = nowMs < entry.cooldownUntil;
  return {
    consecutiveFailures: entry.consecutiveFailures,
    cooldownUntil: entry.cooldownUntil,
    inCooldown,
  };
}

export function getEarliestCooldownExpiryMs(
  ownerId: string,
  recipients: Iterable<string>,
  nowMs = Date.now(),
): number | null {
  let earliest: number | null = null;
  for (const rec of recipients) {
    const entry = workerCooldowns.get(cooldownKey(ownerId, rec));
    if (!entry || nowMs >= entry.cooldownUntil) continue;
    if (earliest === null || entry.cooldownUntil < earliest) {
      earliest = entry.cooldownUntil;
    }
  }
  return earliest;
}

export function clearWorkerCooldownsForTest(): void {
  workerCooldowns.clear();
  workerCooldownTtlOverrideForTest = null;
}

export interface ProjectAgentExclusionState {
  failedHashes: Set<string>;
  consecutiveBlocked: boolean;
}

/** Computes a deterministic content fingerprint for per-project failure exclusion. */
export function computeDispatchContentHash(opts: {
  kind: string;
  prompt?: string;
  refPaths?: readonly string[];
}): string {
  const refs = Array.from(
    new Set((opts.refPaths ?? []).map((p) => p.trim()).filter(Boolean)),
  ).sort();
  const normalized = JSON.stringify({
    kind: opts.kind,
    prompt: (opts.prompt ?? "").trim(),
    refs,
  });
  return createHash("sha256").update(normalized).digest("hex");
}

export const PROJECT_AGENT_EXCLUSION_TTL_MS = 5 * 60_000;

const deleteExpiredProjectExclusionsStmt = db.prepare(
  `DELETE FROM relay_project_agent_exclusions
   WHERE project_id = ? AND last_failed_at_ms <= ?`,
);

const selectProjectExclusionsStmt = db.prepare(
  `SELECT LOWER(recipient) AS recipient, failed_content_hashes_json, consecutive_blocked
   FROM relay_project_agent_exclusions
   WHERE project_id = ?`,
);

const selectSingleProjectExclusionStmt = db.prepare(
  `SELECT failed_content_hashes_json, consecutive_blocked, last_failed_at_ms
   FROM relay_project_agent_exclusions
   WHERE project_id = ? AND recipient = ?`,
);

const upsertProjectExclusionStmt = db.prepare(
  `INSERT INTO relay_project_agent_exclusions (
     project_id, recipient, failed_content_hashes_json, consecutive_blocked, last_failed_at_ms, updated_at
   ) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(project_id, recipient) DO UPDATE SET
     failed_content_hashes_json = excluded.failed_content_hashes_json,
     consecutive_blocked = excluded.consecutive_blocked,
     last_failed_at_ms = excluded.last_failed_at_ms,
     updated_at = excluded.updated_at`,
);

const clearConsecutiveBlockStmt = db.prepare(
  `UPDATE relay_project_agent_exclusions
   SET consecutive_blocked = 0, updated_at = ?
   WHERE project_id = ? AND recipient = ? AND consecutive_blocked != 0`,
);

const clearConsecutiveBlockIfNotNewerFailureStmt = db.prepare(
  `UPDATE relay_project_agent_exclusions
   SET consecutive_blocked = 0, updated_at = ?
   WHERE project_id = ? AND recipient = ? AND consecutive_blocked != 0 AND last_failed_at_ms <= ?`,
);

function parseFailedHashes(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0)
      : [];
  } catch {
    return [];
  }
}

/**
 * Records an agent failure in `projectId`: excludes the agent from retrying
 * `contentHash` and blocks it on the immediately following allocation turn.
 */
export function recordProjectAgentFailure(
  projectId: string,
  recipient: string,
  contentHash: string,
  failedAtMs = Date.now(),
): void {
  const rec = recipient.trim().toLowerCase();
  if (!projectId || !rec) return;
  const now = new Date().toISOString();
  const existing = selectSingleProjectExclusionStmt.get(projectId, rec) as
    | { failed_content_hashes_json: string; consecutive_blocked: number; last_failed_at_ms: number }
    | undefined;
  const hashes = parseFailedHashes(existing?.failed_content_hashes_json);
  const nextSet = new Set(hashes);
  if (contentHash) nextSet.add(contentHash);
  const nextFailedAtMs = Math.max(existing?.last_failed_at_ms ?? 0, failedAtMs);
  upsertProjectExclusionStmt.run(projectId, rec, JSON.stringify(Array.from(nextSet)), 1, nextFailedAtMs, now);
}

/**
 * Clears the 1-turn consecutive block after an agent succeeds in `projectId`,
 * ignoring late successes from jobs dispatched before the latest failure.
 */
export function clearProjectAgentConsecutiveBlock(
  projectId: string,
  recipient: string,
  dispatchedAtMs?: number,
): void {
  const rec = recipient.trim().toLowerCase();
  if (!projectId || !rec) return;
  const now = new Date().toISOString();
  if (typeof dispatchedAtMs === "number" && Number.isFinite(dispatchedAtMs)) {
    clearConsecutiveBlockIfNotNewerFailureStmt.run(now, projectId, rec, dispatchedAtMs);
  } else {
    clearConsecutiveBlockStmt.run(now, projectId, rec);
  }
}

/** Returns per-recipient exclusion state for `projectId`, auto-releasing entries older than 5 minutes. */
export function getProjectAgentExclusionsMap(
  projectId: string,
  nowMs = Date.now(),
): Map<string, ProjectAgentExclusionState> {
  const map = new Map<string, ProjectAgentExclusionState>();
  if (!projectId) return map;
  deleteExpiredProjectExclusionsStmt.run(projectId, nowMs - PROJECT_AGENT_EXCLUSION_TTL_MS);
  const rows = selectProjectExclusionsStmt.all(projectId) as Array<{
    recipient: string;
    failed_content_hashes_json: string;
    consecutive_blocked: number;
  }>;
  for (const row of rows) {
    map.set(row.recipient.toLowerCase(), {
      failedHashes: new Set(parseFailedHashes(row.failed_content_hashes_json)),
      consecutiveBlocked: row.consecutive_blocked === 1,
    });
  }
  return map;
}

/** Clears `consecutive_blocked` for recipients that just sat out an allocation turn. */
export function consumeProjectConsecutiveExclusions(
  projectId: string,
  recipients: Iterable<string>,
): void {
  if (!projectId) return;
  const now = new Date().toISOString();
  for (const r of recipients) {
    const rec = r.trim().toLowerCase();
    if (!rec) continue;
    clearConsecutiveBlockStmt.run(now, projectId, rec);
  }
}

/** Filters candidates by project-level same-content failure and consecutive-turn block. */
export function filterEligibleByProjectFailureExclusion<T extends { recipient: string }>(
  projectId: string,
  candidates: T[],
  contentHash?: string,
): { eligible: T[]; skippedConsecutive: string[]; excludedForContent: string[] } {
  const exclusions = getProjectAgentExclusionsMap(projectId);
  const eligible: T[] = [];
  const skippedConsecutive: string[] = [];
  const excludedForContent: string[] = [];
  for (const candidate of candidates) {
    const rec = candidate.recipient.trim().toLowerCase();
    const state = exclusions.get(rec);
    if (state && contentHash && state.failedHashes.has(contentHash)) {
      excludedForContent.push(rec);
      continue;
    }
    if (state?.consecutiveBlocked) {
      skippedConsecutive.push(rec);
      continue;
    }
    eligible.push(candidate);
  }
  return { eligible, skippedConsecutive, excludedForContent };
}
