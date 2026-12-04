import * as THREE from "three";

export interface OfficePositions {
  desks: Array<{ x: number; z: number }>;
  meetingSeats: Array<{ x: number; z: number; rot: number }>;
  beds: Array<{ x: number; y: number; z: number }>;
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
    ctx.moveTo(0, 155); ctx.quadraticCurveTo(240, 205, 512, 160);
    ctx.lineTo(512, 192); ctx.lineTo(0, 192); ctx.fill();
  } else if (kind === 1) {
    ctx.fillStyle = "#526370";
    ctx.fillRect(0, 159, 512, 33);
    for (let i = 0; i < 9; i++) {
      const height = 48 + (i * 29 % 71);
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
    ctx.lineTo(512, 192); ctx.lineTo(0, 192); ctx.fill();
    ctx.fillStyle = kind === 2 ? "#bad46a" : "#437d66";
    ctx.beginPath();
    ctx.moveTo(0, 165);
    for (let x = 0; x <= 512; x += 16) ctx.lineTo(x, 151 - Math.sin(x / 95 + 2) * 19);
    ctx.lineTo(512, 192); ctx.lineTo(0, 192); ctx.fill();
    if (kind === 2) {
      ctx.fillStyle = "#fff2d9"; ctx.fillRect(310, 126, 54, 35);
      ctx.fillStyle = "#d8655b"; ctx.beginPath();
      ctx.moveTo(302, 126); ctx.lineTo(337, 103); ctx.lineTo(372, 126); ctx.fill();
    }
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeWoodTexture(): THREE.CanvasTexture {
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
  tex.repeat.set(7, 4.5);
  return tex;
}

function makeScreenTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 160;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, 256, 160);
  ctx.fillStyle = "#1e293b";
  ctx.fillRect(0, 0, 256, 20);
  const colors = ["#38bdf8", "#4ade80", "#facc15", "#c084fc", "#94a3b8"];
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = colors[i % colors.length];
    ctx.fillRect(14, 30 + i * 14, 40 + ((i * 37) % 140), 6);
  }
  return new THREE.CanvasTexture(c);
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

