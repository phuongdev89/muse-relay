import { adminClient, sha256Hex } from "./relay.ts";

export const PATCH_BUCKET = "relay-patches";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SAFE_REL_PATH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const SAFE_IDENT_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type PatchDirection = "upgrade" | "downgrade" | "rollback";

export interface PatchManifest {
  patch_id: string;
  recipient_id: string;
  version_seq: number;
  semver: string;
  direction: PatchDirection;
  target_patch_seq?: number | null;
  target_semver?: string | null;
  issued_at: string;
  expires_at: string;
  nonce: string;
  operations: Record<string, unknown>[];
  artifact_sha256?: string | null;
}

export interface ResolvedPatchMuse {
  id: string;
  recipient: string;
  name: string;
  relayVersion: string | null;
  patchSeq: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`Unknown manifest field: ${key}`);
    }
  }
}

function assertIntegersOnly(value: unknown, path = "manifest"): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(`${path} must use integer numbers only (floats are not allowed)`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertIntegersOnly(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      assertIntegersOnly(v, `${path}.${k}`);
    }
  }
}

function stableStringify(value: unknown): string {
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

export function canonicalManifest(manifest: Record<string, unknown>): string {
  return stableStringify(manifest);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

/**
 * Authenticates a Muse for the maintenance patch channel using `x-relay-token`
 * (matched against `relay_muses.token_hash`) or legacy `x-patch-token`
 * (matched against `relay_muses.patch_token_hash`). Fail-closed: missing or
 * unknown tokens return null (401).
 */
export async function resolvePatchMuse(req: Request): Promise<ResolvedPatchMuse | null> {
  const patchToken = req.headers.get("x-patch-token");
  const relayToken = req.headers.get("x-relay-token");

  let column: "patch_token_hash" | "token_hash";
  let presented: string;
  if (patchToken) {
    column = "patch_token_hash";
    presented = patchToken;
  } else if (relayToken) {
    column = "token_hash";
    presented = relayToken;
  } else {
    return null;
  }

  const tokenHash = await sha256Hex(presented);
  const { data: row, error: lookupError } = await adminClient()
    .from("relay_muses")
    .select("id, recipient, name, relay_version, patch_seq")
    .eq(column, tokenHash)
    .maybeSingle();
  if (lookupError || !row) return null;
  return {
    id: String(row.id),
    recipient: String(row.recipient).toLowerCase(),
    name: String(row.name),
    relayVersion: typeof row.relay_version === "string" ? row.relay_version : null,
    patchSeq: typeof row.patch_seq === "number" && Number.isInteger(row.patch_seq)
      ? row.patch_seq
      : null,
  };
}

function isSafeRelativePath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (!SAFE_REL_PATH_RE.test(raw)) return false;
  if (raw.startsWith("/") || raw.endsWith("/") || raw.includes("..") || raw.includes("\\")) {
    return false;
  }
  return true;
}

function validateOperation(op: unknown, index: number): void {
  if (!isRecord(op)) {
    throw new Error(`operations[${index}] must be an object`);
  }
  const type = op["type"];
  if (typeof type !== "string") {
    throw new Error(`operations[${index}].type must be a string`);
  }

  if (type === "replace_text") {
    rejectUnknownKeys(op, ["type", "path", "old_text", "new_text", "expected_count"]);
    if (!isSafeRelativePath(op["path"])) {
      throw new Error(`operations[${index}].path must be a safe relative path`);
    }
    const oldText = op["old_text"];
    const newText = op["new_text"];
    if (typeof oldText !== "string" || oldText.length < 1 || oldText.length > 8000) {
      throw new Error(`operations[${index}].old_text must be 1-8000 characters`);
    }
    if (typeof newText !== "string" || newText.length > 8000) {
      throw new Error(`operations[${index}].new_text must be a string of at most 8000 characters`);
    }
    if (op["expected_count"] !== undefined) {
      const cnt = op["expected_count"];
      if (typeof cnt !== "number" || !Number.isInteger(cnt) || cnt < 1 || cnt > 100) {
        throw new Error(`operations[${index}].expected_count must be an integer 1-100`);
      }
    }
    return;
  }

  if (type === "update_package_file") {
    rejectUnknownKeys(op, ["type", "path", "content", "artifact_member", "sha256"]);
    if (!isSafeRelativePath(op["path"])) {
      throw new Error(`operations[${index}].path must be a safe relative path`);
    }
    const hasContent = op["content"] !== undefined;
    const hasMember = op["artifact_member"] !== undefined;
    if (!hasContent && !hasMember) {
      throw new Error(`operations[${index}] must specify content or artifact_member`);
    }
    if (hasContent && (typeof op["content"] !== "string" || op["content"].length > 100_000)) {
      throw new Error(`operations[${index}].content must be a string of at most 100000 characters`);
    }
    if (hasMember && !isSafeRelativePath(op["artifact_member"])) {
      throw new Error(`operations[${index}].artifact_member must be a safe relative path`);
    }
    if (op["sha256"] !== undefined && (typeof op["sha256"] !== "string" || !SHA256_RE.test(op["sha256"]))) {
      throw new Error(`operations[${index}].sha256 must be a 64-hex SHA-256 digest`);
    }
    return;
  }

  if (type === "set_cron_interval") {
    rejectUnknownKeys(op, ["type", "target", "interval_seconds"]);
    if (typeof op["target"] !== "string" || !SAFE_IDENT_RE.test(op["target"])) {
      throw new Error(`operations[${index}].target must be 1-64 safe characters`);
    }
    const interval = op["interval_seconds"];
    if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 60 || interval > 86_400) {
      throw new Error(`operations[${index}].interval_seconds must be an integer 60-86400`);
    }
    return;
  }

  if (type === "run_test") {
    rejectUnknownKeys(op, ["type", "suite"]);
    if (typeof op["suite"] !== "string" || !SAFE_IDENT_RE.test(op["suite"])) {
      throw new Error(`operations[${index}].suite must be 1-64 safe characters`);
    }
    return;
  }

  if (type === "apply_prompt") {
    rejectUnknownKeys(op, ["type", "prompt"]);
    const prompt = op["prompt"];
    if (typeof prompt !== "string" || prompt.trim().length < 1 || prompt.length > 20_000) {
      throw new Error(`operations[${index}].prompt must be 1-20000 characters`);
    }
    return;
  }

  if (type === "rollback") {
    rejectUnknownKeys(op, ["type", "target_patch_seq", "target_semver"]);
    const hasSeq = op["target_patch_seq"] !== undefined && op["target_patch_seq"] !== null;
    const hasVer = op["target_semver"] !== undefined && op["target_semver"] !== null;
    if (!hasSeq && !hasVer) {
      throw new Error(`operations[${index}] rollback must specify target_patch_seq or target_semver`);
    }
    if (hasSeq) {
      const seq = op["target_patch_seq"];
      if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0) {
        throw new Error(`operations[${index}].target_patch_seq must be an integer >= 0`);
      }
    }
    if (hasVer && (typeof op["target_semver"] !== "string" || !SEMVER_RE.test(op["target_semver"]))) {
      throw new Error(`operations[${index}].target_semver must be a valid semantic version`);
    }
    return;
  }

  throw new Error(`operations[${index}].type is not allowlisted`);
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const core = v.split("-")[0].split("+")[0];
    return core.split(".").map((n) => Number(n));
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

