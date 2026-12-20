import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { db } from "../db.js";
import { env } from "../env.js";

export interface Muse4aiConnection {
  origin: string;
  apiKey: string;
  id: string;
}

interface StoredSettings {
  origin: string;
  encrypted_key: string;
}

export function muse4aiConnection(origin: string, apiKey: string): Muse4aiConnection {
  return {
    origin,
    apiKey,
    id: createHash("sha256").update(JSON.stringify([origin, apiKey])).digest("hex"),
  };
}

const envBase = process.env.MUSE4AI_BASE_URL?.trim();
const envKey = process.env.MUSE4AI_API_KEY?.trim();
const envOrigin = envBase ? new URL(envBase) : null;
if (envOrigin && (!["http:", "https:"].includes(envOrigin.protocol) ||
    envOrigin.username || envOrigin.password || envOrigin.pathname !== "/" ||
    envOrigin.search || envOrigin.hash)) {
  throw new Error("MUSE4AI_BASE_URL must be an HTTP(S) origin");
}
export const muse4aiEnvironmentConnection = envOrigin && envKey
  ? muse4aiConnection(envOrigin.origin, envKey)
  : null;

function readSettings(ownerId: string): StoredSettings | undefined {
  return db.prepare("SELECT origin, encrypted_key FROM relay_muse4ai_settings WHERE owner_id = ?")
    .get(ownerId) as StoredSettings | undefined;
}

function encryptionKey() {
  if (!env.relaySigningSecret) throw new Error("muse4ai_storage_secret_missing");
  return Buffer.from(hkdfSync("sha256", env.relaySigningSecret, "", "relay-muse4ai-settings-v1", 32));
}

function associatedData(ownerId: string, origin: string): Buffer {
  return Buffer.from(JSON.stringify([ownerId, origin]));
}

export function getMuse4aiConnection(ownerId: string): Muse4aiConnection | null {
  const stored = readSettings(ownerId);
  if (!stored) return muse4aiEnvironmentConnection;
  const encrypted = Buffer.from(stored.encrypted_key, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), encrypted.subarray(0, 12));
  decipher.setAAD(associatedData(ownerId, stored.origin));
  decipher.setAuthTag(encrypted.subarray(12, 28));
  const apiKey = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString();
  return muse4aiConnection(stored.origin, apiKey);
}

export function describeMuse4aiSettings(ownerId: string) {
  const stored = readSettings(ownerId);
  const endpoint = stored?.origin ?? muse4aiEnvironmentConnection?.origin ?? null;
  return {
    configured: endpoint !== null,
    endpoint,
    source: stored ? "settings" : endpoint ? "environment" : null,
  };
}

export function saveMuse4aiSettings(ownerId: string, connection: Muse4aiConnection): void {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), nonce);
  cipher.setAAD(associatedData(ownerId, connection.origin));
  const ciphertext = Buffer.concat([cipher.update(connection.apiKey, "utf8"), cipher.final()]);
  const stored = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
  db.prepare(`
    INSERT INTO relay_muse4ai_settings (owner_id, origin, encrypted_key, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(owner_id) DO UPDATE SET origin = excluded.origin,
      encrypted_key = excluded.encrypted_key, updated_at = excluded.updated_at
  `).run(ownerId, connection.origin, stored, new Date().toISOString());
}
