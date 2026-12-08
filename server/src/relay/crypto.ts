import fs from "node:fs";
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { env } from "../env.js";

const PKCS8_ED25519_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface SignedMessageFields {
  id: string;
  owner_id: string;
  recipient: string;
  action: string;
  params: Record<string, unknown>;
  nonce: string;
  expires_at_unix: number;
}

/**
 * Deterministic JSON serialization with sorted object keys, matching the
 * Edge Function contract byte-for-byte.
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

/** Returns lowercase hex-encoded SHA-256 digest of a UTF-8 string. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const aHash = createHash("sha256").update(a, "utf8").digest();
  const bHash = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(aHash, bHash);
}

function signedPayload(fields: SignedMessageFields): string {
  return stableStringify({
    action: fields.action,
    expires_at_unix: fields.expires_at_unix,
    id: fields.id,
    nonce: fields.nonce,
    owner_id: fields.owner_id,
    params: fields.params,
    recipient: fields.recipient,
  });
}

function getRelaySigningSecret(): string {
  // env.ts initializes dotenv into process.env; reading process.env allows
  // tests to unset or rotate RELAY_SIGNING_SECRET dynamically while failing
  // closed whenever no secret is present.
  void env.relaySigningSecret;
  const secret = process.env.RELAY_SIGNING_SECRET?.trim();
  if (!secret) {
    throw new Error("Missing environment variable: RELAY_SIGNING_SECRET");
  }
  return secret;
}

/**
 * Computes the HMAC-SHA256 signature for a relay message payload.
 * Fails closed (throws) when `RELAY_SIGNING_SECRET` is not configured.
 */
export function signMessage(fields: SignedMessageFields): string {
  const secret = getRelaySigningSecret();
  return createHmac("sha256", secret)
    .update(signedPayload(fields), "utf8")
    .digest("hex");
}

/**
 * Verifies a relay message HMAC-SHA256 signature in constant time.
 * Fails closed (throws) when `RELAY_SIGNING_SECRET` is not configured.
 */
export function verifyMessageSignature(
  fields: SignedMessageFields,
  signature: string,
): boolean {
  const expected = signMessage(fields);
  if (typeof signature !== "string") return false;
  return timingSafeEqualStrings(expected, signature);
}

/** Canonical JSON representation of a patch manifest for Ed25519 signing. */
export function canonicalManifest(manifest: Record<string, unknown>): string {
  return stableStringify(manifest);
}

function parseEd25519PrivateKey(raw: string): KeyObject | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalizedPem = trimmed.includes("BEGIN ")
    ? trimmed.replace(/\\n/g, "\n")
    : null;
  if (normalizedPem) {
    const key = createPrivateKey(normalizedPem);
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(trimmed, "hex")]);
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (b64.length === 48) {
    const key = createPrivateKey({ key: b64, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  if (b64.length === 32) {
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, b64]);
    const key = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  }
  return null;
}

function deriveRawPublicBytesFromPrivateKey(privateKey: KeyObject): Buffer {
  const spki = createPublicKey(privateKey).export({
    type: "spki",
    format: "der",
  });
  return Buffer.from(spki).subarray(-32);
}

function resolvePatchPublicKeyBytes(): Buffer {
  const rawPub = process.env.PATCH_PUBLIC_KEY?.trim() || env.patchPublicKey;
  if (rawPub) {
    const bytes = Buffer.from(rawPub, "base64");
    if (bytes.length !== 32) {
      throw new Error(
        "PATCH_PUBLIC_KEY must be a raw 32-byte Ed25519 public key in base64",
      );
    }
    return bytes;
  }

  const rawPriv = process.env.PATCH_PRIVATE_KEY?.trim() || env.patchPrivateKey;
  if (rawPriv) {
    try {
      const privKey = parseEd25519PrivateKey(rawPriv);
      if (privKey) return deriveRawPublicBytesFromPrivateKey(privKey);
    } catch {
      // Fall through to pem file check.
    }
  }

  try {
    if (fs.existsSync(env.patchPrivateKeyPath)) {
      const pem = fs.readFileSync(env.patchPrivateKeyPath, "utf8");
      const privKey = parseEd25519PrivateKey(pem);
      if (privKey) return deriveRawPublicBytesFromPrivateKey(privKey);
    }
  } catch {
    // Ignore file read/parse failures and fail closed below.
  }

  throw new Error("Missing environment variable: PATCH_PUBLIC_KEY");
}

/**
 * Synchronous Ed25519 signature verification over `canonicalManifest(rawManifest)`.
 * Fails closed when `PATCH_PUBLIC_KEY` (or local signing key) is missing or invalid.
 */
export function verifyPatchSignatureSync(
  rawManifest: Record<string, unknown>,
  signatureBase64: string,
): boolean {
  const publicKeyBytes = resolvePatchPublicKeyBytes();
  try {
    if (typeof signatureBase64 !== "string" || !signatureBase64.trim()) {
      return false;
    }
    const sigBytes = Buffer.from(signatureBase64.trim(), "base64");
    if (sigBytes.length !== 64) return false;
    const spkiDer = Buffer.concat([SPKI_ED25519_PREFIX, publicKeyBytes]);
    const publicKey = createPublicKey({
      key: spkiDer,
      format: "der",
      type: "spki",
    });
    return cryptoVerify(
      null,
      Buffer.from(canonicalManifest(rawManifest), "utf8"),
      publicKey,
      sigBytes,
    );
  } catch {
    return false;
  }
}

/**
 * Verifies an Ed25519 patch manifest signature against the configured
 * `PATCH_PUBLIC_KEY` (or derived local patch public key).
 */
export async function verifyPatchSignature(
  rawManifest: Record<string, unknown>,
  signatureBase64: string,
): Promise<boolean> {
  return verifyPatchSignatureSync(rawManifest, signatureBase64);
}
