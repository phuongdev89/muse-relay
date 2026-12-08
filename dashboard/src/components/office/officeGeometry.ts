import * as THREE from "three";

export const DOOR_WAYPOINT = new THREE.Vector3(-3.0, 0, 0.5);
export const DIRECTOR_DESK_POS = new THREE.Vector3(-8.2, 0, -4.5);
export const DIRECTOR_SEAT_POS = new THREE.Vector3(-8.2, 0, -5.4);
export const PRESENTING_POS = new THREE.Vector3(-6.6, 0, -3.4);

export function getDeskPosition(slot: number): THREE.Vector3 {
  const col = slot % 3;
  const row = Math.floor(slot / 3);
  return new THREE.Vector3(1.5 + col * 3.4, 0, -4.2 + row * 3.6);
}

export function getDeskSeatPosition(slot: number): THREE.Vector3 {
  const desk = getDeskPosition(slot);
  return new THREE.Vector3(desk.x, 0, desk.z + 0.95);
}

export function getBunkPosition(slot: number): THREE.Vector3 {
  const bunkIdx = Math.floor(slot / 2);
  const col = bunkIdx % 2;
  const row = Math.floor(bunkIdx / 2);
  return new THREE.Vector3(2.2 + col * 3.8, 0, 5.2 + row * 2.4);
}

export function getBunkSleepPosition(slot: number): THREE.Vector3 {
  const base = getBunkPosition(slot);
  const isTop = slot % 2 === 1;
  return new THREE.Vector3(base.x, isTop ? 1.45 : 0.45, base.z);
}

export function getMeetingSeatPosition(index: number): THREE.Vector3 {
  const side = index % 2 === 0 ? -1 : 1;
  const row = Math.floor(index / 2);
  return new THREE.Vector3(-8.2 + side * 1.45, 0, -0.8 + row * 1.35);
}

export interface OfficeEnvironmentHandle {
  updateLedScoreboard: (stats: {
    working: number;
    sleeping: number;
    idle: number;
    needsApproval: number;
    rejected: number;
  }) => void;
  updateDocStack: (count: number) => void;
}

