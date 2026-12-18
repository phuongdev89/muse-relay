import type { FleetActivityItem, Muse } from "../types";
import { getStoredLang, translate, type Lang } from "./i18n";

const TIME_OPTS: Intl.DateTimeFormatOptions = {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
};

const FULL_TIME_OPTS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZoneName: "short",
};

function intlLocale(lang: Lang): string {
  return lang === "en" ? "en-US" : "vi-VN";
}

const RTF_CACHE: Record<Lang, Intl.RelativeTimeFormat> = {
  vi: new Intl.RelativeTimeFormat("vi-VN", { numeric: "always" }),
  en: new Intl.RelativeTimeFormat("en-US", { numeric: "always" }),
};

/** Today → `14:05`; older → `27/11 14:05` (vi) or `11/27 14:05` (en). */
export function fmtTime(iso: string, lang: Lang = getStoredLang()): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return translate(lang, "common.unknown");
  const locale = intlLocale(lang);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(locale, TIME_OPTS);
  return sameDay
    ? time
    : `${d.toLocaleDateString(locale, { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** Full date, time with seconds, and short timezone — used in `.when` hover tooltips. */
export function fmtFullTime(iso: string, lang: Lang = getStoredLang()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleString(intlLocale(lang), FULL_TIME_OPTS);
}

/** Formats Muse verbose block with optional X-Muse-Id / X-Worker-Chat-Id / X-Runner-Id headers and notes. */
export function formatMuseVerboseNotes(
  notes?: string | null,
  workerChatId?: string | null,
  runnerId?: string | null,
  museId?: string | null,
): string | null {
  const metaLines: string[] = [];
  const trimmedMuseId = typeof museId === "string" ? museId.trim() : "";
  const trimmedChatId = typeof workerChatId === "string" ? workerChatId.trim() : "";
  const trimmedRunnerId = typeof runnerId === "string" ? runnerId.trim() : "";
  const trimmedNotes = typeof notes === "string" ? notes.trim() : "";

  if (trimmedMuseId) metaLines.push(`X-Muse-Id: ${trimmedMuseId}`);
  if (trimmedChatId) metaLines.push(`X-Worker-Chat-Id: ${trimmedChatId}`);
  if (trimmedRunnerId) metaLines.push(`X-Runner-Id: ${trimmedRunnerId}`);

  const metaBlock = metaLines.join("\n");
  if (metaBlock && trimmedNotes) return `${metaBlock}\n\n${trimmedNotes}`;
  if (metaBlock) return metaBlock;
  if (trimmedNotes) return trimmedNotes;
  return null;
}

/** Wall-clock with seconds, for "last refreshed" indicators. */
export function fmtClock(d: Date, lang: Lang = getStoredLang()): string {
  return d.toLocaleTimeString(intlLocale(lang), { ...TIME_OPTS, second: "2-digit" });
}

/** "2026-11-29" → "29/11" (vi) or "11/29" (en) — compact chart axis labels. */
export function fmtDayLabel(iso: string, lang: Lang = getStoredLang()): string {
  const parts = iso.split("-");
  if (parts.length < 3) return iso;
  const [, m, d] = parts;
  return lang === "en" ? `${m}/${d}` : `${d}/${m}`;
}

// Derived message states beyond the DB's four: a pending row whose claim
// window already passed will never be claimed, and a processing row whose
// claim lease expired means the muse went silent — surface both honestly.
export type OwnerState =
  | "pending"
  | "processing"
  | "done"
  | "failed"
  | "expired";

export function ownerState(
  status: string,
  expiresAt: string | null,
  claimExpiresAt: string | null,
): OwnerState {
  if (status === "done") return "done";
  if (status === "failed") return "failed";
  if (status === "processing") {
    return claimExpiresAt && new Date(claimExpiresAt).getTime() < Date.now()
      ? "expired"
      : "processing";
  }
  return expiresAt && new Date(expiresAt).getTime() < Date.now()
    ? "expired"
    : "pending";
}

/** Short params summary shown under the owner bubble. */
export function paramsSummary(
  action: string,
  p: {
    thread_id?: string | null;
    aspect_ratio?: string;
    count?: number;
    duration_seconds?: number;
    resource_type?: string;
    output_format?: string;
  },
  lang: Lang = getStoredLang(),
): string {
  const parts: string[] = [];
  if (action === "image") {
    parts.push(
      translate(lang, "fmt.imageCount", { count: p.count ?? 1 }),
      p.aspect_ratio ?? "",
    );
  }
  if (action === "video") {
    parts.push(`${p.duration_seconds ?? 8}s`, p.aspect_ratio ?? "");
  }
  if (action === "chat") {
    if (p.resource_type && p.resource_type !== "auto") parts.push(p.resource_type);
    if (p.output_format && p.output_format !== "auto") parts.push(p.output_format);
  }
  if (p.thread_id) parts.push(`#${p.thread_id}`);
  return parts.filter(Boolean).join(" · ");
}

