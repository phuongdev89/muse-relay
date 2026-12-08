/** Fit active workstations around the two side aisles. */
export function officeDeskGrid(count: number) {
  const totalSlots = count > 0 ? count + 1 : 0;
  const columns = Math.min(6, Math.ceil(Math.sqrt(totalSlots * 1.5)));
  const rows = columns === 0 ? 0 : Math.ceil(totalSlots / columns);
  const stepX = 3.65;
  const width = Math.max(9, 2.8 + Math.max(0, columns - 1) * stepX + 1.25 + 1.3);
  const slot = (index: number) => ({
    column: (index + 1) % columns,
    row: Math.floor((index + 1) / columns),
  });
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

export const OFFICE_DESK_START_Z = 5.2;
export const OFFICE_DESK_STEP_Z = 3.45;
export const OFFICE_DESK_AISLE_OFFSET = 1.75;

export function officeFloorPlan(count: number, guestCount: number) {
  const grid = officeDeskGrid(count);
  const restroomW = 5;
  const rightW = 13;
  const workW = Math.max(14, grid.width);
  const dormW = workW - restroomW;
  const lowerBedCount = Math.ceil(count / 2);
  const bedCols = Math.max(1, Math.min(
    Math.ceil(Math.sqrt(lowerBedCount * 1.5)),
    Math.floor((dormW - 1.8) / 1.75),
  ));
  const bedRows = Math.ceil(lowerBedCount / bedCols);
  const bedStartZOffset = 2.15;
  const bedStepZ = 2.55;
  const dormD = Math.max(5.4, 1.25 + bedRows * bedStepZ);
  const loungeCols = 2;
  const loungeRows = Math.ceil(Math.max(guestCount, 1) / loungeCols);
  const workD = Math.max(14.8, OFFICE_DESK_START_Z + (grid.rows - 1) * OFFICE_DESK_STEP_Z + 3.4);
  const bossD = 8.8;
  const officeW = workW + rightW;
  const officeD = Math.max(
    workD + dormD,
    bossD + Math.max(12, 7.2 + loungeRows * 3.5),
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
  const managerDesk = { x: minX + 3.6, z: minZ + 3.8, rot: Math.PI / 2 };
  const managerHome = { x: managerDesk.x - 1.03, z: managerDesk.z, rot: Math.PI / 2 };
  const managerFront = { x: managerDesk.x + 1.05, z: managerDesk.z };
  const managerTopZ = minZ + 2.1;
  const vAisles: number[] = [minX + 0.8];
  for (let c = 0; c < grid.columns - 1; c++) {
    vAisles.push(minX + 2.8 + (c + 0.5) * grid.stepX);
  }
  vAisles.push(workAisleX);
  const hAisles: number[] = [managerTopZ];
  for (let r = 0; r < grid.rows; r++) {
    const az = Math.min(workAisleZ, minZ + OFFICE_DESK_START_Z + r * OFFICE_DESK_STEP_Z + OFFICE_DESK_AISLE_OFFSET);
    if (az > hAisles[hAisles.length - 1]! + 0.05) {
      hAisles.push(az);
    }
  }
  if (workAisleZ > hAisles[hAisles.length - 1]! + 0.05) {
    hAisles.push(workAisleZ);
  }
  const rawPatrol: OfficeWaypoint[] = [
    { x: managerHome.x, z: managerTopZ },
    { x: vAisles[0]!, z: managerTopZ },
  ];
  const bottomZ = hAisles[hAisles.length - 1]!;
  let curZ = managerTopZ;
  for (let vi = 0; vi < vAisles.length; vi++) {
    const nextZ = curZ === managerTopZ ? bottomZ : managerTopZ;
    rawPatrol.push({ x: vAisles[vi]!, z: nextZ });
    curZ = nextZ;
    if (vi + 1 < vAisles.length) {
      rawPatrol.push({ x: vAisles[vi + 1]!, z: curZ });
    }
  }
  if (curZ !== bottomZ) {
    rawPatrol.push({ x: vAisles[vAisles.length - 1]!, z: bottomZ });
  }
  const leftX = vAisles[0]!;
  const rightX = vAisles[vAisles.length - 1]!;
  let curX = rightX;
  for (let hi = hAisles.length - 1; hi >= 0; hi--) {
    const hz = hAisles[hi]!;
    const nextX = curX === rightX ? leftX : rightX;
    rawPatrol.push({ x: nextX, z: hz });
    curX = nextX;
    if (hi > 0) {
      rawPatrol.push({ x: curX, z: hAisles[hi - 1]! });
    }
  }
  rawPatrol.push({ x: managerHome.x, z: managerTopZ });
  const managerPatrol = rawPatrol.filter(
    (pt, idx) => idx === 0 || pt.x !== rawPatrol[idx - 1]!.x || pt.z !== rawPatrol[idx - 1]!.z,
  );
  const bossLoungeDoorX = splitX + 1.6;
  const loungeAisleX = splitX + 5.2;
  const loungeSofaStartZ = bossEndZ + 6.15;
  const restroom = {
    minZ: Math.max(workEndZ + 2.3, maxZ - 3.3),
    toilet: { x: dormX + 1.25, z: maxZ - 1.28, rot: Math.PI },
    sink: { x: splitX - 1.35, z: maxZ - 1.32, rot: 0 },
    clearZ: maxZ - 2.08,
  };

  const walls: Array<{ zones: OfficeZone[]; axis: "x" | "z"; fixed: number; start: number; end: number; door: number; half: number }> = [
    { zones: ["work", "boss"], axis: "z", fixed: splitX, start: minZ, end: bossEndZ, door: bossEndZ - 2.14, half: 0.95 },
    { zones: [], axis: "z", fixed: splitX, start: bossEndZ, end: workEndZ, door: 0, half: 0 },
    { zones: ["work", "lounge"], axis: "z", fixed: splitX, start: workEndZ, end: restroom.minZ, door: workEndZ + 1.25, half: 0.95 },
    { zones: ["boss", "lounge"], axis: "x", fixed: bossEndZ, start: splitX, end: maxX, door: bossLoungeDoorX, half: 0.95 },
    { zones: ["work", "dorm"], axis: "x", fixed: workEndZ, start: minX, end: dormX, door: (minX + dormX) / 2, half: 0.95 },
    { zones: ["work", "restroom"], axis: "x", fixed: restroom.minZ, start: dormX, end: splitX, door: dormX + 2.4, half: 0.9 },
    { zones: [], axis: "z", fixed: dormX, start: workEndZ, end: maxZ, door: 0, half: 0 },
    { zones: [], axis: "z", fixed: splitX, start: restroom.minZ, end: maxZ, door: 0, half: 0 },
  ];

  return {
    grid, workW, dormW, lowerBedCount, bedCols, bedRows, bedStartZOffset, bedStepZ, loungeCols, loungeRows,
    officeW, officeD, minX, maxX, minZ, maxZ, splitX, dormX, workEndZ, bossEndZ,
    bossLoungeDoorX, loungeAisleX, loungeSofaStartZ,
    workAisleX, workAisleZ, managerDesk, managerHome, managerFront, managerPatrol,
    entranceX: (splitX + maxX) / 2, restroom, walls,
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
  if (from === "restroom") return [from, ...officeRoomRoute("work", to)];
  if (to === "restroom") return officeRoomRoute(to, from).reverse();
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
      if (point.z < first - 1) {
        return point.x < plan.workAisleX ? plan.minZ + 2.1 : point.z;
      }
      if (point.z >= plan.workAisleZ || point.x >= plan.workAisleX) return point.z;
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
    const leftX = plan.splitX + 2.1;
    const centerX = plan.splitX + 6.8;
    const midZ = plan.minZ + 6.5;
    const southZ = plan.bossEndZ - 0.85;
    const aroundDesk = (point: OfficeWaypoint) => {
      // Points on the right side of the boss desk walk around below it to the center spine.
      if (point.x >= plan.maxX - 4.25 && point.z < plan.minZ + 6.2) {
        return [{ x: point.x, z: midZ }, { x: centerX, z: midZ }];
      }
      if (point.z < plan.minZ + 5.4 && point.x >= centerX) {
        return [{ x: centerX, z: point.z }, { x: centerX, z: midZ }];
      }
      if (point.z >= plan.minZ + 5.4 && point.x > plan.splitX + 4.2) {
        return [{ x: centerX, z: point.z }, { x: centerX, z: midZ }];
      }
      if (point.z >= plan.bossEndZ - 1.1) {
        return [{ x: point.x, z: southZ }, { x: centerX, z: southZ }, { x: centerX, z: midZ }];
      }
      return [{ x: leftX, z: point.z }, { x: leftX, z: southZ }, { x: centerX, z: southZ }, { x: centerX, z: midZ }];
    };
    const fromPath = aroundDesk(from);
    const toPath = aroundDesk(to);
    while (
      fromPath.length > 1 &&
      toPath.length > 1 &&
      fromPath[fromPath.length - 1]!.x === toPath[toPath.length - 1]!.x &&
      fromPath[fromPath.length - 1]!.z === toPath[toPath.length - 1]!.z &&
      fromPath[fromPath.length - 2]!.x === toPath[toPath.length - 2]!.x &&
      fromPath[fromPath.length - 2]!.z === toPath[toPath.length - 2]!.z
    ) {
      fromPath.pop();
      toPath.pop();
    }
    return [...fromPath, ...toPath.reverse(), to];
  }
  if (room === "lounge") {
    const besideSofas = (point: OfficeWaypoint) => {
      if (point.x <= plan.loungeAisleX) {
        return [{ x: plan.loungeAisleX, z: point.z }];
      }
      const row = Math.floor((point.z - plan.loungeSofaStartZ + 1.2) / 3.5);
      const z = row >= 0 && row < plan.loungeRows
        ? plan.loungeSofaStartZ + row * 3.5 + 1.7
        : point.z;
      return [{ x: point.x, z }, { x: plan.loungeAisleX, z }];
    };
    return [...besideSofas(from), ...besideSofas(to).reverse(), to];
  }
  if (room === "dorm") {
    const bedAisle = (point: OfficeWaypoint) => {
      const depth = point.z - plan.workEndZ;
      if (depth < 1.1) return plan.workEndZ + 0.85;
      const row = Math.min(
        Math.max(0, plan.bedRows - 1),
        Math.max(0, Math.round((depth - (plan.bedStartZOffset + 0.52)) / plan.bedStepZ)),
      );
      return plan.workEndZ + plan.bedStartZOffset + 1.27 + row * plan.bedStepZ;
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
