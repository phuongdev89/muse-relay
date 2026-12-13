import { db } from "./db.js";
import { registerDeskOutputAsset } from "./deskAssetStore.js";
import type { ActiveJob, ManagerProgress } from "./cinemaManager.js";
import {
  buildAgentDistribution,
  classifyDeskJobError,
  sanitizeDiagnosticMessage,
  type DeskSubTaskDto,
  type DeskSubTaskStatus,
} from "./tools.js";

type Obj = Record<string, any>;

export function recordCinemaJob(projectId: string, ownerId: string, state: Obj, job: ActiveJob): void {
  const sceneId = typeof state.scenes?.[job.scene]?.plan?.id === "string"
    ? state.scenes[job.scene].plan.id
    : null;
  const targetKey = job.node === "asset" ? `asset:${job.assetIndex ?? 0}` : `${job.scene}:${job.node}`;
  db.prepare(`INSERT OR IGNORE INTO relay_cinema_jobs
    (id, project_id, owner_id, scene_id, target_key, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    job.id, projectId, ownerId, sceneId, targetKey, JSON.stringify(job), new Date(job.startedAt).toISOString(),
  );
}

export function recordCinemaJobQa(projectId: string, ownerId: string, jobId: string, approved: boolean, reason: string): void {
  db.prepare("UPDATE relay_cinema_jobs SET qa_status = ?, qa_reason = ? WHERE id = ? AND project_id = ? AND owner_id = ?")
    .run(approved ? "approved" : "rejected", reason.slice(0, 500), jobId, projectId, ownerId);
}

export function restoreCinemaPendingQa(projectId: string, ownerId: string, conversationId: string, state: Obj, progress: ManagerProgress): void {
  for (const [targetKey, node] of Object.entries(progress.nodes)) {
    for (const candidate of node.candidates ?? []) {
      if (!candidate.qaPending || progress.jobs[candidate.id] || progress.pendingQa[candidate.id]) continue;
      const source = db.prepare(`SELECT m.recipient, m.params, m.action, m.created_at, r.output
        FROM relay_messages m JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
        WHERE m.id = ? AND m.owner_id = ? AND r.status = 'done'
          AND m.action IN ('image','video') AND json_extract(m.params, '$.thread_id') = ?`)
        .get(candidate.id, ownerId, conversationId) as Obj | undefined;
      if (!source) continue;
      const output = JSON.parse(source.output) as Obj;
      if (!Array.isArray(output.file_paths) || !output.file_paths.includes(candidate.filePath)) continue;
      const [indexOrAsset, nodeOrIndex] = targetKey.split(":");
      const sceneIndex = Number(indexOrAsset);
      const assetIndex = Number(nodeOrIndex);
      const isAsset = indexOrAsset === "asset" && Number.isInteger(assetIndex) && assetIndex >= 0;
      if (!isAsset && (!Number.isInteger(sceneIndex) || sceneIndex < 0 ||
          !["startFrame", "endFrame", "video"].includes(nodeOrIndex ?? ""))) continue;
      const params = JSON.parse(source.params) as Obj;
      const job: ActiveJob = {
        id: candidate.id, scene: isAsset ? -1 : sceneIndex,
        ...(isAsset ? { assetIndex } : {}),
        node: isAsset ? "asset" : nodeOrIndex as ActiveJob["node"],
        kind: source.action, recipient: source.recipient, museName: candidate.museName,
        prompt: params.prompt ?? "", refs: Array.isArray(params.reference_file_paths) ? params.reference_file_paths : [],
        startedAt: Date.parse(source.created_at),
      };
      progress.pendingQa[job.id] = job;
      recordCinemaJob(projectId, ownerId, state, job);
    }
  }
}

export function listCinemaJobDtos(projectId: string, ownerId: string, state: Obj, manager: Obj | undefined) {
  if (!manager || manager.owner_id !== ownerId) return [];
  const progress = JSON.parse(manager.progress_json) as Obj;
  const pending = progress.pendingQa ?? {};
  const active = progress.jobs ?? {};
  for (const job of [...Object.values(active), ...Object.values(pending)] as ActiveJob[]) {
    recordCinemaJob(projectId, ownerId, state, job);
  }
  const candidates = new Map<string, { value: Obj; scene: number; node: string; selected: boolean }>();
  for (const [sceneIndex, scene] of (state.scenes ?? []).entries()) {
    for (const node of ["startFrame", "endFrame", "video"]) {
      const target = scene[node] ?? {};
      const nodeProgress = progress.nodes?.[`${sceneIndex}:${node}`];
      const items = [...(target.candidates ?? []), ...(nodeProgress?.candidates ?? []), ...(target.selected ? [target.selected] : [])];
      for (const candidate of items) {
        if (typeof candidate?.id !== "string") continue;
        const selected = target.selected?.id === candidate.id ||
          (node === "video" && Boolean(target.file_path) && target.file_path === (candidate.filePath ?? candidate.file_path));
        const previous = candidates.get(candidate.id);
        candidates.set(candidate.id, {
          value: { ...previous?.value, ...candidate },
          scene: sceneIndex,
          node,
          selected: selected || previous?.selected === true,
        });
      }
    }
  }
  for (const [jobId, candidate] of candidates) {
    const message = db.prepare(`SELECT recipient, params, created_at FROM relay_messages
      WHERE id = ? AND owner_id = ? AND action IN ('image','video') AND json_extract(params, '$.thread_id') = ?`)
      .get(jobId, ownerId, manager.conversation_id) as Obj | undefined;
    if (!message) continue;
    recordCinemaJob(projectId, ownerId, state, {
      id: jobId, scene: candidate.scene, node: candidate.node as ActiveJob["node"],
      kind: candidate.node === "video" ? "video" : "image", recipient: message.recipient,
      museName: candidate.value.museName ?? candidate.value.muse_name ?? "",
      prompt: "", refs: [], startedAt: Date.parse(message.created_at),
    });
  }
  const records = db.prepare("SELECT * FROM relay_cinema_jobs WHERE project_id = ? AND owner_id = ? ORDER BY created_at DESC, id")
    .all(projectId, ownerId) as Obj[];
  return records.filter((record) => record.scene_id !== null).map((record) => {
    const job = JSON.parse(record.metadata_json) as ActiveJob;
    const candidate = candidates.get(job.id);
    const message = db.prepare(`SELECT m.status, m.created_at, m.claimed_at, m.completed_at, r.status AS result_status, r.error
      FROM relay_messages m LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
      WHERE m.id = ? AND m.owner_id = ?`).get(job.id, ownerId) as Obj | undefined;
    const image = job.imageModel ? db.prepare("SELECT status, error_code, updated_at FROM relay_image_jobs WHERE id = ? AND owner_id = ?")
      .get(job.id, ownerId) as Obj | undefined : undefined;
    const selected = candidate?.selected === true;
    const qaPending = Boolean(pending[job.id] || candidate?.value.qaPending);
    const rejected = !qaPending && (candidate?.value.approved === false || record.qa_status === "rejected");
    const superseded = !selected && !qaPending && record.qa_status === "approved";
    const failed = message?.result_status === "failed" || message?.status === "failed" || image?.status === "failed";
    const sourceStatus = message?.status ?? image?.status;
    const status = selected ? "succeeded" : rejected || failed ? "failed" :
      superseded || sourceStatus === "cancelled" ? "cancelled" : sourceStatus === "pending" || sourceStatus === "queued" ? "queued" : "running";
    const filePath = candidate?.value.filePath ?? candidate?.value.file_path;
    const assetId = typeof filePath === "string" ? registerDeskOutputAsset(projectId, ownerId, record.scene_id, filePath) : null;
    const error = status !== "failed" ? null : rejected
      ? {
          code: "qa_rejected",
          message: sanitizeDiagnosticMessage(String(candidate?.value.reason ?? record.qa_reason ?? "qa_rejected")),
          retryable: false,
        }
      : classifyDeskJobError(String(message?.error ?? image?.error_code ?? ""));
    const recipientId = typeof job.recipient === "string" && job.recipient.trim() ? job.recipient.trim() : null;
    const recipientName = recipientId
      ? (typeof job.museName === "string" && job.museName.trim() ? job.museName.trim() : recipientId)
      : null;
    const subTaskStatus: DeskSubTaskStatus = selected
      ? "succeeded"
      : rejected || failed
        ? error?.code === "worker_timeout"
          ? "timeout"
          : "failed"
        : superseded || sourceStatus === "cancelled"
          ? "failed"
          : recipientId
            ? "running"
            : "queued";
    const subTaskUpdatedAt =
      message?.completed_at ??
      message?.claimed_at ??
      image?.updated_at ??
      message?.created_at ??
      manager.updated_at ??
      (record.created_at as string);
    const subTasks: DeskSubTaskDto[] = [
      {
        index: 0,
        taskId: `${job.id}:0`,
        agentId: subTaskStatus === "queued" ? null : recipientId,
        agentName: subTaskStatus === "queued" ? null : recipientName,
        status: subTaskStatus,
        updatedAt: subTaskUpdatedAt,
        errorCode:
          subTaskStatus === "failed" || subTaskStatus === "timeout"
            ? rejected || failed
              ? error?.code ?? "generation_failed"
              : sourceStatus === "cancelled"
                ? "job_cancelled"
                : "superseded"
            : null,
        errorMessage:
          subTaskStatus === "failed" || subTaskStatus === "timeout"
            ? rejected || failed
              ? error?.message ?? "Upstream failed without providing a diagnostic detail."
              : sourceStatus === "cancelled"
                ? "Job was cancelled."
                : "Superseded by selected candidate."
            : null,
      },
    ];
    const agentDistribution = buildAgentDistribution(subTasks);
    return {
      id: job.id,
      project_id: projectId,
      scene_id: record.scene_id as string,
      node_type: job.node === "startFrame" ? "start" : job.node === "endFrame" ? "end" : "video",
      kind: job.kind,
      status,
      phase: qaPending ? "qa" : selected ? "approved" : rejected ? "rejected" : superseded ? "superseded" : "production",
      result_asset_ids: selected && assetId ? [assetId] : [],
      candidates: assetId ? [{ asset_id: assetId, file_path: filePath }] : [],
      review_candidates: !selected,
      cancellation_requested: false,
      assigned_agent: job.recipient
        ? { id: job.recipient, name: job.museName || job.recipient }
        : null,
      error,
      error_code: error?.code ?? null,
      error_message: error?.message ?? null,
      retryable: error?.retryable ?? false,
      subTasks,
      agentDistribution,
      created_at: record.created_at as string,
      updated_at: message?.completed_at ?? image?.updated_at ?? manager.updated_at,
    };
  });
}
