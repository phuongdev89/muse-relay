import type { CinemaFlowAssetState, CinemaFlowEdge, CinemaFlowMediaRef, CinemaFlowSceneState } from "../../types";

export interface CanvasPreviewMedia {
  file_path: string;
  type: "image" | "video";
  title: string;
  museName?: string;
  nodeKey?: string;
  nodeLabel?: string;
  isCandidate?: boolean;
}

export function canvasPreviewImages(characters: CinemaFlowMediaRef[], scenes: CinemaFlowSceneState[], assets: CinemaFlowAssetState[] = []): CanvasPreviewMedia[] {
  const images: CanvasPreviewMedia[] = [];
  const add = (nodeKey: string, nodeLabel: string, media: (CinemaFlowMediaRef | null | undefined)[], getTitle: (index: number) => string, includesCandidates = false) => {
    const seen = new Set<string>();
    media.forEach((item, index) => {
      if (!item?.file_path?.trim() || seen.has(item.file_path)) return;
      seen.add(item.file_path);
      images.push({file_path: item.file_path, type: "image", title: getTitle(index), museName: item.muse_name, nodeKey, nodeLabel, isCandidate: includesCandidates && index > 0});
    });
  };
  add("characters", "Characters", characters, index => `Character #${index + 1}`);
  assets.forEach((asset, index) => add(`asset_${index}`, asset.nameVi, [asset.selected, ...asset.candidates],
    n => n === 0 ? asset.nameVi : `${asset.nameVi} #${n}`, true));
  scenes.forEach((scene, index) => {
    for (const frameType of ["start", "end"] as const) {
      const frame = frameType === "start" ? scene.startFrame : scene.endFrame;
      const label = `${scene.plan.id}_${frameType.toUpperCase()}`;
      add(`${frameType}_${index}`, label, [frame.selected, ...frame.candidates], n => n === 0 ? label : `${label} #${n}`, true);
    }
  });
  return images;
}

export function canvasPreviewVideos(scenes: CinemaFlowSceneState[]): CanvasPreviewMedia[] {
  const videos: CanvasPreviewMedia[] = [];
  scenes.forEach((scene, index) => {
    const nodeKey = `video_${index}`;
    const nodeLabel = `${scene.plan.id}_VIDEO`;
    const selected: CinemaFlowMediaRef | null = scene.video.file_path?.trim()
      ? {
          id: `selected_video_${index}`,
          file_path: scene.video.file_path,
          muse_recipient: scene.video.muse_recipient,
          muse_name: scene.video.muse_name,
        }
      : null;
    const media = [selected, ...(scene.video.candidates ?? [])];
    const seen = new Set<string>();
    media.forEach((item, mediaIndex) => {
      if (!item?.file_path?.trim() || seen.has(item.file_path)) return;
      seen.add(item.file_path);
      videos.push({
        file_path: item.file_path,
        type: "video",
        title: mediaIndex === 0 ? `${scene.plan.id} Video` : `${nodeLabel} #${mediaIndex}`,
        museName: item.muse_name,
        nodeKey,
        nodeLabel,
        isCandidate: mediaIndex > 0,
      });
    });
  });
  return videos;
}

function buildPreviewGallery(
  items: CanvasPreviewMedia[],
  current: CanvasPreviewMedia,
  mediaType: "image" | "video",
) {
  const matches = (item: CanvasPreviewMedia) => item.file_path === current.file_path &&
    (current.nodeKey === undefined || item.nodeKey === current.nodeKey);
  let index = items.findIndex(item => matches(item) && item.title === current.title);
  if (index < 0) index = items.findIndex(matches);
  const gallery = current.type !== mediaType ? [] : index < 0 ? [current, ...items] : items;
  index = current.type === mediaType ? Math.max(0, index) : -1;

  const groups = new Map<string, {key: string; label: string; first: CanvasPreviewMedia; count: number}>();
  let imageIndex = 0;
  let activeKey: string | undefined;
  gallery.forEach((item, position) => {
    const key = item.nodeKey ?? `${mediaType}-${position}`;
    const node = groups.get(key) ?? {key, label: item.nodeLabel ?? item.title, first: item, count: 0};
    if (position === index) {
      activeKey = key;
      imageIndex = node.count;
    }
    node.count += 1;
    groups.set(key, node);
  });
  const nodes = [...groups.values()];
  return {
    items: gallery, index, nodes, activeKey, imageIndex, imageCount: activeKey ? groups.get(activeKey)?.count : 0,
    previous: gallery.length > 1 ? gallery[(index + gallery.length - 1) % gallery.length] : undefined,
    next: gallery.length > 1 ? gallery[(index + 1) % gallery.length] : undefined,
  };
}

