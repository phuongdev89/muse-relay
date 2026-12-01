import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

function resolveEnvFilePath(): string | undefined {
  const candidates = [
    path.resolve(import.meta.dirname, "../../.env"),
    path.resolve(process.cwd(), ".env"),
    path.resolve(process.cwd(), "../.env"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

const envFilePath = resolveEnvFilePath();
if (envFilePath) {
  dotenv.config({ path: envFilePath });
}

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function parsePort(raw: string | undefined): number {
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
    return parsed;
  }
  return 3000;
}

function normalizeHttpUrl(raw: string, varName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid URL in environment variable: ${varName}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol in environment variable: ${varName}`);
  }
  return raw.replace(/\/+$/, "");
}

function normalizeDropboxRoot(
  raw: string | undefined,
  fallback: string,
  varName: string,
): string {
  const value = (raw ?? fallback).trim();
  if (
    !value ||
    value.includes("..") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.includes("\r") ||
    value.includes("\n")
  ) {
    throw new Error(`Invalid Dropbox root in environment variable: ${varName}`);
  }
  const withLeading = value.startsWith("/") ? value : `/${value}`;
  const normalized = withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
  if (normalized.length > 256) {
    throw new Error(`Dropbox root too long in environment variable: ${varName}`);
  }
  return normalized;
}

export interface EnvConfig {
  readonly port: number;
  readonly publicBaseUrl: string | undefined;
  readonly ownerEmail: string | undefined;
  readonly ownerPassword: string | undefined;
  readonly ownerPasswordHash: string | undefined;
  readonly freezeSubmit: boolean;
  readonly supabaseUrl: string | undefined;
  readonly supabasePublishableKey: string | undefined;
  readonly supabaseSecretKey: string | undefined;
  /** Legacy HS256 JWT secret — optional fallback for CLI/migration tools. */
  readonly supabaseJwtSecret: string | undefined;
  readonly relayOwnerId: string | undefined;
  readonly relaySigningSecret: string | undefined;
  readonly ownerDisplayName: string;
  readonly ownerDropboxRoot: string;
  readonly dropboxAppKey: string | undefined;
  readonly dropboxAppSecret: string | undefined;
  readonly dropboxRefreshToken: string | undefined;
  readonly dropboxAccessToken: string | undefined;
  readonly patchPublicKey: string | undefined;
  readonly patchPrivateKey: string | undefined;
  readonly patchPrivateKeyPath: string;
}

const rawPublicBaseUrl = optionalEnv("PUBLIC_BASE_URL");
const rawSupabaseUrl = optionalEnv("SUPABASE_URL");

export const env: EnvConfig = {
  port: parsePort(optionalEnv("PORT")),
  publicBaseUrl: rawPublicBaseUrl
    ? normalizeHttpUrl(rawPublicBaseUrl, "PUBLIC_BASE_URL")
    : undefined,
  ownerEmail: optionalEnv("OWNER_EMAIL"),
  ownerPassword: optionalEnv("OWNER_PASSWORD"),
  ownerPasswordHash: optionalEnv("OWNER_PASSWORD_HASH"),
  freezeSubmit: optionalEnv("FREEZE_SUBMIT") === "true",
  supabaseUrl: rawSupabaseUrl
    ? normalizeHttpUrl(rawSupabaseUrl, "SUPABASE_URL")
    : undefined,
  supabasePublishableKey: optionalEnv("SUPABASE_PUBLISHABLE_KEY"),
  supabaseSecretKey: optionalEnv("SUPABASE_SECRET_KEY"),
  supabaseJwtSecret: optionalEnv("SUPABASE_JWT_SECRET"),
  relayOwnerId: optionalEnv("RELAY_OWNER_ID"),
  relaySigningSecret: optionalEnv("RELAY_SIGNING_SECRET"),
  ownerDisplayName: optionalEnv("OWNER_DISPLAY_NAME") ?? "Owner",
  ownerDropboxRoot: normalizeDropboxRoot(
    optionalEnv("OWNER_DROPBOX_ROOT"),
    "/owner/",
    "OWNER_DROPBOX_ROOT",
  ),
  dropboxAppKey: optionalEnv("DROPBOX_APP_KEY"),
  dropboxAppSecret: optionalEnv("DROPBOX_APP_SECRET"),
  dropboxRefreshToken: optionalEnv("DROPBOX_REFRESH_TOKEN"),
  dropboxAccessToken: optionalEnv("DROPBOX_ACCESS_TOKEN"),
  patchPublicKey: optionalEnv("PATCH_PUBLIC_KEY"),
  patchPrivateKey: optionalEnv("PATCH_PRIVATE_KEY"),
  patchPrivateKeyPath: path.resolve(
    optionalEnv("PATCH_PRIVATE_KEY_PATH") ??
      path.resolve(import.meta.dirname, "../../data/owner_patch_private.pem"),
  ),
};

/**
 * Returns true when message submission is frozen via `FREEZE_SUBMIT=true`
 * (honoring both startup config and runtime env overrides).
 */
export function isSubmitFrozen(): boolean {
  if (process.env.FREEZE_SUBMIT !== undefined) {
    return process.env.FREEZE_SUBMIT.trim() === "true";
  }
  return env.freezeSubmit;
}
