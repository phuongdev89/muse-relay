import { db } from "./db.js";

export type RuntimeSettingKey =
  | "CLAIM_LEASE_SECONDS"
  | "CHAT_CLAIM_LEASE_SECONDS"
  | "CANDIDATE_LIMIT"
  | "HEARTBEAT_THROTTLE_MS"
  | "LEASE_SWEEP_INTERVAL_MS"
  | "JOB_WAIT_TIMEOUT_MS"
  | "WARM_STAY_ON_WINDOW_MS"
  | "STAY_ON_KEEPALIVE_INTERVAL_MS"
  | "IMAGE_QA_FAILS_BEFORE_FALLBACK"
  | "MAX_QA_ATTEMPTS"
  | "MIN_GOOD_SCORE"
  | "DEFAULT_QA_PASS_SCORE";

export type RuntimeSettingCategory = "queue" | "cinema" | "qa";

export interface RuntimeSettingMeta {
  key: RuntimeSettingKey;
  labelVi: string;
  labelEn: string;
  category: RuntimeSettingCategory;
  type: "number";
  min: number;
  max: number;
  defaultValue: number;
  descriptionVi: string;
  descriptionEn: string;
}

export interface RuntimeSettingWithMeta extends RuntimeSettingMeta {
  value: number;
  isOverridden: boolean;
  updatedAt: string | null;
}

