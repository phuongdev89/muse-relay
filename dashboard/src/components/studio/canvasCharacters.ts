import type {
  CinemaFlowAssetState,
  CinemaFlowCharacterState,
  CinemaFlowEdge,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
} from "../../types";
import { isAssetNodeKey, parseAssetNodeKey } from "./canvasAssets";

const CHARACTER_KEY_RE = /^character(?:_\d+|_[A-Za-z0-9-]+)?$/;
const CHARACTER_INDEX_RE = /^character_(\d+)$/;
const BRANCH_KEY_RE = /^branch_(\d+)$/;
const FRAME_KEY_RE = /^(start|end)_(\d+)$/;
const VIDEO_KEY_RE = /^video_(\d+)$/;

export function isCharacterNodeKey(key: string | null | undefined): boolean {
  return typeof key === "string" && CHARACTER_KEY_RE.test(key);
}

export function normalizeCharacterNodeKey(key: string): string {
  return key === "character" ? "character_0" : key;
}

export function isBranchNodeKey(key: string | null | undefined): boolean {
  return typeof key === "string" && BRANCH_KEY_RE.test(key);
}

export function parseBranchNodeKey(key: string | null | undefined): { index: number } | null {
  if (typeof key !== "string") return null;
  const match = BRANCH_KEY_RE.exec(key);
  if (!match) return null;
  const idx = Number.parseInt(match[1]!, 10);
  return Number.isFinite(idx) && idx >= 0 ? { index: idx } : null;
}

export function nextCharacterId(
  characters: ReadonlyArray<Pick<CinemaFlowCharacterState, "id">>,
): string {
  let maxIdx = -1;
  for (const char of characters) {
    const normalized = normalizeCharacterNodeKey(char.id);
    const match = CHARACTER_INDEX_RE.exec(normalized);
    if (match) {
      const idx = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(idx) && idx > maxIdx) maxIdx = idx;
    }
  }
  return `character_${Math.max(0, maxIdx + 1)}`;
}

export function isValidCharacterTargetKey(
  key: string | null | undefined,
  opts?: { sceneCount?: number; assetCount?: number; isIngredients?: boolean },
): boolean {
  if (typeof key !== "string" || !key) return false;
  if (key === "root") return true;
  const branch = parseBranchNodeKey(key);
  if (branch) {
    return opts?.sceneCount === undefined || branch.index < opts.sceneCount;
  }
  const frameMatch = FRAME_KEY_RE.exec(key);
  if (frameMatch) {
    if (opts?.isIngredients && frameMatch[1] === "end") return false;
    const idx = Number.parseInt(frameMatch[2]!, 10);
    return opts?.sceneCount === undefined || idx < opts.sceneCount;
  }
  const vidMatch = VIDEO_KEY_RE.exec(key);
  if (vidMatch) {
    const idx = Number.parseInt(vidMatch[1]!, 10);
    return opts?.sceneCount === undefined || idx < opts.sceneCount;
  }
  if (isAssetNodeKey(key)) {
    const idx = parseAssetNodeKey(key);
    return idx !== null && (opts?.assetCount === undefined || idx < opts.assetCount);
  }
  return false;
}

function defaultSanitizeMediaRef(raw: unknown): CinemaFlowMediaRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const filePath = typeof r.file_path === "string" ? r.file_path.trim() : "";
  if (!filePath) return null;
  const fallbackId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `ref_${Math.random().toString(36).slice(2, 10)}`;
  return {
    id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : fallbackId,
    file_path: filePath,
    ...(typeof r.muse_recipient === "string" && r.muse_recipient
      ? { muse_recipient: r.muse_recipient }
      : {}),
    ...(typeof r.muse_name === "string" && r.muse_name ? { muse_name: r.muse_name } : {}),
    ...(typeof r.created_at === "string" && r.created_at ? { created_at: r.created_at } : {}),
  };
}

function sanitizeImageList(
  raw: unknown,
  sanitizeMediaRef: (item: unknown) => CinemaFlowMediaRef | null,
): CinemaFlowMediaRef[] {
  if (!Array.isArray(raw)) return [];
  const seenPaths = new Set<string>();
  const out: CinemaFlowMediaRef[] = [];
  for (const item of raw) {
    const ref = sanitizeMediaRef(item);
    if (!ref || seenPaths.has(ref.file_path)) continue;
    seenPaths.add(ref.file_path);
    out.push(ref);
  }
  return out;
}

