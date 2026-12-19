export interface CharacterImageItem {
  id?: string;
  file_path: string;
  [key: string]: unknown;
}

export interface CharacterDefinition {
  id: string;
  nameVi: string;
  prompt: string;
  images: Array<string | CharacterImageItem>;
}

export interface CharacterEdge {
  id: string;
  from: string;
  to: string;
}

const CHARACTER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHARACTER_FROM_RE = /^character_([A-Za-z0-9_-]{1,64})$/;
const CHARACTER_TARGET_RE = /^(?:root|(?:branch|start|end|video|asset)_(?:0|[1-9]\d*))$/;

function isObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Normalizes a character node ID (e.g. "0" or "character_0") to canonical `character_<id>` edge key. */
export function toCharacterFromKey(rawId: string): string | null {
  const trimmed = rawId.trim();
  if (!trimmed) return null;
  if (trimmed === "character") return "character_0";
  if (CHARACTER_FROM_RE.test(trimmed)) return trimmed;
  if (CHARACTER_ID_RE.test(trimmed)) return `character_${trimmed}`;
  return null;
}

/** Normalizes an edge `from` key (`"character"` -> `"character_0"`, `"character_<id>"`). */
export function normalizeCharacterFromKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "character") return "character_0";
  return CHARACTER_FROM_RE.test(trimmed) ? trimmed : null;
}

/** Validates and normalizes an edge `to` key (`root`, `branch_<i>`, `start_<i>`, `end_<i>`, `video_<i>`, `asset_<k>`). */
export function normalizeCharacterTargetKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return CHARACTER_TARGET_RE.test(trimmed) ? trimmed : null;
}

export function targetKeyForSceneNode(
  sceneIndex: number,
  node: "start" | "startFrame" | "end" | "endFrame" | "video",
): string {
  const prefix = node === "start" || node === "startFrame"
    ? "start"
    : node === "end" || node === "endFrame"
      ? "end"
      : "video";
  return `${prefix}_${sceneIndex}`;
}

export function targetKeyForAsset(assetIndex: number): string {
  return `asset_${assetIndex}`;
}

/** Extracts deduplicated gateway file paths from a character's `images` array. */
export function extractCharacterImagePaths(
  images: unknown,
  pathFilter?: (filePath: string) => boolean,
): string[] {
  if (!Array.isArray(images)) return [];
  const refs: string[] = [];
  for (const item of images) {
    const raw = typeof item === "string"
      ? item.trim()
      : isObj(item) && typeof item.file_path === "string"
        ? item.file_path.trim()
        : "";
    if (!raw) continue;
    if (pathFilter && !pathFilter(raw)) continue;
    if (!refs.includes(raw)) refs.push(raw);
  }
  return refs;
}

function normalizeCharacterImages(raw: unknown): Array<string | CharacterImageItem> {
  if (!Array.isArray(raw)) return [];
  const out: Array<string | CharacterImageItem> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (item.trim()) out.push(item.trim());
    } else if (isObj(item) && typeof item.file_path === "string" && item.file_path.trim()) {
      out.push({ ...item, file_path: item.file_path.trim() } as CharacterImageItem);
    }
  }
  return out;
}

function hydrateLegacyCharacterZero(state: Record<string, unknown>): CharacterDefinition | null {
  const images = normalizeCharacterImages(state.characterImages);
  const prompt = typeof state.characterPrompt === "string" ? state.characterPrompt.trim() : "";
  if (images.length === 0 && !prompt) return null;
  return {
    id: "0",
    nameVi: "Nhân vật 1",
    prompt,
    images,
  };
}

/**
 * Resolves the effective character list and character edges from project `state`.
 *
 * Legacy hydration (`character_0 -> root`) happens ONLY when BOTH `state.characters`
 * and `state.characterEdges` are `undefined`. Once either field is an array in `state`,
 * a deleted `character_0 -> root` edge is never recreated.
 */
