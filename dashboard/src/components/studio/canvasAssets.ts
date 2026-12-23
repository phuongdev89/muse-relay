import type {
  CinemaFlowAssetKind,
  CinemaFlowAssetState,
  CinemaFlowCharacterState,
  CinemaFlowEdge,
  CinemaFlowFrameState,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
  CinemaFlowProjectState,
  CinemaFlowSceneState,
  CinemaFlowStoryboard,
} from "../../types";
import { resolveCharacterRefPathsForTarget } from "./canvasCharacters";
import { computeTrimmedPromptSha1, getCachedObjective, setCachedObjective } from "./mediaObjectiveStore";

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
  return raw === "product" || raw === "prop" || raw === "background" || raw === "character" || raw === "setting"
    ? raw
    : "other";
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
      ...(typeof obj.uid === "string" && obj.uid.trim() ? { uid: obj.uid.trim() } : {}),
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

export function remapDeletedNodePathsAfterAssetDelete(
  deletedIdx: number,
  deletedNodePaths: ReadonlyMap<string, Set<string>>,
): Map<string, Set<string>> {
  const next = new Map<string, Set<string>>();
  for (const [key, set] of deletedNodePaths.entries()) {
    if (set.size === 0) continue;
    const mapped = remapAssetKey(key, deletedIdx);
    if (!mapped) continue;
    const existing = next.get(mapped);
    if (existing) {
      for (const path of set) existing.add(path);
    } else {
      next.set(mapped, new Set(set));
    }
  }
  return next;
}

function toPersistedAsset(asset: CinemaFlowAssetState, deletedPaths: ReadonlySet<string>): CinemaFlowAssetState {
  return {
    ...(asset.uid ? { uid: asset.uid } : {}),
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

const LEGACY_FRAME_EDGE_KEY_RE = /^(\d+):(startFrame|endFrame)$/;
const CANVAS_FRAME_EDGE_KEY_RE = /^(start|end)_(\d+)$/;
const VIDEO_EDGE_KEY_RE = /^video_(\d+)$/;

function parseFrameEdgeTarget(key: string): { index: number; type: "start" | "end" } | null {
  const canvasMatch = CANVAS_FRAME_EDGE_KEY_RE.exec(key);
  if (canvasMatch) {
    return {
      index: Number.parseInt(canvasMatch[2]!, 10),
      type: canvasMatch[1] as "start" | "end",
    };
  }
  const legacyMatch = LEGACY_FRAME_EDGE_KEY_RE.exec(key);
  if (legacyMatch) {
    return {
      index: Number.parseInt(legacyMatch[1]!, 10),
      type: legacyMatch[2] === "startFrame" ? "start" : "end",
    };
  }
  return null;
}

/** Returns true if an image edge (frame->frame or asset->frame) targets valid nodes. */
export function isRenderableImageEdge(
  edge: Pick<CinemaFlowEdge, "from" | "to">,
  opts: {
    assetCount: number;
    sceneCount: number;
    isIngredients?: boolean;
  },
): boolean {
  const fromAssetIdx = parseAssetNodeKey(edge.from);
  if (fromAssetIdx !== null) {
    if (!(fromAssetIdx >= 0 && fromAssetIdx < opts.assetCount)) return false;
    if (edge.to === "root") return true;
    const branchMatch = /^branch_(\d+)$/.exec(edge.to);
    if (branchMatch) {
      const bIdx = Number.parseInt(branchMatch[1]!, 10);
      return bIdx >= 0 && bIdx < opts.sceneCount;
    }
  }

  const toParsed = parseFrameEdgeTarget(edge.to);
  if (!toParsed) return false;
  if (!(toParsed.index >= 0 && toParsed.index < opts.sceneCount)) return false;
  if (opts.isIngredients && toParsed.type !== "start") return false;

  if (fromAssetIdx !== null) {
    return true;
  }
  const fromParsed = parseFrameEdgeTarget(edge.from);
  if (!fromParsed) return false;
  if (!(fromParsed.index >= 0 && fromParsed.index < opts.sceneCount)) return false;
  if (opts.isIngredients && fromParsed.type !== "start") return false;
  return true;
}

/** Returns true if a video edge (video->video, asset->video, video->release/timeline) targets valid nodes. */
export function isRenderableVideoEdge(
  edge: Pick<CinemaFlowEdge, "from" | "to">,
  opts: {
    assetCount: number;
    sceneCount: number;
    hasReleaseNode?: boolean;
    hasTimelineNode?: boolean;
  },
): boolean {
  const fromAssetIdx = parseAssetNodeKey(edge.from);
  const fromVideoMatch = VIDEO_EDGE_KEY_RE.exec(edge.from);
  const fromVideoIdx = fromVideoMatch ? Number.parseInt(fromVideoMatch[1]!, 10) : -1;
  const validFrom =
    (fromAssetIdx !== null && fromAssetIdx >= 0 && fromAssetIdx < opts.assetCount) ||
    (fromVideoMatch !== null && fromVideoIdx >= 0 && fromVideoIdx < opts.sceneCount);
  if (!validFrom) return false;

  if (edge.to === "release") return Boolean(opts.hasReleaseNode);
  if (edge.to === "timeline_preview") return Boolean(opts.hasTimelineNode);
  const toVideoMatch = VIDEO_EDGE_KEY_RE.exec(edge.to);
  if (!toVideoMatch) return false;
  const toVideoIdx = Number.parseInt(toVideoMatch[1]!, 10);
  return toVideoIdx >= 0 && toVideoIdx < opts.sceneCount;
}

/** Resolves asset items scoped to `targetKey` (`root`, `branch_i`, `start_i`, `end_i`, `video_i`). */
export function resolveScopedAssetsForTarget(
  assets: ReadonlyArray<CinemaFlowAssetState>,
  imageEdges: ReadonlyArray<CinemaFlowEdge>,
  videoEdges: ReadonlyArray<CinemaFlowEdge>,
  targetKey: string,
): Array<{ index: number; asset: CinemaFlowAssetState }> {
  const scopes: string[] = [];
  const branchMatch = /^branch_(\d+)$/.exec(targetKey);
  const frameMatch = /^(start|end)_(\d+)$/.exec(targetKey);
  const videoMatch = /^video_(\d+)$/.exec(targetKey);
  if (targetKey === "root") {
    scopes.push("root");
  } else if (branchMatch) {
    scopes.push("root", targetKey);
  } else if (frameMatch) {
    const idx = frameMatch[2]!;
    const legacy = `${idx}:${frameMatch[1] === "start" ? "startFrame" : "endFrame"}`;
    scopes.push("root", `branch_${idx}`, targetKey, legacy);
  } else if (videoMatch) {
    scopes.push("root", `branch_${videoMatch[1]}`, targetKey);
  } else {
    scopes.push(targetKey);
  }

  const allEdges = [...imageEdges, ...videoEdges];
  const seen = new Set<number>();
  const resolved: Array<{ index: number; asset: CinemaFlowAssetState }> = [];
  for (const scopeTo of scopes) {
    for (const edge of allEdges) {
      if (edge.to !== scopeTo) continue;
      const idx = parseAssetNodeKey(edge.from);
      if (idx === null || idx < 0 || idx >= assets.length || seen.has(idx)) continue;
      seen.add(idx);
      resolved.push({ index: idx, asset: assets[idx]! });
    }
  }
  return resolved;
}

export function resolveAssetRefPathsForTarget(
  assets: ReadonlyArray<CinemaFlowAssetState>,
  imageEdges: ReadonlyArray<CinemaFlowEdge>,
  videoEdges: ReadonlyArray<CinemaFlowEdge>,
  targetKey: string,
): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const { asset } of resolveScopedAssetsForTarget(assets, imageEdges, videoEdges, targetKey)) {
    const fp = resolveAssetImagePath(asset);
    if (fp && !seen.has(fp)) {
      seen.add(fp);
      paths.push(fp);
    }
  }
  return paths;
}