/**
 * Returns true when a Muse's reported `relay_version` already satisfies the
 * patch target (e.g. Muse is already at 1.1.1 for an upgrade to 1.1.1).
 */
export function isVersionAlreadySatisfied(
  direction: PatchDirection,
  semver: string,
  targetSemver: string | null | undefined,
  currentRelayVersion: string | null | undefined,
): boolean {
  const rawVer = typeof currentRelayVersion === "string" ? currentRelayVersion.trim() : "";
  if (!rawVer || !SEMVER_RE.test(rawVer)) return false;

  if (direction === "upgrade") {
    return compareSemver(semver, rawVer) <= 0;
  }
  if (direction === "downgrade") {
    return compareSemver(semver, rawVer) >= 0;
  }
  if (direction === "rollback") {
    const target = typeof targetSemver === "string" && SEMVER_RE.test(targetSemver.trim())
      ? targetSemver.trim()
      : semver;
    return compareSemver(target, rawVer) === 0;
  }
  return false;
}

export function validatePatchManifest(value: unknown): {
  manifest: PatchManifest;
  rawManifest: Record<string, unknown>;
} {
  if (!isRecord(value)) throw new Error("manifest must be an object");
  assertIntegersOnly(value);

  const manifestKeys = [
    "patch_id",
    "recipient_id",
    "version_seq",
    "semver",
    "direction",
    "target_patch_seq",
    "target_semver",
    "issued_at",
    "expires_at",
    "nonce",
    "operations",
    "artifact_sha256",
  ] as const;
  rejectUnknownKeys(value, manifestKeys);
  for (const requiredKey of manifestKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, requiredKey)) {
      throw new Error(`manifest is missing required field: ${requiredKey}`);
    }
  }

  const patchId = value["patch_id"];
  if (typeof patchId !== "string" || !UUID_RE.test(patchId)) {
    throw new Error("patch_id must be a UUID");
  }
  const recipient = value["recipient_id"];
  if (typeof recipient !== "string" || !UUID_RE.test(recipient)) {
    throw new Error("recipient_id must be a UUID");
  }
  const versionSeq = value["version_seq"];
  if (typeof versionSeq !== "number" || !Number.isInteger(versionSeq) || versionSeq < 1) {
    throw new Error("version_seq must be an integer >= 1");
  }
  const semver = value["semver"];
  if (typeof semver !== "string" || !SEMVER_RE.test(semver)) {
    throw new Error("semver must be a valid semantic version");
  }
  const direction = value["direction"];
  if (direction !== "upgrade" && direction !== "downgrade" && direction !== "rollback") {
    throw new Error("direction must be 'upgrade', 'downgrade' or 'rollback'");
  }

  let targetPatchSeq: number | null = null;
  if (value["target_patch_seq"] !== undefined && value["target_patch_seq"] !== null) {
    const rawTargetSeq = value["target_patch_seq"];
    if (typeof rawTargetSeq !== "number" || !Number.isInteger(rawTargetSeq) || rawTargetSeq < 0) {
      throw new Error("target_patch_seq must be an integer >= 0");
    }
    targetPatchSeq = rawTargetSeq;
  }

  let targetSemver: string | null = null;
  if (value["target_semver"] !== undefined && value["target_semver"] !== null) {
    const rawTargetSemver = value["target_semver"];
    if (typeof rawTargetSemver !== "string" || !SEMVER_RE.test(rawTargetSemver)) {
      throw new Error("target_semver must be a valid semantic version");
    }
    targetSemver = rawTargetSemver;
  }

  const issuedAt = value["issued_at"];
  const expiresAt = value["expires_at"];
  if (typeof issuedAt !== "string" || Number.isNaN(Date.parse(issuedAt))) {
    throw new Error("issued_at must be an ISO 8601 timestamp");
  }
  if (typeof expiresAt !== "string" || Number.isNaN(Date.parse(expiresAt))) {
    throw new Error("expires_at must be an ISO 8601 timestamp");
  }
  const now = Date.now();
  const expiresMs = Date.parse(expiresAt);
  if (expiresMs <= now) throw new Error("expires_at must be in the future");
  if (expiresMs - now > 7 * 24 * 60 * 60 * 1000) {
    throw new Error("expires_at must be within 7 days");
  }

  const nonce = value["nonce"];
  if (typeof nonce !== "string" || nonce.length < 8 || nonce.length > 128) {
    throw new Error("nonce must be 8-128 characters");
  }

  const operations = value["operations"];
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 20) {
    throw new Error("operations must be an array of 1-20 items");
  }
  for (let i = 0; i < operations.length; i++) {
    validateOperation(operations[i], i);
  }

  if (direction === "rollback") {
    const hasRollbackOp = operations.some(
      (op) => isRecord(op) && op["type"] === "rollback",
    );
    if (targetPatchSeq === null && targetSemver === null && !hasRollbackOp) {
      throw new Error(
        "rollback manifest must specify target_patch_seq, target_semver, or a rollback operation",
      );
    }
    if (targetSemver !== null && targetSemver !== semver) {
      throw new Error("semver must match target_semver when direction is 'rollback'");
    }
  }

  const artifactSha256 = value["artifact_sha256"] ?? null;
  if (
    artifactSha256 !== null &&
    (typeof artifactSha256 !== "string" || !SHA256_RE.test(artifactSha256))
  ) {
    throw new Error("artifact_sha256 must be null or a SHA-256 hex digest");
  }

  return {
    manifest: {
      patch_id: patchId.toLowerCase(),
      recipient_id: recipient.toLowerCase(),
      version_seq: versionSeq,
      semver,
      direction,
      target_patch_seq: targetPatchSeq,
      target_semver: targetSemver,
      issued_at: issuedAt,
      expires_at: expiresAt,
      nonce,
      operations: operations as Record<string, unknown>[],
      artifact_sha256: artifactSha256 === null ? null : artifactSha256.toLowerCase(),
    },
    rawManifest: value,
  };
}

