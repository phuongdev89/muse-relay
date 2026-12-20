import fs from "node:fs";
import path from "node:path";
import { db, dbPath } from "./db.js";
import {
  extractGatewayFileIds,
  linkGatewayFilesToConversation,
  unlinkGatewayDiskFiles,
} from "./files.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_DRAFT_PROTECT_MS = 15 * 60_000;
const SQL_IN_CHUNK_SIZE = 400;

let cinemaManagerAbortHandler: ((projectId: string) => void) | null = null;

/** Registers `abortCinemaManager` without creating circular imports. */
export function registerCinemaManagerAbortHandler(
  handler: (projectId: string) => void,
): void {
  cinemaManagerAbortHandler = handler;
}

/** Invokes the registered cinema manager abort handler for `projectId`, if any. */
export function abortRegisteredCinemaManager(projectId: string): void {
  if (!projectId || !cinemaManagerAbortHandler) return;
  try {
    cinemaManagerAbortHandler(projectId);
  } catch (err) {
    console.error("[file-gc] abortCinemaManager handler failed:", err);
  }
}

/** Best-effort post-commit removal of `image-job-staging/<jobId>`. */
export function removeImageJobStaging(jobId: string): void {
  const cleanId = jobId?.trim?.().toLowerCase() ?? "";
  if (!UUID_RE.test(cleanId)) return;
  try {
    fs.rmSync(
      path.join(path.dirname(dbPath), "image-job-staging", cleanId),
      { recursive: true, force: true },
    );
  } catch {
    // Best-effort staging cleanup.
  }
}

export function tableExists(tableName: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
    )
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

function normalizeUuidSet(ids: Iterable<string>): string[] {
  const unique = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().toLowerCase();
    if (UUID_RE.test(clean)) unique.add(clean);
  }
  return Array.from(unique);
}

function collectMatchingIdsFromText(
  text: string | null | undefined,
  candidateSet: Set<string>,
  out: Set<string>,
): void {
  if (!text || !text.includes("gw:")) return;
  const found = extractGatewayFileIds(text);
  for (const id of found) {
    if (candidateSet.has(id)) out.add(id);
  }
}

export function collectMuse4aiRoomFileRefs(ownerId: string, groupId: string, files = new Set<string>()): Set<string> {
  const rows = db.prepare(`
    SELECT p.params, d.refs, d.result
      FROM relay_v3_room_posts p
      LEFT JOIN relay_v3_room_deliveries d ON d.post_seq = p.seq
     WHERE p.owner_id = ? AND p.group_id = ?
  `).iterate(ownerId, groupId) as Iterable<{ params: string; refs: string | null; result: string | null }>;
  for (const row of rows) {
    extractGatewayFileIds(row.params, files);
    extractGatewayFileIds(row.refs, files);
    extractGatewayFileIds(row.result, files);
  }
  return files;
}

interface ConversationMessageIdsResult {
  messageIds: string[];
  fileIds: Set<string>;
}

function collectConversationMessageAndFileRefs(
  ownerId: string,
  conversationId: string,
  groupId: string | null,
  managerProjectId: string | null,
): ConversationMessageIdsResult {
  const fileIds = new Set<string>();
  const msgIds = new Set<string>();

  const conditions: string[] = ["json_extract(m.params, '$.thread_id') = ?"];
  const params: unknown[] = [ownerId, conversationId];

  if (groupId) {
    conditions.push("json_extract(m.params, '$.thread_id') = ?");
    params.push(groupId);
    conditions.push(
      "m.id IN (SELECT message_id FROM relay_group_posts WHERE group_id = ? AND owner_id = ?)",
    );
    params.push(groupId, ownerId);
  }
  if (managerProjectId) {
    conditions.push("json_extract(m.params, '$.thread_id') LIKE ?");
    params.push(`${managerProjectId}-%`);
  }

  const msgRows = db
    .prepare(
      `SELECT m.id, m.params, r.output AS result_output
       FROM relay_messages m
       LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
       WHERE m.owner_id = ? AND (${conditions.join(" OR ")})`,
    )
    .all(...params) as Array<{
    id: string;
    params: string;
    result_output: string | null;
  }>;

  for (const row of msgRows) {
    msgIds.add(row.id);
    extractGatewayFileIds(row.params, fileIds);
    extractGatewayFileIds(row.result_output, fileIds);
  }
  const privateTurns = db.prepare(`
    SELECT params, output FROM relay_muse4ai_private_turns WHERE owner_id = ? AND thread_id = ?
  `).all(ownerId, conversationId) as Array<{ params: string; output: string | null }>;
  for (const row of privateTurns) {
    extractGatewayFileIds(row.params, fileIds);
    extractGatewayFileIds(row.output, fileIds);
  }

  if (groupId) collectMuse4aiRoomFileRefs(ownerId, groupId, fileIds);
  return { messageIds: Array.from(msgIds), fileIds };
}