export type DependencyBadgeKind = "start" | "end" | "video" | "char" | "asset" | "neutral";

export interface DependencyBadgeItem {
  key: string;
  kind: DependencyBadgeKind;
  label: string;
}

export function inferPredecessorBadgeKind(label: string): DependencyBadgeKind {
  const clean = label.trim();
  if (/_(START|IMAGES)$/i.test(clean)) return "start";
  if (/_END$/i.test(clean)) return "end";
  if (/_VIDEO$/i.test(clean)) return "video";
  return "neutral";
}

export function buildNodeDependencyBadges(opts: {
  predecessorLabels?: ReadonlyArray<string>;
  scopedCharacters?: ReadonlyArray<{ id: string; nameVi: string }>;
  scopedAssets?: ReadonlyArray<{ index: number; asset: { id: string; nameVi: string } }>;
}): DependencyBadgeItem[] {
  const badges: DependencyBadgeItem[] = [];
  const seen = new Set<string>();
  const push = (kind: DependencyBadgeKind, rawLabel: string) => {
    const label = rawLabel.trim();
    if (!label) return;
    const dedupeKey = `${kind}:${label.toLowerCase()}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    badges.push({ key: dedupeKey, kind, label });
  };

  for (const label of opts.predecessorLabels ?? []) {
    push(inferPredecessorBadgeKind(label), label);
  }
  for (const ch of opts.scopedCharacters ?? []) {
    push("char", ch.nameVi);
  }
  for (const { asset } of opts.scopedAssets ?? []) {
    push("asset", asset.nameVi);
  }
  return badges;
}

export function removeImageFromAsset(
  asset: CinemaFlowAssetState,
  targetPath: string,
): { nextAsset: CinemaFlowAssetState; removedIds: string[] } {
  const cleanPath = targetPath.trim();
  const removedIds: string[] = [];
  if (asset.selected?.file_path?.trim() === cleanPath) {
    removedIds.push(asset.selected.id);
  }
  const nextCandidates = asset.candidates.filter((c) => {
    if (c.file_path?.trim() === cleanPath) {
      removedIds.push(c.id);
      return false;
    }
    return true;
  });
  return {
    nextAsset: {
      ...asset,
      selected: asset.selected?.file_path?.trim() === cleanPath ? null : asset.selected,
      candidates: nextCandidates,
    },
    removedIds,
  };
}

export function removeImageFromFrame(
  frame: CinemaFlowFrameState,
  targetPath: string,
): { nextFrame: CinemaFlowFrameState; removedIds: string[] } {
  const cleanPath = targetPath.trim();
  const removedIds: string[] = [];
  const selectedMatches = frame.selected?.file_path?.trim() === cleanPath;
  if (selectedMatches && frame.selected) {
    removedIds.push(frame.selected.id);
  }
  const nextCandidates = frame.candidates.filter((c) => {
    if (c.file_path?.trim() === cleanPath) {
      removedIds.push(c.id);
      return false;
    }
    return true;
  });
  return {
    nextFrame: {
      ...frame,
      selected: selectedMatches ? null : frame.selected,
      candidates: nextCandidates,
      ...(selectedMatches ? { isExactVisualReuse: false } : {}),
    },
    removedIds,
  };
}

export interface CanvasExtraProjectSettings {
  managerTimeoutSeconds?: number;
  qaPassScore?: number;
  maxQaFails?: number;
  imageQaFailsBeforeFallback?: number;
}

/** Builds a complete, non-redundant cinemaflow-canvas-v2 JSON payload containing project config, all nodes (with objectives & resource paths), and all dependency edges. */
export function buildCanvasExportPayload(opts: {
  projectId: string;
  projectName: string;
  toolId: string;
  isIngredients: boolean;
  snapshot: CinemaFlowProjectState;
  extraSettings?: CanvasExtraProjectSettings;
}) {
  const { projectId, projectName, toolId, isIngredients, snapshot, extraSettings } = opts;
  const characters = snapshot.characters ?? [];
  const assets = snapshot.assets ?? [];

  return {
    format: "cinemaflow-canvas-v2",
    mode: isIngredients ? "ingredients" : "frames",
    exportedAt: new Date().toISOString(),
    project: {
      name: projectName,
      toolId,
      topic: snapshot.topicInput,
      category: snapshot.storyboard?.category ?? "creative",
      sceneCount: snapshot.sceneCount,
      aspectRatio: snapshot.aspectRatio,
      genCountPerNode: snapshot.genCountPerNode,
      videoAspectRatio: snapshot.videoAspectRatio ?? "9:16",
      videoGenCountPerNode: snapshot.videoGenCountPerNode ?? 1,
      defaultVideoDuration: snapshot.defaultVideoDuration,
      autoSequential: snapshot.autoSequential,
      autoReuseImages: snapshot.autoReuseImages,
      ...(snapshot.deskQualityTier !== undefined ? { deskQualityTier: snapshot.deskQualityTier } : {}),
      ...(snapshot.deskQaMode !== undefined ? { deskQaMode: snapshot.deskQaMode } : {}),
      ...(snapshot.imageAgentId !== undefined ? { imageAgentId: snapshot.imageAgentId } : {}),
      ...(extraSettings?.managerTimeoutSeconds !== undefined
        ? { managerTimeoutSeconds: extraSettings.managerTimeoutSeconds }
        : snapshot.managerTimeoutSeconds !== undefined
          ? { managerTimeoutSeconds: snapshot.managerTimeoutSeconds }
          : {}),
      ...(extraSettings?.qaPassScore !== undefined
        ? { qaPassScore: extraSettings.qaPassScore }
        : snapshot.qaPassScore !== undefined
          ? { qaPassScore: snapshot.qaPassScore }
          : {}),
      ...(extraSettings?.maxQaFails !== undefined ? { maxQaFails: extraSettings.maxQaFails } : {}),
      ...(extraSettings?.imageQaFailsBeforeFallback !== undefined
        ? { imageQaFailsBeforeFallback: extraSettings.imageQaFailsBeforeFallback }
        : {}),
    },
    nodes: {
      characters: characters.map((c) => ({
        id: c.id,
        nameVi: c.nameVi,
        prompt: c.prompt,
        images: c.images,
      })),
      assets: assets.map((a) => ({
        ...(a.uid ? { uid: a.uid } : {}),
        id: a.id,
        nameVi: a.nameVi,
        kind: a.kind,
        prompt: a.prompt,
        ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
        candidates: a.candidates,
        selected: a.selected,
      })),
      scenes: snapshot.scenes.map((s) => {
        const imageObjective =
          getCachedObjective(projectId, JSON.stringify(["image", "start", s.plan.id])) ?? "";
        const videoObjective =
          getCachedObjective(projectId, JSON.stringify(["video", "video", s.plan.id])) ?? "";
        const videoPrompt = s.video.customVideoPrompt ?? s.plan.videoPrompt;

        const videoNode = {
          ...(isIngredients || videoObjective ? { objective: videoObjective } : {}),
          prompt: videoPrompt,
          file_path: s.video.file_path,
          candidates: s.video.candidates ?? [],
          ...(s.video.muse_recipient ? { muse_recipient: s.video.muse_recipient } : {}),
          ...(s.video.muse_name ? { muse_name: s.video.muse_name } : {}),
          ...(s.video.lastRenderDuration != null
            ? { lastRenderDuration: s.video.lastRenderDuration }
            : {}),
        };

        if (isIngredients) {
          return {
            id: s.plan.id,
            nameVi: s.plan.nameVi,
            role: s.plan.role,
            durationSeconds: s.plan.durationSeconds,
            scaleAnchorDesc: s.plan.scaleAnchorDesc,
            stateChange: s.plan.stateChange,
            editorialTrimNotes: s.plan.editorialTrimNotes,
            image: {
              objective: imageObjective,
              prompt: s.startFrame.prompt,
              candidates: s.startFrame.candidates,
              selected: s.startFrame.selected,
              ...(s.startFrame.selectedImages !== undefined
                ? { selectedImages: s.startFrame.selectedImages }
                : {}),
            },
            video: videoNode,
          };
        }

        return {
          id: s.plan.id,
          nameVi: s.plan.nameVi,
          role: s.plan.role,
          durationSeconds: s.plan.durationSeconds,
          scaleAnchorDesc: s.plan.scaleAnchorDesc,
          stateChange: s.plan.stateChange,
          editorialTrimNotes: s.plan.editorialTrimNotes,
          ...(s.plan.reusesStartFromSceneEnd ? { reusesStartFromSceneEnd: s.plan.reusesStartFromSceneEnd } : {}),
          ...(s.plan.isMasterStart ? { isMasterStart: s.plan.isMasterStart } : {}),
          startImage: {
            ...(imageObjective ? { objective: imageObjective } : {}),
            prompt: s.startFrame.prompt,
            candidates: s.startFrame.candidates,
            selected: s.startFrame.selected,
            ...(s.startFrame.isExactVisualReuse ? { isExactVisualReuse: true } : {}),
          },
          endImage: {
            prompt: s.endFrame.prompt,
            candidates: s.endFrame.candidates,
            selected: s.endFrame.selected,
          },
          video: videoNode,
        };
      }),
      release: snapshot.release ?? null,
      timelinePreview: snapshot.timelinePreview ?? null,
      positions: snapshot.nodePositions,
      ...(snapshot.referenceOrder ? { referenceOrder: snapshot.referenceOrder } : {}),
    },
    edges: {
      characterEdges: snapshot.characterEdges ?? [],
      imageEdges: snapshot.imageEdges ?? [],
      videoEdges: snapshot.videoEdges ?? [],
    },
  };
}

/** Parses a cinemaflow-canvas-v2 JSON document back into CinemaFlowProjectState and seeds cached media objectives. */
export function parseCanvasImportV2(
  doc: unknown,
  projectId: string,
  fallbackIsIngredients: boolean,
): CinemaFlowProjectState {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Invalid CinemaFlow canvas v2 JSON.");
  }
  const root = doc as Record<string, unknown>;
  const proj =
    root.project && typeof root.project === "object" && !Array.isArray(root.project)
      ? (root.project as Record<string, unknown>)
      : {};
  const nodes =
    root.nodes && typeof root.nodes === "object" && !Array.isArray(root.nodes)
      ? (root.nodes as Record<string, unknown>)
      : null;
  const edges =
    root.edges && typeof root.edges === "object" && !Array.isArray(root.edges)
      ? (root.edges as Record<string, unknown>)
      : {};

  if (!nodes || !Array.isArray(nodes.scenes) || nodes.scenes.length === 0) {
    throw new Error("Invalid CinemaFlow canvas v2 JSON: missing nodes.scenes.");
  }

  const isIngredients =
    root.mode === "ingredients" ? true : root.mode === "frames" ? false : fallbackIsIngredients;

  const rawChars = Array.isArray(nodes.characters) ? nodes.characters : [];
  const characters: CinemaFlowCharacterState[] = rawChars
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
    .map((c, idx) => ({
      id: typeof c.id === "string" && c.id.trim() ? c.id.trim() : `char_${idx + 1}`,
      nameVi: typeof c.nameVi === "string" && c.nameVi.trim() ? c.nameVi.trim() : `Nhân vật ${idx + 1}`,
      prompt: typeof c.prompt === "string" ? c.prompt : "",
      images: Array.isArray(c.images) ? (c.images as CinemaFlowMediaRef[]) : [],
    }));

  const rawScenes = nodes.scenes;
  const sanitizeRef = (item: unknown): CinemaFlowMediaRef | null => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.file_path !== "string" || !obj.file_path.trim()) return null;
    return obj as unknown as CinemaFlowMediaRef;
  };
  const assets = sanitizeAssetList(nodes.assets, sanitizeRef);
  const scenes: CinemaFlowSceneState[] = rawScenes.map((rawScene, idx) => {
    const s = rawScene && typeof rawScene === "object" ? (rawScene as Record<string, unknown>) : {};
    const id = typeof s.id === "string" && s.id.trim() ? s.id.trim() : `S${String(idx + 1).padStart(2, "0")}`;
    const imgObj =
      (s.image && typeof s.image === "object" ? (s.image as Record<string, unknown>) : null) ??
      (s.startImage && typeof s.startImage === "object" ? (s.startImage as Record<string, unknown>) : null) ??
      {};
    const endObj =
      s.endImage && typeof s.endImage === "object" ? (s.endImage as Record<string, unknown>) : {};
    const vidObj =
      s.video && typeof s.video === "object" ? (s.video as Record<string, unknown>) : {};

    const startPrompt = typeof imgObj.prompt === "string" ? imgObj.prompt : "";
    const endPrompt = isIngredients
      ? ""
      : typeof endObj.prompt === "string"
        ? endObj.prompt
        : startPrompt;
    const videoPrompt = typeof vidObj.prompt === "string" ? vidObj.prompt : "";

    if (typeof imgObj.objective === "string" && imgObj.objective.trim()) {
      setCachedObjective(projectId, JSON.stringify(["image", "start", id]), imgObj.objective.trim());
    }
    if (typeof vidObj.objective === "string" && vidObj.objective.trim()) {
      setCachedObjective(projectId, JSON.stringify(["video", "video", id]), vidObj.objective.trim());
    }

    const durationSeconds =
      typeof s.durationSeconds === "number" && Number.isFinite(s.durationSeconds)
        ? s.durationSeconds
        : 5;

    const rawRole = s.role;
    const role =
      rawRole === "hook" || rawRole === "setup" || rawRole === "body" || rawRole === "reward"
        ? rawRole
        : idx === 0
          ? "hook"
          : idx === rawScenes.length - 1
            ? "reward"
            : "body";

    const selectedImages = Array.isArray(imgObj.selectedImages)
      ? (imgObj.selectedImages as CinemaFlowMediaRef[])
      : undefined;
    const startSelected =
      selectedImages !== undefined
        ? (selectedImages[0] ?? null)
        : imgObj.selected && typeof imgObj.selected === "object"
          ? (imgObj.selected as CinemaFlowMediaRef)
          : null;

    return {
      plan: {
        id,
        nameVi: typeof s.nameVi === "string" && s.nameVi.trim() ? s.nameVi.trim() : `Cảnh ${idx + 1}`,
        role,
        durationSeconds,
        editorialTrimNotes: typeof s.editorialTrimNotes === "string" ? s.editorialTrimNotes : "",
        startPrompt,
        endPrompt,
        videoPrompt,
        ...(typeof s.reusesStartFromSceneEnd === "string"
          ? { reusesStartFromSceneEnd: s.reusesStartFromSceneEnd }
          : {}),
        ...(typeof s.isMasterStart === "boolean" ? { isMasterStart: s.isMasterStart } : {}),
        scaleAnchorDesc: typeof s.scaleAnchorDesc === "string" ? s.scaleAnchorDesc : "",
        stateChange: typeof s.stateChange === "string" ? s.stateChange : "",
      },
      startFrame: {
        prompt: startPrompt,
        candidates: Array.isArray(imgObj.candidates) ? (imgObj.candidates as CinemaFlowMediaRef[]) : [],
        selected: startSelected,
        ...(selectedImages !== undefined ? { selectedImages } : {}),
        isExactVisualReuse: Boolean(imgObj.isExactVisualReuse),
      },
      endFrame: {
        prompt: endPrompt,
        candidates: isIngredients
          ? []
          : Array.isArray(endObj.candidates)
            ? (endObj.candidates as CinemaFlowMediaRef[])
            : [],
        selected:
          !isIngredients && endObj.selected && typeof endObj.selected === "object"
            ? (endObj.selected as CinemaFlowMediaRef)
            : null,
      },
      video: {
        file_path: typeof vidObj.file_path === "string" ? vidObj.file_path : null,
        candidates: Array.isArray(vidObj.candidates) ? (vidObj.candidates as CinemaFlowMediaRef[]) : [],
        ...(typeof vidObj.muse_recipient === "string" ? { muse_recipient: vidObj.muse_recipient } : {}),
        ...(typeof vidObj.muse_name === "string" ? { muse_name: vidObj.muse_name } : {}),
        ...(typeof vidObj.lastRenderDuration === "number"
          ? { lastRenderDuration: vidObj.lastRenderDuration }
          : {}),
        customVideoPrompt: videoPrompt,
      },
    };
  });

  const topicInput = typeof proj.topic === "string" ? proj.topic : "";
  const storyboard: CinemaFlowStoryboard = {
    topic: topicInput,
    category: typeof proj.category === "string" ? proj.category : "creative",
    totalDurationSeconds: scenes.reduce((sum, s) => sum + s.plan.durationSeconds, 0),
    ...(assets.length > 0
      ? {
          assets: assets.map((a) => ({
            ...(a.uid ? { uid: a.uid } : {}),
            id: a.id,
            nameVi: a.nameVi,
            kind: a.kind,
            prompt: a.prompt,
            ...(a.usesCharacterRef !== undefined ? { usesCharacterRef: a.usesCharacterRef } : {}),
          })),
        }
      : {}),
    scenes: scenes.map((s) => s.plan),
    dependencyExplanation: "Imported from cinemaflow-canvas-v2",
  };

  return {
    version: "2026-11-26",
    topicInput,
    sceneCount:
      typeof proj.sceneCount === "number" && Number.isFinite(proj.sceneCount)
        ? proj.sceneCount
        : scenes.length,
    aspectRatio: typeof proj.aspectRatio === "string" ? proj.aspectRatio : "9:16",
    genCountPerNode:
      typeof proj.genCountPerNode === "number" && Number.isFinite(proj.genCountPerNode)
        ? proj.genCountPerNode
        : 1,
    videoAspectRatio: typeof proj.videoAspectRatio === "string" ? proj.videoAspectRatio : "9:16",
    videoGenCountPerNode:
      typeof proj.videoGenCountPerNode === "number" && Number.isFinite(proj.videoGenCountPerNode)
        ? proj.videoGenCountPerNode
        : 1,
    defaultVideoDuration:
      typeof proj.defaultVideoDuration === "number" && Number.isFinite(proj.defaultVideoDuration)
        ? proj.defaultVideoDuration
        : 5,
    autoSequential: typeof proj.autoSequential === "boolean" ? proj.autoSequential : true,
    autoReuseImages: typeof proj.autoReuseImages === "boolean" ? proj.autoReuseImages : false,
    ...(typeof proj.managerTimeoutSeconds === "number"
      ? { managerTimeoutSeconds: proj.managerTimeoutSeconds }
      : {}),
    ...(typeof proj.qaPassScore === "number" ? { qaPassScore: proj.qaPassScore } : {}),
    ...(proj.deskQualityTier === "fast" ||
    proj.deskQualityTier === "balanced" ||
    proj.deskQualityTier === "strict" ||
    proj.deskQualityTier === null
      ? { deskQualityTier: proj.deskQualityTier }
      : {}),
    ...(proj.deskQaMode === "none" || proj.deskQaMode === "careful" || proj.deskQaMode === "strict"
      ? { deskQaMode: proj.deskQaMode }
      : {}),
    ...(proj.imageAgentId === null || typeof proj.imageAgentId === "string"
      ? { imageAgentId: proj.imageAgentId }
      : {}),
    characterImages: [],
    characters,
    characterEdges: Array.isArray(edges.characterEdges)
      ? (edges.characterEdges as CinemaFlowEdge[])
      : [],
    ...(assets.length > 0 ? { assets } : {}),
    storyboard,
    scenes,
    nodePositions:
      nodes.positions && typeof nodes.positions === "object" && !Array.isArray(nodes.positions)
        ? (nodes.positions as Record<string, CinemaFlowNodePosition>)
        : {},
    imageEdges: Array.isArray(edges.imageEdges) ? (edges.imageEdges as CinemaFlowEdge[]) : [],
    videoEdges: Array.isArray(edges.videoEdges) ? (edges.videoEdges as CinemaFlowEdge[]) : [],
    ...(nodes.referenceOrder && typeof nodes.referenceOrder === "object"
      ? { referenceOrder: nodes.referenceOrder as Record<string, string[]> }
      : {}),
    release:
      nodes.release && typeof nodes.release === "object"
        ? (nodes.release as CinemaFlowProjectState["release"])
        : null,
    timelinePreview:
      nodes.timelinePreview && typeof nodes.timelinePreview === "object"
        ? (nodes.timelinePreview as CinemaFlowProjectState["timelinePreview"])
        : null,
  };
}

/** Returns a mode-aware sample cinemaflow-canvas-v2 JSON object for the Sample JSON modal. */
export function getSampleCanvasJsonData(isIngredients: boolean) {
  const sampleAssets = [
    {
      id: "asset_0",
      nameVi: "Đĩa bánh pancake vàng ruộm",
      kind: "product" as const,
      prompt:
        "9:16 vertical studio culinary hero shot of a tall stack of golden fluffy artisan pancakes on a ceramic plate, warm soft daylight",
      usesCharacterRef: false,
      candidates: [],
      selected: null,
    },
  ];

  const baseProject = {
    name: "Golden Artisan Pancakes",
    toolId: isIngredients ? "ingredients" : "cinemaflow",
    topic: "Golden artisan pancakes, culinary perfection",
    category: "creative",
    sceneCount: 2,
    aspectRatio: "9:16",
    genCountPerNode: 1,
    videoAspectRatio: "9:16",
    videoGenCountPerNode: 1,
    defaultVideoDuration: 5,
    autoSequential: true,
    autoReuseImages: false,
  };

  if (isIngredients) {
    return {
      format: "cinemaflow-canvas-v2",
      mode: "ingredients",
      project: baseProject,
      nodes: {
        characters: [],
        assets: sampleAssets,
        scenes: [
          {
            id: "S01",
            nameVi: "Gourmet pancake mở màn",
            role: "hook",
            durationSeconds: 5,
            scaleAnchorDesc: "Đĩa bánh 18cm đặt giữa bàn gỗ sáng",
            stateChange: "Bơ tan nhẹ, siro óng ánh",
            editorialTrimNotes: "",
            image: {
              objective: "Tạo khung hình nguyên liệu đĩa pancake vàng ruộm sắc nét",
              prompt:
                "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
              candidates: [],
              selected: null,
              selectedImages: [],
            },
            video: {
              objective: "Chuyển động chậm rưới siro phong lên tháp bánh",
              prompt:
                "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
              file_path: null,
              candidates: [],
            },
          },
          {
            id: "S02",
            nameVi: "Thưởng thức bánh vàng ruộm",
            role: "reward",
            durationSeconds: 6,
            scaleAnchorDesc: "Đĩa bánh kèm quả mọng và nĩa bạc",
            stateChange: "Cắt miếng bánh mềm mịn, hơi ấm bốc lên",
            editorialTrimNotes: "",
            image: {
              objective: "Tạo khung hình thành phẩm bánh phủ dâu tươi hấp dẫn",
              prompt:
                "The plated pancake stack garnished with fresh organic berries on clean marble tabletop, natural daylight",
              candidates: [],
              selected: null,
              selectedImages: [],
            },
            video: {
              objective: "Cảnh thưởng thức cận cảnh tạo cảm giác ngon miệng",
              prompt:
                "Slow motion fork cutting an appetizing tender bite of fluffy pancake with berries and syrup, cinematic culinary quality",
              file_path: null,
              candidates: [],
            },
          },
        ],
        release: null,
        timelinePreview: null,
        positions: {},
      },
      edges: {
        characterEdges: [],
        imageEdges: [{ id: "img-asset0-s0", from: "asset_0", to: "start_0" }],
        videoEdges: [{ id: "vid-0-1", from: "video_0", to: "video_1" }],
      },
    };
  }

  return {
    format: "cinemaflow-canvas-v2",
    mode: "frames",
    project: baseProject,
    nodes: {
      characters: [],
      assets: sampleAssets,
      scenes: [
        {
          id: "S01",
          nameVi: "Gourmet pancake mở màn",
          role: "hook",
          durationSeconds: 5,
          scaleAnchorDesc: "Đĩa bánh 18cm đặt giữa bàn gỗ sáng",
          stateChange: "Từ đĩa bánh khô sang rưới đầy siro phong",
          editorialTrimNotes: "",
          startImage: {
            prompt:
              "A masterfully prepared stack of golden fluffy pancakes on a modern ceramic plate, glistening butter melting on top, gourmet kitchen lighting",
            candidates: [],
            selected: null,
          },
          endImage: {
            prompt:
              "Warm amber maple syrup drizzled lavishly over the stack, gentle steam rising gracefully into the air",
            candidates: [],
            selected: null,
          },
          video: {
            prompt:
              "Rich golden maple syrup cascades down over the warm fluffy pancake stack in slow motion, studio culinary lighting, smooth locked-off camera shot",
            file_path: null,
            candidates: [],
          },
        },
        {
          id: "S02",
          nameVi: "Lật bánh vàng ruộm và thưởng thức",
          role: "reward",
          durationSeconds: 6,
          scaleAnchorDesc: "Chảo gang 24cm và đĩa thành phẩm",
          stateChange: "Từ mặt bánh trên chảo sang đĩa thành phẩm phủ quả mọng",
          editorialTrimNotes: "",
          startImage: {
            prompt:
              "A chef spatula sliding smoothly under the first pancake, golden-brown caramelized base revealed",
            candidates: [],
            selected: null,
          },
          endImage: {
            prompt:
              "The plated stack garnished with fresh organic berries, a fork cutting an appetizing tender bite, ultimate culinary reward",
            candidates: [],
            selected: null,
          },
          video: {
            prompt:
              "Chef spatula flips pancake with effortless fluid flick showing golden toasted crust, slow motion plating with berries and syrup, cinematic quality",
            file_path: null,
            candidates: [],
          },
        },
      ],
      release: null,
      timelinePreview: null,
      positions: {},
    },
    edges: {
      characterEdges: [],
      imageEdges: [
        { id: "img-asset0-s0", from: "asset_0", to: "start_0" },
        { id: "img-se-0", from: "start_0", to: "end_0" },
        { id: "img-es-0-1", from: "end_0", to: "start_1" },
        { id: "img-se-1", from: "start_1", to: "end_1" },
      ],
      videoEdges: [{ id: "vid-0-1", from: "video_0", to: "video_1" }],
    },
  };
}

/** Returns true when sequential generation should skip a frame that already has selected media, valid candidates, or an active generation. */
export function shouldSkipSequentialFrame(
  frame:
    | {
        selected?: { file_path?: string } | null;
        selectedImages?: ReadonlyArray<{ file_path?: string }>;
        candidates?: ReadonlyArray<{ file_path?: string }>;
        isGenerating?: boolean;
      }
    | undefined,
  isIngredients: boolean,
): boolean {
  if (!frame) return false;
  if (frame.isGenerating) return true;
  const hasValidCandidate =
    Array.isArray(frame.candidates) &&
    frame.candidates.some((c) => typeof c?.file_path === "string" && c.file_path.trim().length > 0);
  if (hasValidCandidate) return true;
  if (isIngredients) {
    if (
      Array.isArray(frame.selectedImages) &&
      frame.selectedImages.some((c) => typeof c?.file_path === "string" && c.file_path.trim().length > 0)
    ) {
      return true;
    }
  }
  return Boolean(typeof frame.selected?.file_path === "string" && frame.selected.file_path.trim().length > 0);
}

/**
 * Computes the next step for `runSequentialPipeline` after a node finishes generating candidates.
 * In Ingredients mode, each node advances to the next scene even when multiple candidates are returned
 * so users can review/select candidates later without stalling independent scenes.
 */
export function resolveNextSequentialStep(params: {
  currentIdx: number;
  currentType: "start" | "end";
  isIngredients: boolean;
  candidateCount: number;
}): { done: boolean; nextIdx: number; nextType: "start" | "end" } {
  const { currentIdx, currentType, isIngredients, candidateCount } = params;
  if (candidateCount <= 0) {
    return { done: true, nextIdx: currentIdx, nextType: currentType };
  }
  if (isIngredients) {
    return { done: false, nextIdx: currentIdx + 1, nextType: "start" };
  }
  if (candidateCount === 1) {
    if (currentType === "start") {
      return { done: false, nextIdx: currentIdx, nextType: "end" };
    }
    return { done: false, nextIdx: currentIdx + 1, nextType: "start" };
  }
  return { done: true, nextIdx: currentIdx, nextType: currentType };
}

/**
 * Determines whether selecting a candidate should trigger a new `runSequentialPipeline` run.
 * Prevents interrupting an already-running Ingredients pipeline or spawning duplicate runs
 * when the user approves a candidate on an earlier node mid-sequence.
 */
export function shouldResumeSequentialOnSelect(params: {
  autoSequential: boolean;
  isIngredients: boolean;
  frameType: "start" | "end";
  sceneIdx: number;
  totalScenes: number;
  isSequentialRunning: boolean;
  activeFrameKey: string | null;
  wasGeneratingTarget: boolean;
}): boolean {
  const {
    autoSequential,
    isIngredients,
    frameType,
    sceneIdx,
    totalScenes,
    isSequentialRunning,
    activeFrameKey,
    wasGeneratingTarget,
  } = params;
  if (!autoSequential) return false;
  if (isIngredients && frameType === "start") {
    if (sceneIdx + 1 >= totalScenes) return false;
    if (isSequentialRunning) {
      const targetKey = `${sceneIdx}_${frameType}`;
      return wasGeneratingTarget && activeFrameKey === targetKey;
    }
    return true;
  }
  if (frameType === "start") return true;
  return sceneIdx + 1 < totalScenes;
}

/**
 * Guards a delayed (120ms) sequential resume callback so a stale timer cannot
 * restart the pipeline after Stop, Auto-Sequential toggle-off, or a newer run.
 */
export function shouldRunScheduledSequentialResume(params: {
  autoSequential: boolean;
  scheduledRunId: number;
  currentRunId: number;
  isSequentialRunning: boolean;
}): boolean {
  return (
    params.autoSequential &&
    params.scheduledRunId === params.currentRunId &&
    !params.isSequentialRunning
  );
}

export interface ObjectiveGenTarget {
  sceneIndex: number;
  sceneId: string;
  mediaKey: string;
  kind: "image" | "video";
  prompt: string;
  promptSha1: string;
  hasCharacterReference: boolean;
}

/**
 * Collects all eligible image (`start`) and video (`video`) objective targets
 * from `scenes` that have a non-empty prompt after trim.
 */
export function collectEligibleObjectiveTargets(params: {
  scenes: ReadonlyArray<CinemaFlowSceneState>;
  characters: ReadonlyArray<CinemaFlowCharacterState>;
  characterEdges: ReadonlyArray<CinemaFlowEdge>;
  assets: ReadonlyArray<CinemaFlowAssetState>;
}): ObjectiveGenTarget[] {
  const targets: ObjectiveGenTarget[] = [];
  params.scenes.forEach((scene, idx) => {
    const startPrompt = scene.startFrame.prompt.trim();
    if (startPrompt) {
      targets.push({
        sceneIndex: idx,
        sceneId: scene.plan.id,
        mediaKey: JSON.stringify(["image", "start", scene.plan.id]),
        kind: "image",
        prompt: startPrompt,
        promptSha1: computeTrimmedPromptSha1(startPrompt),
        hasCharacterReference:
          resolveCharacterRefPathsForTarget(
            [...params.characters],
            [...params.characterEdges],
            `start_${idx}`,
            [...params.assets],
          ).length > 0,
      });
    }
    const videoPrompt = (scene.video.customVideoPrompt ?? scene.plan.videoPrompt).trim();
    if (videoPrompt) {
      targets.push({
        sceneIndex: idx,
        sceneId: scene.plan.id,
        mediaKey: JSON.stringify(["video", "video", scene.plan.id]),
        kind: "video",
        prompt: videoPrompt,
        promptSha1: computeTrimmedPromptSha1(videoPrompt),
        hasCharacterReference:
          resolveCharacterRefPathsForTarget(
            [...params.characters],
            [...params.characterEdges],
            `video_${idx}`,
            [...params.assets],
          ).length > 0,
      });
    }
  });
  return targets;
}
