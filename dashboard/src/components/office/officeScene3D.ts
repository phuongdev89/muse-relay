import * as THREE from "three";
import type { OfficeFleetProject } from "../../types";

export interface OfficeWaypoint {
  x: number;
  z: number;
}

export interface OfficeFacingPoint {
  x: number;
  z: number;
  rot: number;
}

export interface OfficeLoungeGuestSpot {
  projectId: string;
  projectName: string;
  seatX: number;
  seatZ: number;
  seatRot: number;
  serveX: number;
  serveZ: number;
  serveRot: number;
}

export interface OfficePositions {
  bounds: {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    width: number;
    depth: number;
    centerX: number;
    centerZ: number;
    maxCameraDist: number;
  };
  workDivX: number;
  dormDivX: number;
  bossDivZ: number;
  doorBossToWork: OfficeWaypoint;
  doorBossToLounge: OfficeWaypoint;
  doorWorkToBoss: OfficeWaypoint;
  doorLoungeToWork: OfficeWaypoint;
  doorWorkToLounge: OfficeWaypoint;
  doorWorkToDorm: OfficeWaypoint;
  doorDormToWork: OfficeWaypoint;
  doorWorkToRestroom: OfficeWaypoint;
  doorRestroomToWork: OfficeWaypoint;
  bossHome: OfficeFacingPoint;
  bossFront: OfficeWaypoint;
  secretaryBossPickup: OfficeWaypoint;
  secretaryHome: {
    deskX: number;
    deskZ: number;
    seatX: number;
    seatZ: number;
    rot: number;
  };
  baristaHome: OfficeFacingPoint;
  baristaPickup: OfficeFacingPoint;
  baristaTeasePoint: OfficeFacingPoint;
  loungeGuests: OfficeLoungeGuestSpot[];
  canteen: {
    water: OfficeFacingPoint;
    vending: OfficeFacingPoint;
    coffee: OfficeFacingPoint;
  };
  restroom: {
    toilet: OfficeFacingPoint;
    sink: OfficeFacingPoint;
    bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  };
  guardHome: OfficeFacingPoint;
  sneakPoint: OfficeWaypoint;
  workAisleZ: number;
  workLeftAisleX: number;
  loungeAisleX: number;
  desks: Array<{ x: number; z: number }>;
  deskStacks: THREE.Group[][];
  deskScreenMaterials: THREE.MeshStandardMaterial[];
  beds: Array<{ x: number; y: number; z: number; rot: number }>;
  plants: Array<{ x: number; z: number }>;
  windows: Array<{ x: number; z: number; view: THREE.Mesh }>;
}

function makeScenery(kind: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 192;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#8bd5f5";
  ctx.fillRect(0, 0, 512, 192);
  ctx.fillStyle = "#fff4a3";
  ctx.beginPath();
  ctx.arc(420, 36, 20, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  for (const x of [50, 175, 300]) {
    ctx.beginPath();
    ctx.ellipse(x, 38, 32, 9, 0, 0, Math.PI * 2);
    ctx.fill();
  }
  if (kind === 0) {
    ctx.fillStyle = "#168fbf";
    ctx.fillRect(0, 90, 512, 102);
    ctx.strokeStyle = "#b8f2ff";
    ctx.lineWidth = 3;
    for (let y = 103; y < 180; y += 18) {
      ctx.beginPath();
      for (let x = 0; x <= 512; x += 8) {
        ctx.lineTo(x, y + Math.sin(x / 22 + y) * 3);
      }
      ctx.stroke();
    }
    ctx.fillStyle = "#f5d98b";
    ctx.beginPath();
    ctx.moveTo(0, 155);
    ctx.quadraticCurveTo(240, 205, 512, 160);
    ctx.lineTo(512, 192);
    ctx.lineTo(0, 192);
    ctx.fill();
  } else if (kind === 1) {
    ctx.fillStyle = "#526370";
    ctx.fillRect(0, 159, 512, 33);
    for (let i = 0; i < 9; i++) {
      const height = 48 + ((i * 29) % 71);
      ctx.fillStyle = ["#eabf84", "#c4d9df", "#e2b7b9"][i % 3]!;
      ctx.fillRect(i * 60, 159 - height, 47, height);
      ctx.fillStyle = "#fff6bc";
      for (let y = 169 - height; y < 150; y += 18) {
        for (let x = i * 60 + 7; x < i * 60 + 40; x += 14) ctx.fillRect(x, y, 7, 10);
      }
    }
    ctx.fillStyle = "#ffffff";
    for (let x = 12; x < 512; x += 62) ctx.fillRect(x, 176, 31, 3);
  } else {
    ctx.fillStyle = kind === 2 ? "#75b653" : "#7c9baa";
    ctx.beginPath();
    ctx.moveTo(0, 130);
    for (let x = 0; x <= 512; x += 16) ctx.lineTo(x, 108 - Math.sin(x / 80) * 32);
    ctx.lineTo(512, 192);
    ctx.lineTo(0, 192);
    ctx.fill();
    ctx.fillStyle = kind === 2 ? "#bad46a" : "#437d66";
    ctx.beginPath();
    ctx.moveTo(0, 165);
    for (let x = 0; x <= 512; x += 16) ctx.lineTo(x, 151 - Math.sin(x / 95 + 2) * 19);
    ctx.lineTo(512, 192);
    ctx.lineTo(0, 192);
    ctx.fill();
    if (kind === 2) {
      ctx.fillStyle = "#fff2d9";
      ctx.fillRect(310, 126, 54, 35);
      ctx.fillStyle = "#d8655b";
      ctx.beginPath();
      ctx.moveTo(302, 126);
      ctx.lineTo(337, 103);
      ctx.lineTo(372, 126);
      ctx.fill();
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeWoodTexture(repeatX: number, repeatY: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext("2d")!;
  const tones = ["#c89d6c", "#be9260", "#d1a878", "#b58856"];
  for (let y = 0; y < 512; y += 32) {
    const row = y / 32;
    const offset = (row % 2) * 96;
    for (let x = -96; x < 512; x += 192) {
      ctx.fillStyle = tones[(row + Math.abs(Math.floor(x / 192))) % tones.length];
      ctx.fillRect(x + offset, y, 190, 30);
      ctx.fillStyle = "rgba(85, 50, 22, 0.09)";
      for (let g = 0; g < 4; g++) {
        ctx.fillRect(x + offset + 8, y + 5 + g * 6, 174, 1.5);
      }
      ctx.fillStyle = "rgba(60, 35, 15, 0.25)";
      ctx.fillRect(x + offset + 190, y, 2, 32);
    }
    ctx.fillStyle = "rgba(60, 35, 15, 0.28)";
    ctx.fillRect(0, y + 30, 512, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  return tex;
}

function makeScreenTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 320;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, 256, 320);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, 256, 22);
  ctx.fillRect(0, 160, 256, 22);
  const colors = ["#38bdf8", "#4ade80", "#facc15", "#c084fc", "#f472b6", "#94a3b8"];
  for (let i = 0; i < 18; i++) {
    const y = 12 + i * 17;
    ctx.fillStyle = colors[i % colors.length]!;
    ctx.fillRect(14, y, 44 + ((i * 43) % 145), 7);
    if (i % 3 === 0) {
      ctx.fillStyle = "#334155";
      ctx.fillRect(175, y, 56, 7);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 0.5);
  return tex;
}

function makeTileTexture(repeatX: number, repeatY: number): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext("2d")!;
  const size = 64;
  for (let y = 0; y < 256; y += size) {
    for (let x = 0; x < 256; x += size) {
      const even = ((x / size) + (y / size)) % 2 === 0;
      ctx.fillStyle = even ? "#f1f5f9" : "#dbeafe";
      ctx.fillRect(x, y, size, size);
      ctx.strokeStyle = "#cbd5e1";
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, size, size);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  return tex;
}

export function box(
  w: number,
  h: number,
  d: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  shadow = true
): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  if (shadow) {
    m.castShadow = true;
    m.receiveShadow = true;
  }
  return m;
}

export function roundedBox(
  w: number,
  h: number,
  d: number,
  r: number,
  mat: THREE.Material,
  x = 0,
  y = 0,
  z = 0,
  shadow = true
): THREE.Mesh {
  const shape = new THREE.Shape();
  const hw = w / 2 - r;
  const hd = d / 2 - r;
  shape.moveTo(-hw, -hd - r);
  shape.lineTo(hw, -hd - r);
  shape.quadraticCurveTo(hw + r, -hd - r, hw + r, -hd);
  shape.lineTo(hw + r, hd);
  shape.quadraticCurveTo(hw + r, hd + r, hw, hd + r);
  shape.lineTo(-hw, hd + r);
  shape.quadraticCurveTo(-hw - r, hd + r, -hw - r, hd);
  shape.lineTo(-hw - r, -hd);
  shape.quadraticCurveTo(-hw - r, -hd - r, -hw, -hd - r);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: Math.max(0.01, h - r * 2),
    bevelEnabled: true,
    bevelThickness: r,
    bevelSize: r,
    bevelSegments: 3,
  });
  geo.center();
  const m = new THREE.Mesh(geo, mat);
  m.rotation.x = Math.PI / 2;
  m.position.set(x, y, z);
  if (shadow) {
    m.castShadow = true;
    m.receiveShadow = true;
  }
  return m;
}

/** Dispose all geometries, materials, and canvas textures inside an Object3D subtree. */
export function disposeObject3D(root: THREE.Object3D): void {
  const textures = new Set<THREE.Texture>();
  const materials = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) mesh.geometry.dispose();
    const scenery = obj.userData?.scenery as THREE.Texture[] | undefined;
    if (Array.isArray(scenery)) {
      scenery.forEach((tex) => textures.add(tex));
    }
    const matList = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    matList.forEach((mat) => {
      materials.add(mat);
      const std = mat as THREE.MeshStandardMaterial;
      if (std.map) textures.add(std.map);
      if (std.emissiveMap) textures.add(std.emissiveMap);
    });
  });
  textures.forEach((tex) => tex.dispose());
  materials.forEach((mat) => mat.dispose());
}