/**
 * Re-syncs `relay_conversation_files` for a surviving conversation after a
 * partial deletion (such as `clearMuseThread` or removing one agent from a
 * multi-agent conversation).
 */
export function syncConversationFilesFromDb(
  ownerId: string,
  conversationId: string,
): void {
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanConv = conversationId.trim();
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanConv)) return;

  const runSync = () => {
    const conv = db
      .prepare(
        "SELECT id, group_id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
      )
      .get(cleanConv, cleanOwner) as
      | { id: string; group_id: string | null }
      | undefined;
    if (!conv) return;

    const mgr = db
      .prepare(
        "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ? LIMIT 1",
      )
      .get(cleanConv, cleanOwner) as { project_id: string } | undefined;

    const liveIds = new Set<string>();

    const oaiRows = db
      .prepare(
        `SELECT content, file_paths, reply_to
         FROM relay_openai_messages
         WHERE conversation_id = ? AND owner_id = ?
           AND (file_paths LIKE '%gw:%' OR content LIKE '%gw:%' OR (reply_to IS NOT NULL AND reply_to LIKE '%gw:%'))`,
      )
      .all(cleanConv, cleanOwner) as Array<{
      content: string;
      file_paths: string;
      reply_to: string | null;
    }>;
    for (const row of oaiRows) {
      extractGatewayFileIds(row.content, liveIds);
      extractGatewayFileIds(row.file_paths, liveIds);
      extractGatewayFileIds(row.reply_to, liveIds);
    }

    const imgRows = db
      .prepare(
        `SELECT input_json, output_json
         FROM relay_image_jobs
         WHERE conversation_id = ? AND owner_id = ?
           AND (input_json LIKE '%gw:%' OR output_json LIKE '%gw:%')`,
      )
      .all(cleanConv, cleanOwner) as Array<{
      input_json: string;
      output_json: string;
    }>;
    for (const row of imgRows) {
      extractGatewayFileIds(row.input_json, liveIds);
      extractGatewayFileIds(row.output_json, liveIds);
    }

    const msgRefs = collectConversationMessageAndFileRefs(
      cleanOwner,
      cleanConv,
      conv.group_id,
      mgr?.project_id ?? null,
    );
    for (const fid of msgRefs.fileIds) {
      liveIds.add(fid);
    }

    if (liveIds.size === 0) {
      db.prepare(
        "DELETE FROM relay_conversation_files WHERE conversation_id = ? AND owner_id = ?",
      ).run(cleanConv, cleanOwner);
      return;
    }

    const existingRows = db
      .prepare(
        "SELECT file_id FROM relay_conversation_files WHERE conversation_id = ? AND owner_id = ?",
      )
      .all(cleanConv, cleanOwner) as Array<{ file_id: string }>;
    const delStmt = db.prepare(
      "DELETE FROM relay_conversation_files WHERE conversation_id = ? AND file_id = ? AND owner_id = ?",
    );
    for (const row of existingRows) {
      if (!liveIds.has(row.file_id.toLowerCase())) {
        delStmt.run(cleanConv, row.file_id, cleanOwner);
      }
    }

    linkGatewayFilesToConversation(cleanOwner, cleanConv, liveIds);
  };

  if (db.inTransaction) {
    runSync();
  } else {
    db.transaction(runSync).immediate();
  }
}

/**
 * Collects all candidate Gateway `file_id`s referenced by a conversation (its
 * M2M links, OpenAI messages, image jobs, relay messages/results/claims, and
 * thread-bound `relay_files` rows) before deleting domain rows.
 */