export function buildOfficeEnvironment(scene: THREE.Scene): OfficeEnvironmentHandle {
  // Floor
  const floorGeo = new THREE.PlaneGeometry(28, 20);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0x0b1020,
    roughness: 0.85,
    metalness: 0.2,
  });
  const floor = new THREE.Mesh(floorGeo, floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const grid = new THREE.GridHelper(28, 28, 0x1e3a5f, 0x111c33);
  grid.position.y = 0.01;
  scene.add(grid);

  // ---- 1. MEETING ROOM (Left: x < -3) ----
  const glassMat = new THREE.MeshStandardMaterial({
    color: 0x1e40af,
    transparent: true,
    opacity: 0.22,
    roughness: 0.1,
    metalness: 0.6,
  });
  const neonEdgeMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });

  // Partition wall at x = -3 with doorway gap around z = 0.5
  const wallNorth = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.8, 7.2), glassMat);
  wallNorth.position.set(-3, 1.4, -4.6);
  scene.add(wallNorth);
  const edgeNorth = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.08, 7.2), neonEdgeMat);
  edgeNorth.position.set(-3, 2.8, -4.6);
  scene.add(edgeNorth);

  const wallSouth = new THREE.Mesh(new THREE.BoxGeometry(0.14, 2.8, 5.4), glassMat);
  wallSouth.position.set(-3, 1.4, 5.0);
  scene.add(wallSouth);
  const edgeSouth = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.08, 5.4), neonEdgeMat);
  edgeSouth.position.set(-3, 2.8, 5.0);
  scene.add(edgeSouth);

  // Director's Desk
  const dirDesk = new THREE.Mesh(
    new THREE.BoxGeometry(2.6, 0.78, 1.1),
    new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.4, metalness: 0.5 }),
  );
  dirDesk.position.set(DIRECTOR_DESK_POS.x, 0.39, DIRECTOR_DESK_POS.z);
  dirDesk.castShadow = true;
  dirDesk.receiveShadow = true;
  scene.add(dirDesk);

  // Director Monitor
  const dirMonitor = new THREE.Mesh(
    new THREE.BoxGeometry(0.95, 0.55, 0.06),
    new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: 0x0284c7, emissiveIntensity: 0.6 }),
  );
  dirMonitor.position.set(DIRECTOR_DESK_POS.x, 1.08, DIRECTOR_DESK_POS.z - 0.2);
  scene.add(dirMonitor);

  // Approved Document Stack on Director's Desk
  const docStackGroup = new THREE.Group();
  docStackGroup.position.set(DIRECTOR_DESK_POS.x + 0.85, 0.79, DIRECTOR_DESK_POS.z + 0.15);
  scene.add(docStackGroup);

  const updateDocStack = (count: number) => {
    while (docStackGroup.children.length > 0) {
      docStackGroup.remove(docStackGroup.children[0]);
    }
    const visible = Math.min(Math.max(count, 0), 14);
    for (let i = 0; i < visible; i++) {
      const sheet = new THREE.Mesh(
        new THREE.BoxGeometry(0.36, 0.04, 0.26),
        new THREE.MeshStandardMaterial({
          color: i % 2 === 0 ? 0xf8fafc : 0xe2e8f0,
          emissive: 0x10b981,
          emissiveIntensity: 0.15,
        }),
      );
      sheet.position.y = i * 0.045;
      sheet.rotation.y = (i % 3 - 1) * 0.08;
      docStackGroup.add(sheet);
    }
  };

  // Long Meeting Table
  const meetTable = new THREE.Mesh(
    new THREE.BoxGeometry(1.6, 0.75, 5.2),
    new THREE.MeshStandardMaterial({ color: 0x172554, roughness: 0.35, metalness: 0.4 }),
  );
  meetTable.position.set(-8.2, 0.375, 1.2);
  meetTable.castShadow = true;
  scene.add(meetTable);

  // Meeting chairs
  for (let i = 0; i < 6; i++) {
    const pos = getMeetingSeatPosition(i);
    const chair = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.45, 0.5),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    chair.position.set(pos.x, 0.225, pos.z);
    scene.add(chair);
  }

  // ---- 2. MAIN WORKROOM (Right-North) ----
  const deskMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.5 });
  const monitorMat = new THREE.MeshStandardMaterial({
    color: 0x0f172a,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.35,
  });
  for (let slot = 0; slot < 6; slot++) {
    const dPos = getDeskPosition(slot);
    const desk = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.74, 0.85), deskMat);
    desk.position.set(dPos.x, 0.37, dPos.z);
    desk.castShadow = true;
    desk.receiveShadow = true;
    scene.add(desk);

    const mon = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.48, 0.05), monitorMat);
    mon.position.set(dPos.x, 1.0, dPos.z - 0.18);
    scene.add(mon);

    const chair = new THREE.Mesh(
      new THREE.BoxGeometry(0.52, 0.45, 0.52),
      new THREE.MeshStandardMaterial({ color: 0x334155 }),
    );
    chair.position.set(dPos.x, 0.225, dPos.z + 0.85);
    scene.add(chair);
  }

  // Server Racks
  for (let i = 0; i < 2; i++) {
    const rack = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 2.2, 0.9),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, emissive: 0x0ea5e9, emissiveIntensity: 0.18 }),
    );
    rack.position.set(11.5, 1.1, -5.5 + i * 1.4);
    rack.castShadow = true;
    scene.add(rack);
  }

  // Sofa & Plant
  const sofa = new THREE.Mesh(
    new THREE.BoxGeometry(2.2, 0.55, 0.9),
    new THREE.MeshStandardMaterial({ color: 0x312e81 }),
  );
  sofa.position.set(10.8, 0.275, 1.5);
  scene.add(sofa);

  const pot = new THREE.Mesh(
    new THREE.CylinderGeometry(0.3, 0.24, 0.45, 8),
    new THREE.MeshStandardMaterial({ color: 0x78350f }),
  );
  pot.position.set(11.5, 0.225, 3.2);
  scene.add(pot);
  const leaves = new THREE.Mesh(
    new THREE.DodecahedronGeometry(0.48, 0),
    new THREE.MeshStandardMaterial({ color: 0x15803d }),
  );
  leaves.position.set(11.5, 0.8, 3.2);
  scene.add(leaves);

  // LED Wall Scoreboard
  const ledCanvas = document.createElement("canvas");
  ledCanvas.width = 512;
  ledCanvas.height = 128;
  const ledTexture = new THREE.CanvasTexture(ledCanvas);
  const ledMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(6.4, 1.6),
    new THREE.MeshBasicMaterial({ map: ledTexture }),
  );
  ledMesh.position.set(5.0, 2.5, -8.8);
  scene.add(ledMesh);

  const updateLedScoreboard = (stats: {
    working: number;
    sleeping: number;
    idle: number;
    needsApproval: number;
    rejected: number;
  }) => {
    const ctx = ledCanvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#050b18";
    ctx.fillRect(0, 0, 512, 128);
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 504, 120);

    ctx.font = "bold 20px monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.fillText("AGENT OFFICE 3D · LIVE TELEMETRY", 20, 34);

    ctx.font = "bold 24px monospace";
    ctx.fillStyle = "#38bdf8";
    ctx.fillText(`WORK:${stats.working}`, 20, 82);
    ctx.fillStyle = "#64748b";
    ctx.fillText(`SLEEP:${stats.sleeping}`, 135, 82);
    ctx.fillStyle = "#22c55e";
    ctx.fillText(`IDLE:${stats.idle}`, 265, 82);
    ctx.fillStyle = "#f59e0b";
    ctx.fillText(`WAIT:${stats.needsApproval}`, 375, 82);
    ledTexture.needsUpdate = true;
  };

  // ---- 3. BUNK BED ZONE (Right-South) ----
  const bunkFrameMat = new THREE.MeshStandardMaterial({ color: 0x475569, metalness: 0.5 });
  const mattressMat = new THREE.MeshStandardMaterial({ color: 0x1e3a8a, roughness: 0.8 });
  for (let b = 0; b < 4; b++) {
    const pos = getBunkPosition(b * 2);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(2.1, 1.9, 1.05), bunkFrameMat);
    frame.position.set(pos.x, 0.95, pos.z);
    frame.castShadow = true;
    scene.add(frame);

    const mBottom = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.18, 0.92), mattressMat);
    mBottom.position.set(pos.x, 0.42, pos.z);
    scene.add(mBottom);

    const mTop = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.18, 0.92), mattressMat);
    mTop.position.set(pos.x, 1.42, pos.z);
    scene.add(mTop);
  }

  return { updateLedScoreboard, updateDocStack };
}

