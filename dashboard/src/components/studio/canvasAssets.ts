import type {
  CinemaFlowAssetKind,
  CinemaFlowAssetState,
  CinemaFlowEdge,
  CinemaFlowMediaRef,
  CinemaFlowNodePosition,
} from "../../types";

export const MAX_IMAGE_REF_PATHS = 4;
export const MAX_VIDEO_REF_PATHS = 6;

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
