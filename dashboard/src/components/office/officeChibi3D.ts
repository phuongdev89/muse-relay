import * as THREE from "three";
import { box } from "./officeScene3D";

export type ChibiState =
  | "idle"
  | "work"
  | "sit"
  | "sleep"
  | "present"
  | "cheer"
  | "sad"
  | "stand"
  | "assign"
  | "thinking"
  | "receive";

export interface ChibiConfig {
  id: string;
  name: string;
  x: number;
  z: number;
  rot?: number;
  color?: string;
  hair?: string;
  head?: "short" | "ponytail" | "cap";
  female?: boolean;
  glasses?: boolean;
  doc?: boolean;
  quota?: number;
  state?: ChibiState;
}

export interface ChibiActor {
  id: string;
  name: string;
  root: THREE.Group;
  bodyGroup: THREE.Group;
  armL: THREE.Group;
  armR: THREE.Group;
  legL: THREE.Group;
  legR: THREE.Group;
  docMesh: THREE.Mesh;
  tag: HTMLDivElement;
  zzzEl: HTMLElement;
  bubbleEl: HTMLDivElement;
  tx: number;
  ty: number;
  tz: number;
  tRot: number;
  state: ChibiState;
}

export function createChibi3D(
  scene: THREE.Scene,
  labelsEl: HTMLElement,
  cfg: ChibiConfig
): ChibiActor {
  const root = new THREE.Group();
  root.position.set(cfg.x, 0, cfg.z);

  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  const matSkin = new THREE.MeshStandardMaterial({ color: "#ffdbac", roughness: 0.52 });
  const matOutfit = new THREE.MeshStandardMaterial({ color: cfg.color || "#3b82f6", roughness: 0.7 });
  const matHair = new THREE.MeshStandardMaterial({ color: cfg.hair || "#1e293b", roughness: 0.65 });
  const matPants = new THREE.MeshStandardMaterial({ color: "#1e293b", roughness: 0.75 });
  const matShoe = new THREE.MeshStandardMaterial({ color: "#0f172a", roughness: 0.4 });
  const matEye = new THREE.MeshStandardMaterial({ color: "#0f172a", roughness: 0.12 });
  const matWhite = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.2 });
  const matBlush = new THREE.MeshStandardMaterial({ color: "#fda4af", roughness: 0.8 });

  const isFemale = cfg.head === "ponytail" || !!cfg.female;
  const matLeg = isFemale ? matSkin : matPants;

  const legL = new THREE.Group();
  legL.position.set(-0.14, 0.36, 0);
  const legMeshL = new THREE.Mesh(new THREE.CapsuleGeometry(0.095, 0.24, 8, 12), matLeg);
  legMeshL.position.y = -0.14;
  legMeshL.castShadow = true;
  const shoeL = new THREE.Mesh(new THREE.SphereGeometry(0.115, 12, 10), matShoe);
  shoeL.scale.set(0.95, 0.65, 1.35);
  shoeL.position.set(0, -0.3, 0.04);
  shoeL.castShadow = true;
  legL.add(legMeshL, shoeL);

  const legR = new THREE.Group();
  legR.position.set(0.14, 0.36, 0);
  const legMeshR = new THREE.Mesh(new THREE.CapsuleGeometry(0.095, 0.24, 8, 12), matLeg);
  legMeshR.position.y = -0.14;
  legMeshR.castShadow = true;
  const shoeR = new THREE.Mesh(new THREE.SphereGeometry(0.115, 12, 10), matShoe);
  shoeR.scale.set(0.95, 0.65, 1.35);
  shoeR.position.set(0, -0.3, 0.04);
  shoeR.castShadow = true;
  legR.add(legMeshR, shoeR);
  bodyGroup.add(legL, legR);

  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.32, 10, 16), matOutfit);
  torso.scale.set(1.12, 1, 0.82);
  torso.position.set(0, 0.72, 0);
  torso.castShadow = true;
  bodyGroup.add(torso);

  if (isFemale) {
    const skirt = new THREE.Mesh(new THREE.CylinderGeometry(0.23, 0.36, 0.32, 18), matOutfit);
    skirt.position.set(0, 0.46, 0);
    skirt.castShadow = true;
    bodyGroup.add(skirt);
  }

  if (cfg.glasses) {
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.08, 14), matWhite);
    collar.position.set(0, 1.0, 0.02);
    const tie = box(0.07, 0.28, 0.04, new THREE.MeshStandardMaterial({ color: "#dc2626" }), 0, 0.82, 0.2, false);
    bodyGroup.add(collar, tie);
  }

  const armL = new THREE.Group();
  armL.position.set(-0.34, 0.88, 0);
  const armMeshL = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.26, 8, 10), matOutfit);
  armMeshL.position.y = -0.16;
  armMeshL.castShadow = true;
  const handL = new THREE.Mesh(new THREE.SphereGeometry(0.085, 12, 10), matSkin);
  handL.position.y = -0.32;
  handL.castShadow = true;
  armL.add(armMeshL, handL);

  const armR = new THREE.Group();
  armR.position.set(0.34, 0.88, 0);
  const armMeshR = new THREE.Mesh(new THREE.CapsuleGeometry(0.08, 0.26, 8, 10), matOutfit);
  armMeshR.position.y = -0.16;
  armMeshR.castShadow = true;
  const handR = new THREE.Mesh(new THREE.SphereGeometry(0.085, 12, 10), matSkin);
  handR.position.y = -0.32;
  handR.castShadow = true;
  armR.add(armMeshR, handR);
  bodyGroup.add(armL, armR);

  const head = new THREE.Mesh(new THREE.SphereGeometry(0.43, 28, 24), matSkin);
  head.scale.set(1.06, 0.98, 1.0);
  head.position.set(0, 1.44, 0);
  head.castShadow = true;
  bodyGroup.add(head);

  const hairTop = new THREE.Mesh(new THREE.SphereGeometry(0.455, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.6), matHair);
  hairTop.scale.set(1.06, 1.0, 1.02);
  hairTop.position.set(0, 1.47, -0.02);
  hairTop.castShadow = true;
  bodyGroup.add(hairTop);

  const bangs = new THREE.Mesh(new THREE.SphereGeometry(0.24, 14, 10), matHair);
  bangs.scale.set(1.65, 0.52, 0.6);
  bangs.position.set(0, 1.72, 0.3);
  bodyGroup.add(bangs);

  if (cfg.head === "ponytail") {
    const tail = new THREE.Mesh(new THREE.ConeGeometry(0.15, 0.48, 14), matHair);
    tail.position.set(0, 1.38, -0.48);
    tail.rotation.x = -Math.PI / 3.2;
    tail.castShadow = true;
    bodyGroup.add(tail);
  } else if (cfg.head === "cap") {
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 0.16, 20), new THREE.MeshStandardMaterial({ color: "#1e3a8a" }));
    cap.position.set(0, 1.76, 0);
    const visor = new THREE.Mesh(
      new THREE.CylinderGeometry(0.42, 0.42, 0.04, 16, 1, false, -Math.PI * 0.35, Math.PI * 0.7),
      new THREE.MeshStandardMaterial({ color: "#1e3a8a" })
    );
    visor.position.set(0, 1.69, 0.14);
    bodyGroup.add(cap, visor);
  }

  [-0.155, 0.155].forEach((ex) => {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.062, 14, 12), matEye);
    eye.scale.set(0.9, 1.25, 0.6);
    eye.position.set(ex, 1.41, 0.4);
    const glint = new THREE.Mesh(new THREE.SphereGeometry(0.02, 8, 8), matWhite);
    glint.position.set(ex + 0.02, 1.44, 0.435);
    const cheek = new THREE.Mesh(new THREE.SphereGeometry(0.055, 10, 8), matBlush);
    cheek.scale.set(1.3, 0.7, 0.3);
    cheek.position.set(ex * 1.45, 1.32, 0.38);
    bodyGroup.add(eye, glint, cheek);
  });

  if (cfg.glasses) {
    const matRim = new THREE.MeshStandardMaterial({ color: "#0f172a", metalness: 0.6, roughness: 0.3 });
    [-0.155, 0.155].forEach((gx) => {
      const rim = new THREE.Mesh(new THREE.TorusGeometry(0.085, 0.014, 8, 18), matRim);
      rim.position.set(gx, 1.41, 0.435);
      bodyGroup.add(rim);
    });
    bodyGroup.add(box(0.08, 0.02, 0.02, matRim, 0, 1.42, 0.435, false));
  }

  const docMesh = box(
    0.32,
    0.04,
    0.42,
    new THREE.MeshStandardMaterial({ color: "#fef08a", emissive: "#eab308", emissiveIntensity: 0.25 }),
    0,
    0.85,
    0.42
  );
  docMesh.visible = !!cfg.doc;
  bodyGroup.add(docMesh);

  const tag = document.createElement("div");
  tag.className = "office-3d-tag";

  const bubbleDiv = document.createElement("div");
  bubbleDiv.className = "office-3d-bubble";
  bubbleDiv.style.display = "none";
  tag.appendChild(bubbleDiv);

  const zzzDiv = document.createElement("div");
  zzzDiv.className = "office-3d-zzz";
  zzzDiv.style.display = "none";
  zzzDiv.textContent = "Zzz";
  tag.appendChild(zzzDiv);

  if (cfg.quota !== undefined) {
    const safeQuota = Number.isFinite(cfg.quota) ? Math.max(0, Math.min(100, cfg.quota)) : 0;
    const barDiv = document.createElement("div");
    barDiv.className = "office-3d-bar";
    const fillDiv = document.createElement("div");
    fillDiv.className = "office-3d-fill";
    fillDiv.style.width = `${safeQuota}%`;
    fillDiv.style.background =
      safeQuota > 60 ? "#22c55e" : safeQuota > 30 ? "#f59e0b" : "#ef4444";
    barDiv.appendChild(fillDiv);
    tag.appendChild(barDiv);
  }

  const nameDiv = document.createElement("div");
  nameDiv.className = "office-3d-name";
  nameDiv.textContent = cfg.name;
  tag.appendChild(nameDiv);

  labelsEl.appendChild(tag);

  scene.add(root);

  return {
    id: cfg.id,
    name: cfg.name,
    root,
    bodyGroup,
    armL,
    armR,
    legL,
    legR,
    docMesh,
    tag,
    zzzEl: zzzDiv,
    bubbleEl: bubbleDiv,
    tx: cfg.x,
    ty: 0,
    tz: cfg.z,
    tRot: cfg.rot || 0,
    state: cfg.state || "idle",
  };
}