export function previewImageGallery(items: CanvasPreviewMedia[], current: CanvasPreviewMedia) {
  return buildPreviewGallery(items, current, "image");
}

export function previewVideoGallery(items: CanvasPreviewMedia[], current: CanvasPreviewMedia) {
  return buildPreviewGallery(items, current, "video");
}

export function candidateIndexAfterDeletion(remaining: CinemaFlowMediaRef[], deletedIndex: number): number {
  const next = remaining.findIndex((candidate, index) => index >= deletedIndex && candidate.file_path?.trim());
  if (next >= 0) return next;
  for (let index = remaining.length - 1; index >= 0; index--) {
    if (remaining[index]?.file_path?.trim()) return index;
  }
  return -1;
}

export type ImageCandidateTarget =
  | {kind: "frame"; sceneIndex: number; frameType: "start" | "end"; candidateIndex: number}
  | {kind: "asset"; assetIndex: number; candidateIndex: number};

export function candidateImageTitle(target: ImageCandidateTarget): string {
  const label = target.kind === "asset" ? `Asset ${target.assetIndex + 1}` : `S${String(target.sceneIndex + 1).padStart(2, "0")}_${target.frameType.toUpperCase()}`;
  return `${label} #${target.candidateIndex + 1}`;
}

export function canvasFrameCandidatePreviews(scenes: CinemaFlowSceneState[]) {
  return scenes.flatMap((scene, sceneIndex) => (["start", "end"] as const).flatMap(frameType =>
    scene[frameType === "start" ? "startFrame" : "endFrame"].candidates.map((candidate, candidateIndex) => {
      const target = {kind: "frame" as const, sceneIndex, frameType, candidateIndex, candidate};
      return {...target, file_path: candidate.file_path, type: "image" as const, title: candidateImageTitle(target), museName: candidate.muse_name, nodeKey: `${frameType}_${sceneIndex}`, nodeLabel: `${scene.plan.id}_${frameType.toUpperCase()}`};
    }).filter(item => item.file_path?.trim()),
  ));
}

export function canvasVideoCandidatePreviews(scenes: CinemaFlowSceneState[]) {
  return scenes.flatMap((scene, sceneIndex) =>
    (scene.video.candidates ?? []).map((candidate, candidateIndex) => {
      const nodeLabel = `${scene.plan.id}_VIDEO`;
      return {
        kind: "video" as const,
        sceneIndex,
        candidateIndex,
        candidate,
        file_path: candidate.file_path,
        type: "video" as const,
        title: `${nodeLabel} #${candidateIndex + 1}`,
        museName: candidate.muse_name,
        nodeKey: `video_${sceneIndex}`,
        nodeLabel,
      };
    }).filter(item => item.file_path?.trim()),
  );
}

export function canvasAssetCandidatePreviews(assets: CinemaFlowAssetState[]) {
  return assets.flatMap((asset, assetIndex) => asset.candidates.map((candidate, candidateIndex) => {
    const target = {kind: "asset" as const, assetIndex, candidateIndex, candidate};
    return {...target, file_path: candidate.file_path, type: "image" as const, title: candidateImageTitle(target), museName: candidate.muse_name, nodeKey: `asset_${assetIndex}`, nodeLabel: asset.nameVi};
  }).filter(item => item.file_path?.trim()));
}

export function canvasPreviewObjective(
  media: CanvasPreviewMedia,
  scenes: CinemaFlowSceneState[],
  assets: CinemaFlowAssetState[] = [],
) {
  const [nodeType, index] = media.nodeKey?.split("_") ?? [];
  const scene = scenes[Number(index)];
  const asset = nodeType === "asset" ? assets[Number(index)] : undefined;

  let prompt = asset?.prompt ?? "";
  if (scene) {
    if (nodeType === "start") prompt = scene.startFrame.prompt;
    if (nodeType === "end") prompt = scene.endFrame.prompt;
    if (nodeType === "video") prompt = scene.video.customVideoPrompt ?? scene.plan.videoPrompt;
  }
  const nodeId = asset?.id ?? scene?.plan.id;
  return {
    prompt: prompt.trim(),
    mediaKey: JSON.stringify(nodeId
      ? [media.type, nodeType, nodeId]
      : [media.type, nodeType, null, media.file_path]),
  };
}

