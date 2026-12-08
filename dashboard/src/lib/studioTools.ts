import type {
  CinemaFlowFrameState,
  CinemaFlowMediaRef,
  ToolProject,
} from "../types";
import type { Lang } from "./i18n";

export interface StudioToolMeta {
  id: string;
  name: string;
  shortBadge: string;
  versionBadge: string;
  descriptionVi: string;
  descriptionEn: string;
}

export const DEFAULT_STUDIO_TOOL_ID = "cinemaflow";
export const MAX_INGREDIENTS_IMAGES = 5;

export const STUDIO_TOOLS: StudioToolMeta[] = [
  {
    id: "cinemaflow",
    name: "Start-End Frames",
    shortBadge: "SE",
    versionBadge: "2026-11-26",
    descriptionVi:
      "Đạo diễn kịch bản & sản xuất chuỗi video điện ảnh theo cặp ảnh mốc START → END, điều phối Agent và hạm đội Muse xoay vòng.",
    descriptionEn:
      "AI storyboard director & causal START → END frame video production graph orchestrating Agents and rotating Muse fleet.",
  },
  {
    id: "ingredients",
    name: "Ingredients",
    shortBadge: "IG",
    versionBadge: "2026-12-08",
    descriptionVi:
      "Sản xuất video từ 1 node ảnh nguyên liệu (1–5 ảnh thành phần) → node video cho mỗi cảnh, hỗ trợ nối đường tham chiếu tự do.",
    descriptionEn:
      "Video production from 1 ingredient image node (1–5 reference images) → video node per scene, with free reference edges.",
  },
];

export function findStudioTool(toolId?: string | null): StudioToolMeta {
  const clean = (toolId ?? "").trim().toLowerCase();
  return STUDIO_TOOLS.find((tool) => tool.id === clean) ?? STUDIO_TOOLS[0];
}

export function studioToolDescription(tool: StudioToolMeta, lang: Lang): string {
  return lang === "vi" ? tool.descriptionVi : tool.descriptionEn;
}

export function isIngredientsTool(toolId?: string | null): boolean {
  return (toolId ?? "").trim().toLowerCase() === "ingredients";
}

export function isDeskOrchestrated(
  project?: Pick<ToolProject, "orchestrator"> | null,
): boolean {
  return project?.orchestrator === "desk";
}

export function formatDeskOperator(
  project?: Pick<ToolProject, "desk_operator"> | null,
): string {
  const op = project?.desk_operator;
  const agentName = op?.agent_name?.trim() || "";
  const model = op?.model?.trim() || "";
  const credName = op?.credential_name?.trim() || "";
  if (agentName && model) return `${agentName} · ${model}`;
  if (agentName) return agentName;
  if (credName) return credName;
  return "Desktop Agent";
}

export function dedupeMediaRefs(refs: CinemaFlowMediaRef[]): CinemaFlowMediaRef[] {
  const seen = new Set<string>();
  const out: CinemaFlowMediaRef[] = [];
  for (const ref of refs) {
    const path = ref?.file_path?.trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    out.push(ref);
  }
  return out;
}

export function resolveIngredientImages(
  frame:
    | Pick<CinemaFlowFrameState, "selectedImages" | "selected" | "candidates" | "isGenerating">
    | undefined,
): CinemaFlowMediaRef[] {
  if (!frame) return [];
  if (Array.isArray(frame.selectedImages) && frame.selectedImages.length > 0) {
    return dedupeMediaRefs(frame.selectedImages);
  }
  if (frame.selected?.file_path?.trim()) {
    return [frame.selected];
  }
  if (!frame.isGenerating && frame.candidates.length === 1 && frame.candidates[0]?.file_path?.trim()) {
    return [frame.candidates[0]];
  }
  return [];
}