export type MuseFleetStatus = "processing" | "pending" | "error" | "idle";

export interface MuseFleetSummary {
  recipient: string;
  status: MuseFleetStatus;
  activeCount: number;
  processingCount: number;
  pendingCount: number;
  errorCount: number;
  latest: FleetActivityItem | null;
}

export function summarizeMuseFleet(
  muses: Muse[],
  fleetItems: FleetActivityItem[],
): Map<string, MuseFleetSummary> {
  const map = new Map<string, MuseFleetSummary>();
  for (const m of muses) {
    map.set(m.recipient, {
      recipient: m.recipient,
      status: "idle",
      activeCount: 0,
      processingCount: 0,
      pendingCount: 0,
      errorCount: 0,
      latest: null,
    });
  }

  for (const item of fleetItems) {
    const entry = map.get(item.recipient);
    if (!entry) continue;
    if (!entry.latest && item.message.action !== "command") entry.latest = item;

    const st = ownerState(
      item.message.status,
      item.message.expires_at,
      item.message.claim_expires_at,
    );
    if (st === "processing") {
      entry.processingCount++;
      entry.activeCount++;
    } else if (st === "pending") {
      entry.pendingCount++;
      entry.activeCount++;
    } else if (st === "failed" || st === "expired") {
      entry.errorCount++;
    }
  }

  for (const entry of map.values()) {
    if (entry.processingCount > 0) {
      entry.status = "processing";
    } else if (entry.pendingCount > 0) {
      entry.status = "pending";
    } else if (entry.latest) {
      const latestSt = ownerState(
        entry.latest.message.status,
        entry.latest.message.expires_at,
        entry.latest.message.claim_expires_at,
      );
      entry.status = latestSt === "failed" || latestSt === "expired" ? "error" : "idle";
    }
  }

  return map;
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "M";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/** Extracts Muse owner email from `email_owner`. */
export function museEmailOf(
  muse: Pick<Muse, "email_owner"> | undefined | null,
  hidden: boolean,
): string | null {
  if (!muse) return null;
  const direct = muse.email_owner?.trim();
  if (!direct) return null;
  if (!hidden) return direct;
  const at = direct.lastIndexOf("@");
  return at >= 0 ? `****${direct.slice(at)}` : "****";
}

/** Locale-aware file size formatter (B / KB / MB). */
export function fmtFileSize(bytes: number, lang: Lang = getStoredLang()): string {
  const locale = intlLocale(lang);
  if (bytes < 1024) return `${new Intl.NumberFormat(locale).format(bytes)} B`;
  if (bytes < 1024 * 1024) {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / 1024)} KB`;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(bytes / (1024 * 1024))} MB`;
}

const MEMBER_HUES = [75, 155, 240, 25, 320, 190, 280];

export function memberDotColor(index: number): string {
  const hue = index >= 0 ? MEMBER_HUES[index % MEMBER_HUES.length] : 200;
  return `oklch(70% 0.12 ${hue})`;
}

