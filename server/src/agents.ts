import { type Express, type Request, type Response } from "express";
import { requireOwnerAuth } from "./auth.js";
import { cleanupMuseLocalData, cleanupOpenAIAgentLocalData } from "./db.js";
import { env } from "./env.js";
import { serviceRest, serviceRestAllRows } from "./supabase.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ConversationParticipantRow {
  id: string;
  group_id: string | null;
  participants: unknown;
}

/**
 * Removes an agent reference from all owner conversations' `participants`
 * arrays and deletes any conversation whose participant list becomes empty
 * (along with any linked relay group that only served that conversation).
 */
async function cleanupAgentFromConversations(
  ownerId: string,
  agentKind: "muse" | "openai",
  agentRef: string,
): Promise<{ removedGroupIds: string[]; error?: string }> {
  const encOwner = encodeURIComponent(ownerId);
  const convs = await serviceRestAllRows<ConversationParticipantRow>(
    `relay_conversations?select=id,group_id,participants&owner_id=eq.${encOwner}`,
  );
  if (!convs) {
    return { removedGroupIds: [], error: "supabase_query_failed" };
  }

  const removedGroupIds: string[] = [];
  const normRef = agentRef.toLowerCase();

  for (const conv of convs) {
    if (!Array.isArray(conv.participants)) continue;
    const filtered = conv.participants.filter((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return true;
      const p = item as Record<string, unknown>;
      const kind = typeof p.kind === "string" ? p.kind : "";
      const ref = typeof p.ref === "string" ? p.ref.toLowerCase() : "";
      return !(kind === agentKind && ref === normRef);
    });

    if (filtered.length === conv.participants.length) continue;

    if (filtered.length === 0) {
      const delConv = await serviceRest(
        "DELETE",
        `relay_conversations?id=eq.${encodeURIComponent(conv.id)}&owner_id=eq.${encOwner}`,
        undefined,
        "return=minimal",
      );
      if (!delConv.ok) {
        return { removedGroupIds, error: delConv.error ?? "conversation_delete_failed" };
      }
      if (conv.group_id) {
        removedGroupIds.push(conv.group_id);
      }
    } else {
      const patchConv = await serviceRest(
        "PATCH",
        `relay_conversations?id=eq.${encodeURIComponent(conv.id)}&owner_id=eq.${encOwner}`,
        { participants: filtered },
        "return=minimal",
      );
      if (!patchConv.ok) {
        return { removedGroupIds, error: patchConv.error ?? "conversation_update_failed" };
      }
    }
  }

  return { removedGroupIds };
}

/**
 * Removes empty or abandoned relay_groups after removing a Muse member.
 */
async function cleanupMuseGroups(
  ownerId: string,
  recipient: string,
  candidateGroupIds: string[],
): Promise<string | null> {
  const encOwner = encodeURIComponent(ownerId);
  const encRec = encodeURIComponent(recipient);

  const ownerGroups = await serviceRestAllRows<{ id: string }>(
    `relay_groups?select=id&owner_id=eq.${encOwner}`,
  );
  if (!ownerGroups) return "supabase_query_failed";

  const ownerGroupSet = new Set(ownerGroups.map((g) => g.id));
  const affectedGroupIds = new Set<string>();
  for (const gid of candidateGroupIds) {
    if (ownerGroupSet.has(gid)) affectedGroupIds.add(gid);
  }

  if (ownerGroups.length > 0) {
    const groupIdList = ownerGroups.map((g) => g.id).join(",");
    const memberships = await serviceRestAllRows<{ group_id: string }>(
      `relay_group_members?select=group_id&muse_recipient=eq.${encRec}&group_id=in.(${groupIdList})`,
    );
    if (!memberships) return "supabase_query_failed";
    for (const m of memberships) {
      affectedGroupIds.add(m.group_id);
    }

    const delMem = await serviceRest(
      "DELETE",
      `relay_group_members?muse_recipient=eq.${encRec}&group_id=in.(${groupIdList})`,
      undefined,
      "return=minimal",
    );
    if (!delMem.ok) return delMem.error ?? "group_member_delete_failed";
  }

  for (const gid of affectedGroupIds) {
    const remaining = await serviceRestAllRows<{ group_id: string }>(
      `relay_group_members?select=group_id&group_id=eq.${encodeURIComponent(gid)}&limit=1`,
    );
    if (remaining && remaining.length === 0) {
      const delGroup = await serviceRest(
        "DELETE",
        `relay_groups?id=eq.${encodeURIComponent(gid)}&owner_id=eq.${encOwner}`,
        undefined,
        "return=minimal",
      );
      if (!delGroup.ok) return delGroup.error ?? "group_delete_failed";
    }
  }

  return null;
}