export function resolveCharacterGraph(state: Record<string, unknown>): {
  characters: CharacterDefinition[];
  edges: CharacterEdge[];
  legacyHydrated: boolean;
} {
  const hasCharactersArray = Array.isArray(state.characters);
  const hasEdgesArray = Array.isArray(state.characterEdges);

  if (!hasCharactersArray && !hasEdgesArray) {
    const legacy = hydrateLegacyCharacterZero(state);
    if (!legacy) {
      return { characters: [], edges: [], legacyHydrated: true };
    }
    return {
      characters: [legacy],
      edges: [{ id: "char-edge-default", from: "character_0", to: "root" }],
      legacyHydrated: true,
    };
  }

  const edges: CharacterEdge[] = [];
  if (hasEdgesArray) {
    const seen = new Set<string>();
    for (const rawEdge of state.characterEdges as unknown[]) {
      if (!isObj(rawEdge)) continue;
      const from = normalizeCharacterFromKey(rawEdge.from);
      const to = normalizeCharacterTargetKey(rawEdge.to);
      if (!from || !to) continue;
      const pairKey = `${from}->${to}`;
      if (seen.has(pairKey)) continue;
      seen.add(pairKey);
      const id = typeof rawEdge.id === "string" && rawEdge.id.trim()
        ? rawEdge.id.trim()
        : `char-edge-${from}-${to}`;
      edges.push({ id, from, to });
    }
  }

  const characters: CharacterDefinition[] = [];
  if (hasCharactersArray) {
    for (const rawChar of state.characters as unknown[]) {
      if (!isObj(rawChar)) continue;
      const rawId = typeof rawChar.id === "string" ? rawChar.id.trim() : "";
      const fromKey = toCharacterFromKey(rawId);
      if (!fromKey) continue;
      const id = fromKey.slice("character_".length);
      characters.push({
        id,
        nameVi: typeof rawChar.nameVi === "string" && rawChar.nameVi.trim()
          ? rawChar.nameVi.trim()
          : `Nhân vật ${id}`,
        prompt: typeof rawChar.prompt === "string" ? rawChar.prompt.trim() : "",
        images: normalizeCharacterImages(rawChar.images),
      });
    }
    const legacy = hydrateLegacyCharacterZero(state);
    if (legacy && legacy.images.length > 0 && characters.length > 0) {
      const primary = characters.find((ch) => toCharacterFromKey(ch.id) === "character_0") ?? characters[0]!;
      const primaryFromKey = toCharacterFromKey(primary.id) ?? "character_0";
      const hasRootEdge = !hasEdgesArray || edges.some((e) => e.from === primaryFromKey && e.to === "root");
      if (primary.images.length === 0 && hasRootEdge) {
        primary.images = legacy.images;
        if (!primary.prompt && legacy.prompt) {
          primary.prompt = legacy.prompt;
        }
      }
    }
  } else {
    const legacy = hydrateLegacyCharacterZero(state);
    if (legacy) characters.push(legacy);
  }

  return { characters, edges, legacyHydrated: false };
}

/** Resolves character reference paths connected directly to `root`. */
export function resolveRootCharacterRefs(
  state: Record<string, unknown>,
  pathFilter?: (filePath: string) => boolean,
): string[] {
  return resolveCharacterRefsForTarget(state, "root", pathFilter);
}

/**
 * Resolves deduplicated character reference `file_path`s for a target key in
 * deterministic scope order: `root` -> `branch_<i>` -> direct target (`start_<i>`,
 * `end_<i>`, `video_<i>`, `asset_<k>`).
 *
 * For `asset_<k>`, `root` applies only when `asset.usesCharacterRef === true`;
 * direct edges `character_* -> asset_<k>` always apply to that exact asset.
 */
