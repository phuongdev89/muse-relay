import { npcRestroomDelay } from "./officeLayout";
import type { GuestSocialKind } from "./officeLeisure";

export const MANAGER_BATCH_IDLE_SECONDS = 30;
export const STAFF_HANDOVER_DURATION_SECONDS = 1.6;

export interface ManagerPresenceSnapshot {
  atDesk: boolean;
  inRestroom: boolean;
  deliveringToBoss: boolean;
  handlingIncident: boolean;
  activeHandovers?: number;
}

export function isManagerReadyToReceive(presence: ManagerPresenceSnapshot): boolean {
  return (
    presence.atDesk &&
    !presence.inRestroom &&
    !presence.deliveringToBoss &&
    !presence.handlingIncident
  );
}

export function canManagerDepartForBoss(presence: ManagerPresenceSnapshot): boolean {
  return (
    !presence.inRestroom &&
    !presence.deliveringToBoss &&
    !presence.handlingIncident &&
    (presence.activeHandovers ?? 0) === 0
  );
}

export type StaffHandoverStepResult =
  | { phase: "waiting" }
  | { phase: "handover"; holdUntil: number }
  | { phase: "recorded" };

export function stepStaffHandover(
  currentPhase: "waiting" | "handover",
  holdUntil: number,
  nowSec: number,
  presence: ManagerPresenceSnapshot,
  batchState: ManagerBatchState,
  item: ManagerResourceItem,
  handoverDuration = STAFF_HANDOVER_DURATION_SECONDS,
): StaffHandoverStepResult {
  if (!isManagerReadyToReceive(presence)) {
    return { phase: "waiting" };
  }
  if (currentPhase === "waiting") {
    return { phase: "handover", holdUntil: nowSec + handoverDuration };
  }
  if (nowSec < holdUntil) {
    return { phase: "handover", holdUntil };
  }
  recordManagerHandover(batchState, item, nowSec);
  return { phase: "recorded" };
}

export interface ManagerResourceItem {
  /** Unique handover key (`memberId::eventId::seq`) to prevent duplicate acceptance. */
  key: string;
  memberId: string;
  label: string;
}

export interface ManagerBatchState {
  holding: ManagerResourceItem[];
  inTransit: ManagerResourceItem[];
  deliverAt: number | null;
  acceptedKeys: Set<string>;
}

export function createManagerBatchState(): ManagerBatchState {
  return {
    holding: [],
    inTransit: [],
    deliverAt: null,
    acceptedKeys: new Set(),
  };
}

/**
 * Records a staff handover to the Manager and resets the 30s quiet timer.
 * Duplicate keys are ignored so a resource is never held or delivered twice.
 */
export function recordManagerHandover(
  state: ManagerBatchState,
  item: ManagerResourceItem,
  nowSec: number,
): boolean {
  if (state.acceptedKeys.has(item.key)) return false;
  state.acceptedKeys.add(item.key);
  state.holding.push(item);
  state.deliverAt = nowSec + MANAGER_BATCH_IDLE_SECONDS;
  return true;
}

/**
 * Locks held resources into an active Boss delivery once 30s pass with no new handovers
 * and the Manager is free to leave. New handovers arriving during transit accumulate
 * separately in `holding` without altering `inTransit`.
 */
export function tryStartManagerBossDelivery(
  state: ManagerBatchState,
  nowSec: number,
  managerCanLeave: boolean,
): ManagerResourceItem[] | null {
  if (state.inTransit.length > 0) return null;
  if (state.holding.length === 0 || state.deliverAt === null) return null;
  if (nowSec < state.deliverAt || !managerCanLeave) return null;
  state.inTransit = state.holding;
  state.holding = [];
  state.deliverAt = null;
  return state.inTransit;
}

export function completeManagerBossDelivery(state: ManagerBatchState): ManagerResourceItem[] {
  const delivered = state.inTransit;
  state.inTransit = [];
  return delivered;
}

/** Restores an interrupted transit batch without losing or duplicating items. */
export function requeueManagerInTransit(state: ManagerBatchState, nowSec: number): void {
  if (state.inTransit.length === 0) return;
  state.holding = [...state.inTransit, ...state.holding];
  state.inTransit = [];
  if (state.deliverAt === null || state.deliverAt > nowSec) {
    state.deliverAt = nowSec;
  }
}

export const GUEST_SOCIAL_KINDS: readonly GuestSocialKind[] = [
  "askSecretary",
  "greetGuard",
  "askBarista",
];

export const GUEST_SOCIAL_STAGGER: Record<GuestSocialKind, number> = {
  askSecretary: 26,
  greetGuard: 42,
  askBarista: 58,
};

/** Same cadence as `advanceNpcRestroomVisits` (`npcRestroomDelay`) for each guest action. */
export function nextGuestSocialDelay(
  kind: GuestSocialKind,
  initial: boolean,
  elapsedTrip = 0,
  random = Math.random(),
): number {
  return initial
    ? npcRestroomDelay(GUEST_SOCIAL_STAGGER[kind] + 65, 40, 0, random)
    : npcRestroomDelay(95, 60, elapsedTrip, random);
}

/** Picks the first due guest social action whose host spot is not already claimed by another guest. */
export function pickDueGuestSocialAction(
  guestId: string,
  nowSec: number,
  timers: Map<string, number>,
  activeKindsByOthers: Set<GuestSocialKind>,
  random = Math.random,
): GuestSocialKind | null {
  for (const kind of GUEST_SOCIAL_KINDS) {
    const timerKey = `${guestId}::${kind}`;
    if (!timers.has(timerKey)) {
      timers.set(timerKey, nowSec + nextGuestSocialDelay(kind, true, 0, random()));
    }
    if (nowSec >= timers.get(timerKey)! && !activeKindsByOthers.has(kind)) {
      return kind;
    }
  }
  return null;
}
