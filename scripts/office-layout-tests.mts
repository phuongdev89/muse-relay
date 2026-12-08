import assert from "node:assert/strict";
import {
  npcRestroomDelay,
  OFFICE_DESK_START_Z,
  OFFICE_DESK_STEP_Z,
  officeDeskGrid,
  officeDoor,
  officeFloorPlan,
  officeRoomRoute,
  officeRoute,
  officeZone,
} from "../dashboard/src/components/office/officeLayout.js";
import type { OfficeWaypoint, OfficeZone } from "../dashboard/src/components/office/officeLayout.js";
import {
  canManagerDepartForBoss,
  completeManagerBossDelivery,
  createManagerBatchState,
  GUEST_SOCIAL_KINDS,
  isManagerReadyToReceive,
  MANAGER_BATCH_IDLE_SECONDS,
  nextGuestSocialDelay,
  pickDueGuestSocialAction,
  recordManagerHandover,
  requeueManagerInTransit,
  STAFF_HANDOVER_DURATION_SECONDS,
  stepStaffHandover,
  tryStartManagerBossDelivery,
} from "../dashboard/src/components/office/officeHandover.js";
import { GUEST_SOCIAL_COPY } from "../dashboard/src/components/office/officeLeisure.js";

for (let count = 0; count <= 100; count++) {
  const grid = officeDeskGrid(count);
  const seen = new Set<string>();
  for (let index = 0; index < count; index++) {
    const { row, column } = grid.slot(index);
    assert.ok(!(row === 0 && column === 0), "row 1 desk #1 stays open for manager");
    const key = `${row}:${column}`;
    assert.ok(!seen.has(key));
    seen.add(key);
    assert.ok(row < grid.rows);
    assert.ok(column < grid.columns);
    const rightEdge = 2.8 + column * grid.stepX + 1.25;
    assert.ok(grid.width - rightEdge >= 1 - 1e-9, "every desk keeps a side walking aisle");
  }
}

const grid = officeDeskGrid(15);
assert.equal(grid.columns, 5);
assert.equal(grid.rows, 4);
assert.deepEqual(grid.slot(0), { column: 1, row: 0 });
assert.deepEqual(grid.slot(14), { column: 0, row: 3 });
const dorm = officeFloorPlan(15, 2);
assert.equal(dorm.bedCols, 4);
assert.equal(dorm.bedRows, 2);
assert.ok(dorm.maxZ - dorm.workEndZ < 7.0, "dorm vertical depth is reduced");
assert.ok(dorm.maxZ - dorm.restroom.minZ <= 3.31, "restroom vertical depth is reduced");

assert.deepEqual(officeRoomRoute("work", "lounge"), ["work", "lounge"]);
assert.deepEqual(officeRoomRoute("lounge", "work"), ["lounge", "work"]);
assert.deepEqual(officeRoomRoute("dorm", "lounge"), ["dorm", "work", "lounge"]);
assert.deepEqual(officeRoomRoute("work", "restroom"), ["work", "restroom"]);
assert.deepEqual(officeRoomRoute("lounge", "restroom"), ["lounge", "work", "restroom"]);
assert.deepEqual(officeRoomRoute("restroom", "lounge"), ["restroom", "work", "lounge"]);

function segmentHitsBox(
  from: OfficeWaypoint,
  to: OfficeWaypoint,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
): boolean {
  const minSegX = Math.min(from.x, to.x);
  const maxSegX = Math.max(from.x, to.x);
  const minSegZ = Math.min(from.z, to.z);
  const maxSegZ = Math.max(from.z, to.z);
  return maxSegX > minX && minSegX < maxX && maxSegZ > minZ && minSegZ < maxZ;
}