/** Returns `nodeKey` (`asset_N`, `start_N`, or `end_N`) when `media` is an image on an unapproved node, else null. */
export function getUnapprovedImageNodeKey(
  media: CanvasPreviewMedia | null | undefined,
  scenes: CinemaFlowSceneState[],
  assets: CinemaFlowAssetState[] = [],
): string | null {
  if (!media || media.type !== "image" || !media.nodeKey) return null;
  const match = /^(asset|start|end)_(\d+)$/.exec(media.nodeKey);
  if (!match) return null;
  const kind = match[1];
  const index = Number(match[2]);
  if (!Number.isInteger(index) || index < 0) return null;
  if (kind === "asset") {
    const asset = assets[index];
    if (!asset) return null;
    return asset.selected?.file_path?.trim() ? null : media.nodeKey;
  }
  const scene = scenes[index];
  if (!scene) return null;
  const frame = kind === "start" ? scene.startFrame : scene.endFrame;
  return frame.selected?.file_path?.trim() ? null : media.nodeKey;
}

/** Appends a newly generated candidate to the end of `existing`, deduplicating only by candidate id. */
export function appendCandidateToNode(
  existing: CinemaFlowMediaRef[],
  incoming: CinemaFlowMediaRef,
): CinemaFlowMediaRef[] {
  if (incoming.id && existing.some((c) => c.id === incoming.id)) {
    return existing;
  }
  return [...existing, incoming];
}

export interface PreviousFrameNodePreview {
  nodeKey: string;
  nodeLabel: string;
  file_path: string | null;
  museName?: string;
  isApproved: boolean;
}

/**
 * Resolves the previous shot-frame node's image for side-by-side comparison in an image preview modal.
 * Returns null for Shot 1 Start (`start_0`), non-frame nodes (`characters`, `asset_*`), and non-image previews.
 */
export function getPreviousFrameNodePreview(
  media: CanvasPreviewMedia | null | undefined,
  scenes: CinemaFlowSceneState[],
  imageEdges: CinemaFlowEdge[] = [],
): PreviousFrameNodePreview | null {
  if (!media || media.type !== "image" || !media.nodeKey) return null;
  const match = /^(start|end)_(\d+)$/.exec(media.nodeKey);
  if (!match) return null;
  const frameType = match[1] as "start" | "end";
  const sceneIndex = Number(match[2]);
  if (!Number.isInteger(sceneIndex) || sceneIndex < 0 || !scenes[sceneIndex]) return null;
  if (sceneIndex === 0 && frameType === "start") return null;

  const fallbackKey = frameType === "end" ? `start_${sceneIndex}` : `end_${sceneIndex - 1}`;
  const incomingFrameKeys = imageEdges
    .filter((edge) => edge.to === media.nodeKey && edge.from !== media.nodeKey)
    .map((edge) => edge.from)
    .filter((fromKey) => {
      const m = /^(start|end)_(\d+)$/.exec(fromKey);
      return Boolean(m && scenes[Number(m[2])]);
    });

  const prevKey = incomingFrameKeys.includes(fallbackKey)
    ? fallbackKey
    : (incomingFrameKeys[0] ?? fallbackKey);
  const prevMatch = /^(start|end)_(\d+)$/.exec(prevKey);
  if (!prevMatch) return null;
  const prevType = prevMatch[1] as "start" | "end";
  const prevIndex = Number(prevMatch[2]);
  const prevScene = scenes[prevIndex];
  if (!prevScene) return null;

  const prevFrame = prevType === "start" ? prevScene.startFrame : prevScene.endFrame;
  const selected = prevFrame.selected?.file_path?.trim() ? prevFrame.selected : null;
  const fallbackCandidate = selected ? null : (prevFrame.candidates.find((c) => c.file_path?.trim()) ?? null);
  const resolved = selected ?? fallbackCandidate;

  return {
    nodeKey: prevKey,
    nodeLabel: `${prevScene.plan.id}_${prevType.toUpperCase()}`,
    file_path: resolved?.file_path ?? null,
    museName: resolved?.muse_name,
    isApproved: Boolean(selected),
  };
}