export function buildOfficeEnvironment(scene: THREE.Scene): OfficePositions {
  const matFloor = new THREE.MeshStandardMaterial({ map: makeWoodTexture(), roughness: 0.48, metalness: 0.05 });
  const matCarpet = new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.9 });
  const matDormFloor = new THREE.MeshStandardMaterial({ color: "#e2e8f0", roughness: 0.85 });
  const matWall = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.82 });
  const matGlass = new THREE.MeshPhysicalMaterial({
    color: "#bae6fd",
    transparent: true,
    opacity: 0.32,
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
  const floor = box(32, 0.4, 20, matFloor, 0, -0.2, 0, false);
  floor.receiveShadow = true;
  scene.add(floor);

  // Zone carpets
  const meetCarpet = box(10, 0.04, 6.2, matCarpet, -10.5, 0.02, -0.2, false);
  meetCarpet.receiveShadow = true;
  scene.add(meetCarpet);

  const dormCarpet = box(10, 0.04, 6.2, matDormFloor, -10.5, 0.02, 6.6, false);
  dormCarpet.receiveShadow = true;
  scene.add(dormCarpet);

  scene.add(box(6.4, 0.04, 4.6, new THREE.MeshStandardMaterial({ color: "#94a3b8", roughness: 0.9 }), -10.5, 0.02, -6.7, false));

  // Walls & Baseboard
  scene.add(box(32.4, 3.2, 0.3, matWall, 0, 1.6, -10.0));
  scene.add(box(0.3, 3.2, 20.2, matWall, -16.0, 1.6, 0));
  scene.add(box(32.2, 0.16, 0.06, matDarkWood, 0, 0.08, -9.83, false));
  scene.add(box(0.06, 0.16, 20.0, matDarkWood, -15.83, 0.08, 0, false));

  // Panoramic Windows
  const matWinFrame = new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.35, metalness: 0.7 });
  const matWinGlass = new THREE.MeshPhysicalMaterial({ color: "#e0f2fe", transparent: true, opacity: 0.25, roughness: 0.05, metalness: 0.1 });
  const windows: OfficePositions["windows"] = [];
  const scenery = Array.from({ length: 4 }, (_, i) => makeScenery(i));
  [-1.5, 4.5, 10.5].forEach((wx, index) => {
    const wg = new THREE.Group();
    wg.position.set(wx, 1.85, -9.85);
    wg.add(box(4.8, 1.95, 0.14, matWinFrame, 0, 0, 0));
    const view = new THREE.Mesh(new THREE.PlaneGeometry(4.5, 1.72),
      new THREE.MeshBasicMaterial({ map: scenery[index], side: THREE.DoubleSide }));
    view.position.z = 0.08;
    view.userData.scenery = scenery;
    wg.add(view);
    windows.push({ x: wx, z: -8.5, view });
    wg.add(box(0.08, 1.75, 0.16, matWinFrame, -0.75, 0, 0.13));
    wg.add(box(0.08, 1.75, 0.16, matWinFrame, 0.75, 0, 0.13));
    wg.add(box(4.95, 0.08, 0.28, matWall, 0, -0.98, 0.08));
    wg.add(box(4.5, 1.72, 0.03, matWinGlass, 0, 0, 0.1, false));
    scene.add(wg);
  });

  // Glass partitions
  scene.add(box(0.12, 2.6, 8.5, matGlass, -5.2, 1.3, -5.6));
  scene.add(box(0.12, 2.6, 7.5, matGlass, -5.2, 1.3, 6.1));

  // Whiteboard
  scene.add(box(0.1, 1.6, 3.4, new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.3 }), -15.8, 1.85, -0.2));
  scene.add(box(0.12, 0.5, 0.3, new THREE.MeshStandardMaterial({ color: "#3b82f6" }), -15.76, 1.6, -1.0));
  scene.add(box(0.12, 0.85, 0.3, new THREE.MeshStandardMaterial({ color: "#10b981" }), -15.76, 1.78, -0.5));
  scene.add(box(0.12, 0.65, 0.3, new THREE.MeshStandardMaterial({ color: "#f59e0b" }), -15.76, 1.68, 0.0));

  // Plants
  const matPot = new THREE.MeshStandardMaterial({ color: "#e2e8f0", roughness: 0.45 });
  const matSoil = new THREE.MeshStandardMaterial({ color: "#3e2723", roughness: 0.95 });
  const matStem = new THREE.MeshStandardMaterial({ color: "#365314", roughness: 0.8 });
  const matLeaf = new THREE.MeshStandardMaterial({ color: "#16a34a", roughness: 0.5, side: THREE.DoubleSide });
  const matLeafDark = new THREE.MeshStandardMaterial({ color: "#15803d", roughness: 0.55, side: THREE.DoubleSide });
  const plants: OfficePositions["plants"] = [];
  function addPlant(x: number, z: number, scale = 1) {
    plants.push({ x, z });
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
    scene.add(p);
  }
  addPlant(-15.1, -9.0, 1.15);
  addPlant(-6.0, -9.0, 1.0);
  addPlant(-4.4, -9.0, 1.1);
  addPlant(14.8, -9.0, 1.2);
  addPlant(14.8, 7.6, 1.1);
  addPlant(-15.1, 2.5, 0.95);

  // Water Cooler
  const cooler = new THREE.Group();
  cooler.position.set(14.8, 0, -2.5);
  cooler.rotation.y = -Math.PI / 2;
  cooler.add(box(0.58, 1.05, 0.58, new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.35 }), 0, 0.52, 0));
  cooler.add(box(0.46, 0.28, 0.12, new THREE.MeshStandardMaterial({ color: "#cbd5e1", roughness: 0.4 }), 0, 0.76, 0.26));
  cooler.add(box(0.06, 0.08, 0.08, new THREE.MeshStandardMaterial({ color: "#ef4444" }), -0.1, 0.82, 0.34));
  cooler.add(box(0.06, 0.08, 0.08, new THREE.MeshStandardMaterial({ color: "#3b82f6" }), 0.1, 0.82, 0.34));
  const jug = new THREE.Mesh(new THREE.CylinderGeometry(0.23, 0.23, 0.56, 18), new THREE.MeshPhysicalMaterial({ color: "#7dd3fc", transparent: true, opacity: 0.55, roughness: 0.1 }));
  jug.position.y = 1.35;
  cooler.add(jug);
  const waterFill = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.21, 0.36, 16), new THREE.MeshPhysicalMaterial({ color: "#0284c7", transparent: true, opacity: 0.5 }));
  waterFill.position.y = 1.25;
  cooler.add(waterFill);
  scene.add(cooler);

  // Bookshelf
  const shelf = new THREE.Group();
  shelf.position.set(-15.3, 0, -6.5);
  shelf.add(box(0.6, 2.2, 2.2, matDarkWood, 0, 1.1, 0));
  ["#ef4444", "#3b82f6", "#f59e0b", "#10b981", "#8b5cf6"].forEach((c, i) => {
    shelf.add(box(0.42, 0.35, 0.16, new THREE.MeshStandardMaterial({ color: c }), 0.1, 0.75, -0.7 + i * 0.32));
    shelf.add(box(0.42, 0.35, 0.16, new THREE.MeshStandardMaterial({ color: c }), 0.1, 1.45, 0.6 - i * 0.28));
  });
  scene.add(shelf);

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
    scene.add(g);
  }

  // Director Desk & Chair
  const dirDeskGroup = new THREE.Group();
  dirDeskGroup.position.set(-10.5, 0, -6.5);
  dirDeskGroup.add(roundedBox(4.2, 0.14, 1.8, 0.05, matDarkWood, 0, 0.82, 0));
  dirDeskGroup.add(roundedBox(0.18, 0.78, 1.5, 0.04, matDarkWood, -1.85, 0.4, 0));
  dirDeskGroup.add(roundedBox(0.18, 0.78, 1.5, 0.04, matDarkWood, 1.85, 0.4, 0));
  dirDeskGroup.add(roundedBox(1.4, 0.75, 0.08, 0.02, matScreen, -0.4, 1.35, -0.45));
  dirDeskGroup.add(roundedBox(0.9, 0.55, 0.08, 0.02, matScreen, 0.9, 1.25, -0.4));
  scene.add(dirDeskGroup);
  createChair(-10.5, -7.8, 0, "#0f172a");

  // Meeting Table & Chairs
  const meetTable = new THREE.Group();
  meetTable.position.set(-10.5, 0, -0.2);
  meetTable.add(roundedBox(6.2, 0.14, 2.4, 0.06, matWood, 0, 0.8, 0));
  [-2.4, 2.4].forEach((lx) => {
    [-0.7, 0.7].forEach((lz) => {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.06, 0.78, 12), matMetal);
      leg.position.set(lx, 0.39, lz);
      leg.castShadow = true;
      meetTable.add(leg);
    });
  });
  scene.add(meetTable);

  const meetingSeats: OfficePositions["meetingSeats"] = [];
  for (let i = 0; i < 5; i++) {
    const x = -12.9 + i * 1.2;
    createChair(x, -1.8, 0, "#334155");
    meetingSeats.push({ x, z: -1.8, rot: 0 });
    createChair(x, 1.4, Math.PI, "#334155");
    meetingSeats.push({ x, z: 1.4, rot: Math.PI });
  }
  createChair(-14.1, -0.2, Math.PI / 2, "#334155");
  meetingSeats.push({ x: -14.1, z: -0.2, rot: Math.PI / 2 });
  createChair(-6.9, -0.2, -Math.PI / 2, "#334155");
  meetingSeats.push({ x: -6.9, z: -0.2, rot: -Math.PI / 2 });

  // Dormitory (6 bunk beds = 12 beds)
  const beds: OfficePositions["beds"] = [];
  const matBedFrame = new THREE.MeshStandardMaterial({ color: "#475569", roughness: 0.6 });
  const matMattress = new THREE.MeshStandardMaterial({ color: "#f8fafc", roughness: 0.9 });
  const matBlanket = new THREE.MeshStandardMaterial({ color: "#60a5fa", roughness: 0.85 });
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 3; c++) {
      const bx = -13.6 + c * 3.0;
      const bz = 5.1 + r * 3.0;
      const bunk = new THREE.Group();
      bunk.position.set(bx, 0, bz);
      bunk.add(box(0.1, 2.1, 0.1, matBedFrame, -1.0, 1.05, -0.55));
      bunk.add(box(0.1, 2.1, 0.1, matBedFrame, 1.0, 1.05, -0.55));
      bunk.add(box(0.1, 2.1, 0.1, matBedFrame, -1.0, 1.05, 0.55));
      bunk.add(box(0.1, 2.1, 0.1, matBedFrame, 1.0, 1.05, 0.55));
      bunk.add(box(1.9, 0.18, 1.0, matMattress, 0, 0.45, 0));
      bunk.add(box(1.2, 0.2, 0.96, matBlanket, 0.3, 0.48, 0));
      bunk.add(box(1.9, 0.18, 1.0, matMattress, 0, 1.45, 0));
      bunk.add(box(1.2, 0.2, 0.96, matBlanket, 0.3, 1.48, 0));
      scene.add(bunk);
      beds.push({ x: bx + 0.62, y: 0.55, z: bz });
      beds.push({ x: bx + 0.62, y: 1.55, z: bz });
    }
  }

  // 12 Workstations
  const desks: OfficePositions["desks"] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      const dx = -1.2 + c * 4.4;
      const dz = -6.0 + r * 5.2;
      const desk = new THREE.Group();
      desk.position.set(dx, 0, dz);
      desk.add(roundedBox(2.6, 0.12, 1.3, 0.05, matDeskTop, 0, 0.78, 0));
      [
        [-1.12, -0.45],
        [-1.12, 0.45],
        [1.12, -0.45],
        [1.12, 0.45],
      ].forEach(([lx, lz]) => {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.76, 10), matMetal);
        leg.position.set(lx, 0.38, lz);
        leg.castShadow = true;
        desk.add(leg);
      });
      desk.add(roundedBox(1.1, 0.65, 0.06, 0.02, matScreen, 0, 1.2, -0.25));
      const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.22, 10), matMetal);
      stand.position.set(0, 0.9, -0.25);
      desk.add(stand);
      desk.add(roundedBox(0.65, 0.04, 0.22, 0.015, matMetal, 0, 0.86, 0.18));
      const mug = new THREE.Mesh(
        new THREE.CylinderGeometry(0.08, 0.07, 0.14, 10),
        new THREE.MeshStandardMaterial({ color: r % 2 ? "#f97316" : "#38bdf8" })
      );
      mug.position.set(0.75, 0.91, 0.2);
      desk.add(mug);
      scene.add(desk);
      createChair(dx, dz + 1.1, Math.PI, "#2563eb");
      desks.push({ x: dx, z: dz + 1.1 });
    }
  }

  // Entrance Door & Guard Stool
  scene.add(box(2.4, 2.8, 0.15, matGlass, 13.5, 1.4, 9.8));
  createChair(11.6, 8.6, -Math.PI / 4, "#1e3a8a");

  return { desks, meetingSeats, beds, plants, windows };
}
