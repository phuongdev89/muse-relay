import type {
  CinemaFlowAssetKind,
  CinemaFlowAssetState,
  CinemaFlowEdge,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
} from "../../types";

export const MAX_IMAGE_REF_PATHS = 4;
export const MAX_VIDEO_REF_PATHS = 5;

const ASSET_KEY_RE = /^asset_(\d+)$/;

export function isAssetNodeKey(key: string | null | undefined): boolean {
  return typeof key === "string" && ASSET_KEY_RE.test(key);
}

export function parseAssetNodeKey(key: string | null | undefined): number | null {
  if (typeof key !== "string") return null;
  const match = ASSET_KEY_RE.exec(key);
  if (!match) return null;
  const idx = Number.parseInt(match[1], 10);
  return Number.isFinite(idx) && idx >= 0 ? idx : null;
}

export function resolveAssetImagePath(
  asset: Pick<CinemaFlowAssetState, "selected" | "candidates"> | undefined,
): string | null {
  if (!asset) return null;
  const sel = asset.selected?.file_path?.trim();
  if (sel) return sel;
  const first = asset.candidates[0]?.file_path?.trim();
  return first || null;
}

export function validateReferenceLimit(
  refPaths: string[],
  limit: number,
): { ok: true; refs: string[] } | { ok: false; count: number; limit: number; message: string } {
  if (refPaths.length > limit) {
    return {
      ok: false,
      count: refPaths.length,
      limit,
      message: `Vượt giới hạn tham chiếu (${refPaths.length}/${limit}). Vui lòng ngắt bớt đường nối tài sản hoặc tham chiếu trước khi tạo.`,
    };
  }
  return { ok: true, refs: refPaths };
}

function sanitizeAssetKind(raw: unknown): CinemaFlowAssetKind {
  return raw === "product" || raw === "prop" || raw === "setting" ? raw : "other";
}

export function sanitizeAssetList(
  raw: unknown,
  sanitizeMediaRef: (item: unknown) => CinemaFlowMediaRef | null,
): CinemaFlowAssetState[] {
  if (!Array.isArray(raw)) return [];
  const out: CinemaFlowAssetState[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const candidates = Array.isArray(obj.candidates)
      ? obj.candidates
          .map(sanitizeMediaRef)
          .filter((c): c is CinemaFlowMediaRef => c !== null)
      : [];
    const selected = sanitizeMediaRef(obj.selected);
    out.push({
      id:
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : `asset_${i + 1}`,
      nameVi:
        typeof obj.nameVi === "string" && obj.nameVi.trim()
          ? obj.nameVi.trim()
          : `Tài sản ${i + 1}`,
      kind: sanitizeAssetKind(obj.kind),
      prompt: typeof obj.prompt === "string" ? obj.prompt : "",
      ...(typeof obj.usesCharacterRef === "boolean"
        ? { usesCharacterRef: obj.usesCharacterRef }
        : {}),
      candidates,
      selected,
    });
  }
  return out;
}

function remapAssetKey(key: string, deletedIdx: number): string | null {
  const idx = parseAssetNodeKey(key);
  if (idx === null) return key;
  if (idx === deletedIdx) return null;
  if (idx > deletedIdx) return `asset_${idx - 1}`;
  return key;
}

export function remapAssetKeysAfterDelete(
  deletedIdx: number,
  edges: CinemaFlowEdge[],
  nodePositions: Record<string, CinemaFlowNodePosition>,
): {
  edges: CinemaFlowEdge[];
  nodePositions: Record<string, CinemaFlowNodePosition>;
} {
  const nextEdges: CinemaFlowEdge[] = [];
  for (const edge of edges) {
    const from = remapAssetKey(edge.from, deletedIdx);
    const to = remapAssetKey(edge.to, deletedIdx);
    if (!from || !to) continue;
    nextEdges.push(from === edge.from && to === edge.to ? edge : { ...edge, from, to });
  }

  const nextPositions: Record<string, CinemaFlowNodePosition> = {};
  for (const [key, pos] of Object.entries(nodePositions)) {
    const mapped = remapAssetKey(key, deletedIdx);
    if (!mapped) continue;
    nextPositions[mapped] = pos;
  }

  return { edges: nextEdges, nodePositions: nextPositions };
}

