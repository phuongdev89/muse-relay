import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { db } from "../db.js";
import { env } from "../env.js";
import { isMuseApiWorkspace } from "../auth.js";

export interface Muse4aiConnection {
  origin: string;
  apiKey: string;
  id: string;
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

interface StoredSettings {
  origin: string;
  encrypted_key: string;
}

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

function readLegacyConnection(ownerId: string): Muse4aiConnection | null {
  const stored = readSettings(ownerId);
  if (!stored) return null;
  const encrypted = Buffer.from(stored.encrypted_key, "base64");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), encrypted.subarray(0, 12));
  decipher.setAAD(associatedData(ownerId, stored.origin));
  decipher.setAuthTag(encrypted.subarray(12, 28));
  const apiKey = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString();
  return muse4aiConnection(stored.origin, apiKey);
}

export function getMuse4aiConnection(ownerId: string): Muse4aiConnection | null {
  if (envBase || envKey) {
    return muse4aiEnvironmentConnection && isMuseApiWorkspace(ownerId) ? muse4aiEnvironmentConnection : null;
  }
  // Existing installations can keep their connection until the owner fills .env.
  return readLegacyConnection(ownerId);
}

export function describeMuse4aiSettings(ownerId: string) {
  const connection = getMuse4aiConnection(ownerId);
  return {
    configured: connection !== null,
    endpoint: connection?.origin ?? null,
    source: connection ? (muse4aiEnvironmentConnection ? "environment" : "settings") : null,
  };
}