function sanitizeCharacterEdgeList(
  raw: unknown,
  validCharacterIds: ReadonlySet<string>,
  opts?: { sceneCount?: number; assetCount?: number; isIngredients?: boolean },
): CinemaFlowEdge[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CinemaFlowEdge[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const rawFrom = typeof obj.from === "string" ? obj.from.trim() : "";
    const to = typeof obj.to === "string" ? obj.to.trim() : "";
    if (!rawFrom || !to) continue;
    const from = normalizeCharacterNodeKey(rawFrom);
    if (!isCharacterNodeKey(from) || !validCharacterIds.has(from)) continue;
    if (!isValidCharacterTargetKey(to, opts)) continue;
    const pairKey = `${from}->${to}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    out.push({
      id:
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : `char-edge-${i}-${from}-${to}`,
      from,
      to,
    });
  }
  return out;
}

export function migrateLegacyCharacterPositions(
  positions: Record<string, CinemaFlowNodePosition>,
): Record<string, CinemaFlowNodePosition> {
  if (!positions.character || positions.character_0) {
    return positions;
  }
  const next = { ...positions };
  next.character_0 = next.character!;
  delete next.character;
  return next;
}

export function hydrateCharactersAndEdges(
  rawState: unknown,
  opts?: {
    sanitizeMediaRef?: (item: unknown) => CinemaFlowMediaRef | null;
    sceneCount?: number;
    assetCount?: number;
    isIngredients?: boolean;
  },
): {
  characters: CinemaFlowCharacterState[];
  characterEdges: CinemaFlowEdge[];
  nodePositions?: Record<string, CinemaFlowNodePosition>;
} {
  const r =
    rawState && typeof rawState === "object" && !Array.isArray(rawState)
      ? (rawState as Record<string, unknown>)
      : {};
  const sanitizeMediaRef = opts?.sanitizeMediaRef ?? defaultSanitizeMediaRef;
  const legacyPrompt = typeof r.characterPrompt === "string" ? r.characterPrompt : "";
  const legacyImages = sanitizeImageList(r.characterImages, sanitizeMediaRef);

  const hasCharactersField = r.characters !== undefined;
  const hasCharacterEdgesField = r.characterEdges !== undefined;

  let characters: CinemaFlowCharacterState[];
  if (!hasCharactersField && !hasCharacterEdgesField) {
    characters = [
      {
        id: "character_0",
        nameVi: "Nhân vật #1",
        prompt: legacyPrompt,
        images: legacyImages,
      },
    ];
  } else if (Array.isArray(r.characters)) {
    const seenIds = new Set<string>();
    characters = [];
    for (let i = 0; i < r.characters.length; i++) {
      const item = r.characters[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
      const candidateId =
        rawId && !rawId.startsWith("character_") && rawId !== "character" && /^[A-Za-z0-9_-]{1,64}$/.test(rawId)
          ? `character_${rawId}`
          : rawId;
      let id = candidateId ? normalizeCharacterNodeKey(candidateId) : nextCharacterId(characters);
      if (!isCharacterNodeKey(id) || seenIds.has(id)) {
        id = nextCharacterId(characters);
      }
      seenIds.add(id);
      const numMatch = CHARACTER_INDEX_RE.exec(id);
      const defaultIdx = numMatch ? Number.parseInt(numMatch[1]!, 10) + 1 : characters.length + 1;
      const nameVi =
        typeof obj.nameVi === "string" && obj.nameVi.trim()
          ? obj.nameVi.trim()
          : `Nhân vật #${defaultIdx}`;
      const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
      const images = sanitizeImageList(obj.images, sanitizeMediaRef);
      characters.push({ id, nameVi, prompt, images });
    }
  } else {
    // Only characterEdges was supplied without characters array
    characters = [
      {
        id: "character_0",
        nameVi: "Nhân vật #1",
        prompt: legacyPrompt,
        images: legacyImages,
      },
    ];
  }

  const validIds = new Set(characters.map((c) => c.id));
  const characterEdges: CinemaFlowEdge[] =
    !hasCharactersField && !hasCharacterEdgesField
      ? [{ id: "char-root-0", from: "character_0", to: "root" }]
      : Array.isArray(r.characterEdges)
        ? sanitizeCharacterEdgeList(r.characterEdges, validIds, opts)
        : [];

  if (Array.isArray(r.characters) && legacyImages.length > 0) {
    const primaryIdx = characters.findIndex((c) => c.id === "character_0");
    const hasRootEdge =
      !hasCharacterEdgesField ||
      characterEdges.some((e) => e.from === "character_0" && e.to === "root");
    if (primaryIdx >= 0 && hasRootEdge && characters[primaryIdx]!.images.length === 0) {
      const primary = characters[primaryIdx]!;
      characters[primaryIdx] = {
        ...primary,
        prompt: primary.prompt === "" && legacyPrompt ? legacyPrompt : primary.prompt,
        images: legacyImages,
      };
    }
  }

  let nodePositions: Record<string, CinemaFlowNodePosition> | undefined;
  if (r.nodePositions && typeof r.nodePositions === "object" && !Array.isArray(r.nodePositions)) {
    const parsed: Record<string, CinemaFlowNodePosition> = {};
    for (const [k, v] of Object.entries(r.nodePositions as Record<string, unknown>)) {
      if (
        v &&
        typeof v === "object" &&
        typeof (v as Record<string, unknown>).x === "number" &&
        typeof (v as Record<string, unknown>).y === "number"
      ) {
        parsed[k] = {
          x: Number((v as Record<string, unknown>).x),
          y: Number((v as Record<string, unknown>).y),
        };
      }
    }
    nodePositions = migrateLegacyCharacterPositions(parsed);
  }

  return {
    characters,
    characterEdges,
    ...(nodePositions ? { nodePositions } : {}),
  };
}

