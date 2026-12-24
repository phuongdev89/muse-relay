import type {
  CinemaFlowMediaRef,
  ToolGenerationJob,
  ToolGenerationJobSlot,
  ToolGenerationSlotError,
  ToolGenerationSlotState,
  ToolGenerationSlotStatus,
} from "../../types";

export const M4A_STATE_TO_STATUS: Record<ToolGenerationSlotState, ToolGenerationSlotStatus> = {
  queued: "queued",
  held: "queued",
  retry_wait: "queued",
  preparing: "queued",
  submitting: "running",
  submitted: "running",
  generating: "running",
  checking_history: "running",
  downloading: "running",
  download_retry: "running",
  needs_review: "needs_review",
  completed: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
};

export function resolveSlotStatus(
  status?: ToolGenerationSlotStatus | null,
  state?: ToolGenerationSlotState | string | null,
): ToolGenerationSlotStatus {
  if (state && state in M4A_STATE_TO_STATUS) {
    return M4A_STATE_TO_STATUS[state as ToolGenerationSlotState];
  }
  return status ?? "queued";
}

export function formatSlotStateDetail(
  status: ToolGenerationSlotStatus,
  state?: string | null,
): string {
  const clean = state?.trim() ?? "";
  if (!clean || clean === status) return "";
  return clean;
}

export function resolveCanvasJobStatusText(
  row: Pick<CanvasJobSlotRow, "m4aJobId" | "status" | "state">,
  t: (
    key:
      | "cf.jobStatusNeedsReview"
      | "cf.jobStatusSucceeded"
      | "cf.jobStatusFailed"
      | "cf.jobStatusCancelled"
      | "cf.jobStatusQueued",
  ) => string,
): string {
  if (row.status === "needs_review") return t("cf.jobStatusNeedsReview");
  if (row.status === "succeeded") return t("cf.jobStatusSucceeded");
  if (row.status === "failed") return t("cf.jobStatusFailed");
  if (row.status === "cancelled") return t("cf.jobStatusCancelled");

  const cleanState = row.state?.trim() ?? "";
  if (row.m4aJobId) {
    return cleanState || row.status;
  }
  if (cleanState && cleanState !== "queued") {
    return cleanState;
  }
  return t("cf.jobStatusQueued");
}

export interface CanvasJobSlotRow {
  key: string;
  nodeKey: string;
  runToken: number;
  jobId: string | null;
  index: number;
  m4aJobId: string | null;
  museName: string;
  status: ToolGenerationSlotStatus;
  state?: ToolGenerationSlotState | string | null;
  error: ToolGenerationSlotError | null;
  pendingAction: "resubmit" | "cancel" | null;
  resultRef?: CinemaFlowMediaRef | null;
}

export type CanvasNodeGridItem =
  | { kind: "placeholder"; key: string; slotRow: CanvasJobSlotRow }
  | { kind: "candidate"; key: string; candidate: CinemaFlowMediaRef; candidateIndex: number };

export function slotIdentityKey(jobId: string, index: number): string {
  return `${jobId}:${index}`;
}

export function pendingSlotIdentityKey(
  nodeKey: string,
  runToken: number,
  index: number,
): string {
  return `pending:${nodeKey}:${runToken}:${index}`;
}

export function isWaitingOrReviewStatus(status: ToolGenerationSlotStatus): boolean {
  return status === "queued" || status === "running" || status === "needs_review";
}

export function formatSlotErrorReason(
  error: ToolGenerationSlotError | null | undefined,
): string {
  if (!error) return "";
  const code = error.code?.trim() ?? "";
  const message = error.message?.trim() ?? "";
  if (code && message && code !== message) {
    return `${code}: ${message}`;
  }
  return message || code;
}

export function createPendingSlotRows(
  nodeKey: string,
  runToken: number,
  count: number,
): CanvasJobSlotRow[] {
  const safeCount = Math.max(1, Math.floor(count));
  return Array.from({ length: safeCount }, (_, index) => ({
    key: pendingSlotIdentityKey(nodeKey, runToken, index),
    nodeKey,
    runToken,
    jobId: null,
    index,
    m4aJobId: null,
    museName: "",
    status: "queued" as const,
    state: "queued",
    error: null,
    pendingAction: null,
    resultRef: null,
  }));
}

