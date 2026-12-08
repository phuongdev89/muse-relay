/** Fit active workstations around the two side aisles. */
export function officeDeskGrid(count: number) {
  const columns = Math.min(6, Math.ceil(Math.sqrt(count * 1.5)));
  const rows = columns === 0 ? 0 : Math.ceil(count / columns);
  const stepX = 3.65;
  const width = Math.max(9, 2.8 + Math.max(0, columns - 1) * stepX + 1.25 + 1.3);
  const slot = (index: number) => ({ column: index % columns, row: Math.floor(index / columns) });
  return { columns, rows, width, stepX, slot };
}

export function npcRestroomDelay(base: number, jitter: number, elapsedTrip = 0, random = Math.random()): number {
  // Include the previous round trip so the full visit cycle is doubled.
  return 2 * (base + random * jitter) + elapsedTrip;
}
export interface OfficeWaypoint {
  x: number;
  z: number;
}

export type OfficeZone = "work" | "boss" | "lounge" | "dorm" | "restroom";

export const OFFICE_DESK_START_Z = 4;
export const OFFICE_DESK_STEP_Z = 3.45;
export const OFFICE_DESK_AISLE_OFFSET = 1.75;

export function officeFloorPlan(count: number, projectCount: number) {
  const grid = officeDeskGrid(count);
  const restroomW = 5;
  const rightW = 13;
  const workW = Math.max(14, grid.width);
  const dormW = workW - restroomW;
  const lowerBedCount = Math.ceil(count / 2);
  const bedCols = Math.max(1, Math.min(
    Math.ceil(Math.sqrt(lowerBedCount * 1.5)),
    Math.floor((dormW - 2.2) / 2.15),
  ));
  const bedRows = Math.ceil(lowerBedCount / bedCols);
  const loungeCols = 2;
  const loungeRows = Math.ceil(Math.max(projectCount, 1) / loungeCols);
  const workD = Math.max(13.6, OFFICE_DESK_START_Z + (grid.rows - 1) * OFFICE_DESK_STEP_Z + 3.4);
  const bossD = 8.8;
  const officeW = workW + rightW;
  const officeD = Math.max(
    workD + Math.max(6.4, 2.3 + bedRows * 3.45),
    bossD + Math.max(12, 6.3 + loungeRows * 3.5),
  );
  const minX = -officeW / 2;
  const maxX = officeW / 2;
  const minZ = -officeD / 2;
  const maxZ = officeD / 2;
  const splitX = minX + workW;
  const dormX = splitX - restroomW;
  const workEndZ = minZ + workD;
  const bossEndZ = minZ + bossD;
  const workAisleX = splitX - 1;
  const workAisleZ = workEndZ - 1;
  const managerDesk = { x: minX + 4.4, z: minZ + 1.05, rot: Math.PI };
  const managerHome = { ...managerDesk, z: managerDesk.z + 1.03 };
  const managerPatrol: OfficeWaypoint[] = [
    { x: workAisleX, z: managerHome.z },
    { x: workAisleX, z: workAisleZ },
    { x: minX + 0.8, z: workAisleZ },
    { x: minX + 0.8, z: managerHome.z },
  ];
  const loungeAisleX = maxX - 5.3;
  const restroom = {
    minZ: workEndZ + 2.5,
    toilet: { x: dormX + 1.25, z: maxZ - 1.38, rot: Math.PI },
    sink: { x: splitX - 1.35, z: maxZ - 1.42, rot: 0 },
    clearZ: maxZ - 2.25,
  };

  const walls: Array<{ zones: OfficeZone[]; axis: "x" | "z"; fixed: number; start: number; end: number; door: number; half: number }> = [
    { zones: ["work", "boss"], axis: "z", fixed: splitX, start: minZ, end: bossEndZ, door: bossEndZ - 2.14, half: 0.95 },
    { zones: [], axis: "z", fixed: splitX, start: bossEndZ, end: workEndZ, door: 0, half: 0 },
    { zones: ["work", "lounge"], axis: "z", fixed: splitX, start: workEndZ, end: restroom.minZ, door: workEndZ + 1.25, half: 0.95 },
    { zones: ["boss", "lounge"], axis: "x", fixed: bossEndZ, start: splitX, end: maxX, door: loungeAisleX, half: 0.95 },
    { zones: ["work", "dorm"], axis: "x", fixed: workEndZ, start: minX, end: dormX, door: (minX + dormX) / 2, half: 0.95 },
    { zones: ["work", "restroom"], axis: "x", fixed: restroom.minZ, start: dormX, end: splitX, door: dormX + 2.4, half: 0.9 },
    { zones: [], axis: "z", fixed: dormX, start: workEndZ, end: maxZ, door: 0, half: 0 },
    { zones: ["restroom", "lounge"], axis: "z", fixed: splitX, start: restroom.minZ, end: maxZ, door: restroom.minZ + 1.25, half: 0.9 },
  ];

  return {
    grid, workW, dormW, lowerBedCount, bedCols, bedRows, loungeCols, loungeRows,
    officeW, officeD, minX, maxX, minZ, maxZ, splitX, dormX, workEndZ, bossEndZ, loungeAisleX,
    workAisleX, workAisleZ, managerDesk, managerHome, managerPatrol,
    entranceX: maxX - 4.6, restroom, walls,
  };
}

export type OfficeFloorPlan = ReturnType<typeof officeFloorPlan>;

export function officeZone({ x, z }: OfficeWaypoint, plan: OfficeFloorPlan): OfficeZone {
  if (x >= plan.splitX) return z < plan.bossEndZ ? "boss" : "lounge";
  if (z < plan.workEndZ) return "work";
  if (x < plan.dormX) return "dorm";
  return z < plan.restroom.minZ ? "work" : "restroom";
}

