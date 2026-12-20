import { db } from "../db.js";
import type { Muse4aiAccount, Muse4aiModes } from "./client.js";
import type { Muse4aiConnection } from "./settingsStore.js";

const defaultModes: Muse4aiModes = { chat: true, image: true, video: true };

export function getConfiguredMuse4aiModes(ownerId: string, connection: Muse4aiConnection, accountId: string): Muse4aiModes {
  const row = db.prepare(`
    SELECT chat, image, video FROM relay_muse4ai_account_modes
    WHERE owner_id = ? AND origin = ? AND account_id = ?
  `).get(ownerId, connection.origin, accountId) as { chat: number; image: number; video: number } | undefined;
  return row ? { chat: row.chat === 1, image: row.image === 1, video: row.video === 1 } : defaultModes;
}

export function getEffectiveMuse4aiModes(
  ownerId: string,
  connection: Muse4aiConnection,
  account: Muse4aiAccount,
  configured = getConfiguredMuse4aiModes(ownerId, connection, account.id),
): Muse4aiModes {
  return {
    chat: configured.chat && account.supported_modes.chat,
    image: configured.image && account.supported_modes.image,
    video: configured.video && account.supported_modes.video,
  };
}

export function saveMuse4aiAccountModes(
  ownerId: string,
  connection: Muse4aiConnection,
  accountId: string,
  modes: Muse4aiModes,
): void {
  db.prepare(`
    INSERT INTO relay_muse4ai_account_modes (owner_id, origin, account_id, chat, image, video)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner_id, origin, account_id) DO UPDATE SET
      chat = excluded.chat, image = excluded.image, video = excluded.video
  `).run(ownerId, connection.origin, accountId, Number(modes.chat), Number(modes.image), Number(modes.video));
}