export function resolveCharacterRefsForTarget(
  state: Record<string, unknown>,
  targetKey: string,
  pathFilter?: (filePath: string) => boolean,
): string[] {
  const normalizedTarget = normalizeCharacterTargetKey(targetKey);
  if (!normalizedTarget) return [];

  const { characters, edges } = resolveCharacterGraph(state);
  if (characters.length === 0 || edges.length === 0) return [];

  const charRefsByFrom = new Map<string, string[]>();
  for (const ch of characters) {
    const fromKey = toCharacterFromKey(ch.id);
    if (!fromKey) continue;
    charRefsByFrom.set(fromKey, extractCharacterImagePaths(ch.images, pathFilter));
  }

  let scopes: string[];
  if (normalizedTarget === "root") {
    scopes = ["root"];
  } else {
    const branchMatch = /^branch_(\d+)$/.exec(normalizedTarget);
    const sceneNodeMatch = /^(?:start|end|video)_(\d+)$/.exec(normalizedTarget);
    const assetMatch = /^asset_(\d+)$/.exec(normalizedTarget);

    if (branchMatch) {
      scopes = ["root", normalizedTarget];
    } else if (sceneNodeMatch) {
      scopes = ["root", `branch_${sceneNodeMatch[1]}`, normalizedTarget];
    } else if (assetMatch) {
      const assetIdx = Number(assetMatch[1]);
      const assets = Array.isArray(state.assets) ? state.assets : [];
      const asset = assets[assetIdx];
      const usesCharRef = isObj(asset) && asset.usesCharacterRef === true;
      scopes = usesCharRef ? ["root", normalizedTarget] : [normalizedTarget];
    } else {
      scopes = [normalizedTarget];
    }
  }

  const merged: string[] = [];
  for (const scopeTo of scopes) {
    for (const edge of edges) {
      if (edge.to !== scopeTo) continue;
      const refs = charRefsByFrom.get(edge.from);
      if (!refs) continue;
      for (const fp of refs) {
        if (!merged.includes(fp)) merged.push(fp);
      }
    }
  }
  return merged;
}

/**
 * Resolves asset reference image paths scoped to `targetKey` via `imageEdges` and `videoEdges`,
 * supporting project-wide `"root"` edges, scene-level `"branch_N"` edges, and direct node edges.
 */
export function resolveAssetRefsForTarget(
  state: Record<string, unknown>,
  targetKey: string,
  pathFilter?: (filePath: string) => boolean,
): string[] {
  const normalizedTarget = normalizeCharacterTargetKey(targetKey);
  if (!normalizedTarget) return [];

  const assets = Array.isArray(state.assets) ? state.assets : [];
  if (assets.length === 0) return [];

  const assetPathByFrom = new Map<string, string>();
  for (let i = 0; i < assets.length; i++) {
    const item = assets[i];
    if (!isObj(item)) continue;
    const sel = isObj(item.selected) && typeof item.selected.file_path === "string"
      ? item.selected.file_path.trim()
      : "";
    const firstCand = Array.isArray(item.candidates) && isObj(item.candidates[0]) && typeof item.candidates[0].file_path === "string"
      ? item.candidates[0].file_path.trim()
      : "";
    const fp = sel || firstCand;
    if (!fp) continue;
    if (pathFilter && !pathFilter(fp)) continue;
    assetPathByFrom.set(`asset_${i}`, fp);
  }
  if (assetPathByFrom.size === 0) return [];

  const allEdges: Array<{ from: string; to: string }> = [];
  for (const key of ["imageEdges", "videoEdges"] as const) {
    const raw = state[key];
    if (!Array.isArray(raw)) continue;
    for (const e of raw) {
      if (!isObj(e) || typeof e.from !== "string" || typeof e.to !== "string") continue;
      if (!/^asset_\d+$/.test(e.from)) continue;
      allEdges.push({ from: e.from, to: e.to });
    }
  }
  if (allEdges.length === 0) return [];

  const scopes: string[] = [];
  const branchMatch = /^branch_(\d+)$/.exec(normalizedTarget);
  const frameMatch = /^(start|end)_(\d+)$/.exec(normalizedTarget);
  const videoMatch = /^video_(\d+)$/.exec(normalizedTarget);
  if (normalizedTarget === "root") {
    scopes.push("root");
  } else if (branchMatch) {
    scopes.push("root", normalizedTarget);
  } else if (frameMatch) {
    const idx = frameMatch[2]!;
    const legacy = `${idx}:${frameMatch[1] === "start" ? "startFrame" : "endFrame"}`;
    scopes.push("root", `branch_${idx}`, normalizedTarget, legacy);
  } else if (videoMatch) {
    scopes.push("root", `branch_${videoMatch[1]}`, normalizedTarget);
  } else {
    scopes.push(normalizedTarget);
  }

  const merged: string[] = [];
  for (const scopeTo of scopes) {
    for (const edge of allEdges) {
      if (edge.to !== scopeTo) continue;
      const fp = assetPathByFrom.get(edge.from);
      if (fp && !merged.includes(fp)) merged.push(fp);
    }
  }
  return merged;
}