const RUNTIME_SETTINGS_SCHEMA: readonly RuntimeSettingMeta[] = [
  {
    key: "CHAT_CLAIM_LEASE_SECONDS",
    labelVi: "Thời hạn lease claim chat (giây)",
    labelEn: "Chat Claim Lease Duration (seconds)",
    category: "queue",
    type: "number",
    min: 60,
    max: 86400,
    defaultValue: 10 * 60,
    descriptionVi: "Lease cho tin chat; báo tiến độ đúng claim gia hạn thêm khoảng này.",
    descriptionEn: "Chat claim lease; valid claim progress renews it by this duration.",
  },
  {
    key: "CLAIM_LEASE_SECONDS",
    labelVi: "Thời hạn lease claim (giây)",
    labelEn: "Claim Lease Duration (seconds)",
    category: "queue",
    type: "number",
    min: 60,
    max: 86400,
    defaultValue: 30 * 60,
    descriptionVi:
      "Thời gian tối đa một agent giữ lease cho message đã claim trước khi hết hạn và được thu hồi.",
    descriptionEn:
      "Maximum time in seconds an agent holds a claim lease before it expires and is reclaimed.",
  },
  {
    key: "CANDIDATE_LIMIT",
    labelVi: "Số lượng candidate mỗi lần claim",
    labelEn: "Claim Candidate Limit",
    category: "queue",
    type: "number",
    min: 1,
    max: 50,
    defaultValue: 5,
    descriptionVi:
      "Số message ứng viên tối đa được quét trong một lần claim.",
    descriptionEn:
      "Maximum number of candidate queued messages inspected per claim attempt.",
  },
  {
    key: "HEARTBEAT_THROTTLE_MS",
    labelVi: "Khoảng throttle heartbeat (ms)",
    labelEn: "Heartbeat Throttle (ms)",
    category: "queue",
    type: "number",
    min: 5000,
    max: 600000,
    defaultValue: 60_000,
    descriptionVi:
      "Khoảng thời gian tối thiểu giữa hai lần ghi last_seen_at xuống SQLite cho cùng một agent.",
    descriptionEn:
      "Minimum interval in milliseconds between SQLite last_seen_at writes for the same agent.",
  },
  {
    key: "LEASE_SWEEP_INTERVAL_MS",
    labelVi: "Chu kỳ quét lease hết hạn (ms)",
    labelEn: "Lease Sweep Interval (ms)",
    category: "queue",
    type: "number",
    min: 5000,
    max: 300000,
    defaultValue: 30_000,
    descriptionVi:
      "Chu kỳ chạy background sweeper để thu hồi các claim lease đã hết hạn (áp dụng khi khởi động lại sweeper).",
    descriptionEn:
      "Interval in milliseconds for the background sweeper that reclaims expired claim leases (applied on sweeper start).",
  },
  {
    key: "JOB_WAIT_TIMEOUT_MS",
    labelVi: "Timeout chờ job hoàn thành (ms)",
    labelEn: "Job Wait Timeout (ms)",
    category: "cinema",
    type: "number",
    min: 60000,
    max: 7200000,
    defaultValue: 35 * 60_000,
    descriptionVi:
      "Thời gian chờ kết quả job mặc định của Cinema Manager khi project chưa cấu hình timeout riêng (managerTimeoutSeconds).",
    descriptionEn:
      "Default time in milliseconds Cinema Manager waits for a dispatched job result when a project does not specify its own managerTimeoutSeconds.",
  },
  {
    key: "WARM_STAY_ON_WINDOW_MS",
    labelVi: "Cửa sổ warm stay-on (ms)",
    labelEn: "Warm Stay-On Window (ms)",
    category: "cinema",
    type: "number",
    min: 30000,
    max: 3600000,
    defaultValue: 570_000,
    descriptionVi:
      "Khoảng thời gian sau hoạt động gần nhất mà agent vẫn được coi là đang warm/active.",
    descriptionEn:
      "Window in milliseconds after last activity during which an agent is considered warm/active.",
  },
  {
    key: "STAY_ON_KEEPALIVE_INTERVAL_MS",
    labelVi: "Chu kỳ gửi keepalive stay-on (ms)",
    labelEn: "Stay-On Keepalive Interval (ms)",
    category: "cinema",
    type: "number",
    min: 30000,
    max: 1800000,
    defaultValue: 7 * 60_000,
    descriptionVi:
      "Khoảng thời gian tối thiểu giữa các lần gửi keepalive giữ agent luôn sẵn sàng.",
    descriptionEn:
      "Minimum interval in milliseconds between stay-on keepalive pings to keep an agent ready.",
  },
  {
    key: "IMAGE_QA_FAILS_BEFORE_FALLBACK",
    labelVi: "QA ảnh fail tối đa sẽ gọi model ảnh",
    labelEn: "Image QA failures before image-model fallback",
    category: "qa", type: "number", min: 1, max: 100, defaultValue: 2,
    descriptionVi: "Ngưỡng mặc định để chuyển sang model ảnh đã chọn trong project. Chỉ áp dụng cho ảnh; giới hạn dừng vẫn tính tổng QA fail của cả hai loại agent.",
    descriptionEn: "Default image QA failure threshold for switching to a project's selected image model. Video is excluded; the stop limit counts failures from both agent types.",
  },
  {
    key: "MAX_QA_ATTEMPTS",
    labelVi: "Số lần thử QA tối đa",
    labelEn: "Max QA Attempts",
    category: "qa",
    type: "number",
    min: 1,
    max: 10,
    defaultValue: 3,
    descriptionVi:
      "Tổng QA fail tối đa cho mỗi ảnh/video trước khi dừng toàn bộ sản xuất; gồm cả agent sản xuất và model ảnh. Project có thể ghi đè.",
    descriptionEn:
      "Maximum combined production-agent and image-model QA failures per image/video before stopping production. Projects may override this.",
  },
  {
    key: "MIN_GOOD_SCORE",
    labelVi: "Điểm QA tốt tối thiểu",
    labelEn: "Min Good QA Score",
    category: "qa",
    type: "number",
    min: 1,
    max: 100,
    defaultValue: 70,
    descriptionVi:
      "Ngưỡng điểm QA tối thiểu để chấp nhận kết quả ngay mà không cần giao thêm lượt bổ sung.",
    descriptionEn:
      "Minimum QA score to accept an approved result without dispatching supplementary rounds.",
  },
  {
    key: "DEFAULT_QA_PASS_SCORE",
    labelVi: "Điểm QA đạt mặc định",
    labelEn: "Default QA Pass Score",
    category: "qa",
    type: "number",
    min: 1,
    max: 100,
    defaultValue: 75,
    descriptionVi:
      "Điểm QA đạt mặc định khi project chưa cấu hình ngưỡng qaPassScore riêng.",
    descriptionEn:
      "Default QA pass threshold when a project does not specify its own qaPassScore.",
  },
] as const;

