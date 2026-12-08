import { db } from "./db.js";
import { submitRelayMessage } from "./relay/queue.js";

const USAGE_INTERVAL_MS = 60 * 60 * 1000;

let usageTimer: ReturnType<typeof setInterval> | null = null;
let usageRunInProgress = false;

interface MuseRow {
  owner_id: string;
  recipient: string;
}

/** Sends one read-only quota request to every registered Muse once per hour. */
export async function runScheduledUsageCheck(): Promise<void> {
  if (usageRunInProgress) return;
  usageRunInProgress = true;

  try {
    const muses = db
      .prepare("SELECT owner_id, recipient FROM relay_muses ORDER BY created_at ASC")
      .all() as MuseRow[];
    const nowUnix = Math.floor(Date.now() / 1000);

    for (const muse of muses) {
      const active = db
        .prepare(
          `SELECT 1
           FROM relay_messages
           WHERE owner_id = ? AND LOWER(recipient) = ? AND action = 'command'
             AND json_extract(params, '$.command') = 'usage'
             AND (
               (status = 'pending' AND expires_at_unix > ?)
               OR status = 'processing'
             )
           LIMIT 1`,
        )
        .get(muse.owner_id, muse.recipient.toLowerCase(), nowUnix);
      if (active) continue;

      const result = await submitRelayMessage(muse.owner_id, {
        recipient: muse.recipient,
        action: "command",
        params: { command: "usage", prompt: "/usage" },
      });
      if (result.status >= 300) {
        console.error(
          `[usage-scheduler] failed for ${muse.recipient}: ${JSON.stringify(result.body)}`,
        );
      }
    }
  } catch (error) {
    console.error("[usage-scheduler] run failed:", error);
  } finally {
    usageRunInProgress = false;
  }
}

export function startUsageScheduler(): void {
  if (usageTimer) return;
  void runScheduledUsageCheck();
  usageTimer = setInterval(() => void runScheduledUsageCheck(), USAGE_INTERVAL_MS);
  usageTimer.unref();
}

export function stopUsageScheduler(): void {
  if (!usageTimer) return;
  clearInterval(usageTimer);
  usageTimer = null;
}
