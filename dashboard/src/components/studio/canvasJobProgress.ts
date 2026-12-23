import type {
  CinemaFlowMediaRef,
  ToolGenerationJob,
  ToolGenerationSlotError,
  ToolGenerationSlotStatus,
} from "../../types";

export interface CanvasJobSlotRow {
  key: string;
  nodeKey: string;
  runToken: number;
  jobId: string | null;
  index: number;
  m4aJobId: string | null;
  museName: string;
  status: ToolGenerationSlotStatus;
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
      nextRows.push({
        ...row,
        key: slotIdentityKey(jobId, row.index),
        jobId,
        m4aJobId: started?.m4a_job_id ?? row.m4aJobId,
        museName: started?.muse_name || row.museName,
        status: started?.status ?? row.status,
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
    nextRows.push({
      key: idKey,
      nodeKey,
      runToken,
      jobId,
      index: started.index,
      m4aJobId: started.m4a_job_id ?? null,
      museName: started.muse_name ?? "",
      status: started.status ?? "queued",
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
    error: ToolGenerationSlotError | null;
  },
  locallyCancelledSlotKeys: ReadonlySet<string>,
): CanvasJobSlotRow[] {
  const idKey = slotIdentityKey(jobId, index);
  if (locallyCancelledSlotKeys.has(idKey)) {
    return pruneFinishedBatch(
      rows.filter((r) => r.key !== idKey),
      jobId,
    );
  }
  if (patch.status === "cancelled" || patch.status === "failed") {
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
          status: patch.status,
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
      const status: ToolGenerationSlotStatus = slot?.status ?? "running";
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