const SCHEMA_BY_KEY = new Map<RuntimeSettingKey, RuntimeSettingMeta>(
  RUNTIME_SETTINGS_SCHEMA.map((item) => [item.key, item]),
);

const overridesCache = new Map<RuntimeSettingKey, { value: number; updatedAt: string }>();
let initialized = false;

function ensureInitialized(): void {
  if (initialized) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_runtime_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  const rows = db
    .prepare("SELECT key, value_json, updated_at FROM relay_runtime_settings")
    .all() as Array<{ key: string; value_json: string; updated_at: string }>;

  for (const row of rows) {
    const meta = SCHEMA_BY_KEY.get(row.key as RuntimeSettingKey);
    if (!meta) continue;
    try {
      const parsed = JSON.parse(row.value_json);
      if (
        typeof parsed === "number" &&
        Number.isFinite(parsed) &&
        parsed >= meta.min &&
        parsed <= meta.max
      ) {
        overridesCache.set(meta.key, { value: parsed, updatedAt: row.updated_at });
      }
    } catch {
      // Ignore malformed stored JSON; fall back to defaultValue.
    }
  }
  initialized = true;
}

export function getRuntimeSetting(key: RuntimeSettingKey): number {
  ensureInitialized();
  const cached = overridesCache.get(key);
  if (cached !== undefined) return cached.value;
  const meta = SCHEMA_BY_KEY.get(key);
  if (!meta) {
    throw new Error(`Unknown runtime setting key: ${String(key)}`);
  }
  return meta.defaultValue;
}

export function getAllRuntimeSettingsWithMeta(): RuntimeSettingWithMeta[] {
  ensureInitialized();
  return RUNTIME_SETTINGS_SCHEMA.map((meta) => {
    const override = overridesCache.get(meta.key);
    return {
      ...meta,
      value: override !== undefined ? override.value : meta.defaultValue,
      isOverridden: override !== undefined,
      updatedAt: override?.updatedAt ?? null,
    };
  });
}

export function updateRuntimeSettings(
  patch: Record<string, unknown>,
): RuntimeSettingWithMeta[] {
  ensureInitialized();
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("Settings patch must be a JSON object");
  }

  const entries = Object.entries(patch);
  const validated: Array<{ meta: RuntimeSettingMeta; value: number }> = [];

  for (const [rawKey, rawVal] of entries) {
    const meta = SCHEMA_BY_KEY.get(rawKey as RuntimeSettingKey);
    if (!meta) {
      throw new Error(`Unknown runtime setting key: ${rawKey}`);
    }
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal) || !Number.isInteger(rawVal)) {
      throw new Error(
        `Setting ${rawKey} must be a finite integer between ${meta.min} and ${meta.max}`,
      );
    }
    if (rawVal < meta.min || rawVal > meta.max) {
      throw new Error(
        `Setting ${rawKey} must be between ${meta.min} and ${meta.max} (got ${rawVal})`,
      );
    }
    validated.push({ meta, value: rawVal });
  }

  const now = new Date().toISOString();
  const upsertStmt = db.prepare(`
    INSERT INTO relay_runtime_settings (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare("DELETE FROM relay_runtime_settings WHERE key = ?");

  const applyTx = db.transaction(() => {
    for (const { meta, value } of validated) {
      if (value === meta.defaultValue) {
        deleteStmt.run(meta.key);
        overridesCache.delete(meta.key);
      } else {
        upsertStmt.run(meta.key, JSON.stringify(value), now);
        overridesCache.set(meta.key, { value, updatedAt: now });
      }
    }
  });
  applyTx();

  return getAllRuntimeSettingsWithMeta();
}

export function resetRuntimeSettings(): RuntimeSettingWithMeta[] {
  ensureInitialized();
  db.prepare("DELETE FROM relay_runtime_settings").run();
  overridesCache.clear();
  return getAllRuntimeSettingsWithMeta();
}