for (const [count, projectCount] of [[0, 0], [1, 1], [15, 2], [15, 12], [100, 20]]) {
  const plan = officeFloorPlan(count!, projectCount!);
  const secSeat: OfficeWaypoint = { x: plan.splitX + 4.73, z: plan.minZ + 6.6 };
  const secDeskFront: OfficeWaypoint = { x: plan.splitX + 2.55, z: plan.minZ + 6.6 };
  const bossFront: OfficeWaypoint = { x: plan.maxX - 5.2, z: plan.minZ + 3.7 };
  const bossPickup: OfficeWaypoint = { x: plan.maxX - 5.2, z: plan.minZ + 4.6 };
  const baristaPickup: OfficeWaypoint = { x: plan.maxX - 6.15, z: plan.bossEndZ + 1.5 };
  const cafeOrder: OfficeWaypoint = { x: plan.maxX - 4.8, z: plan.bossEndZ + 4.1 };
  const guardHome: OfficeWaypoint = { x: plan.entranceX - 2.85, z: plan.maxZ - 1.65 };
  const lastRow = Math.max(0, plan.loungeRows - 1);
  const rightGuestExit: OfficeWaypoint = {
    x: plan.maxX - 1.15 - 0.12 - 1.75,
    z: plan.loungeSofaStartZ + lastRow * 3.5 + 1.7,
  };
  const stops: Record<OfficeZone, OfficeWaypoint> = {
    work: { x: plan.minX + 2.8, z: plan.minZ + OFFICE_DESK_START_Z },
    boss: { x: plan.maxX - 2.1, z: plan.minZ + 3.7 },
    lounge: { x: plan.entranceX, z: plan.maxZ - 1.2 },
    dorm: { x: plan.minX + 1.65, z: plan.workEndZ + plan.bedStartZOffset + 0.52 },
    restroom: plan.restroom.toilet,
  };
  assert.equal(plan.managerHome.rot, Math.PI / 2, "manager faces right");
  assert.ok(plan.managerHome.x < plan.managerDesk.x, "manager sits left of desk facing right");
  assert.ok(plan.managerDesk.z > plan.minZ + 3.0, "manager desk shifted down toward empty row 1 desk #1");
  assert.ok(OFFICE_DESK_START_Z >= 5, "staff desks shifted back for manager clearance");
  const wcDoors = plan.walls.filter(({ zones }) => zones.includes("restroom"));
  assert.equal(wcDoors.length, 1);
  assert.ok(wcDoors[0]!.zones.includes("work"));
  const sealedLoungeWcWall = plan.walls.find(
    (w) => w.axis === "z" && w.fixed === plan.splitX && w.start === plan.restroom.minZ && w.end === plan.maxZ,
  );
  assert.ok(sealedLoungeWcWall && sealedLoungeWcWall.half === 0, "restroom door on lounge side is sealed");
  const bossLoungeWall = plan.walls.find(({ zones }) => zones.includes("boss") && zones.includes("lounge"));
  assert.ok(bossLoungeWall && bossLoungeWall.door < (plan.splitX + plan.maxX) / 2, "boss-lounge door is on the left");
  assert.equal(plan.entranceX, (plan.splitX + plan.maxX) / 2, "main entrance is centered on lounge");
  assert.ok(guardHome.x < plan.entranceX - 1.5, "guard sits left of main entrance");
  assert.ok(rightGuestExit.z + 1.5 < plan.maxZ, "right-side guest rows leave clearance before front entrance");
  assert.ok(plan.restroom.minZ - plan.workEndZ >= 2.3);
  assert.ok(plan.maxZ - plan.restroom.minZ >= 2.9 && plan.maxZ - plan.restroom.minZ <= 3.31);
  const [workDoor, loungeDoor] = officeDoor(plan, "work", "lounge");
  assert.ok(workDoor.z > plan.workEndZ && workDoor.z < plan.restroom.minZ);
  for (const [from, to, exit, entry] of [
    [stops.work, stops.lounge, workDoor, loungeDoor],
    [stops.lounge, stops.work, loungeDoor, workDoor],
  ] as const) {
    const route = [from, ...officeRoute(plan, from, to)];
    const doorwayIndex = route.findIndex(({ x, z }) => x === exit.x && z === exit.z);
    assert.ok(doorwayIndex >= 0);
    assert.deepEqual(route[doorwayIndex + 1], entry);
    assert.ok(route.every((point) => ["work", "lounge"].includes(officeZone(point, plan))));
  }

  const patrol = [plan.managerHome, ...plan.managerPatrol, plan.managerHome];
  const deskBoxes = [
    { x: plan.managerDesk.x, z: plan.managerDesk.z, hx: 0.53, hz: 1.1 },
    ...Array.from({ length: count! }, (_, index) => {
      const { row, column } = plan.grid.slot(index);
      return {
        x: plan.minX + 2.8 + column * plan.grid.stepX,
        z: plan.minZ + OFFICE_DESK_START_Z + row * OFFICE_DESK_STEP_Z,
        hx: 1.25,
        hz: 0.62,
      };
    }),
  ];
  for (let i = 1; i < patrol.length; i++) {
    const from = patrol[i - 1]!;
    const to = patrol[i]!;
    assert.equal(officeZone(to, plan), "work");
    assert.ok(from.x === to.x || from.z === to.z);
    for (const desk of deskBoxes) {
      const overlapsDesk = Math.min(from.x, to.x) < desk.x + desk.hx
        && Math.max(from.x, to.x) > desk.x - desk.hx
        && Math.min(from.z, to.z) < desk.z + desk.hz
        && Math.max(from.z, to.z) > desk.z - desk.hz;
      assert.ok(!overlapsDesk, "manager patrol clears every desktop");
    }
  }
  // Checkerboard patrol visits every inter-column and inter-row aisle.
  const patrolXs = new Set(plan.managerPatrol.map((p) => p.x.toFixed(2)));
  for (let c = 0; c < plan.grid.columns - 1; c++) {
    const colAisle = (plan.minX + 2.8 + (c + 0.5) * plan.grid.stepX).toFixed(2);
    assert.ok(patrolXs.has(colAisle), `checkerboard patrol visits vertical aisle ${colAisle}`);
  }
  const patrolZs = new Set(plan.managerPatrol.map((p) => p.z.toFixed(2)));
  for (let r = 0; r < plan.grid.rows; r++) {
    const rowAisle = Math.min(
      plan.workAisleZ,
      plan.minZ + OFFICE_DESK_START_Z + r * OFFICE_DESK_STEP_Z + 1.75,
    ).toFixed(2);
    assert.ok(patrolZs.has(rowAisle), `checkerboard patrol visits horizontal aisle ${rowAisle}`);
  }

  for (const wall of plan.walls) {
    if (!wall.half) continue;
    assert.ok(wall.start < wall.door - wall.half && wall.door + wall.half < wall.end);
    const [from, to] = wall.zones as [OfficeZone, OfficeZone];
    const [entry, exit] = officeDoor(plan, from, to);
    assert.equal(officeZone(entry, plan), from);
    assert.equal(officeZone(exit, plan), to);
    assert.deepEqual(officeDoor(plan, to, from), [exit, entry]);
  }

  function assertWalkable(start: OfficeWaypoint, destination: OfficeWaypoint) {
    const route = [start, ...officeRoute(plan, start, destination)];
    assert.deepEqual(route.at(-1), destination);
    for (let i = 1; i < route.length; i++) {
      const from = route[i - 1]!;
      const to = route[i]!;
      assert.ok(to.x >= plan.minX && to.x <= plan.maxX && to.z >= plan.minZ && to.z <= plan.maxZ);
      for (const wall of plan.walls) {
        const perpendicular = wall.axis === "x" ? "z" : "x";
        const startSide = from[perpendicular] - wall.fixed;
        const endSide = to[perpendicular] - wall.fixed;
        if (startSide * endSide >= 0) continue;
        const fraction = startSide / (startSide - endSide);
        const crossing = from[wall.axis] + fraction * (to[wall.axis] - from[wall.axis]);
        if (crossing < wall.start || crossing > wall.end) continue;
        assert.ok(wall.half > 0 && Math.abs(crossing - wall.door) < wall.half,
          `route crosses a wall away from its door: ${JSON.stringify({ from, to, wall })}`);
      }
      if (officeZone(from, plan) === "restroom" && officeZone(to, plan) === "restroom") {
        // Inside the WC, the aisle stays north of both fixtures until final hookup.
        if (Math.abs(to.x - from.x) > 0.01) {
          assert.ok(from.z <= plan.restroom.clearZ && to.z <= plan.restroom.clearZ);
        }
      }
      if (officeZone(from, plan) === "work" && officeZone(to, plan) === "work") {
        for (const desk of deskBoxes) {
          assert.ok(
            !segmentHitsBox(from, to, desk.x - desk.hx, desk.x + desk.hx, desk.z - desk.hz, desk.z + desk.hz),
            `work route clips desktop: ${JSON.stringify({ from, to, desk })}`,
          );
        }
      }
      if (officeZone(from, plan) === "dorm" && officeZone(to, plan) === "dorm" && count! > 0) {
        const bedStepX = Math.min(2.6, (plan.dormW - 2.8) / Math.max(1, plan.bedCols - 1));
        for (let bi = 0; bi < plan.lowerBedCount; bi++) {
          const col = bi % plan.bedCols;
          const row = Math.floor(bi / plan.bedCols);
          const bx = plan.minX + 1.65 + col * bedStepX;
          const bz = plan.workEndZ + plan.bedStartZOffset + row * plan.bedStepZ;
          const isTargetBedHookup =
            (i === route.length - 1 || i === 1) &&
            (Math.hypot(to.x - bx, to.z - (bz + 0.52)) < 0.1 ||
              Math.hypot(from.x - bx, from.z - (bz + 0.52)) < 0.1);
          if (isTargetBedHookup) continue;
          assert.ok(
            !segmentHitsBox(from, to, bx - 0.57, bx + 0.57, bz - 1.02, bz + 1.02),
            `dorm route clips bed: ${JSON.stringify({ from, to, bx, bz })}`,
          );
        }
      }
      if (officeZone(from, plan) === "boss" && officeZone(to, plan) === "boss") {
        assert.ok(
          !segmentHitsBox(from, to, plan.maxX - 4.21, plan.maxX - 2.49, plan.minZ + 1.7, plan.minZ + 5.7),
          `boss route clips boss desk: ${JSON.stringify({ from, to })}`,
        );
        assert.ok(
          !segmentHitsBox(from, to, plan.splitX + 3.175, plan.splitX + 4.225, plan.minZ + 5.5, plan.minZ + 7.7),
          `boss route clips secretary desk: ${JSON.stringify({ from, to })}`,
        );
      }
      if (officeZone(from, plan) === "lounge" && officeZone(to, plan) === "lounge") {
        assert.ok(
          !segmentHitsBox(from, to, plan.maxX - 5.57, plan.maxX - 1.13, plan.bossEndZ + 1.96, plan.bossEndZ + 3.14),
          `lounge route clips reception counter: ${JSON.stringify({ from, to })}`,
        );
        for (let row = 0; row < plan.loungeRows; row++) {
          const sz = plan.loungeSofaStartZ + row * 3.5;
          for (const col of [0, 1]) {
            const sx = plan.maxX - 4.25 + col * 3.1;
            assert.ok(
              !segmentHitsBox(from, to, sx - 0.48, sx + 0.48, sz - 1.11, sz + 1.11),
              `lounge route clips guest sofa: ${JSON.stringify({ from, to, row, col })}`,
            );
            assert.ok(
              !segmentHitsBox(from, to, sx - 1.64, sx - 0.86, sz - 0.69, sz + 0.69),
              `lounge route clips tea table: ${JSON.stringify({ from, to, row, col })}`,
            );
          }
        }
      }
    }
  }

  const staffChair: OfficeWaypoint | null = count! > 0
    ? (() => {
        const s0 = plan.grid.slot(0);
        return {
          x: plan.minX + 2.8 + s0.column * plan.grid.stepX,
          z: plan.minZ + OFFICE_DESK_START_Z + s0.row * OFFICE_DESK_STEP_Z + 0.92,
        };
      })()
    : null;
  const allPoints = [
    ...Object.values(stops),
    ...(staffChair ? [staffChair] : []),
    plan.managerHome,
    plan.managerFront,
    plan.restroom.sink,
    secSeat,
    secDeskFront,
    bossFront,
    bossPickup,
    baristaPickup,
    cafeOrder,
    guardHome,
    rightGuestExit,
  ];
  for (const from of allPoints) {
    for (const destination of allPoints) {
      assertWalkable(from, destination);
    }
  }
}