/** Locale-aware relative age using Intl.RelativeTimeFormat. */
export function fmtRelativeAge(
  iso: string | null,
  lang: Lang = getStoredLang(),
  nowMs = Date.now(),
): string {
  if (!iso) return translate(lang, "common.none");
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return translate(lang, "common.unknown");
  const seconds = Math.floor(Math.abs(nowMs - ts) / 1000);
  if (seconds === 0) return translate(lang, "fmt.justNow");
  const sign = ts > nowMs ? 1 : -1;
  const rtf = RTF_CACHE[lang];
  if (seconds < 60) return rtf.format(sign * seconds, "second");
  if (seconds < 3600) return rtf.format(sign * Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return rtf.format(sign * Math.floor(seconds / 3600), "hour");
  return rtf.format(sign * Math.floor(seconds / 86400), "day");
}

export function fmtChatTime(iso: string, lang: Lang, nowMs: number): string {
  const sentAt = new Date(iso);
  const timestamp = sentAt.getTime();
  if (!Number.isFinite(timestamp)) return translate(lang, "common.unknown");
  const seconds = Math.max(0, Math.floor((nowMs - timestamp) / 1000));
  if (seconds < 5) return translate(lang, "fmt.justNow");
  if (seconds < 60) return RTF_CACHE[lang].format(-seconds, "second");
  if (seconds < 3600) return RTF_CACHE[lang].format(-Math.floor(seconds / 60), "minute");
  return sentAt.toLocaleTimeString(intlLocale(lang), TIME_OPTS);
}

export function fmtTimeWithAge(iso: string, lang: Lang, nowMs: number): string {
  const time = fmtTime(iso, lang);
  return Number.isFinite(Date.parse(iso)) ? `${time} · ${fmtRelativeAge(iso, lang, nowMs)}` : time;
}

export type MuseConnectionState =
  | "not_setup"
  | "reconnecting"
  | "live"
  | "sleeping"
  | "offline";

export function isSleepReportedStatus(status?: string | null): boolean {
  const normalized = status?.trim().toLowerCase() ?? "";
  return normalized === "sleep" || normalized === "sleeping";
}

export interface MuseConnectionInfo {
  setupDone: boolean;
  connected: boolean;
  state: MuseConnectionState;
  shortLabel: string;
  label: string;
  detail: string;
  chipClass: "pending" | "idle" | "processing" | "failed";
  dotClass: "dot-pending" | "dot-live" | "dot-error";
}

/** Derives setup, connection, and live heartbeat telemetry for a Muse. */
export function isAwaitingTokenClaim(muse: Muse): boolean {
  const rotatedMs = muse.token_rotated_at ? new Date(muse.token_rotated_at).getTime() : NaN;
  const claimMs = muse.last_claim_at ? new Date(muse.last_claim_at).getTime() : NaN;
  return Boolean(
    muse.token_rotated_at &&
      Number.isFinite(rotatedMs) &&
      (!muse.last_claim_at || !Number.isFinite(claimMs) || rotatedMs > claimMs),
  );
}

export function museConnectionInfo(
  muse: Muse,
  lang: Lang = getStoredLang(),
  nowMs = Date.now(),
): MuseConnectionInfo {
  if (muse.reported_status) {
    const report = muse.reported_status;
    const rawStatus = report.status.trim();
    const sleeping = isSleepReportedStatus(rawStatus);
    const fresh = nowMs - Date.parse(report.at) <= 5 * 60_000;
    const label = sleeping ? rawStatus : fresh ? rawStatus : "Error";
    const normalized = label.toLowerCase();
    const live = normalized === "live" || normalized === "waiting";
    const error = !sleeping && (normalized === "error" || normalized === "offline");
    return {
      setupDone: true,
      connected: live,
      state: live ? "live" : sleeping ? "sleeping" : error ? "offline" : "reconnecting",
      shortLabel: label,
      label,
      detail: fmtRelativeAge(report.at, lang, nowMs),
      chipClass: live ? "idle" : error ? "failed" : "pending",
      dotClass: live ? "dot-live" : error ? "dot-error" : "dot-pending",
    };
  }

  if (!muse.setup_done && !muse.last_claim_at) {
    return {
      setupDone: false,
      connected: false,
      state: "not_setup",
      shortLabel: translate(lang, "conn.notSetupShort"),
      label: translate(lang, "conn.notSetupLabel"),
      detail: translate(lang, "conn.notSetupDetail"),
      chipClass: "pending",
      dotClass: "dot-pending",
    };
  }

  const claimMs = muse.last_claim_at ? new Date(muse.last_claim_at).getTime() : NaN;

  if (isAwaitingTokenClaim(muse)) {
    return {
      setupDone: true,
      connected: false,
      state: "reconnecting",
      shortLabel: translate(lang, "conn.reconnectingShort"),
      label: translate(lang, "conn.reconnectingLabel"),
      detail: translate(lang, "conn.reconnectingDetail", {
        age: fmtRelativeAge(muse.token_rotated_at, lang, nowMs),
      }),
      chipClass: "pending",
      dotClass: "dot-pending",
    };
  }

  const age = Number.isFinite(claimMs) ? Math.max(0, nowMs - claimMs) : Infinity;

  if (age <= 5 * 60_000) {
    return {
      setupDone: true,
      connected: true,
      state: "live",
      shortLabel: translate(lang, "conn.liveShort"),
      label: translate(lang, "conn.liveLabel"),
      detail: translate(lang, "conn.pollDetail", {
        age: fmtRelativeAge(muse.last_claim_at, lang, nowMs),
      }),
      chipClass: "idle",
      dotClass: "dot-live",
    };
  }

  return {
    setupDone: true,
    connected: false,
    state: "offline",
    shortLabel: translate(lang, "conn.offlineShort"),
    label: translate(lang, "conn.offlineLabel"),
    detail: muse.last_claim_at
      ? translate(lang, "conn.offlineDetailLast", {
          age: fmtRelativeAge(muse.last_claim_at, lang, nowMs),
        })
      : translate(lang, "conn.offlineDetailNone"),
    chipClass: "failed",
    dotClass: "dot-error",
  };
}