export function bindStartedJobToRows(
  rows: CanvasJobSlotRow[],
  nodeKey: string,
  runToken: number,
  jobId: string,
  startedJobs: Array<{
    index: number;
    recipient: string;
    muse_name: string;
    m4a_job_id?: string;
    status?: ToolGenerationSlotStatus;
    state?: string | null;
  }>,
  locallyCancelledPendingKeys: ReadonlySet<string>,
): { rows: CanvasJobSlotRow[]; cancelledIndicesToNotify: number[] } {
  const cancelledIndicesToNotify: number[] = [];
  const startedByIndex = new Map(startedJobs.map((j) => [j.index, j]));

  const nextRows: CanvasJobSlotRow[] = [];
  const matchedIndices = new Set<number>();

  for (const row of rows) {
    if (row.nodeKey === nodeKey && row.runToken === runToken && row.jobId === null) {
      matchedIndices.add(row.index);
      const pendingKey = pendingSlotIdentityKey(nodeKey, runToken, row.index);
      if (locallyCancelledPendingKeys.has(pendingKey)) {
        cancelledIndicesToNotify.push(row.index);
        continue;
      }
      const started = startedByIndex.get(row.index);
      const status = resolveSlotStatus(started?.status ?? row.status, started?.state ?? row.state);
      nextRows.push({
        ...row,
        key: slotIdentityKey(jobId, row.index),
        jobId,
        m4aJobId: started?.m4a_job_id ?? row.m4aJobId,
        museName: started?.muse_name || row.museName,
        status,
        state: started?.state ?? row.state ?? status,
      });
    } else {
      nextRows.push(row);
    }
  }

  for (const started of startedJobs) {
    if (matchedIndices.has(started.index)) continue;
    const pendingKey = pendingSlotIdentityKey(nodeKey, runToken, started.index);
    if (locallyCancelledPendingKeys.has(pendingKey)) {
      cancelledIndicesToNotify.push(started.index);
      continue;
    }
    const idKey = slotIdentityKey(jobId, started.index);
    if (nextRows.some((r) => r.key === idKey)) continue;
    const startedStatus = resolveSlotStatus(started.status, started.state);
    nextRows.push({
      key: idKey,
      nodeKey,
      runToken,
      jobId,
      index: started.index,
      m4aJobId: started.m4a_job_id ?? null,
      museName: started.muse_name ?? "",
      status: startedStatus,
      state: started.state ?? startedStatus,
      error: null,
      pendingAction: null,
      resultRef: null,
    });
  }

  return { rows: nextRows, cancelledIndicesToNotify };
}

function pruneFinishedBatch(rows: CanvasJobSlotRow[], jobId: string): CanvasJobSlotRow[] {
  const hasWaiting = rows.some(
    (r) => r.jobId === jobId && isWaitingOrReviewStatus(r.status),
  );
  if (hasWaiting) return rows;
  return rows.filter((r) => r.jobId !== jobId);
}

export function applySlotStatusToRows(
  rows: CanvasJobSlotRow[],
  jobId: string,
  index: number,
  patch: {
    m4aJobId?: string;
    status: ToolGenerationSlotStatus;
    state?: string | null;
    error: ToolGenerationSlotError | null;
  },
  locallyCancelledSlotKeys: ReadonlySet<string>,
): CanvasJobSlotRow[] {
  const idKey = slotIdentityKey(jobId, index);
  const resolvedStatus = resolveSlotStatus(patch.status, patch.state);
  if (locallyCancelledSlotKeys.has(idKey)) {
    return pruneFinishedBatch(
      rows.filter((r) => r.key !== idKey),
      jobId,
    );
  }
  if (resolvedStatus === "cancelled" || resolvedStatus === "failed") {
    return pruneFinishedBatch(
      rows.filter((r) => r.key !== idKey),
      jobId,
    );
  }
  const updated = rows.map((row) =>
    row.key === idKey
      ? {
          ...row,
          m4aJobId: patch.m4aJobId ?? row.m4aJobId,
          status: resolvedStatus,
          state: patch.state !== undefined ? patch.state : row.state,
          error: patch.error,
        }
      : row,
  );
  return pruneFinishedBatch(updated, jobId);
}

