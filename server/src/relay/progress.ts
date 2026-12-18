import { db } from "../db.js";
import type { ResolvedMuse } from "./queue.js";
import { getRuntimeSetting } from "../runtimeSettings.js";
import {
  recordChatGenerationMediaStarts,
  type GenerationMediaType,
} from "./generationCounters.js";

export const PROGRESS_STAGES = [
  "booting", "idle", "processing", "done", "stuck", "sleeping",
] as const;
export type ProgressStage = typeof PROGRESS_STAGES[number];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function recordReportedStatus(museId: string, body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const { status, relay_version, patch_seq } = body as Record<string, unknown>;
  if (typeof status !== "string" || !/^[a-z][a-z _-]{0,31}$/i.test(status.trim())) return false;
  const version = typeof relay_version === "string" && /^[0-9A-Za-z._+-]{1,64}$/.test(relay_version) ? relay_version : null;
  const seq = typeof patch_seq === "number" && Number.isInteger(patch_seq) && patch_seq >= 0 && patch_seq <= 9999999 ? patch_seq : null;
  const at = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`INSERT INTO relay_reported_status (muse_id, status, at) VALUES (?, ?, ?)
      ON CONFLICT(muse_id) DO UPDATE SET status=excluded.status, at=excluded.at`).run(museId, status.trim(), at);
    if (version !== null || seq !== null) {
      db.prepare(`UPDATE relay_muses SET relay_version=COALESCE(?, relay_version),
        patch_seq=COALESCE(?, patch_seq), version_checked_at=? WHERE id=?`).run(version, seq, at, museId);
    }
  })();
  return true;
}

export function latestRunnerProgress(ownerId: string, recipient: string) {
  const row = db.prepare(`
    SELECT NULLIF(runner_id, '') AS runner_id, stage, message_id, message_ids, note, at
    FROM relay_runner_progress WHERE owner_id = ? AND recipient = ?
    ORDER BY at DESC, rowid DESC LIMIT 1
  `).get(ownerId, recipient.toLowerCase()) as {
    runner_id: string | null; stage: ProgressStage; message_id: string | null;
    message_ids: string; note: string | null; at: string;
  } | undefined;
  return row ? { ...row, message_ids: JSON.parse(row.message_ids) as string[] } : null;
}

/**
 * Telemetry only. Watchers use the same identity token and report stuck/sleeping;
 * the gateway neither infers those stages nor revokes a claim on receipt.
 */