function getScopeTargetsForKey(
  targetKey: string,
  assets?: ReadonlyArray<Pick<CinemaFlowAssetState, "id" | "usesCharacterRef">>,
): string[] {
  if (targetKey === "root") return ["root"];
  const frameOrVideo = /^(?:start|end|video)_(\d+)$/.exec(targetKey);
  if (frameOrVideo) {
    return ["root", `branch_${frameOrVideo[1]!}`, targetKey];
  }
  if (BRANCH_KEY_RE.test(targetKey)) {
    return ["root", targetKey];
  }
  if (isAssetNodeKey(targetKey)) {
    const idx = parseAssetNodeKey(targetKey);
    const asset = idx !== null ? assets?.[idx] : undefined;
    return asset?.usesCharacterRef === true ? ["root", targetKey] : [targetKey];
  }
  return [];
}

export function resolveScopedCharactersForTarget(
  characters: ReadonlyArray<CinemaFlowCharacterState>,
  characterEdges: ReadonlyArray<CinemaFlowEdge>,
  targetKey: string,
  assets?: ReadonlyArray<Pick<CinemaFlowAssetState, "id" | "usesCharacterRef">>,
): CinemaFlowCharacterState[] {
  const scopeTargets = getScopeTargetsForKey(targetKey, assets);
  if (scopeTargets.length === 0) return [];
  const charById = new Map<string, CinemaFlowCharacterState>();
  for (const char of characters) {
    charById.set(normalizeCharacterNodeKey(char.id), char);
  }

  const seenChars = new Set<string>();
  const resolved: CinemaFlowCharacterState[] = [];
  for (const scope of scopeTargets) {
    for (const edge of characterEdges) {
      if (edge.to !== scope) continue;
      const charId = normalizeCharacterNodeKey(edge.from);
      if (seenChars.has(charId)) continue;
      const char = charById.get(charId);
      if (!char) continue;
      seenChars.add(charId);
      resolved.push(char);
    }
  }
  return resolved;
}

export function resolveCharacterRefsForTarget(
  characters: ReadonlyArray<CinemaFlowCharacterState>,
  characterEdges: ReadonlyArray<CinemaFlowEdge>,
  targetKey: string,
  assets?: ReadonlyArray<Pick<CinemaFlowAssetState, "id" | "usesCharacterRef">>,
): CinemaFlowMediaRef[] {
  const scopedChars = resolveScopedCharactersForTarget(
    characters,
    characterEdges,
    targetKey,
    assets,
  );
  const seenPaths = new Set<string>();
  const refs: CinemaFlowMediaRef[] = [];
  for (const char of scopedChars) {
    for (const img of char.images) {
      const fp = img.file_path?.trim();
      if (!fp || seenPaths.has(fp)) continue;
      seenPaths.add(fp);
      refs.push(img);
    }
  }
  return refs;
}

export function resolveCharacterRefPathsForTarget(
  characters: ReadonlyArray<CinemaFlowCharacterState>,
  characterEdges: ReadonlyArray<CinemaFlowEdge>,
  targetKey: string,
  assets?: ReadonlyArray<Pick<CinemaFlowAssetState, "id" | "usesCharacterRef">>,
): string[] {
  return resolveCharacterRefsForTarget(characters, characterEdges, targetKey, assets)
    .map((ref) => ref.file_path.trim())
    .filter(Boolean);
}

export function syncLegacyCharacterFields(
  characters: ReadonlyArray<CinemaFlowCharacterState>,
  characterEdges: ReadonlyArray<CinemaFlowEdge>,
): { characterPrompt: string; characterImages: CinemaFlowMediaRef[] } {
  const rootChars = resolveScopedCharactersForTarget(characters, characterEdges, "root");
  const prompts: string[] = [];
  const seenPaths = new Set<string>();
  const images: CinemaFlowMediaRef[] = [];
  for (const char of rootChars) {
    const trimmedPrompt = char.prompt.trim();
    if (trimmedPrompt) prompts.push(trimmedPrompt);
    for (const img of char.images) {
      const fp = img.file_path?.trim();
      if (!fp || seenPaths.has(fp)) continue;
      seenPaths.add(fp);
      images.push(img);
    }
  }
  return {
    characterPrompt: prompts.join("\n\n"),
    characterImages: images,
  };
}