export function collectConversationCandidateFiles(
  ownerId: string,
  conversationId: string,
  groupId: string | null,
  managerProjectId?: string | null,
): Set<string> {
  const cleanOwner = ownerId.trim().toLowerCase();
  const candidates = new Set<string>();
  if (!UUID_RE.test(cleanOwner) || !conversationId) return candidates;

  const linkRows = db
    .prepare(
      "SELECT file_id FROM relay_conversation_files WHERE conversation_id = ? AND owner_id = ?",
    )
    .all(conversationId, cleanOwner) as Array<{ file_id: string }>;
  for (const row of linkRows) {
    candidates.add(row.file_id.toLowerCase());
  }

  const oaiRows = db
    .prepare(
      `SELECT content, file_paths, reply_to
       FROM relay_openai_messages
       WHERE conversation_id = ? AND owner_id = ?
         AND (file_paths LIKE '%gw:%' OR content LIKE '%gw:%' OR (reply_to IS NOT NULL AND reply_to LIKE '%gw:%'))`,
    )
    .all(conversationId, cleanOwner) as Array<{
    content: string;
    file_paths: string;
    reply_to: string | null;
  }>;
  for (const row of oaiRows) {
    extractGatewayFileIds(row.content, candidates);
    extractGatewayFileIds(row.file_paths, candidates);
    extractGatewayFileIds(row.reply_to, candidates);
  }

  const imgRows = db
    .prepare(
      `SELECT input_json, output_json
       FROM relay_image_jobs
       WHERE conversation_id = ? AND owner_id = ?
         AND (input_json LIKE '%gw:%' OR output_json LIKE '%gw:%')`,
    )
    .all(conversationId, cleanOwner) as Array<{
    input_json: string;
    output_json: string;
  }>;
  for (const row of imgRows) {
    extractGatewayFileIds(row.input_json, candidates);
    extractGatewayFileIds(row.output_json, candidates);
  }

  const msgRefs = collectConversationMessageAndFileRefs(
    cleanOwner,
    conversationId,
    groupId,
    managerProjectId ?? null,
  );
  for (const fid of msgRefs.fileIds) {
    candidates.add(fid);
  }

  if (msgRefs.messageIds.length > 0) {
    for (let i = 0; i < msgRefs.messageIds.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = msgRefs.messageIds.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const claimRows = db
        .prepare(
          `SELECT file_id FROM relay_file_claims WHERE owner_id = ? AND message_id IN (${placeholders})`,
        )
        .all(cleanOwner, ...chunk) as Array<{ file_id: string }>;
      for (const row of claimRows) {
        candidates.add(row.file_id.toLowerCase());
      }
      const boundFiles = db
        .prepare(
          `SELECT id FROM relay_files WHERE owner_id = ? AND message_id IN (${placeholders})`,
        )
        .all(cleanOwner, ...chunk) as Array<{ id: string }>;
      for (const row of boundFiles) {
        candidates.add(row.id.toLowerCase());
      }
    }
  }

  const threadConditions = ["thread_id = ?"];
  const threadParams: unknown[] = [cleanOwner, conversationId];
  if (groupId) {
    threadConditions.push("thread_id = ?");
    threadParams.push(groupId);
  }
  if (managerProjectId) {
    threadConditions.push("thread_id LIKE ?");
    threadParams.push(`${managerProjectId}-%`);
  }
  const threadFiles = db
    .prepare(
      `SELECT id FROM relay_files WHERE owner_id = ? AND (${threadConditions.join(" OR ")})`,
    )
    .all(...threadParams) as Array<{ id: string }>;
  for (const row of threadFiles) {
    candidates.add(row.id.toLowerCase());
  }

  return candidates;
}

/**
 * Deletes truly unreferenced `relay_files` rows from `candidateFileIds` inside
 * the caller's transaction AFTER domain rows have been deleted, returning
 * unshared `disk_path` entries to unlink post-commit.
 */
