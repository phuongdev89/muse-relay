import type { DeskProduction, DeskProductionStatus } from "../types";

export const deskProductionStatusLabels = {
  idle: "cf.deskProductionIdle",
  active: "cf.deskProductionActive",
  paused: "cf.deskProductionPaused",
  disconnected: "cf.deskProductionDisconnected",
  resume_pending: "cf.deskProductionResumePending",
  stop_pending: "cf.deskProductionStopPending",
  stopped: "cf.deskProductionStopped",
} as const satisfies Record<DeskProductionStatus, string>;

export function parseDeskProduction(raw: unknown): DeskProduction | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const production = raw as Record<string, unknown>;
  const { status, connected, expires_at, command_sequence, group_id, session_id } = production;
  if (
    typeof status !== "string" ||
    !Object.hasOwn(deskProductionStatusLabels, status) ||
    typeof connected !== "boolean" ||
    typeof command_sequence !== "number" ||
    !Number.isSafeInteger(command_sequence) ||
    command_sequence < 0
  ) return undefined;

  return {
    status: status as DeskProductionStatus,
    connected,
    expires_at: typeof expires_at === "string" ? expires_at : null,
    command_sequence,
    group_id: typeof group_id === "string" ? group_id : null,
    session_id: typeof session_id === "string" ? session_id : null,
    conversation_id: typeof production.conversation_id === "string" ? production.conversation_id : null,
    chat_project_id: typeof production.chat_project_id === "string" ? production.chat_project_id : null,
  };
}

export function getDeskProductionStatus(
  production: DeskProduction | undefined,
  now: number,
): DeskProductionStatus {
  if (!production) return "idle";
  if (production.status !== "active") return production.status;
  const expiresAt = Date.parse(production.expires_at ?? "");
  return production.connected && now < expiresAt ? "active" : "disconnected";
}