function addGlassPartitionWithGap(
  group: THREE.Group,
  axis: "x" | "z",
  fixedCoord: number,
  start: number,
  end: number,
  gapCenter: number,
  gapHalf: number,
  matGlass: THREE.Material
): void {
  const seg1Len = Math.max(0, gapCenter - gapHalf - start);
  const seg2Len = Math.max(0, end - (gapCenter + gapHalf));
  if (axis === "z") {
    if (seg1Len > 0.1) {
      group.add(box(0.12, 2.6, seg1Len, matGlass, fixedCoord, 1.3, start + seg1Len / 2));
    }
    if (seg2Len > 0.1) {
      group.add(box(0.12, 2.6, seg2Len, matGlass, fixedCoord, 1.3, end - seg2Len / 2));
    }
  } else {
    if (seg1Len > 0.1) {
      group.add(box(seg1Len, 2.6, 0.12, matGlass, start + seg1Len / 2, 1.3, fixedCoord));
    }
    if (seg2Len > 0.1) {
      group.add(box(seg2Len, 2.6, 0.12, matGlass, end - seg2Len / 2, 1.3, fixedCoord));
    }
  }
}

export function buildOfficeEnvironment(
  scene: THREE.Scene,
  layout: { museCount: number; projects: OfficeFleetProject[] }
): { group: THREE.Group; positions: OfficePositions } {
  const group = new THREE.Group();
  const museCount = Math.max(0, Math.floor(layout.museCount));
  const projects = layout.projects ?? [];
  const projectCount = projects.length;

  // Dynamic zone sizing (>= 42 x 24 base size, scales cleanly with muses & projects)
  const loungeCols =
    projectCount <= 1 ? 1 : projectCount <= 4 ? 2 : Math.min(3, Math.ceil(projectCount / 2));
  const loungeRows = projectCount > 0 ? Math.ceil(projectCount / loungeCols) : 0;
  const leftW = Math.max(13.6, 5.2 + loungeCols * 4.0 + 2.2);
  const bossRoomD = 8.8;
  const loungeD = Math.max(15.2, 3.6 + loungeRows * 3.8);

  const deskCols =
    museCount === 0
      ? 0
      : museCount <= 2
        ? museCount
        : museCount <= 6
          ? 3
          : museCount <= 12
            ? 4
            : Math.min(6, Math.ceil(Math.sqrt(museCount * 1.35)));
  const deskRows = deskCols > 0 ? Math.ceil(museCount / deskCols) : 0;
  const deskStepX = 4.2;
  const deskStepZ = 4.6;
  const workW = Math.max(18.0, 2.8 + Math.max(1, deskCols) * deskStepX + 4.8);
  const workD = Math.max(24.0, 5.2 + deskRows * deskStepZ + 2.5);

  const bedCols =
    museCount === 0
      ? 0
      : museCount <= 6
        ? 1
        : 2;
  const bedRows = bedCols > 0 ? Math.ceil(museCount / bedCols) : 0;
  const bedStepX = 2.0;
  const bedStepZ = 2.55;
  const dormW = Math.max(6.2, 2.0 + Math.max(1, bedCols) * bedStepX + 1.1);
  const dormD = Math.max(24.0, 2.2 + bedRows * bedStepZ + 4.4);

  const officeW = leftW + workW + dormW;
  const officeD = Math.max(24.0, bossRoomD + loungeD, workD, dormD);
  const minX = -officeW / 2;
  const maxX = officeW / 2;
  const minZ = -officeD / 2;
  const maxZ = officeD / 2;

  const workDivX = minX + leftW;
  const dormDivX = workDivX + workW;
  const bossDivZ = minZ + bossRoomD;

  // Materials
  const matFloor = new THREE.MeshStandardMaterial({
    map: makeWoodTexture(Math.round(officeW / 4.5), Math.round(officeD / 4.5)),
    roughness: 0.48,
    metalness: 0.05,
  });
  const matLoungeCarpet = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.9 });
  const matDormCarpet = new THREE.MeshStandardMaterial({ color: "#dbeafe", roughness: 0.85 });
  const matCanteenRug = new THREE.MeshStandardMaterial({ color: "#fef3c7", roughness: 0.88 });
  const matBossCarpet = new THREE.MeshStandardMaterial({ color: "#94a3b8", roughness: 0.9 });
  const matWall = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.82 });
  const matGlass = new THREE.MeshPhysicalMaterial({
    color: "#bae6fd",
    transparent: true,
    opacity: 0.3,
    roughness: 0.1,
    metalness: 0.1,
  });
  const matWood = new THREE.MeshStandardMaterial({ color: "#926239", roughness: 0.6 });
  const matDarkWood = new THREE.MeshStandardMaterial({ color: "#5c3a21", roughness: 0.55 });
  const matDeskTop = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.45 });
  const matMetal = new THREE.MeshStandardMaterial({ color: "#334155", roughness: 0.4, metalness: 0.5 });
  const screenTex = makeScreenTexture();
  const matScreen = new THREE.MeshStandardMaterial({
    map: screenTex,
    emissiveMap: screenTex,
    emissive: "#ffffff",
    emissiveIntensity: 0.55,
    roughness: 0.2,
  });

  // Main Floor
  const floor = box(officeW, 0.4, officeD, matFloor, 0, -0.2, 0, false);
  floor.receiveShadow = true;
  group.add(floor);

  // Zone carpets
  const bossCarpet = box(6.8, 0.04, 4.8, matBossCarpet, minX + 4.8, 0.02, minZ + 3.4, false);
  bossCarpet.receiveShadow = true;
  group.add(bossCarpet);

  const loungeCarpet = box(
    leftW - 1.2,
    0.04,
    officeD - bossRoomD - 1.4,
    matLoungeCarpet,
    minX + leftW / 2,
    0.02,
    bossDivZ + (officeD - bossRoomD) / 2,
    false
  );
  loungeCarpet.receiveShadow = true;
  group.add(loungeCarpet);

  const dormCarpet = box(
    dormW - 1.2,
    0.04,
    officeD - 6.0,
    matDormCarpet,
    dormDivX + dormW / 2,
    0.02,
    minZ + (officeD - 6.0) / 2 + 0.6,
    false
  );
  dormCarpet.receiveShadow = true;
  group.add(dormCarpet);

  const canteenRug = box(3.5, 0.04, 7.6, matCanteenRug, dormDivX - 2.0, 0.02, minZ + 4.9, false);
  canteenRug.receiveShadow = true;
  group.add(canteenRug);

  // Walls & Baseboard (back & left solid walls so front/right camera stays unobstructed)
  group.add(box(officeW + 0.4, 3.2, 0.3, matWall, 0, 1.6, minZ - 0.1));
  group.add(box(0.3, 3.2, officeD + 0.2, matWall, minX - 0.1, 1.6, 0));
  group.add(box(officeW + 0.2, 0.16, 0.06, matDarkWood, 0, 0.08, minZ + 0.06, false));
  group.add(box(0.06, 0.16, officeD, matDarkWood, minX + 0.06, 0.08, 0, false));

  // Panoramic Windows along Workroom back wall
  const matWinFrame = new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.35, metalness: 0.7 });
  const matWinGlass = new THREE.MeshPhysicalMaterial({
    color: "#e0f2fe",
    transparent: true,
    opacity: 0.25,
    roughness: 0.05,
    metalness: 0.1,
  });
  const windows: OfficePositions["windows"] = [];
  const scenery = Array.from({ length: 4 }, (_, i) => makeScenery(i));
  const winCount = Math.max(3, Math.min(5, Math.floor((workW - 4) / 5.5)));
  const winStart = workDivX + 3.2;
  const winEnd = dormDivX - 4.2;
  const winStep = winCount > 1 ? (winEnd - winStart) / (winCount - 1) : 0;
  for (let i = 0; i < winCount; i++) {
    const wx = winCount === 1 ? (winStart + winEnd) / 2 : winStart + i * winStep;
    const wg = new THREE.Group();
    wg.position.set(wx, 1.85, minZ + 0.05);
    wg.add(box(4.4, 1.95, 0.14, matWinFrame, 0, 0, 0));
    const view = new THREE.Mesh(
      new THREE.PlaneGeometry(4.1, 1.72),
      new THREE.MeshBasicMaterial({ map: scenery[i % scenery.length], side: THREE.DoubleSide })
    );
    view.position.z = 0.08;
    view.userData.scenery = scenery;
    wg.add(view);
    windows.push({ x: wx, z: minZ + 1.6, view });
    wg.add(box(0.08, 1.75, 0.16, matWinFrame, -0.7, 0, 0.13));
    wg.add(box(0.08, 1.75, 0.16, matWinFrame, 0.7, 0, 0.13));
    wg.add(box(4.55, 0.08, 0.28, matWall, 0, -0.98, 0.08));
    wg.add(box(4.1, 1.72, 0.03, matWinGlass, 0, 0, 0.1, false));
    group.add(wg);
  }

  // Doorways & Glass Partitions
  const doorBossWorkZ = minZ + 7.2;
  const doorBossToWork = { x: workDivX - 1.1, z: doorBossWorkZ };
  const doorWorkToBoss = { x: workDivX + 1.1, z: doorBossWorkZ };

  const loungeAisleX = workDivX - 1.6;
  const doorBossToLounge = { x: loungeAisleX, z: bossDivZ + 1.0 };

  const doorLoungeWorkZ = bossDivZ + 5.4;
  const doorLoungeToWork = { x: workDivX - 1.1, z: doorLoungeWorkZ };
  const doorWorkToLounge = { x: workDivX + 1.1, z: doorLoungeWorkZ };

  const restroomZ = maxZ - 3.6;
  const doorDormZ = minZ + 9.2;
  const doorWorkToDorm = { x: dormDivX - 1.1, z: doorDormZ };
  const doorDormToWork = { x: dormDivX + 1.1, z: doorDormZ };

  const doorRestroomZ = maxZ - 1.75;
  const doorWorkToRestroom = { x: dormDivX - 1.1, z: doorRestroomZ };
  const doorRestroomToWork = { x: dormDivX + 1.1, z: doorRestroomZ };

  // Boss <-> Workroom glass wall with gap
  addGlassPartitionWithGap(group, "z", workDivX, minZ, bossDivZ, doorBossWorkZ, 1.2, matGlass);
  // Waiting Lounge <-> Workroom glass wall with direct doorway gap
  addGlassPartitionWithGap(group, "z", workDivX, bossDivZ, maxZ, doorLoungeWorkZ, 1.4, matGlass);
  // Boss <-> Waiting Lounge glass wall with gap
  addGlassPartitionWithGap(group, "x", bossDivZ, minX, workDivX, loungeAisleX, 1.2, matGlass);
  // Workroom <-> Dormitory glass wall with gap, and Workroom <-> Restroom glass wall with its own direct door
  addGlassPartitionWithGap(group, "z", dormDivX, minZ, restroomZ, doorDormZ, 1.2, matGlass);
  addGlassPartitionWithGap(group, "z", dormDivX, restroomZ, maxZ, doorRestroomZ, 1.0, matGlass);

  // Whiteboard in Waiting Lounge left wall
  const wbZ = bossDivZ + 9.2;
  group.add(box(0.1, 1.6, 3.4, new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.3 }), minX + 0.15, 1.85, wbZ));
  group.add(box(0.12, 0.5, 0.3, new THREE.MeshStandardMaterial({ color: "#3b82f6" }), minX + 0.2, 1.6, wbZ - 0.8));
  group.add(box(0.12, 0.85, 0.3, new THREE.MeshStandardMaterial({ color: "#10b981" }), minX + 0.2, 1.78, wbZ - 0.3));
  group.add(box(0.12, 0.65, 0.3, new THREE.MeshStandardMaterial({ color: "#f59e0b" }), minX + 0.2, 1.68, wbZ + 0.2));

  // Plants (placed in Workroom, Boss Room & Waiting Lounge; no plants inside Dormitory)
  const matPot = new THREE.MeshStandardMaterial({ color: "#e2e8f0", roughness: 0.45 });
  const matSoil = new THREE.MeshStandardMaterial({ color: "#3e2723", roughness: 0.95 });
  const matStem = new THREE.MeshStandardMaterial({ color: "#365314", roughness: 0.8 });
  const matLeaf = new THREE.MeshStandardMaterial({ color: "#16a34a", roughness: 0.5, side: THREE.DoubleSide });
  const matLeafDark = new THREE.MeshStandardMaterial({ color: "#15803d", roughness: 0.55, side: THREE.DoubleSide });
  const plants: OfficePositions["plants"] = [];
  function addPlant(x: number, z: number, scale = 1, interactive = true) {
    if (interactive) plants.push({ x, z });
    const p = new THREE.Group();
    p.position.set(x, 0, z);
    p.scale.setScalar(scale);
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.25, 0.55, 16), matPot);
    pot.position.y = 0.28;
    pot.castShadow = true;
    pot.receiveShadow = true;
    p.add(pot);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.36, 0.04, 8, 18), matPot);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = 0.55;
    p.add(rim);
    const soil = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.33, 0.04, 14), matSoil);
    soil.position.y = 0.54;
    p.add(soil);
    for (let i = 0; i < 10; i++) {
      const ang = (i / 10) * Math.PI * 2 + (i % 2) * 0.2;
      const tier = i % 2;
      const stem = new THREE.Group();
      stem.position.set(0, 0.55, 0);
      stem.rotation.y = ang;
      const stalk = box(0.03, 0.45 + tier * 0.2, 0.03, matStem, 0, 0.22, 0.08);
      stalk.rotation.x = 0.35 - tier * 0.15;
      stem.add(stalk);
      const blade = new THREE.Mesh(new THREE.SphereGeometry(0.22, 8, 6), tier ? matLeaf : matLeafDark);
      blade.scale.set(0.55, 0.12, 1.45);
      blade.position.set(0, 0.45 + tier * 0.22, 0.28);
      blade.rotation.x = 0.45 - tier * 0.15;
      blade.castShadow = true;
      stem.add(blade);
      p.add(stem);
    }
    group.add(p);
  }
  addPlant(minX + 0.9, minZ + 0.9, 1.1, false);
  addPlant(workDivX - 0.8, minZ + 0.9, 1.0, false);
  addPlant(workDivX + 0.9, minZ + 0.9, 1.1, true);
  addPlant(dormDivX - 4.2, minZ + 0.9, 1.05, true);
  addPlant(dormDivX - 4.4, maxZ - 1.1, 1.1, true);
  // Decorative plants inside Waiting Lounge (top-left above bar, bottom-left below bar, bottom-right corner)
  addPlant(minX + 0.9, bossDivZ + 0.9, 1.05, false);
  addPlant(minX + 0.9, maxZ - 1.0, 1.1, false);
  addPlant(workDivX - 0.9, maxZ - 1.0, 1.05, false);

  function createChair(x: number, z: number, rotY = 0, color = "#1e293b") {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    g.rotation.y = rotY;
    const m = new THREE.MeshStandardMaterial({ color, roughness: 0.65 });
    g.add(roundedBox(0.72, 0.14, 0.72, 0.05, m, 0, 0.48, 0));
    g.add(roundedBox(0.68, 0.72, 0.14, 0.05, m, 0, 0.88, -0.3));
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.42, 12), matMetal);
    stem.position.y = 0.24;
    stem.castShadow = true;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.34, 0.05, 16), matMetal);
    base.position.y = 0.04;
    base.castShadow = true;
    g.add(stem, base);
    group.add(g);
  }

  // ---- Top-Left: Boss & Secretary Room ----
  const shelf = new THREE.Group();
  shelf.position.set(minX + 0.65, 0, minZ + 3.4);
  shelf.add(box(0.6, 2.2, 2.2, matDarkWood, 0, 1.1, 0));
  ["#ef4444", "#3b82f6", "#f59e0b", "#10b981", "#8b5cf6"].forEach((c, i) => {
    shelf.add(box(0.42, 0.35, 0.16, new THREE.MeshStandardMaterial({ color: c }), 0.1, 0.75, -0.7 + i * 0.32));
    shelf.add(box(0.42, 0.35, 0.16, new THREE.MeshStandardMaterial({ color: c }), 0.1, 1.45, 0.6 - i * 0.28));
  });
  group.add(shelf);

  const bossDeskX = minX + 4.6;
  const bossDeskZ = minZ + 3.3;
  const dirDeskGroup = new THREE.Group();
  dirDeskGroup.position.set(bossDeskX, 0, bossDeskZ);
  dirDeskGroup.add(roundedBox(4.0, 0.14, 1.7, 0.05, matDarkWood, 0, 0.82, 0));
  dirDeskGroup.add(roundedBox(0.18, 0.78, 1.4, 0.04, matDarkWood, -1.75, 0.4, 0));
  dirDeskGroup.add(roundedBox(0.18, 0.78, 1.4, 0.04, matDarkWood, 1.75, 0.4, 0));
  dirDeskGroup.add(roundedBox(1.35, 0.72, 0.08, 0.02, matScreen, -0.38, 1.32, -0.4));
  dirDeskGroup.add(roundedBox(0.88, 0.54, 0.08, 0.02, matScreen, 0.86, 1.24, -0.35));
  group.add(dirDeskGroup);
  createChair(bossDeskX, bossDeskZ - 1.25, 0, "#0f172a");
  const bossHome: OfficeFacingPoint = { x: bossDeskX, z: bossDeskZ - 1.25, rot: 0 };
  const bossFront = { x: bossDeskX, z: bossDeskZ + 1.85 };

  // Secretary's own desk & chair rotated 90 deg, flush against right wall facing Boss, clear of doors
  const secDeskX = workDivX - 1.75;
  const secDeskZ = minZ + 3.2;
  const secSeatX = workDivX - 0.72;
  const secSeatZ = secDeskZ;
  const secDesk = new THREE.Group();
  secDesk.position.set(secDeskX, 0, secDeskZ);
  secDesk.rotation.y = -Math.PI / 2;
  secDesk.add(roundedBox(2.2, 0.12, 1.05, 0.05, matWood, 0, 0.78, 0));
  [
    [-0.92, -0.38],
    [-0.92, 0.38],
    [0.92, -0.38],
    [0.92, 0.38],
  ].forEach(([lx, lz]) => {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.76, 10), matMetal);
    leg.position.set(lx, 0.38, lz);
    leg.castShadow = true;
    secDesk.add(leg);
  });
  // Laptop / monitor & folder stack on Secretary desk
  secDesk.add(roundedBox(0.9, 0.54, 0.06, 0.02, matScreen, -0.22, 1.13, 0.12));
  secDesk.add(roundedBox(0.52, 0.04, 0.26, 0.015, matMetal, -0.22, 0.86, -0.16));
  secDesk.add(box(0.34, 0.06, 0.42, new THREE.MeshStandardMaterial({ color: "#fef08a" }), 0.62, 0.87, -0.06));
  secDesk.add(box(0.32, 0.05, 0.4, new THREE.MeshStandardMaterial({ color: "#ffffff" }), 0.64, 0.92, -0.04));
  group.add(secDesk);
  createChair(secSeatX, secSeatZ, -Math.PI / 2, "#be123c");

  const secretaryHome = {
    deskX: secDeskX,
    deskZ: secDeskZ,
    seatX: secSeatX,
    seatZ: secSeatZ,
    rot: -Math.PI / 2,
  };
  const secretaryBossPickup = { x: minX + 7.2, z: minZ + 3.6 };

  // ---- Bottom-Left: Waiting Lounge & Bar Counter ----
  const barX = minX + 2.3;
  const barZ = bossDivZ + 4.2;
  const barGroup = new THREE.Group();
  barGroup.position.set(barX, 0, barZ);
  // Bar counter base & marble countertop
  barGroup.add(roundedBox(0.95, 1.0, 4.2, 0.04, matDarkWood, 0, 0.5, 0));
  barGroup.add(
    roundedBox(1.15, 0.1, 4.4, 0.03, new THREE.MeshStandardMaterial({ color: "#f1f5f9", roughness: 0.25 }), 0.05, 1.04, 0)
  );
  // Espresso / Tea Kettle on bar
  const kettle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.16, 0.19, 0.34, 16),
    new THREE.MeshStandardMaterial({ color: "#cbd5e1", metalness: 0.75, roughness: 0.22 })
  );
  kettle.position.set(0.02, 1.26, -1.15);
  barGroup.add(kettle);
  const kettleLid = new THREE.Mesh(
    new THREE.CylinderGeometry(0.08, 0.14, 0.08, 12),
    new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.4 })
  );
  kettleLid.position.set(0.02, 1.46, -1.15);
  barGroup.add(kettleLid);
  // Pastry jar
  const jar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.18, 0.36, 16),
    new THREE.MeshPhysicalMaterial({ color: "#e0f2fe", transparent: true, opacity: 0.45, roughness: 0.1 })
  );
  jar.position.set(0.08, 1.27, 0.05);
  barGroup.add(jar);
  ["#f59e0b", "#f472b6", "#fde047"].forEach((c, idx) => {
    const pastry = new THREE.Mesh(
      new THREE.SphereGeometry(0.08, 10, 8),
      new THREE.MeshStandardMaterial({ color: c, roughness: 0.7 })
    );
    pastry.position.set(0.05 + (idx % 2) * 0.06, 1.18 + idx * 0.07, 0.03 + (idx - 1) * 0.04);
    barGroup.add(pastry);
  });
  // Cigarette packs display on bar
  barGroup.add(box(0.16, 0.2, 0.1, new THREE.MeshStandardMaterial({ color: "#f8fafc" }), 0.1, 1.19, 1.05));
  barGroup.add(box(0.164, 0.06, 0.104, new THREE.MeshStandardMaterial({ color: "#dc2626" }), 0.1, 1.24, 1.05));
  barGroup.add(box(0.16, 0.2, 0.1, new THREE.MeshStandardMaterial({ color: "#fef3c7" }), 0.12, 1.19, 1.22));
  barGroup.add(box(0.164, 0.06, 0.104, new THREE.MeshStandardMaterial({ color: "#2563eb" }), 0.12, 1.24, 1.22));
  group.add(barGroup);

  // Bar stools on customer side
  [-1.25, 0, 1.25].forEach((sz) => {
    const stool = new THREE.Group();
    stool.position.set(barX + 0.98, 0, barZ + sz);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.64, 12), matMetal);
    leg.position.y = 0.32;
    const base = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.26, 0.04, 14), matMetal);
    base.position.y = 0.02;
    const seat = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.22, 0.09, 16),
      new THREE.MeshStandardMaterial({ color: "#78350f", roughness: 0.65 })
    );
    seat.position.y = 0.66;
    stool.add(leg, base, seat);
    group.add(stool);
  });

  const baristaHome: OfficeFacingPoint = { x: barX - 1.05, z: barZ, rot: Math.PI / 2 };
  const baristaPickup: OfficeFacingPoint = { x: barX + 1.85, z: barZ + 2.6, rot: Math.PI / 2 };
  const baristaTeasePoint: OfficeFacingPoint = { x: barX + 1.75, z: barZ, rot: -Math.PI / 2 };

  // Project Sofas & Tea Tables (1 sofa + 1 tea table per project)
  const loungeGuests: OfficeLoungeGuestSpot[] = [];
  const sofaColors = ["#2563eb", "#0d9488", "#7c3aed", "#db2777", "#ea580c", "#0284c7"];
  projects.forEach((proj, idx) => {
    const col = idx % loungeCols;
    const row = Math.floor(idx / loungeCols);
    const sofaX = minX + 6.6 + col * 4.0;
    const sofaZ = bossDivZ + 2.5 + row * 3.8;
    const sofaMat = new THREE.MeshStandardMaterial({
      color: sofaColors[idx % sofaColors.length],
      roughness: 0.78,
    });
    const cushionMat = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.8 });

    // Sofa facing +z
    const sofa = new THREE.Group();
    sofa.position.set(sofaX, 0, sofaZ);
    sofa.add(roundedBox(2.2, 0.42, 0.95, 0.07, sofaMat, 0, 0.25, 0));
    sofa.add(roundedBox(2.2, 0.78, 0.24, 0.07, sofaMat, 0, 0.68, -0.36));
    sofa.add(roundedBox(0.24, 0.6, 0.95, 0.06, sofaMat, -0.98, 0.48, 0));
    sofa.add(roundedBox(0.24, 0.6, 0.95, 0.06, sofaMat, 0.98, 0.48, 0));
    sofa.add(roundedBox(0.45, 0.3, 0.16, 0.04, cushionMat, -0.58, 0.56, -0.16));
    sofa.add(roundedBox(0.45, 0.3, 0.16, 0.04, cushionMat, 0.58, 0.56, -0.16));
    group.add(sofa);

    // Tea Table in front of sofa
    const tableZ = sofaZ + 1.25;
    const teaTable = new THREE.Group();
    teaTable.position.set(sofaX, 0, tableZ);
    teaTable.add(roundedBox(1.35, 0.08, 0.8, 0.03, matWood, 0, 0.46, 0));
    [
      [-0.55, -0.3],
      [0.55, -0.3],
      [-0.55, 0.3],
      [0.55, 0.3],
    ].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.03, 0.44, 10), matDarkWood);
      leg.position.set(lx, 0.22, lz);
      teaTable.add(leg);
    });
    // Teapot + 2 teacups
    const porcelain = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.22 });
    const teapot = new THREE.Mesh(new THREE.SphereGeometry(0.13, 14, 12), porcelain);
    teapot.scale.set(1, 0.82, 1);
    teapot.position.set(-0.2, 0.59, 0);
    const potLid = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.06, 0.04, 10), porcelain);
    potLid.position.set(-0.2, 0.7, 0);
    const cup1 = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.04, 0.09, 10), porcelain);
    cup1.position.set(0.15, 0.54, -0.08);
    const cup2 = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.04, 0.09, 10), porcelain);
    cup2.position.set(0.32, 0.54, 0.09);
    teaTable.add(teapot, potLid, cup1, cup2);
    group.add(teaTable);

    const seatX = sofaX;
    const seatZ = sofaZ + 0.12;
    const serveX = sofaX + 1.32;
    const serveZ = sofaZ + 1.15;
    loungeGuests.push({
      projectId: proj.id,
      projectName: proj.name,
      seatX,
      seatZ,
      seatRot: 0,
      serveX,
      serveZ,
      serveRot: Math.atan2(seatX - serveX, seatZ - serveZ),
    });
  });

  // ---- Center: Workroom + Canteen Corner ----
  // 1) Water Cooler ("bình nước")
  const waterX = dormDivX - 1.05;
  const waterZ = minZ + 2.4;
  const cooler = new THREE.Group();
  cooler.position.set(waterX, 0, waterZ);
  cooler.rotation.y = -Math.PI / 2;
  cooler.add(box(0.58, 1.05, 0.58, new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.35 }), 0, 0.52, 0));
  cooler.add(box(0.46, 0.28, 0.12, new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.4 }), 0, 0.76, 0.26));
  cooler.add(box(0.06, 0.08, 0.08, new THREE.MeshStandardMaterial({ color: "#ef4444" }), -0.1, 0.82, 0.34));
  cooler.add(box(0.06, 0.08, 0.08, new THREE.MeshStandardMaterial({ color: "#3b82f6" }), 0.1, 0.82, 0.34));
  const jug = new THREE.Mesh(
    new THREE.CylinderGeometry(0.23, 0.23, 0.56, 18),
    new THREE.MeshPhysicalMaterial({ color: "#7dd3fc", transparent: true, opacity: 0.55, roughness: 0.1 })
  );
  jug.position.y = 1.35;
  cooler.add(jug);
  const waterFill = new THREE.Mesh(
    new THREE.CylinderGeometry(0.21, 0.21, 0.36, 16),
    new THREE.MeshPhysicalMaterial({ color: "#0284c7", transparent: true, opacity: 0.5 })
  );
  waterFill.position.y = 1.25;
  cooler.add(waterFill);
  group.add(cooler);

  // 2) Vending Machine ("máy bán hàng tự động")
  const vendX = dormDivX - 1.05;
  const vendZ = minZ + 4.9;
  const vend = new THREE.Group();
  vend.position.set(vendX, 0, vendZ);
  vend.rotation.y = -Math.PI / 2;
  vend.add(roundedBox(1.15, 2.05, 0.82, 0.04, new THREE.MeshStandardMaterial({ color: "#e11d48", roughness: 0.4 }), 0, 1.02, 0));
  // Display window & colorful snack items
  vend.add(box(0.72, 1.1, 0.06, new THREE.MeshStandardMaterial({ color: "#0f172a", roughness: 0.2 }), -0.1, 1.24, 0.39));
  vend.add(
    box(
      0.66,
      1.04,
      0.03,
      new THREE.MeshPhysicalMaterial({ color: "#bae6fd", transparent: true, opacity: 0.35, roughness: 0.1 }),
      -0.1,
      1.24,
      0.42
    )
  );
  const snackColors = ["#facc15", "#38bdf8", "#4ade80", "#fb923c", "#c084fc", "#f43f5e"];
  for (let sr = 0; sr < 3; sr++) {
    for (let sc = 0; sc < 4; sc++) {
      vend.add(
        box(
          0.11,
          0.18,
          0.08,
          new THREE.MeshStandardMaterial({ color: snackColors[(sr * 4 + sc) % snackColors.length] }),
          -0.31 + sc * 0.14,
          1.56 - sr * 0.32,
          0.39,
          false
        )
      );
    }
  }
  // Keypad & pickup slot
  vend.add(box(0.18, 0.36, 0.04, new THREE.MeshStandardMaterial({ color: "#cbd5e1" }), 0.38, 1.25, 0.41));
  vend.add(box(0.68, 0.32, 0.08, new THREE.MeshStandardMaterial({ color: "#1e293b" }), -0.1, 0.36, 0.39));
  group.add(vend);

  // 3) Coffee Maker Counter ("máy pha cafe")
  const coffeeX = dormDivX - 1.1;
  const coffeeZ = minZ + 7.4;
  const coffeeStation = new THREE.Group();
  coffeeStation.position.set(coffeeX, 0, coffeeZ);
  coffeeStation.rotation.y = -Math.PI / 2;
  coffeeStation.add(roundedBox(1.3, 0.9, 0.72, 0.04, matWood, 0, 0.45, 0));
  coffeeStation.add(roundedBox(1.38, 0.08, 0.78, 0.03, matDeskTop, 0, 0.92, 0));
  // Espresso machine body
  coffeeStation.add(roundedBox(0.56, 0.48, 0.42, 0.03, new THREE.MeshStandardMaterial({ color: "#1e293b", metalness: 0.4, roughness: 0.35 }), -0.18, 1.2, -0.05));
  coffeeStation.add(box(0.46, 0.14, 0.1, new THREE.MeshStandardMaterial({ color: "#94a3b8", metalness: 0.7 }), -0.18, 1.18, 0.18));
  // Bean hopper
  const hopper = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.07, 0.2, 12),
    new THREE.MeshPhysicalMaterial({ color: "#451a03", transparent: true, opacity: 0.85 })
  );
  hopper.position.set(-0.18, 1.52, -0.05);
  coffeeStation.add(hopper);
  // Stacked mugs on counter
  const mugA = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.055, 0.12, 10), new THREE.MeshStandardMaterial({ color: "#f8fafc" }));
  mugA.position.set(0.32, 1.02, 0.06);
  const mugB = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.055, 0.12, 10), new THREE.MeshStandardMaterial({ color: "#f97316" }));
  mugB.position.set(0.47, 1.02, -0.04);
  coffeeStation.add(mugA, mugB);
  group.add(coffeeStation);

  const canteen: OfficePositions["canteen"] = {
    water: { x: waterX - 1.1, z: waterZ, rot: Math.PI / 2 },
    vending: { x: vendX - 1.2, z: vendZ, rot: Math.PI / 2 },
    coffee: { x: coffeeX - 1.2, z: coffeeZ, rot: Math.PI / 2 },
  };

  // Workstations (exact museCount) + per-desk screen materials + 6 clear A4 document stacks per desk
  const desks: OfficePositions["desks"] = [];
  const deskStacks: OfficePositions["deskStacks"] = [];
  const deskScreenMaterials: THREE.MeshStandardMaterial[] = [];
  const matStackWhite = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.62 });
  const matStackCream = new THREE.MeshStandardMaterial({ color: "#f1f5f9", roughness: 0.65 });
  const matStackInk = new THREE.MeshStandardMaterial({ color: "#334155", roughness: 0.8 });
  const matStackClip = new THREE.MeshStandardMaterial({ color: "#dc2626", metalness: 0.3, roughness: 0.4 });
  const folderCovers = ["#facc15", "#38bdf8", "#fb923c", "#a78bfa", "#34d399", "#f472b6"].map(
    (c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.65 }),
  );
  const stackOffsets: Array<[number, number, number]> = [
    [-0.95, 0.22, 0.08],
    [-0.95, -0.24, -0.06],
    [-0.62, 0.24, 0.05],
    [0.98, -0.24, -0.07],
    [0.98, 0.22, 0.06],
    [0.64, -0.26, 0.04],
  ];
  for (let i = 0; i < museCount; i++) {
    const col = i % deskCols;
    const row = Math.floor(i / deskCols);
    const dx = workDivX + 3.2 + col * deskStepX;
    const dz = minZ + 4.8 + row * deskStepZ;
    const desk = new THREE.Group();
    desk.position.set(dx, 0, dz);
    desk.add(roundedBox(2.5, 0.12, 1.25, 0.05, matDeskTop, 0, 0.78, 0));
    [
      [-1.08, -0.45],
      [-1.08, 0.45],
      [1.08, -0.45],
      [1.08, 0.45],
    ].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.76, 10), matMetal);
      leg.position.set(lx, 0.38, lz);
      leg.castShadow = true;
      desk.add(leg);
    });

    const deskTex = makeScreenTexture();
    const deskScreenMat = new THREE.MeshStandardMaterial({
      map: deskTex,
      emissiveMap: deskTex,
      emissive: "#ffffff",
      emissiveIntensity: 0.25,
      roughness: 0.2,
    });
    deskScreenMaterials.push(deskScreenMat);
    desk.add(roundedBox(1.1, 0.65, 0.06, 0.02, deskScreenMat, 0, 1.2, -0.25));

    const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.22, 10), matMetal);
    stand.position.set(0, 0.9, -0.25);
    desk.add(stand);
    desk.add(roundedBox(0.65, 0.04, 0.22, 0.015, matMetal, 0, 0.86, 0.18));
    const mug = new THREE.Mesh(
      new THREE.CylinderGeometry(0.075, 0.065, 0.14, 10),
      new THREE.MeshStandardMaterial({ color: row % 2 ? "#f97316" : "#38bdf8" })
    );
    mug.position.set(0.54, 0.91, 0.24);
    desk.add(mug);

    const museStacks: THREE.Group[] = stackOffsets.map(([sx, sz, rotY], si) => {
      const stack = new THREE.Group();
      stack.position.set(sx, 0.84, sz);
      stack.rotation.y = rotY;
      const folderMat = folderCovers[si % folderCovers.length]!;
      // Colored folder jacket base + protruding file tab
      stack.add(box(0.3, 0.024, 0.4, folderMat, 0, 0.012, 0));
      stack.add(box(0.05, 0.024, 0.14, folderMat, 0.165, 0.012, -0.08));
      // Thick staggered A4 white/cream document pages
      stack.add(box(0.27, 0.026, 0.37, matStackWhite, -0.006, 0.037, 0.004));
      stack.add(box(0.27, 0.026, 0.37, matStackCream, 0.008, 0.063, -0.005));
      stack.add(box(0.27, 0.026, 0.37, matStackWhite, -0.004, 0.089, 0.006));
      stack.add(box(0.26, 0.026, 0.36, matStackCream, 0.005, 0.115, -0.004));
      stack.add(box(0.26, 0.024, 0.36, matStackWhite, 0, 0.14, 0));
      // Printed text lines + red binder clip on top page
      stack.add(box(0.18, 0.006, 0.024, matStackInk, -0.01, 0.155, -0.09, false));
      stack.add(box(0.16, 0.006, 0.02, matStackInk, -0.02, 0.155, -0.02, false));
      stack.add(box(0.14, 0.006, 0.02, matStackInk, -0.03, 0.155, 0.05, false));
      stack.add(box(0.08, 0.03, 0.05, matStackClip, 0.08, 0.16, -0.15));
      stack.visible = false;
      desk.add(stack);
      return stack;
    });
    deskStacks.push(museStacks);

    group.add(desk);
    createChair(dx, dz + 1.1, Math.PI, "#2563eb");
    desks.push({ x: dx, z: dz + 1.1 });
  }

  // ---- Right Side: Dormitory (exact museCount single beds) + Restroom ----
  const beds: OfficePositions["beds"] = [];
  const matBedFrame = new THREE.MeshStandardMaterial({ color: "#475569", roughness: 0.6 });
  const matMattress = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.9 });
  const matPillow = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.85 });
  const blanketColors = ["#60a5fa", "#34d399", "#a78bfa", "#f472b6", "#fbbf24"];
  for (let i = 0; i < museCount; i++) {
    const col = i % bedCols;
    const row = Math.floor(i / bedCols);
    const bx = dormDivX + 2.4 + col * bedStepX;
    const bz = minZ + 2.2 + row * bedStepZ;
    const matBlanket = new THREE.MeshStandardMaterial({
      color: blanketColors[i % blanketColors.length],
      roughness: 0.85,
    });
    const bed = new THREE.Group();
    bed.position.set(bx, 0, bz);
    // Narrow single bed (~1.12 width) frame & headboard (at -z)
    bed.add(box(1.12, 0.22, 1.98, matBedFrame, 0, 0.22, 0));
    bed.add(box(1.16, 0.84, 0.11, matBedFrame, 0, 0.44, -0.96));
    // Mattress
    bed.add(roundedBox(1.02, 0.18, 1.84, 0.04, matMattress, 0, 0.42, 0.02));
    // Pillow at headboard (-z)
    bed.add(roundedBox(0.68, 0.13, 0.38, 0.05, matPillow, 0, 0.55, -0.64));
    // Blanket on lower half (+z)
    bed.add(roundedBox(1.04, 0.12, 1.14, 0.04, matBlanket, 0, 0.5, 0.34));
    group.add(bed);
    beds.push({ x: bx, y: 0.36, z: bz + 0.6, rot: 0 });
  }

  // Compact Restroom ("phòng vệ sinh") entered directly from Workroom via doorWorkToRestroom
  const restroomW = Math.min(dormW - 0.3, 4.8);
  const restroomMaxX = dormDivX + restroomW;
  const matRestroomTile = new THREE.MeshStandardMaterial({
    map: makeTileTexture(3, 2),
    roughness: 0.32,
  });
  const restroomFloor = box(restroomW - 0.2, 0.04, 3.45, matRestroomTile, dormDivX + restroomW / 2, 0.022, maxZ - 1.8, false);
  restroomFloor.receiveShadow = true;
  group.add(restroomFloor);

  const matRestroomWall = new THREE.MeshStandardMaterial({ color: "#e2e8f0", roughness: 0.55 });
  // Solid divider between Dormitory beds and Restroom + compact side wall
  group.add(box(restroomW, 2.3, 0.12, matRestroomWall, dormDivX + restroomW / 2, 1.15, restroomZ));
  group.add(box(0.12, 2.3, 3.6, matRestroomWall, restroomMaxX, 1.15, restroomZ + 1.8));

  const matCeramic = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.18, metalness: 0.05 });
  const matChrome = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.2, metalness: 0.85 });

  // Ceramic toilet (tank + bowl + lid)
  const toiletX = restroomMaxX - 0.85;
  const toiletZ = restroomZ + 0.72;
  const toilet = new THREE.Group();
  toilet.position.set(toiletX, 0, toiletZ);
  const toiletBase = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 0.34, 16), matCeramic);
  toiletBase.position.set(0, 0.17, 0.06);
  toiletBase.castShadow = true;
  const toiletBowl = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.22, 0.2, 18), matCeramic);
  toiletBowl.position.set(0, 0.4, 0.08);
  toiletBowl.castShadow = true;
  const toiletRim = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.045, 10, 20), matCeramic);
  toiletRim.rotation.x = Math.PI / 2;
  toiletRim.position.set(0, 0.51, 0.08);
  const toiletLid = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.04, 18), matCeramic);
  toiletLid.position.set(0, 0.54, 0.08);
  const toiletTank = roundedBox(0.52, 0.46, 0.22, 0.04, matCeramic, 0, 0.65, -0.2);
  const flushBtn = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.03, 12), matChrome);
  flushBtn.position.set(0, 0.89, -0.2);
  toilet.add(toiletBase, toiletBowl, toiletRim, toiletLid, toiletTank, flushBtn);
  group.add(toilet);

  // Sink vanity + mirror
  const sinkX = dormDivX + 2.05;
  const sinkZ = restroomZ + 0.62;
  const vanity = new THREE.Group();
  vanity.position.set(sinkX, 0, sinkZ);
  vanity.add(roundedBox(1.0, 0.76, 0.56, 0.03, new THREE.MeshStandardMaterial({ color: "#94a3b8", roughness: 0.55 }), 0, 0.38, 0));
  vanity.add(roundedBox(1.06, 0.08, 0.62, 0.02, matCeramic, 0, 0.8, 0));
  const basin = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.15, 0.1, 18), new THREE.MeshStandardMaterial({ color: "#e0f2fe", roughness: 0.15 }));
  basin.position.set(0, 0.84, 0.04);
  const faucetPost = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.22, 10), matChrome);
  faucetPost.position.set(0, 0.94, -0.18);
  const faucetSpout = box(0.04, 0.03, 0.15, matChrome, 0, 1.04, -0.11);
  vanity.add(basin, faucetPost, faucetSpout);
  // Mirror mounted on divider wall above vanity
  vanity.add(box(0.86, 0.88, 0.05, matMetal, 0, 1.58, -0.52));
  vanity.add(box(0.78, 0.8, 0.03, new THREE.MeshStandardMaterial({ color: "#e0f2fe", metalness: 0.85, roughness: 0.08 }), 0, 1.58, -0.49, false));
  group.add(vanity);

  // Small bath mat in front of sink vanity
  const bathMat = box(0.88, 0.025, 0.48, new THREE.MeshStandardMaterial({ color: "#93c5fd", roughness: 0.95 }), sinkX, 0.045, restroomZ + 1.35, false);
  group.add(bathMat);

  const restroom: OfficePositions["restroom"] = {
    toilet: { x: toiletX, z: restroomZ + 1.38, rot: 0 },
    sink: { x: sinkX, z: restroomZ + 1.42, rot: Math.PI },
    bounds: { minX: dormDivX, maxX: restroomMaxX, minZ: restroomZ, maxZ },
  };

  // ---- Front-Center: Entrance Door & Guard Chair ----
  const entranceX = Math.max(workDivX + 3.0, Math.min(dormDivX - 3.0, 0));
  const entranceZ = maxZ - 0.15;
  group.add(box(2.6, 2.8, 0.15, matGlass, entranceX, 1.4, entranceZ));
  const guardHome: OfficeFacingPoint = { x: entranceX - 2.0, z: maxZ - 1.4, rot: Math.PI / 4 };
  createChair(guardHome.x, guardHome.z, guardHome.rot, "#1e3a8a");
  const sneakPoint = { x: entranceX, z: maxZ - 1.2 };

  scene.add(group);

  return {
    group,
    positions: {
      bounds: {
        minX,
        maxX,
        minZ,
        maxZ,
        width: officeW,
        depth: officeD,
        centerX: 0,
        centerZ: 0,
        maxCameraDist: Math.max(48, Math.hypot(officeW, officeD) * 1.15),
      },
      workDivX,
      dormDivX,
      bossDivZ,
      doorBossToWork,
      doorBossToLounge,
      doorWorkToBoss,
      doorLoungeToWork,
      doorWorkToLounge,
      doorWorkToDorm,
      doorDormToWork,
      doorWorkToRestroom,
      doorRestroomToWork,
      bossHome,
      bossFront,
      secretaryBossPickup,
      secretaryHome,
      baristaHome,
      baristaPickup,
      baristaTeasePoint,
      loungeGuests,
      canteen,
      restroom,
      guardHome,
      sneakPoint,
      workAisleZ: minZ + 7.2,
      workLeftAisleX: workDivX + 1.25,
      loungeAisleX,
      desks,
      deskStacks,
      deskScreenMaterials,
      beds,
      plants,
      windows,
    },
  };
}