export function gcUnreferencedOwnerFiles(
  ownerId: string,
  candidateFileIds: Iterable<string>,
  opts?: {
    protectRecentOwnerDrafts?: boolean;
    detachedFileIds?: Iterable<string>;
    draftMaxAgeMs?: number;
  },
): string[] {
  const cleanOwner = ownerId.trim().toLowerCase();
  const candidates = normalizeUuidSet(candidateFileIds);
  if (!UUID_RE.test(cleanOwner) || candidates.length === 0) return [];

  const runGc = (): string[] => {
    const candidateSet = new Set(candidates);
    const stillReferenced = new Set<string>();

    // 1. Check relay_conversation_files
    for (let i = 0; i < candidates.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = candidates.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT DISTINCT file_id
           FROM relay_conversation_files
           WHERE owner_id = ? AND file_id IN (${placeholders})`,
        )
        .all(cleanOwner, ...chunk) as Array<{ file_id: string }>;
      for (const r of rows) stillReferenced.add(r.file_id.toLowerCase());
    }
    if (stillReferenced.size === candidateSet.size) return [];

    // 2. Check relay_file_claims joined to live relay_messages (and direct message_id)
    for (let i = 0; i < candidates.length; i += SQL_IN_CHUNK_SIZE) {
      const chunk = candidates.slice(i, i + SQL_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const claimRows = db
        .prepare(
          `SELECT DISTINCT rfc.file_id
           FROM relay_file_claims rfc
           JOIN relay_messages rm ON rm.id = rfc.message_id AND rm.owner_id = rfc.owner_id
           WHERE rfc.owner_id = ? AND rfc.file_id IN (${placeholders})`,
        )
        .all(cleanOwner, ...chunk) as Array<{ file_id: string }>;
      for (const r of claimRows) stillReferenced.add(r.file_id.toLowerCase());

      const directRows = db
        .prepare(
          `SELECT DISTINCT rf.id
           FROM relay_files rf
           JOIN relay_messages rm ON rm.id = rf.message_id AND rm.owner_id = rf.owner_id
           WHERE rf.owner_id = ? AND rf.id IN (${placeholders})`,
        )
        .all(cleanOwner, ...chunk) as Array<{ id: string }>;
      for (const r of directRows) stillReferenced.add(r.id.toLowerCase());
    }
    if (stillReferenced.size === candidateSet.size) return [];

    // 3. Optional recent unattached owner draft guard (for clearMuseThread)
    if (opts?.protectRecentOwnerDrafts) {
      const detachedSet = new Set(
        opts.detachedFileIds ? normalizeUuidSet(opts.detachedFileIds) : [],
      );
      const draftCutoff = new Date(
        Date.now() - (opts.draftMaxAgeMs ?? DEFAULT_DRAFT_PROTECT_MS),
      ).toISOString();
      const unreferencedSoFar = candidates.filter(
        (id) => !stillReferenced.has(id) && !detachedSet.has(id),
      );
      for (let i = 0; i < unreferencedSoFar.length; i += SQL_IN_CHUNK_SIZE) {
        const chunk = unreferencedSoFar.slice(i, i + SQL_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(",");
        const draftRows = db
          .prepare(
            `SELECT id
             FROM relay_files
             WHERE owner_id = ?
               AND id IN (${placeholders})
               AND uploader_kind = 'owner'
               AND message_id IS NULL
               AND created_at >= ?`,
          )
          .all(cleanOwner, ...chunk, draftCutoff) as Array<{ id: string }>;
        for (const r of draftRows) stillReferenced.add(r.id.toLowerCase());
      }
      if (stillReferenced.size === candidateSet.size) return [];
    }

    const projectAssetRefs = db.prepare(`
      SELECT DISTINCT a.file_id FROM relay_desk_assets a
      JOIN relay_tool_projects p ON p.id = a.project_id
      WHERE p.owner_id = ?
    `).all(cleanOwner) as Array<{ file_id: string }>;
    for (const { file_id } of projectAssetRefs) stillReferenced.add(file_id);

    // 4. Remaining owner rows across live domain tables
    // (intentionally EXCLUDING relay_verbose_details and relay_production_verbose)
    const tableQueries: Array<{ sql: string; cols: string[] }> = [
      {
        sql: "SELECT state_json, description FROM relay_tool_projects WHERE owner_id = ? AND (state_json LIKE '%gw:%' OR description LIKE '%gw:%')",
        cols: ["state_json", "description"],
      },
      {
        sql: "SELECT results_json, jobs_meta_json FROM relay_tool_generation_jobs WHERE owner_id = ? AND (results_json LIKE '%gw:%' OR jobs_meta_json LIKE '%gw:%')",
        cols: ["results_json", "jobs_meta_json"],
      },
      {
        sql: "SELECT progress_json FROM relay_cinema_managers WHERE owner_id = ? AND progress_json LIKE '%gw:%'",
        cols: ["progress_json"],
      },
      {
        sql: "SELECT input_json, output_json, prompt FROM relay_image_jobs WHERE owner_id = ? AND (input_json LIKE '%gw:%' OR output_json LIKE '%gw:%' OR prompt LIKE '%gw:%')",
        cols: ["input_json", "output_json", "prompt"],
      },
      {
        sql: "SELECT params FROM relay_messages WHERE owner_id = ? AND params LIKE '%gw:%'",
        cols: ["params"],
      },
      {
        sql: "SELECT output FROM relay_results WHERE owner_id = ? AND output LIKE '%gw:%'",
        cols: ["output"],
      },
      {
        sql: "SELECT params, output FROM relay_muse4ai_private_turns WHERE owner_id = ? AND (params LIKE '%gw:%' OR output LIKE '%gw:%')",
        cols: ["params", "output"],
      },
      {
        sql: "SELECT params FROM relay_v3_room_posts WHERE owner_id = ? AND params LIKE '%gw:%'",
        cols: ["params"],
      },
      {
        sql: "SELECT refs, result FROM relay_v3_room_deliveries WHERE owner_id = ? AND (refs LIKE '%gw:%' OR result LIKE '%gw:%')",
        cols: ["refs", "result"],
      },
      {
        sql: "SELECT content, file_paths, reply_to FROM relay_openai_messages WHERE owner_id = ? AND (file_paths LIKE '%gw:%' OR content LIKE '%gw:%' OR (reply_to IS NOT NULL AND reply_to LIKE '%gw:%'))",
        cols: ["content", "file_paths", "reply_to"],
      },
      {
        sql: "SELECT source_ref, dest_ref, completion_rule, review_note FROM office_tasks WHERE owner_id = ? AND (source_ref LIKE '%gw:%' OR dest_ref LIKE '%gw:%' OR completion_rule LIKE '%gw:%' OR review_note LIKE '%gw:%')",
        cols: ["source_ref", "dest_ref", "completion_rule", "review_note"],
      },
      {
        sql: "SELECT params_json, steps_json FROM relay_tool_runs WHERE owner_id = ? AND (params_json LIKE '%gw:%' OR steps_json LIKE '%gw:%')",
        cols: ["params_json", "steps_json"],
      },
    ];

    for (const q of tableQueries) {
      if (stillReferenced.size === candidateSet.size) break;
      const rows = db.prepare(q.sql).all(cleanOwner) as Array<
        Record<string, string | null>
      >;
      for (const row of rows) {
        for (const col of q.cols) {
          collectMatchingIdsFromText(row[col], candidateSet, stillReferenced);
        }
        if (stillReferenced.size === candidateSet.size) break;
      }
    }

    const toDelete = candidates.filter((id) => !stillReferenced.has(id));
    if (toDelete.length === 0) return [];

    const selectFileStmt = db.prepare(
      "SELECT disk_path FROM relay_files WHERE id = ? AND owner_id = ? LIMIT 1",
    );
    const deleteFileStmt = db.prepare(
      "DELETE FROM relay_files WHERE id = ? AND owner_id = ?",
    );
    const siblingDiskPathStmt = db.prepare(
      "SELECT 1 AS ok FROM relay_files WHERE disk_path = ? LIMIT 1",
    );

    const diskPathsToUnlink = new Set<string>();
    for (const fileId of toDelete) {
      const fileRow = selectFileStmt.get(fileId, cleanOwner) as
        | { disk_path: string }
        | undefined;
      if (!fileRow) continue;
      const res = deleteFileStmt.run(fileId, cleanOwner);
      if (res.changes > 0 && fileRow.disk_path) {
        const sibling = siblingDiskPathStmt.get(fileRow.disk_path) as
          | { ok: number }
          | undefined;
        if (!sibling) {
          diskPathsToUnlink.add(fileRow.disk_path);
        }
      }
    }

    return Array.from(diskPathsToUnlink);
  };

  if (db.inTransaction) {
    return runGc();
  }
  return db.transaction(runGc).immediate();
}

export interface DeleteConversationTxResult {
  deleted: boolean;
  managerProjectId: string | null;
  imageJobIds: string[];
  candidateFileIds: Set<string>;
  diskPaths: string[];
}

/**
 * Deletes a single conversation and all owned artifacts (`relay_verbose_details`,
 * `relay_messages`/`relay_results`/`relay_group_posts`, `relay_conversations`,
 * non-shared `relay_groups`, nulling `office_rooms.conversation_id`) inside the
 * caller's transaction, optionally running `gcUnreferencedOwnerFiles`.
 */
export function deleteConversationTx(
  ownerId: string,
  conversationId: string,
  opts?: {
    runGc?: boolean;
    extraGroupId?: string | null;
    extraManagerProjectId?: string | null;
  },
): DeleteConversationTxResult {
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanConv = conversationId.trim();
  const empty: DeleteConversationTxResult = {
    deleted: false,
    managerProjectId: null,
    imageJobIds: [],
    candidateFileIds: new Set<string>(),
    diskPaths: [],
  };
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanConv)) return empty;

  const conv = db
    .prepare(
      "SELECT id, group_id FROM relay_conversations WHERE id = ? AND owner_id = ? LIMIT 1",
    )
    .get(cleanConv, cleanOwner) as
    | { id: string; group_id: string | null }
    | undefined;
  if (!conv) return empty;

  const mgr = db
    .prepare(
      "SELECT project_id, group_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ? LIMIT 1",
    )
    .get(cleanConv, cleanOwner) as
    | { project_id: string; group_id: string }
    | undefined;

  const managerProjectId = mgr?.project_id ?? opts?.extraManagerProjectId ?? null;
  const groupId = conv.group_id ?? mgr?.group_id ?? opts?.extraGroupId ?? null;

  const candidateFileIds = collectConversationCandidateFiles(
    cleanOwner,
    cleanConv,
    groupId,
    managerProjectId,
  );

  const imageJobRows = db
    .prepare(
      "SELECT id FROM relay_image_jobs WHERE conversation_id = ? AND owner_id = ?",
    )
    .all(cleanConv, cleanOwner) as Array<{ id: string }>;
  const imageJobIds = imageJobRows.map((r) => r.id);

  if (tableExists("office_rooms")) {
    db.prepare(
      "UPDATE office_rooms SET conversation_id = NULL WHERE conversation_id = ? AND owner_id = ?",
    ).run(cleanConv, cleanOwner);
  }

  if (tableExists("relay_verbose_details")) {
    db.prepare(
      "DELETE FROM relay_verbose_details WHERE owner_id = ? AND conversation_id = ?",
    ).run(cleanOwner, cleanConv);
  }

  const msgConditions = ["json_extract(params, '$.thread_id') = ?"];
  const msgParams: unknown[] = [cleanOwner, cleanConv];
  if (groupId) {
    msgConditions.push("json_extract(params, '$.thread_id') = ?");
    msgParams.push(groupId);
    msgConditions.push(
      "id IN (SELECT message_id FROM relay_group_posts WHERE group_id = ? AND owner_id = ?)",
    );
    msgParams.push(groupId, cleanOwner);
  }
  if (managerProjectId) {
    msgConditions.push("json_extract(params, '$.thread_id') LIKE ?");
    msgParams.push(`${managerProjectId}-%`);
  }
  db.prepare(
    `DELETE FROM relay_messages WHERE owner_id = ? AND (${msgConditions.join(" OR ")})`,
  ).run(...msgParams);

  db.prepare(
    "DELETE FROM relay_conversations WHERE id = ? AND owner_id = ?",
  ).run(cleanConv, cleanOwner);

  if (groupId) {
    db.prepare(
      `DELETE FROM relay_groups
       WHERE id = ? AND owner_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM relay_conversations WHERE group_id = ? AND owner_id = ?
         )`,
    ).run(groupId, cleanOwner, groupId, cleanOwner);
  }

  const diskPaths =
    opts?.runGc === false
      ? []
      : gcUnreferencedOwnerFiles(cleanOwner, candidateFileIds);

  return {
    deleted: true,
    managerProjectId,
    imageJobIds,
    candidateFileIds,
    diskPaths,
  };
}

/**
 * Deletes a conversation, runs file GC inside `BEGIN IMMEDIATE`, and performs
 * post-commit cleanup (unlinking orphaned disk files, removing image job staging,
 * and aborting any linked cinema manager).
 */
export function deleteConversationAndGc(
  ownerId: string,
  conversationId: string,
): {
  deleted: boolean;
  managerProjectId: string | null;
  imageJobIds: string[];
  diskPaths: string[];
} {
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanConv = conversationId.trim();
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanConv)) {
    return { deleted: false, managerProjectId: null, imageJobIds: [], diskPaths: [] };
  }

  const preMgr = db
    .prepare(
      "SELECT project_id FROM relay_cinema_managers WHERE conversation_id = ? AND owner_id = ? LIMIT 1",
    )
    .get(cleanConv, cleanOwner) as { project_id: string } | undefined;
  if (preMgr?.project_id) {
    abortRegisteredCinemaManager(preMgr.project_id);
  }

  const outcome = db
    .transaction(() => deleteConversationTx(cleanOwner, cleanConv))
    .immediate();

  if (!outcome.deleted) {
    return { deleted: false, managerProjectId: null, imageJobIds: [], diskPaths: [] };
  }

  unlinkGatewayDiskFiles(outcome.diskPaths);
  for (const jobId of outcome.imageJobIds) {
    removeImageJobStaging(jobId);
  }
  if (outcome.managerProjectId) {
    abortRegisteredCinemaManager(outcome.managerProjectId);
  }

  return {
    deleted: true,
    managerProjectId: outcome.managerProjectId,
    imageJobIds: outcome.imageJobIds,
    diskPaths: outcome.diskPaths,
  };
}

/**
 * Deletes a `relay_projects` row and all of its conversations, runs file GC
 * inside `BEGIN IMMEDIATE`, and performs post-commit cleanup.
 */
export function deleteRelayProjectAndGc(
  ownerId: string,
  projectId: string,
): {
  deleted: boolean;
  managerProjectIds: string[];
  imageJobIds: string[];
  diskPaths: string[];
} {
  const cleanOwner = ownerId.trim().toLowerCase();
  const cleanProj = projectId.trim();
  if (!UUID_RE.test(cleanOwner) || !UUID_RE.test(cleanProj)) {
    return { deleted: false, managerProjectIds: [], imageJobIds: [], diskPaths: [] };
  }

  const preMgrs = db
    .prepare(
      `SELECT m.project_id
       FROM relay_cinema_managers m
       JOIN relay_conversations c ON c.id = m.conversation_id
       WHERE c.project_id = ? AND c.owner_id = ? AND m.owner_id = ?`,
    )
    .all(cleanProj, cleanOwner, cleanOwner) as Array<{ project_id: string }>;
  for (const m of preMgrs) {
    abortRegisteredCinemaManager(m.project_id);
  }

  const outcome = db
    .transaction(() => {
      const existing = db
        .prepare(
          "SELECT id FROM relay_projects WHERE id = ? AND owner_id = ? LIMIT 1",
        )
        .get(cleanProj, cleanOwner) as { id: string } | undefined;
      if (!existing) {
        return {
          deleted: false,
          managerProjectIds: [] as string[],
          imageJobIds: [] as string[],
          diskPaths: [] as string[],
        };
      }

      const convs = db
        .prepare(
          "SELECT id FROM relay_conversations WHERE project_id = ? AND owner_id = ?",
        )
        .all(cleanProj, cleanOwner) as Array<{ id: string }>;

      const allCandidates = new Set<string>();
      const allImageJobIds: string[] = [];
      const managerProjectIds: string[] = [];

      for (const conv of convs) {
        const res = deleteConversationTx(cleanOwner, conv.id, { runGc: false });
        if (res.managerProjectId) managerProjectIds.push(res.managerProjectId);
        allImageJobIds.push(...res.imageJobIds);
        for (const fid of res.candidateFileIds) allCandidates.add(fid);
      }

      db.prepare(
        "DELETE FROM relay_projects WHERE id = ? AND owner_id = ?",
      ).run(cleanProj, cleanOwner);

      const diskPaths = gcUnreferencedOwnerFiles(cleanOwner, allCandidates);
      return {
        deleted: true,
        managerProjectIds,
        imageJobIds: allImageJobIds,
        diskPaths,
      };
    })
    .immediate();

  if (!outcome.deleted) {
    return outcome;
  }

  unlinkGatewayDiskFiles(outcome.diskPaths);
  for (const jobId of outcome.imageJobIds) {
    removeImageJobStaging(jobId);
  }
  for (const pid of outcome.managerProjectIds) {
    abortRegisteredCinemaManager(pid);
  }

  return outcome;
}