/** Merges server-added character nodes and images without reverting local unsaved deletions or edits. */
export function mergeServerAddedCharacters(params: {
  prevCharacters: ReadonlyArray<CinemaFlowCharacterState>;
  sentCharacters: ReadonlyArray<CinemaFlowCharacterState>;
  serverCharacters: ReadonlyArray<CinemaFlowCharacterState>;
  deletedPaths: ReadonlySet<string>;
  lastSavedCharacters: ReadonlyArray<CinemaFlowCharacterState>;
}): {
  characters: CinemaFlowCharacterState[];
  charactersChanged: boolean;
  nextSavedCharacters: CinemaFlowCharacterState[];
  savedCharactersChanged: boolean;
} {
  const { prevCharacters, sentCharacters, serverCharacters, deletedPaths, lastSavedCharacters } = params;
  const nextChars = prevCharacters.map((c) => ({ ...c }));
  const nextSavedChars = lastSavedCharacters.map((c) => ({ ...c }));
  let charactersChanged = false;
  let savedCharactersChanged = false;

  const sentById = new Map(sentCharacters.map((c) => [c.id, c]));
  const localIdxById = new Map(nextChars.map((c, idx) => [c.id, idx]));
  const savedIdxById = new Map(nextSavedChars.map((c, idx) => [c.id, idx]));

  for (const srvChar of serverCharacters) {
    const sentChar = sentById.get(srvChar.id);
    const localIdx = localIdxById.get(srvChar.id);

    if (localIdx !== undefined) {
      const localChar = nextChars[localIdx]!;
      const sentImgPaths = new Set((sentChar?.images ?? []).map((img) => img.file_path));
      const addedImgs = srvChar.images.filter(
        (img) => !sentImgPaths.has(img.file_path) && !deletedPaths.has(img.file_path),
      );
      const canAdoptPrompt = Boolean(
        sentChar && srvChar.prompt !== sentChar.prompt && localChar.prompt === sentChar.prompt,
      );
      const canAdoptName = Boolean(
        sentChar && srvChar.nameVi !== sentChar.nameVi && localChar.nameVi === sentChar.nameVi,
      );

      let mergedImgs = localChar.images;
      if (addedImgs.length > 0) {
        const seen = new Set(localChar.images.map((img) => img.file_path));
        const nextImgs = [...localChar.images];
        for (const img of addedImgs) {
          if (!seen.has(img.file_path) && !deletedPaths.has(img.file_path)) {
            seen.add(img.file_path);
            nextImgs.push(img);
          }
        }
        if (nextImgs.length !== localChar.images.length) {
          mergedImgs = nextImgs;
        }
      }

      if (mergedImgs !== localChar.images || canAdoptPrompt || canAdoptName) {
        nextChars[localIdx] = {
          ...localChar,
          ...(canAdoptName ? { nameVi: srvChar.nameVi } : {}),
          ...(canAdoptPrompt ? { prompt: srvChar.prompt } : {}),
          images: mergedImgs,
        };
        charactersChanged = true;
      }

      const savedIdx = savedIdxById.get(srvChar.id);
      if (savedIdx !== undefined) {
        const savedBase = nextSavedChars[savedIdx]!;
        const cleanSrvImgs = srvChar.images.filter((img) => !deletedPaths.has(img.file_path));
        const mergedSaved: CinemaFlowCharacterState = {
          ...savedBase,
          ...(canAdoptName ? { nameVi: srvChar.nameVi } : {}),
          ...(canAdoptPrompt ? { prompt: srvChar.prompt } : {}),
          images: cleanSrvImgs,
        };
        if (JSON.stringify(savedBase) !== JSON.stringify(mergedSaved)) {
          nextSavedChars[savedIdx] = mergedSaved;
          savedCharactersChanged = true;
        }
      }
    } else if (!sentChar) {
      const cleanChar: CinemaFlowCharacterState = {
        ...srvChar,
        images: srvChar.images.filter((img) => !deletedPaths.has(img.file_path)),
      };
      nextChars.push(cleanChar);
      localIdxById.set(cleanChar.id, nextChars.length - 1);
      charactersChanged = true;
      if (!savedIdxById.has(cleanChar.id)) {
        nextSavedChars.push(cleanChar);
        savedIdxById.set(cleanChar.id, nextSavedChars.length - 1);
        savedCharactersChanged = true;
      }
    }
  }

  return {
    characters: charactersChanged ? nextChars : (prevCharacters as CinemaFlowCharacterState[]),
    charactersChanged,
    nextSavedCharacters: savedCharactersChanged
      ? nextSavedChars
      : (lastSavedCharacters as CinemaFlowCharacterState[]),
    savedCharactersChanged,
  };
}
