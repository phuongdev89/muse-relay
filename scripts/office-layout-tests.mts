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

for (let count = 0; count <= 100; count++) {
  const grid = officeDeskGrid(count);
  const seen = new Set<string>();
  for (let index = 0; index < count; index++) {
    const { row, column } = grid.slot(index);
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
assert.equal(grid.rows, 3);
assert.deepEqual(grid.slot(14), { column: 4, row: 2 });
const dorm = officeFloorPlan(15, 2);
assert.equal(dorm.bedCols, 4);
assert.equal(dorm.bedRows, 2);

assert.deepEqual(officeRoomRoute("work", "lounge"), ["work", "lounge"]);
assert.deepEqual(officeRoomRoute("lounge", "work"), ["lounge", "work"]);
assert.deepEqual(officeRoomRoute("dorm", "lounge"), ["dorm", "work", "lounge"]);
assert.deepEqual(officeRoomRoute("work", "restroom"), ["work", "restroom"]);
assert.deepEqual(officeRoomRoute("lounge", "restroom"), ["lounge", "restroom"]);

for (const [count, projectCount] of [[0, 0], [1, 1], [15, 2], [15, 12], [100, 20]]) {
  const plan = officeFloorPlan(count!, projectCount!);
  const stops: Record<OfficeZone, OfficeWaypoint> = {
    work: { x: plan.minX + 2.8, z: plan.minZ + 4 },
    boss: { x: plan.splitX + 4.6, z: plan.minZ + 2.05 },
    lounge: { x: plan.entranceX, z: plan.maxZ - 1.2 },
    dorm: { x: plan.minX + 2, z: plan.workEndZ + 2.9 },
    restroom: plan.restroom.toilet,
  };
  const wcDoors = plan.walls.filter(({ zones }) => zones.includes("restroom"));
  assert.equal(wcDoors.length, 2);
  assert.equal(plan.restroom.minZ - plan.workEndZ, 2.5);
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
  const deskCenters = [
    plan.managerDesk,
    ...Array.from({ length: count! }, (_, index) => {
      const { row, column } = plan.grid.slot(index);
      return {
        x: plan.minX + 2.8 + column * plan.grid.stepX,
        z: plan.minZ + OFFICE_DESK_START_Z + row * OFFICE_DESK_STEP_Z,
      };
    }),
  ];
  for (let i = 1; i < patrol.length; i++) {
    const from = patrol[i - 1]!;
    const to = patrol[i]!;
    assert.equal(officeZone(to, plan), "work");
    assert.ok(from.x === to.x || from.z === to.z);
    for (const desk of deskCenters) {
      const overlapsDesk = Math.min(from.x, to.x) < desk.x + 1.25
        && Math.max(from.x, to.x) > desk.x - 1.25
        && Math.min(from.z, to.z) < desk.z + 0.62
        && Math.max(from.z, to.z) > desk.z - 0.62;
      assert.ok(!overlapsDesk, "manager patrol clears every desktop");
    }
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
    }
  }

  for (const from of Object.values(stops)) {
    for (const destination of [...Object.values(stops), plan.restroom.sink]) {
      assertWalkable(from, destination);
    }
  }
}

for (const random of [0, 0.5, 1]) {
  const trip = 25;
  const oldCycle = 42 + random * 44 + trip;
  assert.equal(npcRestroomDelay(42, 44, trip, random) + trip, 2 * oldCycle);
}
console.log("PASS: 0–100 workstation slots, 5×3 workroom, balanced bunks, direct lobby and WC routes, manager patrol, NPC visit cadence");
