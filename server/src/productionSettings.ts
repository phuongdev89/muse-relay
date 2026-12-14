import { getRuntimeSetting } from "./runtimeSettings.js";

export const PRODUCTION_SETTING_KEYS = ["managerTimeoutSeconds", "qaPassScore", "maxQaFails", "imageQaFailsBeforeFallback", "imageAgentId"] as const;
export const PROTECTED_PROJECT_STATE_KEYS = [...PRODUCTION_SETTING_KEYS, "deskQualityTier", "deskQaMode"] as const;

export type DeskQualityTier = "fast" | "balanced" | "strict";
export type DeskQaMode = "none" | "careful" | "strict";
export const DESK_QUALITY_TIERS = ["fast", "balanced", "strict"] as const;
export const DESK_QA_MODES = ["none", "careful", "strict"] as const;

export function normalizeDeskQualityTier(raw: unknown): DeskQualityTier | null {
  return raw === "fast" || raw === "balanced" || raw === "strict" ? raw : null;
}

export function normalizeDeskQaMode(raw: unknown): DeskQaMode | null {
  return raw === "none" || raw === "careful" || raw === "strict" ? raw : null;
}

export function defaultQaModeForTier(tier: DeskQualityTier): DeskQaMode {
  if (tier === "strict") return "strict";
  if (tier === "balanced") return "careful";
  return "none";
}

export function computeStrictMinWorkers(capableCount: number): number {
  return Math.max(1, Math.ceil(Math.max(0, capableCount) / 2));
}

export function buildDeskQualityPresets(counts: {
  capableImageCount: number;
  liveImageCount: number;
  capableVideoCount: number;
  liveVideoCount: number;
}) {
  const strictImageMin = computeStrictMinWorkers(counts.capableImageCount);
  const strictVideoMin = computeStrictMinWorkers(counts.capableVideoCount);
  const imageReachableBase = counts.capableImageCount > 0 && counts.liveImageCount >= 1;
  const videoReachableBase = counts.capableVideoCount > 0 && counts.liveVideoCount >= 1;
  return {
    question_vi: "anh muốn chất lượng đầu ra thế nào?",
    worker_summary: {
      capable_image_count: counts.capableImageCount,
      live_image_count: counts.liveImageCount,
      capable_video_count: counts.capableVideoCount,
      live_video_count: counts.liveVideoCount,
    },
    tiers: [
      {
        tier: "fast" as const,
        label_vi: "Tạo video ra dùng luôn, khỏi kiểm tra",
        image_count: 4,
        video_count: 1,
        qa_mode: "none" as const,
        review_candidates: false,
        image_min_workers: 1,
        video_min_workers: 1,
        image_threshold_reachable: imageReachableBase,
        video_threshold_reachable: videoReachableBase,
      },
      {
        tier: "balanced" as const,
        label_vi: "Kiểm tra kỹ kỹ 1 tí",
        image_count: 8,
        video_count: 4,
        qa_mode: "careful" as const,
        review_candidates: true,
        image_min_workers: 1,
        video_min_workers: 1,
        image_threshold_reachable: imageReachableBase,
        video_threshold_reachable: videoReachableBase,
      },
      {
        tier: "strict" as const,
        label_vi: "Kiểm tra gắt gao, đảm bảo chất lượng đầu ra tuyệt phẩm",
        image_count: strictImageMin,
        video_count: strictVideoMin,
        qa_mode: "strict" as const,
        review_candidates: true,
        min_qa_pass_score: 85,
        image_min_workers: strictImageMin,
        video_min_workers: strictVideoMin,
        image_threshold_reachable:
          counts.capableImageCount > 0 && counts.liveImageCount >= strictImageMin,
        video_threshold_reachable:
          counts.capableVideoCount > 0 && counts.liveVideoCount >= strictVideoMin,
      },
    ],
  };
}
export function productionPolicy(state: Record<string, any> = {}) {
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const value = state[key];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
  };
  return {
    timeoutMs: integer("managerTimeoutSeconds", Math.round(getRuntimeSetting("JOB_WAIT_TIMEOUT_MS") / 1000), 60, 3600) * 1000,
    qaPassScore: integer("qaPassScore", getRuntimeSetting("DEFAULT_QA_PASS_SCORE"), 1, 100),
    maxQaFails: integer("maxQaFails", getRuntimeSetting("MAX_QA_ATTEMPTS"), 1, 100),
    imageQaFailsBeforeFallback: integer("imageQaFailsBeforeFallback", getRuntimeSetting("IMAGE_QA_FAILS_BEFORE_FALLBACK"), 1, 100),
    imageAgentId: typeof state.imageAgentId === "string" ? state.imageAgentId : "",
  };
}
export function qaFailureDecision(state: Record<string, any>, kind: "image" | "video", museFails: number, imageFails: number) {
  const policy = productionPolicy(state);
  return {
    stop: museFails + imageFails >= policy.maxQaFails,
    useImageAgent: kind === "image" && Boolean(policy.imageAgentId) && museFails >= policy.imageQaFailsBeforeFallback,
  };
}
