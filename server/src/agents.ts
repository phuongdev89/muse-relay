import { type Express, type Request, type Response } from "express";
import { requireAdminAuth } from "./auth.js";
import {
  cleanupMuseLocalData,
  cleanupOpenAIAgentLocalData,
  db,
} from "./db.js";
import {
  extractGatewayFileIds,
  resolveConversationIdByThread,
  unlinkGatewayDiskFiles,
} from "./files.js";
import {
  abortRegisteredCinemaManager,
  deleteConversationTx,
  gcUnreferencedOwnerFiles,
  removeImageJobStaging,
  syncConversationFilesFromDb,
} from "./fileGc.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ConversationParticipantRow {
  id: string;
  group_id: string | null;
  participants: string;
}

function parseParticipantsJson(raw: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Removes an agent reference from all owner conversations' `participants`
 * arrays and deletes any conversation whose participant list becomes empty
 * via `deleteConversationTx`, returning affected group IDs, surviving
 * conversation IDs, candidate file IDs, image job IDs, and manager project IDs.
 */
function cleanupAgentFromConversations(
  ownerId: string,
  agentKind: "muse" | "openai",
  agentRef: string,
): {
  removedGroupIds: string[];
  survivingConvIds: string[];
  candidateFileIds: Set<string>;
  imageJobIds: string[];
  managerProjectIds: string[];
} {
  const convs = db
    .prepare(
      "SELECT id, group_id, participants FROM relay_conversations WHERE owner_id = ?",
    )
    .all(ownerId) as ConversationParticipantRow[];

  const removedGroupIds: string[] = [];
  const survivingConvIds: string[] = [];
  const candidateFileIds = new Set<string>();
  const imageJobIds: string[] = [];
  const managerProjectIds: string[] = [];
  const normRef = agentRef.toLowerCase();

  const updateConvStmt = db.prepare(
    "UPDATE relay_conversations SET participants = ? WHERE id = ? AND owner_id = ?",
  );

  for (const conv of convs) {
    const list = parseParticipantsJson(conv.participants);
    if (!list) continue;
    const filtered = list.filter((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return true;
      const p = item as Record<string, unknown>;
      const kind = typeof p.kind === "string" ? p.kind : "";
      const ref = typeof p.ref === "string" ? p.ref.toLowerCase() : "";
      return !(kind === agentKind && ref === normRef);
    });

    if (filtered.length === list.length) continue;

    if (filtered.length === 0) {
      const res = deleteConversationTx(ownerId, conv.id, { runGc: false });
      if (res.deleted) {
        if (conv.group_id) removedGroupIds.push(conv.group_id);
        if (res.managerProjectId) managerProjectIds.push(res.managerProjectId);
        imageJobIds.push(...res.imageJobIds);
        for (const fid of res.candidateFileIds) candidateFileIds.add(fid);
      }
    } else {
      updateConvStmt.run(JSON.stringify(filtered), conv.id, ownerId);
      survivingConvIds.push(conv.id);
    }
  }

  return {
    removedGroupIds,
    survivingConvIds,
    candidateFileIds,
    imageJobIds,
    managerProjectIds,
  };
}

/**
 * Removes empty or abandoned relay_groups after removing a Muse member.
 */
function cleanupMuseGroups(
  ownerId: string,
  recipient: string,
  candidateGroupIds: string[],
): void {
  const normRec = recipient.toLowerCase();
  const ownerGroups = db
    .prepare("SELECT id FROM relay_groups WHERE owner_id = ?")
    .all(ownerId) as Array<{ id: string }>;

  const ownerGroupSet = new Set(ownerGroups.map((g) => g.id));
  const affectedGroupIds = new Set<string>();
  for (const gid of candidateGroupIds) {
    if (ownerGroupSet.has(gid)) affectedGroupIds.add(gid);
  }

  if (ownerGroups.length > 0) {
    const memberships = db
      .prepare(
        `SELECT gm.group_id
         FROM relay_group_members gm
         JOIN relay_groups g ON g.id = gm.group_id
         WHERE g.owner_id = ? AND LOWER(gm.muse_recipient) = ?`,
      )
      .all(ownerId, normRec) as Array<{ group_id: string }>;
    for (const m of memberships) {
      affectedGroupIds.add(m.group_id);
    }

    db.prepare(
      `DELETE FROM relay_group_members
       WHERE LOWER(muse_recipient) = ?
         AND group_id IN (SELECT id FROM relay_groups WHERE owner_id = ?)`,
    ).run(normRec, ownerId);
  }

  const hasRemainingStmt = db.prepare(
    "SELECT 1 AS ok FROM relay_group_members WHERE group_id = ? LIMIT 1",
  );
  const deleteGroupStmt = db.prepare(
    "DELETE FROM relay_groups WHERE id = ? AND owner_id = ?",
  );
  for (const gid of affectedGroupIds) {
    const remaining = hasRemainingStmt.get(gid) as { ok: number } | undefined;
    if (!remaining) {
      deleteGroupStmt.run(gid, ownerId);
    }
  }
}

export function mountAgents(app: Express): void {
  app.delete(
    "/api/agents/muses/:recipient",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const rawRec =
        typeof req.params.recipient === "string"
          ? req.params.recipient.trim().toLowerCase()
          : "";
      if (!UUID_RE.test(rawRec)) {
        res.status(400).json({ error: "invalid_recipient" });
        return;
      }

      const outcome = db
        .transaction(() => {
          const existing = db
            .prepare(
              "SELECT recipient FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ? LIMIT 1",
            )
            .get(rawRec, ownerId) as { recipient: string } | undefined;
          if (!existing) {
            return {
              deleted: false as const,
              diskPaths: [] as string[],
              imageJobIds: [] as string[],
              managerProjectIds: [] as string[],
            };
          }

          const convRes = cleanupAgentFromConversations(ownerId, "muse", rawRec);
          cleanupMuseGroups(ownerId, rawRec, convRes.removedGroupIds);

          const remainingMsgs = db
            .prepare(
              `SELECT m.id, m.params, r.output AS result_output, gp.group_id AS post_group_id
               FROM relay_messages m
               LEFT JOIN relay_results r ON r.message_id = m.id AND r.owner_id = m.owner_id
               LEFT JOIN relay_group_posts gp ON gp.message_id = m.id AND gp.owner_id = m.owner_id
               WHERE LOWER(m.recipient) = ? AND m.owner_id = ?`,
            )
            .all(rawRec, ownerId) as Array<{
            id: string;
            params: string;
            result_output: string | null;
            post_group_id: string | null;
          }>;

          const touchedConvIds = new Set<string>(convRes.survivingConvIds);
          const msgIds: string[] = [];
          for (const row of remainingMsgs) {
            msgIds.push(row.id);
            extractGatewayFileIds(row.params, convRes.candidateFileIds);
            extractGatewayFileIds(row.result_output, convRes.candidateFileIds);
            try {
              const parsed = JSON.parse(row.params) as Record<string, unknown>;
              const tid =
                typeof parsed?.thread_id === "string" ? parsed.thread_id : null;
              const cid = resolveConversationIdByThread(
                ownerId,
                tid ?? row.post_group_id,
              );
              if (cid) touchedConvIds.add(cid);
            } catch {
              if (row.post_group_id) {
                const cid = resolveConversationIdByThread(
                  ownerId,
                  row.post_group_id,
                );
                if (cid) touchedConvIds.add(cid);
              }
            }
          }

          for (let i = 0; i < msgIds.length; i += 400) {
            const chunk = msgIds.slice(i, i + 400);
            const placeholders = chunk.map(() => "?").join(",");
            const claimRows = db
              .prepare(
                `SELECT file_id FROM relay_file_claims WHERE owner_id = ? AND message_id IN (${placeholders})`,
              )
              .all(ownerId, ...chunk) as Array<{ file_id: string }>;
            for (const cr of claimRows) {
              convRes.candidateFileIds.add(cr.file_id.toLowerCase());
            }
            const directFiles = db
              .prepare(
                `SELECT id FROM relay_files WHERE owner_id = ? AND message_id IN (${placeholders})`,
              )
              .all(ownerId, ...chunk) as Array<{ id: string }>;
            for (const df of directFiles) {
              convRes.candidateFileIds.add(df.id.toLowerCase());
            }
          }

          db.prepare(
            "DELETE FROM relay_project_agents WHERE agent_kind = 'muse' AND LOWER(agent_ref) = ? AND owner_id = ?",
          ).run(rawRec, ownerId);
          db.prepare(
            "DELETE FROM relay_messages WHERE LOWER(recipient) = ? AND owner_id = ?",
          ).run(rawRec, ownerId);
          db.prepare(
            "DELETE FROM relay_patches WHERE LOWER(recipient) = ? AND owner_id = ?",
          ).run(rawRec, ownerId);
          db.prepare(
            "DELETE FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ?",
          ).run(rawRec, ownerId);

          cleanupMuseLocalData(ownerId, rawRec);

          for (const cid of touchedConvIds) {
            syncConversationFilesFromDb(ownerId, cid);
          }

          const diskPaths = gcUnreferencedOwnerFiles(
            ownerId,
            convRes.candidateFileIds,
          );
          return {
            deleted: true as const,
            diskPaths,
            imageJobIds: convRes.imageJobIds,
            managerProjectIds: convRes.managerProjectIds,
          };
        })
        .immediate();

      if (!outcome.deleted) {
        res.status(404).json({ error: "muse_not_found" });
        return;
      }

      unlinkGatewayDiskFiles(outcome.diskPaths);
      for (const jobId of outcome.imageJobIds) {
        removeImageJobStaging(jobId);
      }
      for (const pid of outcome.managerProjectIds) {
        abortRegisteredCinemaManager(pid);
      }

      res.json({ deleted: rawRec });
    },
  );

  app.delete(
    "/api/agents/openai/:id",
    requireAdminAuth,
    (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }

      const rawId =
        typeof req.params.id === "string" ? req.params.id.trim().toLowerCase() : "";
      if (!UUID_RE.test(rawId)) {
        res.status(400).json({ error: "invalid_agent_id" });
        return;
      }

      const outcome = db
        .transaction(() => {
          const existing = db
            .prepare(
              "SELECT id, modality FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1",
            )
            .get(rawId, ownerId) as { id: string; modality: string } | undefined;
          if (!existing) {
            return {
              deleted: false as const,
              diskPaths: [] as string[],
              imageJobIds: [] as string[],
              managerProjectIds: [] as string[],
            };
          }

          if (existing.modality === "image") {
            // Archive image agents in place: jobs, images and conversation history remain usable.
            const stamp = new Date().toISOString();
            db.prepare("UPDATE relay_agents_openai SET archived_at = COALESCE(archived_at, ?) WHERE id = ? AND owner_id = ?").run(stamp, existing.id, ownerId);
            db.prepare("UPDATE relay_openai_messages SET status = 'failed', error = 'image_agent_archived' WHERE image_job_id IN (SELECT id FROM relay_image_jobs WHERE agent_id = ? AND owner_id = ? AND status = 'queued') AND role = 'agent'").run(existing.id, ownerId);
            db.prepare("UPDATE relay_image_jobs SET status = 'cancelled', stage = 'cancelled', error_code = 'image_agent_archived', completed_at = ?, updated_at = ? WHERE agent_id = ? AND owner_id = ? AND status = 'queued'").run(stamp, stamp, existing.id, ownerId);
            return {
              deleted: true as const,
              diskPaths: [] as string[],
              imageJobIds: [] as string[],
              managerProjectIds: [] as string[],
            };
          }

          const convRes = cleanupAgentFromConversations(ownerId, "openai", rawId);
          for (const gid of convRes.removedGroupIds) {
            const stillUsed = db
              .prepare(
                "SELECT 1 AS ok FROM relay_conversations WHERE group_id = ? AND owner_id = ? LIMIT 1",
              )
              .get(gid, ownerId) as { ok: number } | undefined;
            if (!stillUsed) {
              db.prepare(
                "DELETE FROM relay_groups WHERE id = ? AND owner_id = ?",
              ).run(gid, ownerId);
            }
          }

          const remainingOaiMsgs = db
            .prepare(
              "SELECT conversation_id, content, file_paths, reply_to FROM relay_openai_messages WHERE LOWER(agent_ref) = ? AND owner_id = ?",
            )
            .all(rawId, ownerId) as Array<{
            conversation_id: string;
            content: string;
            file_paths: string;
            reply_to: string | null;
          }>;
          const touchedConvIds = new Set<string>(convRes.survivingConvIds);
          for (const row of remainingOaiMsgs) {
            touchedConvIds.add(row.conversation_id);
            extractGatewayFileIds(row.content, convRes.candidateFileIds);
            extractGatewayFileIds(row.file_paths, convRes.candidateFileIds);
            extractGatewayFileIds(row.reply_to, convRes.candidateFileIds);
          }

          db.prepare(
            "DELETE FROM relay_openai_messages WHERE LOWER(agent_ref) = ? AND owner_id = ?",
          ).run(rawId, ownerId);
          db.prepare(
            "DELETE FROM relay_project_agents WHERE agent_kind = 'openai' AND LOWER(agent_ref) = ? AND owner_id = ?",
          ).run(rawId, ownerId);
          db.prepare(
            "DELETE FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ?",
          ).run(rawId, ownerId);

          cleanupOpenAIAgentLocalData(ownerId, rawId);

          for (const cid of touchedConvIds) {
            syncConversationFilesFromDb(ownerId, cid);
          }

          const diskPaths = gcUnreferencedOwnerFiles(
            ownerId,
            convRes.candidateFileIds,
          );
          return {
            deleted: true as const,
            diskPaths,
            imageJobIds: convRes.imageJobIds,
            managerProjectIds: convRes.managerProjectIds,
          };
        })
        .immediate();

      if (!outcome.deleted) {
        res.status(404).json({ error: "agent_not_found" });
        return;
      }

      unlinkGatewayDiskFiles(outcome.diskPaths);
      for (const jobId of outcome.imageJobIds) {
        removeImageJobStaging(jobId);
      }
      for (const pid of outcome.managerProjectIds) {
        abortRegisteredCinemaManager(pid);
      }

      res.json({ deleted: rawId });
    },
  );
}