export type AvatarMood = "neutral" | "happy" | "sad" | "sleeping";

export interface AvatarRig {
  group: THREE.Group;
  setMood: (mood: AvatarMood) => void;
  setHoldingDoc: (holding: boolean, glowing?: boolean) => void;
  setHighlightRing: (colorHex: number | null) => void;
  animate: (time: number, state: "sleeping" | "idle_awake" | "working" | "presenting" | "briefing", mood: AvatarMood) => void;
}

export function createAvatarMesh(colorHex: string, isDirector = false): AvatarRig {
  const group = new THREE.Group();
  const bodyColor = new THREE.Color(colorHex || (isDirector ? "#f59e0b" : "#38bdf8"));

  // Torso
  const torso = new THREE.Mesh(
    new THREE.BoxGeometry(0.54, 0.68, 0.32),
    new THREE.MeshStandardMaterial({ color: bodyColor, roughness: 0.5 }),
  );
  torso.position.y = 0.88;
  torso.castShadow = true;
  group.add(torso);

  // Head + Dynamic Face Texture
  const faceCanvas = document.createElement("canvas");
  faceCanvas.width = 64;
  faceCanvas.height = 64;
  const faceTex = new THREE.CanvasTexture(faceCanvas);

  const headMat = new THREE.MeshStandardMaterial({ color: 0xfde68a, roughness: 0.6 });
  const faceMat = new THREE.MeshBasicMaterial({ map: faceTex });
  const head = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.46, 0.46), [
    headMat,
    headMat,
    headMat,
    headMat,
    faceMat,
    headMat,
  ]);
  head.position.y = 1.48;
  head.castShadow = true;
  group.add(head);

  // Director Crown
  if (isDirector) {
    const crown = new THREE.Mesh(
      new THREE.ConeGeometry(0.18, 0.22, 4),
      new THREE.MeshStandardMaterial({ color: 0xfbbf24, emissive: 0xd97706, emissiveIntensity: 0.4 }),
    );
    crown.position.y = 1.82;
    group.add(crown);
  }

  // Arms
  const armGeo = new THREE.BoxGeometry(0.16, 0.5, 0.16);
  const armMat = new THREE.MeshStandardMaterial({ color: bodyColor });
  const leftArm = new THREE.Mesh(armGeo, armMat);
  leftArm.position.set(-0.36, 0.9, 0);
  group.add(leftArm);

  const rightArm = new THREE.Mesh(armGeo, armMat);
  rightArm.position.set(0.36, 0.9, 0);
  group.add(rightArm);

  // Held Document Prop
  const docProp = new THREE.Mesh(
    new THREE.BoxGeometry(0.34, 0.05, 0.26),
    new THREE.MeshStandardMaterial({ color: 0xf8fafc, emissive: 0x38bdf8, emissiveIntensity: 0.4 }),
  );
  docProp.position.set(0.28, 0.95, 0.36);
  docProp.visible = false;
  group.add(docProp);

  // Highlight Ring
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(0.45, 0.58, 24),
    new THREE.MeshBasicMaterial({ color: 0xf59e0b, side: THREE.DoubleSide }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = 0.03;
  ring.visible = false;
  group.add(ring);

  // Zzz Sprite
  const zCanvas = document.createElement("canvas");
  zCanvas.width = 64;
  zCanvas.height = 64;
  const zCtx = zCanvas.getContext("2d");
  if (zCtx) {
    zCtx.font = "bold 28px sans-serif";
    zCtx.fillStyle = "#93c5fd";
    zCtx.fillText("Zzz", 6, 42);
  }
  const zzzSprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(zCanvas), transparent: true }),
  );
  zzzSprite.position.set(0.4, 2.0, 0);
  zzzSprite.scale.set(0.65, 0.65, 0.65);
  zzzSprite.visible = false;
  group.add(zzzSprite);

  let lastMood: AvatarMood | null = null;
  const setMood = (mood: AvatarMood) => {
    if (mood === lastMood) return;
    lastMood = mood;
    const ctx = faceCanvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#fde68a";
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = "#0f172a";
    ctx.strokeStyle = "#0f172a";
    ctx.lineWidth = 4;

    if (mood === "sleeping") {
      ctx.fillRect(14, 24, 12, 3);
      ctx.fillRect(38, 24, 12, 3);
      ctx.beginPath();
      ctx.arc(32, 44, 5, 0, Math.PI * 2);
      ctx.stroke();
    } else if (mood === "happy") {
      ctx.fillRect(16, 20, 8, 8);
      ctx.fillRect(40, 20, 8, 8);
      ctx.beginPath();
      ctx.arc(32, 38, 12, 0.1 * Math.PI, 0.9 * Math.PI);
      ctx.stroke();
    } else if (mood === "sad") {
      ctx.fillRect(16, 24, 8, 6);
      ctx.fillRect(40, 24, 8, 6);
      ctx.beginPath();
      ctx.arc(32, 50, 10, 1.15 * Math.PI, 1.85 * Math.PI);
      ctx.stroke();
    } else {
      ctx.fillRect(16, 22, 8, 8);
      ctx.fillRect(40, 22, 8, 8);
      ctx.fillRect(22, 42, 20, 4);
    }
    faceTex.needsUpdate = true;
  };

  setMood("neutral");

  const setHoldingDoc = (holding: boolean, glowing = false) => {
    docProp.visible = holding;
    const mat = docProp.material as THREE.MeshStandardMaterial;
    mat.emissiveIntensity = glowing ? 0.85 : 0.1;
  };

  const setHighlightRing = (colorHexNum: number | null) => {
    if (colorHexNum === null) {
      ring.visible = false;
    } else {
      ring.visible = true;
      (ring.material as THREE.MeshBasicMaterial).color.setHex(colorHexNum);
    }
  };

  const animate = (
    time: number,
    state: "sleeping" | "idle_awake" | "working" | "presenting" | "briefing",
    mood: AvatarMood,
  ) => {
    setMood(state === "sleeping" ? "sleeping" : mood);
    zzzSprite.visible = state === "sleeping";

    if (state === "sleeping") {
      group.rotation.x = -Math.PI / 2;
      zzzSprite.position.y = 1.9 + Math.sin(time * 2.5) * 0.15;
      leftArm.rotation.x = 0;
      rightArm.rotation.x = 0;
      return;
    }

    group.rotation.x = 0;

    if (state === "working") {
      // Typing animation
      leftArm.rotation.x = -0.9 + Math.sin(time * 18) * 0.25;
      rightArm.rotation.x = -0.9 + Math.cos(time * 18) * 0.25;
      head.rotation.y = Math.sin(time * 2) * 0.08;
    } else if (state === "presenting") {
      leftArm.rotation.x = -0.4;
      rightArm.rotation.x = -0.75 + Math.sin(time * 4) * 0.1;
      head.rotation.y = Math.sin(time * 3) * 0.15;
    } else if (mood === "happy") {
      group.position.y = Math.abs(Math.sin(time * 7)) * 0.22;
      leftArm.rotation.x = -2.2;
      rightArm.rotation.x = -2.2;
    } else if (mood === "sad") {
      head.rotation.x = 0.28;
      leftArm.rotation.x = 0.1;
      rightArm.rotation.x = 0.1;
    } else {
      head.rotation.x = 0;
      head.rotation.y = Math.sin(time * 1.2) * 0.18;
      leftArm.rotation.x = Math.sin(time * 1.5) * 0.08;
      rightArm.rotation.x = -Math.sin(time * 1.5) * 0.08;
    }
  };

  return { group, setMood, setHoldingDoc, setHighlightRing, animate };
}