export function reportProgress(
  muse: ResolvedMuse,
  body: unknown,
  headers: { relayVersion: string | null; patchSeq: number | null; museId?: string | null },
): { status: number; body: Record<string, unknown> } {
  const invalid = () => ({ status: 400, body: { error: "invalid_progress" } });
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid();
  const b = body as Record<string, unknown>;
  if (!("stage" in b) && !("runner_id" in b)) {
    return recordReportedStatus(muse.id, b) ? { status: 200, body: { ok: true } } : invalid();
  }
  const stage = b.stage as ProgressStage;
  if (!PROGRESS_STAGES.includes(stage)) return invalid();
  const runnerlessSleep = stage === "sleeping" && b.runner_id === null;
  if (!runnerlessSleep && (typeof b.runner_id !== "string" || !b.runner_id.trim() ||
      b.runner_id.length > 256 || /[\u0000-\u001f\u007f]/.test(b.runner_id))) return invalid();
  // Empty IDs are reserved for runnerless reports in the existing storage key.
  const runnerId = typeof b.runner_id === "string" ? b.runner_id.trim() : "";
  if (runnerlessSleep && (b.message_id != null || b.claim_id != null)) return invalid();
  if (b.note != null && (typeof b.note !== "string" || [...b.note].length > 200)) {
    return invalid();
  }
  for (const key of ["message_id", "claim_id"]) {
    if (b[key] != null && (typeof b[key] !== "string" || !UUID_RE.test(b[key] as string))) {
      return invalid();
    }
  }
  const messageId = typeof b.message_id === "string" ? b.message_id.toLowerCase() : null;
  const claimId = typeof b.claim_id === "string" ? b.claim_id.toLowerCase() : null;
  if (Boolean(messageId) !== Boolean(claimId) || (stage === "processing" && !claimId)) {
    return invalid();
  }
  if (b.message_ids != null && (stage !== "stuck" || !Array.isArray(b.message_ids) ||
      b.message_ids.length > 100 ||
      b.message_ids.some(id => typeof id !== "string" || !UUID_RE.test(id)))) return invalid();
  const messageIds = [...new Set(
    ((b.message_ids ?? []) as string[]).map(id => id.toLowerCase()),
  )];

  let mediaTypes: GenerationMediaType[] = [];
  if (b.media_types !== undefined && b.media_types !== null) {
    if (stage !== "processing" || !Array.isArray(b.media_types) || b.media_types.length > 4) {
      return invalid();
    }
    const seen = new Set<GenerationMediaType>();
    for (const item of b.media_types) {
      if (item !== "image" && item !== "video") return invalid();
      seen.add(item);
    }
    mediaTypes = [...seen];
  }

  return db.transaction(() => {
    let claimRow: { status: string; action: string } | undefined;
    if (claimId) {
      claimRow = db.prepare(`
        SELECT status, action FROM relay_messages
        WHERE id = ? AND claim_id = ? AND owner_id = ? AND LOWER(recipient) = ?
      `).get(messageId, claimId, muse.ownerId, muse.recipient) as
        | { status: string; action: string }
        | undefined;
      if (!claimRow) return { status: 409, body: { error: "claim_mismatch" } };
      if (mediaTypes.length > 0 && claimRow.status !== "processing") {
        return { status: 409, body: { error: "claim_mismatch" } };
      }
    }
    // A watcher may report several stalled messages, but only its own active
    // claims may receive a heartbeat. Validate the entire report before writing.
    const watched: Array<{ id: string; claim_id: string }> = [];
    for (const id of messageIds) {
      const row = db.prepare(`
        SELECT id, claim_id FROM relay_messages
        WHERE id = ? AND owner_id = ? AND LOWER(recipient) = ?
          AND status = 'processing' AND claim_id IS NOT NULL
      `).get(id, muse.ownerId, muse.recipient) as { id: string; claim_id: string } | undefined;
      if (!row) return { status: 409, body: { error: "claim_mismatch" } };
      watched.push(row);
    }
    const at = new Date().toISOString();
    // Replace also advances rowid so same-millisecond reports from different
    // runners retain receive order in the latest-status query.
    db.prepare(`
      INSERT OR REPLACE INTO relay_runner_progress
        (owner_id, recipient, runner_id, stage, message_id, message_ids, note, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(muse.ownerId, muse.recipient, runnerId, stage, messageId,
      JSON.stringify(messageIds), b.note ?? null, at);
    const stamp = db.prepare(`
      INSERT INTO relay_claim_progress (message_id, claim_id, at) VALUES (?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET claim_id=excluded.claim_id, at=excluded.at
    `);
    const renew = db.prepare(`
      UPDATE relay_messages SET claim_expires_at = MAX(claim_expires_at, ?)
      WHERE id=? AND claim_id=? AND status='processing'
    `);
    const stampAndRenew = (id: string, claim: string) => {
      stamp.run(id, claim, at);
      const message = db.prepare("SELECT action FROM relay_messages WHERE id=?")
        .get(id) as { action: string };
      const seconds = getRuntimeSetting(
        message.action === "chat" ? "CHAT_CLAIM_LEASE_SECONDS" : "CLAIM_LEASE_SECONDS",
      );
      renew.run(new Date(Date.parse(at) + seconds * 1000).toISOString(), id, claim);
    };
    if (messageId && claimId) stampAndRenew(messageId, claimId);
    for (const row of watched) stampAndRenew(row.id, row.claim_id);
    if (
      messageId &&
      claimId &&
      claimRow &&
      claimRow.status === "processing" &&
      mediaTypes.length > 0
    ) {
      recordChatGenerationMediaStarts(db, {
        messageId,
        claimId,
        ownerId: muse.ownerId,
        recipient: muse.recipient,
        messageAction: claimRow.action,
        mediaTypes,
        nowIso: at,
      });
    }
    // Accept version 2.0.3 / seq 7 just like earlier valid version headers.
    db.prepare(`
      UPDATE relay_muses SET relay_version=COALESCE(?, relay_version),
        patch_seq=COALESCE(?, patch_seq),
        version_checked_at=CASE WHEN ? IS NOT NULL OR ? IS NOT NULL THEN ? ELSE version_checked_at END,
        last_muse_id=COALESCE(?, last_muse_id)
      WHERE id=?
    `).run(
      headers.relayVersion,
      headers.patchSeq,
      headers.relayVersion,
      headers.patchSeq,
      at,
      headers.museId ?? null,
      muse.id,
    );
    recordReportedStatus(muse.id, b);
    return { status: 200, body: { ok: true, stage, at } };
  }).immediate();
}
