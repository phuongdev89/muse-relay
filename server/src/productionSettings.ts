import { getRuntimeSetting } from "./runtimeSettings.js";

export const PRODUCTION_SETTING_KEYS = ["managerTimeoutSeconds", "qaPassScore", "maxQaFails", "imageQaFailsBeforeFallback", "imageAgentId"] as const;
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