for (const random of [0, 0.5, 1]) {
  const trip = 25;
  const oldCycle = 42 + random * 44 + trip;
  assert.equal(npcRestroomDelay(42, 44, trip, random) + trip, 2 * oldCycle);
}

// ---- Manager 30s batching, timer reset, dedup & conflict tests ----
{
  assert.equal(MANAGER_BATCH_IDLE_SECONDS, 30);
  const state = createManagerBatchState();
  assert.equal(tryStartManagerBossDelivery(state, 100, true), null);

  assert.equal(recordManagerHandover(state, { key: "m1::ev1::#1", memberId: "m1", label: "Shot 1" }, 10), true);
  assert.equal(recordManagerHandover(state, { key: "m1::ev1::#1", memberId: "m1", label: "Shot 1" }, 12), false, "duplicate key ignored");
  assert.equal(state.holding.length, 1);
  assert.equal(state.deliverAt, 40);

  // At t=30 (20s later), new handover resets the 30s quiet window to t=60
  assert.equal(tryStartManagerBossDelivery(state, 39.9, true), null);
  assert.equal(recordManagerHandover(state, { key: "m2::ev2::#2", memberId: "m2", label: "Shot 2" }, 30), true);
  assert.equal(state.deliverAt, 60);
  assert.equal(tryStartManagerBossDelivery(state, 40, true), null, "old deadline must not trigger after reset");
  assert.equal(tryStartManagerBossDelivery(state, 59.9, true), null);

  // Busy manager (e.g., in WC or handling incident) waits without dropping batch
  assert.equal(tryStartManagerBossDelivery(state, 60, false), null);
  assert.equal(state.holding.length, 2);

  // Once free at t=61, both items lock into transit together
  const batch1 = tryStartManagerBossDelivery(state, 61, true);
  assert.ok(batch1 && batch1.length === 2);
  assert.deepEqual(batch1.map((x) => x.key), ["m1::ev1::#1", "m2::ev2::#2"]);
  assert.equal(state.holding.length, 0);

  // New handover arriving during Boss transit queues separately, never lost or merged into batch1
  assert.equal(recordManagerHandover(state, { key: "m3::ev3::#3", memberId: "m3", label: "Shot 3" }, 62), true);
  assert.equal(tryStartManagerBossDelivery(state, 95, true), null, "cannot start batch 2 while batch 1 is in transit");
  const done1 = completeManagerBossDelivery(state);
  assert.equal(done1.length, 2);
  assert.equal(state.holding.length, 1);

  // Batch 2 becomes ready 30s after m3's handover (62 + 30 = 92)
  assert.equal(tryStartManagerBossDelivery(state, 91.9, true), null);
  const batch2 = tryStartManagerBossDelivery(state, 92, true);
  assert.ok(batch2 && batch2.length === 1 && batch2[0]!.key === "m3::ev3::#3");

  // Rebuild/interrupt requeues in-transit items cleanly without loss
  requeueManagerInTransit(state, 93);
  assert.equal(state.inTransit.length, 0);
  assert.equal(state.holding.length, 1);
  assert.equal(state.holding[0]!.key, "m3::ev3::#3");
}

