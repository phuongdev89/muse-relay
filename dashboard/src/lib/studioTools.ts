import type { Lang } from "./i18n";

export interface StudioToolMeta {
  id: string;
  name: string;
  versionBadge: string;
  descriptionVi: string;
  descriptionEn: string;
}

export const DEFAULT_STUDIO_TOOL_ID = "cinemaflow";

export const STUDIO_TOOLS: StudioToolMeta[] = [
  {
    id: "cinemaflow",
    name: "CinemaFlow",
    versionBadge: "2026-11-26",
    descriptionVi:
      "Đạo diễn kịch bản & sản xuất chuỗi video điện ảnh theo đồ thị gia phả Top-to-Bottom, điều phối OpenAI Agent và hạm đội Muse xoay vòng.",
    descriptionEn:
      "AI storyboard director & top-to-bottom causal video production graph orchestrating an OpenAI Agent and rotating Muse fleet.",
  },
];

export function findStudioTool(toolId?: string | null): StudioToolMeta {
  const clean = (toolId ?? "").trim().toLowerCase();
  return STUDIO_TOOLS.find((tool) => tool.id === clean) ?? STUDIO_TOOLS[0];
}

export function studioToolDescription(tool: StudioToolMeta, lang: Lang): string {
  return lang === "vi" ? tool.descriptionVi : tool.descriptionEn;
}