function toPersistedAsset(asset: CinemaFlowAssetState, deletedPaths: ReadonlySet<string>): CinemaFlowAssetState {
  return {
    id: asset.id,
    nameVi: asset.nameVi,
    kind: asset.kind,
    prompt: asset.prompt,
    ...(asset.usesCharacterRef !== undefined ? { usesCharacterRef: asset.usesCharacterRef } : {}),
    candidates: asset.candidates.filter((c) => !deletedPaths.has(c.file_path)),
    selected:
      asset.selected && !deletedPaths.has(asset.selected.file_path) ? asset.selected : null,
  };
}

/** Merges server-added asset selections, candidates, and trailing assets without overwriting local edits. */
export function mergeServerAddedAssets(params: {
  prevAssets: ReadonlyArray<CinemaFlowAssetState>;
  sentAssets: ReadonlyArray<CinemaFlowAssetState>;
  serverAssets: ReadonlyArray<CinemaFlowAssetState>;
  deletedPaths: ReadonlySet<string>;
  lastSavedAssets: ReadonlyArray<CinemaFlowAssetState>;
}): {
  assets: CinemaFlowAssetState[];
  assetsChanged: boolean;
  nextSavedAssets: CinemaFlowAssetState[];
  savedAssetsChanged: boolean;
} {
  const { prevAssets, sentAssets, serverAssets, deletedPaths, lastSavedAssets } = params;
  const nextAssets = prevAssets.map((a) => ({ ...a }));
  const nextSavedAssets = lastSavedAssets.map((a) => ({ ...a }));
  let assetsChanged = false;
  let savedAssetsChanged = false;

  const overlapCount = Math.min(nextAssets.length, serverAssets.length);
  for (let i = 0; i < overlapCount; i++) {
    const localAsset = nextAssets[i]!;
    const srvAsset = serverAssets[i]!;
    const sentAsset = sentAssets[i];
    if (!sentAsset && localAsset.id !== srvAsset.id) continue;

    const srvSel =
      srvAsset.selected && !deletedPaths.has(srvAsset.selected.file_path)
        ? srvAsset.selected
        : null;
    const addedSelected =
      srvSel && sentAsset?.selected?.file_path !== srvSel.file_path ? srvSel : null;

    const sentCandPaths = new Set((sentAsset?.candidates ?? []).map((c) => c.file_path));
    const addedCands = srvAsset.candidates.filter(
      (c) => !sentCandPaths.has(c.file_path) && !deletedPaths.has(c.file_path),
    );

    if (!addedSelected && addedCands.length === 0) continue;

    const localSelectedDirty =
      Boolean(localAsset.selected) &&
      localAsset.selected?.file_path !== sentAsset?.selected?.file_path;

    if (!localSelectedDirty) {
      if (addedSelected) {
        nextAssets[i] = {
          ...localAsset,
          selected: addedSelected,
          candidates: [],
          isGenerating: false,
          error: null,
        };
        assetsChanged = true;
      } else if (!localAsset.selected && addedCands.length > 0) {
        const seen = new Set(localAsset.candidates.map((c) => c.file_path));
        const mergedCands = [...localAsset.candidates];
        for (const cand of addedCands) {
          if (!seen.has(cand.file_path) && !deletedPaths.has(cand.file_path)) {
            seen.add(cand.file_path);
            mergedCands.push(cand);
          }
        }
        if (mergedCands.length !== localAsset.candidates.length) {
          nextAssets[i] = { ...localAsset, candidates: mergedCands, error: null };
          assetsChanged = true;
        }
      }
    }

    const savedBase = nextSavedAssets[i];
    if (savedBase) {
      const mergedSaved = toPersistedAsset(
        {
          ...savedBase,
          candidates: srvAsset.candidates,
          selected: srvSel,
        },
        deletedPaths,
      );
      if (JSON.stringify(savedBase) !== JSON.stringify(mergedSaved)) {
        nextSavedAssets[i] = mergedSaved;
        savedAssetsChanged = true;
      }
    }
  }

  if (serverAssets.length > sentAssets.length && nextAssets.length <= sentAssets.length) {
    for (let i = nextAssets.length; i < serverAssets.length; i++) {
      const clean = toPersistedAsset(serverAssets[i]!, deletedPaths);
      nextAssets.push(clean);
      assetsChanged = true;
      if (i >= nextSavedAssets.length) {
        nextSavedAssets.push(clean);
        savedAssetsChanged = true;
      }
    }
  }

  return {
    assets: assetsChanged ? nextAssets : (prevAssets as CinemaFlowAssetState[]),
    assetsChanged,
    nextSavedAssets: savedAssetsChanged ? nextSavedAssets : (lastSavedAssets as CinemaFlowAssetState[]),
    savedAssetsChanged,
  };
}