export function mountAgents(app: Express): void {
  app.delete(
    "/api/agents/muses/:recipient",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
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

      const encOwner = encodeURIComponent(ownerId);
      const encRec = encodeURIComponent(rawRec);

      const existing = await serviceRestAllRows<{ recipient: string }>(
        `relay_muses?select=recipient&recipient=eq.${encRec}&owner_id=eq.${encOwner}&limit=1`,
      );
      if (!existing) {
        res.status(502).json({ error: "supabase_query_failed" });
        return;
      }
      if (existing.length === 0) {
        res.status(404).json({ error: "muse_not_found" });
        return;
      }

      const convRes = await cleanupAgentFromConversations(ownerId, "muse", rawRec);
      if (convRes.error) {
        res.status(502).json({ error: convRes.error });
        return;
      }

      const grpErr = await cleanupMuseGroups(ownerId, rawRec, convRes.removedGroupIds);
      if (grpErr) {
        res.status(502).json({ error: grpErr });
        return;
      }

      // Remove project links, message queue/results/group_posts (cascade), and
      // patch queue/results (cascade) before deleting the Muse registry row.
      const relatedDeletes = [
        `relay_project_agents?agent_kind=eq.muse&agent_ref=eq.${encRec}&owner_id=eq.${encOwner}`,
        `relay_messages?recipient=eq.${encRec}&owner_id=eq.${encOwner}`,
        `relay_patches?recipient=eq.${encRec}&owner_id=eq.${encOwner}`,
        `relay_muses?recipient=eq.${encRec}&owner_id=eq.${encOwner}`,
      ];
      for (const path of relatedDeletes) {
        const del = await serviceRest("DELETE", path, undefined, "return=minimal");
        if (!del.ok) {
          res.status(del.status || 502).json({
            error: del.error ?? "muse_delete_failed",
          });
          return;
        }
      }

      cleanupMuseLocalData(ownerId, rawRec);
      res.json({ deleted: rawRec });
    },
  );

  app.delete(
    "/api/agents/openai/:id",
    requireOwnerAuth,
    async (req: Request, res: Response) => {
      const ownerId = req.auth?.userId;
      if (!ownerId) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      if (!env.supabaseSecretKey) {
        res.status(503).json({ error: "service_role_missing" });
        return;
      }

      const rawId =
        typeof req.params.id === "string" ? req.params.id.trim().toLowerCase() : "";
      if (!UUID_RE.test(rawId)) {
        res.status(400).json({ error: "invalid_agent_id" });
        return;
      }

      const encOwner = encodeURIComponent(ownerId);
      const encId = encodeURIComponent(rawId);

      const existing = await serviceRestAllRows<{ id: string }>(
        `relay_agents_openai?select=id&id=eq.${encId}&owner_id=eq.${encOwner}&limit=1`,
      );
      if (!existing) {
        res.status(502).json({ error: "supabase_query_failed" });
        return;
      }
      if (existing.length === 0) {
        res.status(404).json({ error: "agent_not_found" });
        return;
      }

      const convRes = await cleanupAgentFromConversations(ownerId, "openai", rawId);
      if (convRes.error) {
        res.status(502).json({ error: convRes.error });
        return;
      }

      const relatedDeletes = [
        `relay_openai_messages?agent_ref=eq.${encId}&owner_id=eq.${encOwner}`,
        `relay_project_agents?agent_kind=eq.openai&agent_ref=eq.${encId}&owner_id=eq.${encOwner}`,
        `relay_agents_openai?id=eq.${encId}&owner_id=eq.${encOwner}`,
      ];
      for (const path of relatedDeletes) {
        const del = await serviceRest("DELETE", path, undefined, "return=minimal");
        if (!del.ok) {
          res.status(del.status || 502).json({
            error: del.error ?? "agent_delete_failed",
          });
          return;
        }
      }

      cleanupOpenAIAgentLocalData(ownerId, rawId);
      res.json({ deleted: rawId });
    },
  );
}