// ---- Staff handover waits when Manager is away, returns to receive, and blocks Boss departure mid-handover ----
{
  const state = createManagerBatchState();
  const item1 = { key: "m1::done1::#1", memberId: "m1", label: "Shot A" };
  const item2 = { key: "m2::done2::#2", memberId: "m2", label: "Shot B" };

  // 1. Manager away (patrolling / WC / delivering to Boss / handling incident) -> staff waits, nothing recorded
  for (const absent of [
    { atDesk: false, inRestroom: false, deliveringToBoss: false, handlingIncident: false },
    { atDesk: true, inRestroom: true, deliveringToBoss: false, handlingIncident: false },
    { atDesk: true, inRestroom: false, deliveringToBoss: true, handlingIncident: false },
    { atDesk: true, inRestroom: false, deliveringToBoss: false, handlingIncident: true },
  ]) {
    assert.equal(isManagerReadyToReceive(absent), false);
    const step = stepStaffHandover("waiting", 0, 10, absent, state, item1);
    assert.deepEqual(step, { phase: "waiting" });
    assert.equal(state.holding.length, 0);
    assert.equal(state.deliverAt, null);
  }

  // 2. Manager returns to desk -> transitions waiting -> handover, still not recorded until holdUntil
  const present = { atDesk: true, inRestroom: false, deliveringToBoss: false, handlingIncident: false };
  const startStep = stepStaffHandover("waiting", 0, 20, present, state, item1);
  assert.deepEqual(startStep, { phase: "handover", holdUntil: 20 + STAFF_HANDOVER_DURATION_SECONDS });
  assert.equal(state.holding.length, 0);

  // Mid-handover interruption (incident pulls manager away) reverts cleanly to waiting without recording
  const interrupted = stepStaffHandover(
    "handover",
    20 + STAFF_HANDOVER_DURATION_SECONDS,
    20.8,
    { ...present, handlingIncident: true },
    state,
    item1,
  );
  assert.deepEqual(interrupted, { phase: "waiting" });
  assert.equal(state.holding.length, 0);

  // Manager returns and completes handover -> recorded and 30s timer starts
  const resumeStep = stepStaffHandover("waiting", 0, 25, present, state, item1);
  assert.equal(resumeStep.phase, "handover");
  const doneTime1 = 25 + STAFF_HANDOVER_DURATION_SECONDS;
  const finishStep1 = stepStaffHandover("handover", doneTime1, doneTime1, present, state, item1);
  assert.deepEqual(finishStep1, { phase: "recorded" });
  assert.equal(state.holding.length, 1);
  assert.equal(state.deliverAt, doneTime1 + 30);

  // 3. Second staff arrives right before 30s timer expires; timer expires mid-handover!
  const arrive2 = doneTime1 + 29.5;
  const startStep2 = stepStaffHandover("waiting", 0, arrive2, present, state, item2);
  assert.equal(startStep2.phase, "handover");
  const expiredMidHandover = doneTime1 + 30.1;
  assert.ok(expiredMidHandover >= state.deliverAt!);
  assert.equal(canManagerDepartForBoss({ ...present, activeHandovers: 1 }), false, "manager must not depart mid-handover");
  assert.equal(
    tryStartManagerBossDelivery(state, expiredMidHandover, canManagerDepartForBoss({ ...present, activeHandovers: 1 })),
    null,
    "timer expiry during active handover does not trigger departure",
  );
  assert.equal(state.holding.length, 1);

  // Handover 2 completes -> records item2, resets 30s timer, then both depart together at new deadline
  const doneTime2 = arrive2 + STAFF_HANDOVER_DURATION_SECONDS;
  const finishStep2 = stepStaffHandover("handover", doneTime2, doneTime2, present, state, item2);
  assert.deepEqual(finishStep2, { phase: "recorded" });
  assert.equal(state.holding.length, 2);
  assert.equal(state.deliverAt, doneTime2 + 30);
  assert.equal(
    tryStartManagerBossDelivery(state, doneTime2 + 29.9, canManagerDepartForBoss({ ...present, activeHandovers: 0 })),
    null,
  );
  const bundled = tryStartManagerBossDelivery(
    state,
    doneTime2 + 30,
    canManagerDepartForBoss({ ...present, activeHandovers: 0 }),
  );
  assert.ok(bundled && bundled.length === 2);
  assert.deepEqual(bundled.map((x) => x.key), [item1.key, item2.key]);
}