export function setActorBubble(
  actor: ChibiActor,
  text: string | null | undefined,
  kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null,
): void {
  let clean = typeof text === "string" ? text.trim() : "";
  if (kind === "error") {
    if (/lease_expired/i.test(clean)) clean = "lease_expired: ôi mất mạng";
    else if (/safety/i.test(clean)) clean = "safety: bị chặn nội dung rồi";
    else if (/timeout|timed[_ -]?out/i.test(clean)) clean = "timeout: máy đơ rồi";
  }
  if (!clean) {
    actor.bubbleEl.style.display = "none";
    actor.bubbleEl.textContent = "";
    actor.bubbleEl.className = "office-3d-bubble";
    delete actor.bubbleEl.dataset.text;
    return;
  }
  actor.bubbleEl.style.display = "block";
  const bubble = actor.bubbleEl;
  if (bubble.dataset.text !== clean) {
    bubble.dataset.text = clean;
    bubble.title = clean;
    bubble.setAttribute("aria-label", clean);
    const inner = document.createElement("span");
    inner.className = "office-3d-bubble-text";
    inner.textContent = clean;
    bubble.replaceChildren(inner);
  }
  const inner = bubble.firstElementChild as HTMLElement;
  const overflow = Math.max(0, inner.scrollWidth - (bubble.clientWidth - 16));
  const className = `office-3d-bubble${kind ? ` kind-${kind}` : ""}${overflow > 2 ? " is-scrolling" : ""}`;
  if (bubble.className !== className) bubble.className = className;
  bubble.style.setProperty("--bubble-shift", `-${overflow}px`);
  bubble.style.setProperty("--bubble-duration", `${Math.max(4, overflow / 32 + 2)}s`);
}