export function applySlotResultToRows(
  rows: CanvasJobSlotRow[],
  jobId: string,
  index: number,
  resultRef: CinemaFlowMediaRef | null,
  locallyCancelledSlotKeys: ReadonlySet<string>,
): CanvasJobSlotRow[] {
  const idKey = slotIdentityKey(jobId, index);
  if (locallyCancelledSlotKeys.has(idKey)) {
    return pruneFinishedBatch(
      rows.filter((r) => r.key !== idKey),
      jobId,
    );
  }
  const updated = rows.flatMap((row) => {
    if (row.key !== idKey) return [row];
    if (!resultRef) return [];
    return [
      {
        ...row,
        status: "succeeded" as const,
        error: null,
        pendingAction: null,
        resultRef,
      },
    ];
  });
  return pruneFinishedBatch(updated, jobId);
}

export function nodeKeyForToolJob(job: Pick<ToolGenerationJob, "scene_index" | "node_type">): string {
  return `${job.node_type}_${job.scene_index}`;
}

export function reconcileToolJobsIntoSlotRows(
  prevRows: CanvasJobSlotRow[],
  jobs: ToolGenerationJob[],
  locallyCancelledSlotKeys: ReadonlySet<string>,
  deletedPaths?: ReadonlySet<string>,
  deletedNodePaths?: ReadonlyMap<string, ReadonlySet<string>>,
  nowIso = new Date().toISOString(),
): CanvasJobSlotRow[] {
  if (jobs.length === 0) return prevRows;
  const existingByKey = new Map(prevRows.map((r) => [r.key, r]));
  const updatedJobIds = new Set(jobs.map((j) => j.id));
  const nextRows: CanvasJobSlotRow[] = prevRows.filter(
    (r) => r.jobId === null || !updatedJobIds.has(r.jobId),
  );

  for (const job of jobs) {
    if (job.status !== "running") continue;
    const nodeKey = nodeKeyForToolJob(job);
    const resultByIndex = new Map(job.results.map((r) => [r.index, r]));
    const count = Math.max(job.expected_count, job.jobs.length);
    const batchRows: CanvasJobSlotRow[] = [];

    for (let i = 0; i < count; i += 1) {
      const slot = job.jobs.find((s) => s.index === i);
      const index = slot?.index ?? i;
      const idKey = slotIdentityKey(job.id, index);
      if (locallyCancelledSlotKeys.has(idKey) || slot?.local_cancelled) {
        continue;
      }
      const prev = existingByKey.get(idKey);
      const res = resultByIndex.get(index);
      const firstPath = res?.file_paths.find((p) => p.trim().length > 0)?.trim();
      if (firstPath && (deletedPaths?.has(firstPath) || deletedNodePaths?.get(nodeKey)?.has(firstPath))) {
        continue;
      }
      if (firstPath) {
        batchRows.push({
          key: idKey,
          nodeKey,
          runToken: prev?.runToken ?? 0,
          jobId: job.id,
          index,
          m4aJobId: slot?.m4a_job_id ?? prev?.m4aJobId ?? null,
          museName: res?.muse_name || slot?.muse_name || prev?.museName || "",
          status: "succeeded",
          error: null,
          pendingAction: null,
          resultRef:
            prev?.resultRef && prev.resultRef.file_path === firstPath
              ? prev.resultRef
              : {
                  id: `${job.id}_${index}`,
                  file_path: firstPath,
                  muse_recipient: res?.recipient || undefined,
                  muse_name: res?.muse_name || undefined,
                  created_at: nowIso,
                },
        });
        continue;
      }
      if (res?.error) continue;
      const status = resolveSlotStatus(slot?.status ?? "running", slot?.state);
      if (!isWaitingOrReviewStatus(status)) continue;
      batchRows.push({
        key: idKey,
        nodeKey,
        runToken: prev?.runToken ?? 0,
        jobId: job.id,
        index,
        m4aJobId: slot?.m4a_job_id ?? prev?.m4aJobId ?? null,
        museName: slot?.muse_name || prev?.museName || "",
        status,
        state: slot?.state ?? prev?.state ?? status,
        error: slot?.error ?? null,
        pendingAction: prev?.pendingAction ?? null,
        resultRef: null,
      });
    }

    if (batchRows.some((r) => isWaitingOrReviewStatus(r.status))) {
      nextRows.push(...batchRows);
    }
  }

  return nextRows;
}