export interface ScopedReconcilePlan {
  allRefs: string[];
  sceneNodeRefs: Array<{
    sceneIndex: number;
    start: string[];
    end: string[];
    video: string[];
  }>;
  assetRefs: Array<{
    assetIndex: number;
    refs: string[];
  }>;
  key: string;
}

/**
 * Collects all active scoped character refs across scenes and assets for
 * CinemaManager reconciliation, preserving legacy `refs.join("|")` key format
 * when `characters` and `characterEdges` are absent.
 */
export function buildScopedReconcilePlan(
  state: Record<string, unknown>,
  pathFilter?: (filePath: string) => boolean,
): ScopedReconcilePlan {
  const { characters, edges, legacyHydrated } = resolveCharacterGraph(state);
  const scenes = Array.isArray(state.scenes) ? state.scenes : [];
  const assets = Array.isArray(state.assets) ? state.assets : [];

  const allRefs: string[] = [];
  const addRef = (fp: string) => {
    if (!allRefs.includes(fp)) allRefs.push(fp);
  };

  const sceneNodeRefs = scenes.map((_scene, sceneIndex) => {
    const start = resolveCharacterRefsForTarget(state, `start_${sceneIndex}`, pathFilter);
    const end = resolveCharacterRefsForTarget(state, `end_${sceneIndex}`, pathFilter);
    const video = resolveCharacterRefsForTarget(state, `video_${sceneIndex}`, pathFilter);
    for (const r of start) addRef(r);
    for (const r of end) addRef(r);
    for (const r of video) addRef(r);
    return { sceneIndex, start, end, video };
  });

  const assetRefs = assets.map((_asset, assetIndex) => {
    const refs = resolveCharacterRefsForTarget(state, `asset_${assetIndex}`, pathFilter);
    for (const r of refs) addRef(r);
    return { assetIndex, refs };
  });

  // When neither scenes nor assets exist yet, fall back to edges targeting active characters.
  if (scenes.length === 0 && assets.length === 0) {
    const activeFromKeys = new Set(edges.map((e) => e.from));
    for (const ch of characters) {
      const fromKey = toCharacterFromKey(ch.id);
      if (!fromKey || !activeFromKeys.has(fromKey)) continue;
      for (const r of extractCharacterImagePaths(ch.images, pathFilter)) {
        addRef(r);
      }
    }
  }

  const baseKey = allRefs.join("|");
  const isSimpleRootOnly = legacyHydrated || edges.every((e) => e.to === "root");
  const scopeSig = edges
    .map((e) => `${e.from}->${e.to}`)
    .sort()
    .join(",");
  const key = isSimpleRootOnly ? baseKey : `${baseKey}::${scopeSig}`;

  return {
    allRefs,
    sceneNodeRefs,
    assetRefs,
    key,
  };
}
