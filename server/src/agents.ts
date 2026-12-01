import { type Express, type Request, type Response } from "express";
import { requireOwnerAuth } from "./auth.js";
import {
  cleanupMuseLocalData,
  cleanupOpenAIAgentLocalData,
  db,
} from "./db.js";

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
 * (returning any linked group IDs so callers can clean up orphaned groups).
 */
function cleanupAgentFromConversations(
  ownerId: string,
  agentKind: "muse" | "openai",
  agentRef: string,
): { removedGroupIds: string[] } {
  const convs = db
    .prepare(
      "SELECT id, group_id, participants FROM relay_conversations WHERE owner_id = ?",
    )
    .all(ownerId) as ConversationParticipantRow[];

  const removedGroupIds: string[] = [];
  const normRef = agentRef.toLowerCase();

  const deleteConvStmt = db.prepare(
    "DELETE FROM relay_conversations WHERE id = ? AND owner_id = ?",
  );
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
      deleteConvStmt.run(conv.id, ownerId);
      if (conv.group_id) {
        removedGroupIds.push(conv.group_id);
      }
    } else {
      updateConvStmt.run(JSON.stringify(filtered), conv.id, ownerId);
    }
  }

  return { removedGroupIds };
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
    requireOwnerAuth,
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

      const deleted = db.transaction(() => {
        const existing = db
          .prepare(
            "SELECT recipient FROM relay_muses WHERE LOWER(recipient) = ? AND owner_id = ? LIMIT 1",
          )
          .get(rawRec, ownerId) as { recipient: string } | undefined;
        if (!existing) return false;

        const convRes = cleanupAgentFromConversations(ownerId, "muse", rawRec);
        cleanupMuseGroups(ownerId, rawRec, convRes.removedGroupIds);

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
        return true;
      })();

      if (!deleted) {
        res.status(404).json({ error: "muse_not_found" });
        return;
      }

      res.json({ deleted: rawRec });
    },
  );

  app.delete(
    "/api/agents/openai/:id",
    requireOwnerAuth,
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

      const deleted = db.transaction(() => {
        const existing = db
          .prepare(
            "SELECT id FROM relay_agents_openai WHERE LOWER(id) = ? AND owner_id = ? LIMIT 1",
          )
          .get(rawId, ownerId) as { id: string } | undefined;
        if (!existing) return false;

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
        return true;
      })();

      if (!deleted) {
        res.status(404).json({ error: "agent_not_found" });
        return;
      }

      res.json({ deleted: rawId });
    },
  );
}