export function buildNodeGridItems(
  nodeSlotRows: CanvasJobSlotRow[],
  existingCandidates: CinemaFlowMediaRef[],
  deletedPaths?: ReadonlySet<string>,
): CanvasNodeGridItem[] {
  const orderedSlots = [...nodeSlotRows].sort((a, b) => a.index - b.index);
  const candidateIndexByPath = new Map<string, number>();
  existingCandidates.forEach((cand, idx) => {
    if (cand.file_path && !deletedPaths?.has(cand.file_path) && !candidateIndexByPath.has(cand.file_path)) {
      candidateIndexByPath.set(cand.file_path, idx);
    }
  });

  const usedPaths = new Set<string>();
  const items: CanvasNodeGridItem[] = [];

  for (const row of orderedSlots) {
    if (row.resultRef && row.resultRef.file_path && !deletedPaths?.has(row.resultRef.file_path)) {
      usedPaths.add(row.resultRef.file_path);
      const matchedIdx = candidateIndexByPath.get(row.resultRef.file_path);
      const candidate =
        matchedIdx !== undefined ? existingCandidates[matchedIdx]! : row.resultRef;
      items.push({
        kind: "candidate",
        key: `slot_cand_${row.key}`,
        candidate,
        candidateIndex: matchedIdx ?? -1,
      });
    } else if (!row.resultRef) {
      items.push({
        kind: "placeholder",
        key: `slot_ph_${row.key}`,
        slotRow: row,
      });
    }
  }

  existingCandidates.forEach((cand, idx) => {
    if (cand.file_path && (usedPaths.has(cand.file_path) || deletedPaths?.has(cand.file_path))) return;
    items.push({
      kind: "candidate",
      key: `cand_${cand.id}`,
      candidate: cand,
      candidateIndex: idx,
    });
  });

  return items;
}

export interface ProjectChatSlotEntry {
  key: string;
  job: ToolGenerationJob;
  slot: ToolGenerationJobSlot;
  status: ToolGenerationSlotStatus;
  state: string | null;
  isTyping: boolean;
  agentName: string;
  sortMs: number;
}

export function buildProjectChatSlotEntries(
  activeJobs: ToolGenerationJob[],
): ProjectChatSlotEntry[] {
  const entries: ProjectChatSlotEntry[] = [];
  for (const job of activeJobs) {
    if (job.status !== "running") continue;
    const resultByIndex = new Map(job.results.map((r) => [r.index, r]));
    const baseMs = Date.parse(job.created_at) || Date.now();
    for (const slot of job.jobs) {
      if (slot.local_cancelled) continue;
      const res = resultByIndex.get(slot.index);
      const hasFile = Boolean(res?.file_paths.some((p) => p.trim().length > 0));
      if (hasFile || res?.error) continue;
      const status = resolveSlotStatus(slot.status ?? "queued", slot.state);
      if (!isWaitingOrReviewStatus(status)) continue;
      entries.push({
        key: slotIdentityKey(job.id, slot.index),
        job,
        slot,
        status,
        state: slot.state ?? null,
        isTyping: status === "queued" || status === "running",
        agentName: slot.muse_name || slot.recipient,
        sortMs: baseMs + slot.index + 1,
      });
    }
  }
  return entries;
}
