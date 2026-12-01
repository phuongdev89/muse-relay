export interface RuntimeConfig {
  publicBaseUrl: string;
  ownerDisplayName: string;
  dropboxConfigured: boolean;
  patchPublicKey: string | null;
  authConfigured: boolean;
}

let runtimeConfig: RuntimeConfig | null = null;

/**
 * Fetches runtime configuration from `/api/config` (`no-store`) and validates
 * required gateway connection fields before booting the client.
 */
export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const res = await fetch("/api/config", {
    cache: "no-store",
    credentials: "same-origin",
    headers: { "X-Requested-With": "fetch" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    throw new Error("Invalid JSON from /api/config");
  }

  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid payload from /api/config");
  }

  const data = raw as Record<string, unknown>;
  const rawBaseUrl =
    typeof data.publicBaseUrl === "string" ? data.publicBaseUrl.trim() : "";
  const candidateBaseUrl = rawBaseUrl || window.location.origin;

  let publicBaseUrl = "";
  try {
    const parsed = new URL(candidateBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Invalid URL protocol");
    }
    publicBaseUrl = candidateBaseUrl.replace(/\/+$/, "");
  } catch {
    throw new Error("Invalid publicBaseUrl in /api/config");
  }

  const ownerDisplayName =
    typeof data.ownerDisplayName === "string" && data.ownerDisplayName.trim()
      ? data.ownerDisplayName.trim()
      : "Owner";

  const patchPublicKey =
    typeof data.patchPublicKey === "string" && data.patchPublicKey.trim()
      ? data.patchPublicKey.trim()
      : null;

  runtimeConfig = {
    publicBaseUrl,
    ownerDisplayName,
    dropboxConfigured: Boolean(data.dropboxConfigured),
    patchPublicKey,
    authConfigured: data.authConfigured === undefined ? true : Boolean(data.authConfigured),
  };

  return runtimeConfig;
}

/** Returns loaded runtime configuration; throws if called before `loadRuntimeConfig()`. */
export function getConfig(): RuntimeConfig {
  if (!runtimeConfig) {
    throw new Error("Runtime config has not been loaded. Call loadRuntimeConfig() first.");
  }
  return runtimeConfig;
}