/** Both sides of an opening, in travel order. Rendering uses the same wall data. */
export function officeDoor(plan: OfficeFloorPlan, from: OfficeZone, to: OfficeZone): [OfficeWaypoint, OfficeWaypoint] {
  const wall = plan.walls.find(({ zones }) => zones.includes(from) && zones.includes(to));
  if (!wall) throw new Error(`Office rooms lack a shared door: ${from} / ${to}`);
  const side = wall.zones[0] === from ? -1 : 1;
  const point = (offset: number) => wall.axis === "x"
    ? { x: wall.door, z: wall.fixed + offset * 0.8 }
    : { x: wall.fixed + offset * 0.8, z: wall.door };
  return [point(side), point(-side)];
}

export function officeRoomRoute(from: OfficeZone, to: OfficeZone): OfficeZone[] {
  if (from === to) return [from];
  if (from === "dorm") return [from, ...officeRoomRoute("work", to)];
  if (to === "dorm") return officeRoomRoute(to, from).reverse();
  if (from === "restroom" && to === "boss") return [from, "work", to];
  if (from === "boss" && to === "restroom") return [from, "work", to];
  return [from, to];
}

function officeRoomLeg(
  plan: OfficeFloorPlan,
  room: OfficeZone,
  from: OfficeWaypoint,
  to: OfficeWaypoint,
  fromAisleZ?: number,
  toAisleZ?: number,
): OfficeWaypoint[] {
  if (room === "work") {
    const aisleFor = (point: OfficeWaypoint) => {
      const first = plan.minZ + OFFICE_DESK_START_Z;
      if (point.z < first - 1 || point.z >= plan.workAisleZ || point.x >= plan.workAisleX) return point.z;
      const row = Math.floor((point.z - first + 1) / OFFICE_DESK_STEP_Z);
      return Math.min(plan.workAisleZ, first + row * OFFICE_DESK_STEP_Z + OFFICE_DESK_AISLE_OFFSET);
    };
    const startZ = fromAisleZ ?? aisleFor(from);
    const endZ = toAisleZ ?? aisleFor(to);
    return [
      { x: from.x, z: startZ },
      ...(startZ === endZ ? [] : [
        { x: plan.workAisleX, z: startZ },
        { x: plan.workAisleX, z: endZ },
      ]),
      { x: to.x, z: endZ },
      to,
    ];
  }
  if (room === "boss") {
    const frontZ = plan.bossEndZ - 1.35;
    const aroundDesk = (point: OfficeWaypoint) =>
      point.z < plan.minZ + 3.7 && point.x < plan.splitX + 6.6
        ? [{ x: plan.splitX + 2.1, z: point.z }, { x: plan.splitX + 2.1, z: frontZ }]
        : [{ x: point.x, z: frontZ }];
    return [...aroundDesk(from), ...aroundDesk(to).reverse(), to];
  }
  if (room === "lounge") {
    const besideSofas = (point: OfficeWaypoint) => {
      if (point.x < plan.splitX + 1) {
        const endZ = plan.maxZ - 2.2;
        return [{ x: point.x, z: endZ }, { x: plan.loungeAisleX, z: endZ }];
      }
      const firstSofaZ = plan.bossEndZ + 2.25;
      const row = Math.floor((point.z - firstSofaZ + 0.65) / 3.5);
      const z = point.x < plan.loungeAisleX && row >= 0 && row < plan.loungeRows
        ? firstSofaZ + row * 3.5 + 1.92
        : point.z;
      return [{ x: point.x, z }, { x: plan.loungeAisleX, z }];
    };
    return [...besideSofas(from), ...besideSofas(to).reverse(), to];
  }
  if (room === "dorm") {
    const bedAisle = (point: OfficeWaypoint) => {
      const depth = point.z - plan.workEndZ;
      if (depth < 1.5) return plan.workEndZ + 1.1;
      const row = Math.min(Math.max(0, plan.bedRows - 1), Math.max(0, Math.round((depth - 3.42) / 3.45)));
      return plan.workEndZ + 4.32 + row * 3.45;
    };
    const startZ = bedAisle(from);
    const endZ = bedAisle(to);
    const sideX = plan.minX + 0.8;
    return [
      { x: from.x, z: startZ },
      { x: sideX, z: startZ },
      { x: sideX, z: endZ },
      { x: to.x, z: endZ },
      to,
    ];
  }
  // Both WC doors approach from the open area north of the fixtures.
  const { clearZ } = plan.restroom;
  return [{ x: from.x, z: clearZ }, { x: to.x, z: clearZ }, to];
}

export function officeRoute(
  plan: OfficeFloorPlan,
  from: OfficeWaypoint,
  to: OfficeWaypoint,
  fromAisleZ?: number,
  toAisleZ?: number,
): OfficeWaypoint[] {
  const rooms = officeRoomRoute(officeZone(from, plan), officeZone(to, plan));
  const route: OfficeWaypoint[] = [from];
  let point = from;
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!;
    const next = rooms[i + 1];
    if (!next) {
      route.push(...officeRoomLeg(plan, room, point, to, i === 0 ? fromAisleZ : undefined, toAisleZ));
      break;
    }
    const [exit, entry] = officeDoor(plan, room, next);
    route.push(...officeRoomLeg(plan, room, point, exit, i === 0 ? fromAisleZ : undefined), entry);
    point = entry;
  }
  return route.slice(1).filter((point, i) => point.x !== route[i]!.x || point.z !== route[i]!.z);
}
