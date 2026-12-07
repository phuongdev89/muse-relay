import type { CinemaFlowAssetState, CinemaFlowMediaRef, CinemaFlowSceneState } from "../../types";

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

export function previewImageGallery(items: CanvasPreviewMedia[], current: CanvasPreviewMedia) {
  const matches = (item: CanvasPreviewMedia) => item.file_path === current.file_path &&
    (current.nodeKey === undefined || item.nodeKey === current.nodeKey);
  let index = items.findIndex(item => matches(item) && item.title === current.title);
  if (index < 0) index = items.findIndex(matches);
  const gallery = current.type !== "image" ? [] : index < 0 ? [current, ...items] : items;
  index = current.type === "image" ? Math.max(0, index) : -1;

  const groups = new Map<string, {key: string; label: string; first: CanvasPreviewMedia; count: number}>();
  let imageIndex = 0;
  let activeKey: string | undefined;
  gallery.forEach((item, position) => {
    const key = item.nodeKey ?? `image-${position}`;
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