// ---- Guest social actions cadence & Muse-Handbook-safe copy ----
{
  const timers = new Map<string, number>();
  const occupied = new Set(GUEST_SOCIAL_KINDS.slice(0, 1));
  const picked = pickDueGuestSocialAction("g1", 0, timers, occupied, () => 0);
  assert.equal(picked, null, "initial staggered timers wait like WC cadence");
  for (const kind of GUEST_SOCIAL_KINDS) {
    assert.equal(nextGuestSocialDelay(kind, false, 10, 0.5), npcRestroomDelay(95, 60, 10, 0.5));
    const lines = [...GUEST_SOCIAL_COPY[kind].ask, ...GUEST_SOCIAL_COPY[kind].reply, ...GUEST_SOCIAL_COPY[kind].busyOrAway, GUEST_SOCIAL_COPY[kind].intent];
    for (const line of lines) {
      assert.ok(!/\b(muse|bot|fleet|handbook|registry)\b/i.test(line), `copy leaks internal term: ${line}`);
    }
  }
  const pickedReady = pickDueGuestSocialAction("g1", 1000, timers, occupied, () => 0);
  assert.equal(pickedReady, "greetGuard", "skips occupied host spot and picks next due action");
}

// ---- Lounge sofa rows & depth scale with groupchat guest count ----
{
  const twoGuests = officeFloorPlan(4, 2);
  const fiveGuests = officeFloorPlan(4, 5);
  const sixGuests = officeFloorPlan(4, 6);
  assert.equal(twoGuests.loungeRows, 1);
  assert.equal(fiveGuests.loungeRows, 3);
  assert.equal(sixGuests.loungeRows, 3);
  assert.ok(fiveGuests.officeD > twoGuests.officeD, "lounge deepens as groupchat guests increase");
}
console.log("PASS: 0–100 workstation slots, checkerboard patrol, compact dorm/WC, 30s manager batching, guest social & WC cadence");