export async function verifyPatchSignature(
  rawManifest: Record<string, unknown>,
  signatureBase64: string,
): Promise<boolean> {
  try {
    const publicKeyBytes = base64ToBytes(requiredEnv("PATCH_PUBLIC_KEY"));
    if (publicKeyBytes.length !== 32) {
      throw new Error("PATCH_PUBLIC_KEY must be a raw 32-byte Ed25519 public key in base64");
    }
    const sigBytes = base64ToBytes(signatureBase64);
    if (sigBytes.length !== 64) return false;
    const key = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      sigBytes,
      new TextEncoder().encode(canonicalManifest(rawManifest)),
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Missing environment variable:")) {
      throw err;
    }
    if (err instanceof Error && err.message.includes("PATCH_PUBLIC_KEY")) {
      throw err;
    }
    return false;
  }
}

export function validatePatchResultBody(body: unknown): {
  patch_id: string;
  claim_id: string;
  status: "applied" | "failed";
  result: Record<string, unknown>;
  error: string | null;
} {
  if (!isRecord(body)) throw new Error("body must be an object");
  const allowed = ["patch_id", "claim_id", "status", "result", "error"];
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new Error(`Unknown field: ${key}`);
  }
  const patchId = body["patch_id"];
  const claimId = body["claim_id"];
  const status = body["status"];
  if (typeof patchId !== "string" || !UUID_RE.test(patchId)) {
    throw new Error("patch_id must be a UUID");
  }
  if (typeof claimId !== "string" || !UUID_RE.test(claimId)) {
    throw new Error("claim_id must be a UUID");
  }
  if (status !== "applied" && status !== "failed") {
    throw new Error("status must be 'applied' or 'failed'");
  }
  const result = body["result"] ?? {};
  if (!isRecord(result)) throw new Error("result must be an object");
  const error = body["error"] ?? null;
  if (error !== null && (typeof error !== "string" || error.length > 2000)) {
    throw new Error("error must be a string of at most 2000 characters");
  }
  if (status === "failed" && !error) {
    throw new Error("error is required when status is 'failed'");
  }
  return {
    patch_id: patchId.toLowerCase(),
    claim_id: claimId.toLowerCase(),
    status,
    result,
    error,
  };
}
