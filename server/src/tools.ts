import express, { type Express, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { getOwnerAuth, requireOwnerAuth } from "./auth.js";
import { db } from "./db.js";
import { validateDropboxPath } from "./dropbox.js";
import {
  insertMuseJob,
  pollMuseResult,
  readResultOutput,
  resolveMuseModel,
} from "./gateway.js";
import {
  extractCompletionContent,
  fetchOpenAIAgentById,
  formatOpenAIHttpError,
  normalizeChatCompletionsUrl,
  parseCompletionPayload,
} from "./openai.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARAM_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;

const IMAGE_ASPECT_RATIOS = new Set(["9:16", "16:9", "1:1", "4:5", "3:4"]);
const VIDEO_ASPECT_RATIOS = new Set(["9:16", "16:9"]);
const REFERENCE_MODES = new Set(["none", "optional", "required"]);

const STEP_POLL_TIMEOUT_MS = 300_000;
const OPENAI_CHAT_TIMEOUT_MS = 180_000;
const MAX_RUNS_LIST = 50;

export interface ToolParam {
  key: string;
  label: string;
  type: "text" | "select";
  required?: boolean;
  placeholder?: string;
  options?: string[];
  default?: string;
}

export interface ToolStep {
  id: string;
  kind: "image" | "video";
  title: string;
  prompt_template: string;
  aspect_ratio: string;
  count?: number;
  duration_seconds?: number;
  reference: "none" | "optional" | "required";
  from_steps: string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  params: ToolParam[];
  steps: ToolStep[];
}

export interface ToolRecord {
  id: string;
  name: string;
  definition: ToolDefinition;
  created_at: string;
  updated_at: string;
}

export interface ToolRunStepState {
  step_id: string;
  kind: "image" | "video";
  title: string;
  status: "queued" | "running" | "done" | "failed";
  message_id: string | null;
  dropbox_paths: string[];
  error: string | null;
}

export interface ToolRunRecord {
  id: string;
  tool_id: string;
  recipient: string;
  status: "queued" | "running" | "done" | "failed";
  error: string | null;
  params: Record<string, string>;
  references_by_step: Record<string, string[]>;
  steps: ToolRunStepState[];
  created_at: string;
  updated_at: string;
}

interface ToolDbRow {
  id: string;
  owner_id: string;
  name: string;
  definition_json: string;
  created_at: string;
  updated_at: string;
}

interface ToolRunDbRow {
  id: string;
  tool_id: string;
  owner_id: string;
  recipient: string;
  status: "queued" | "running" | "done" | "failed";
  error: string | null;
  params_json: string;
  steps_json: string;
  created_at: string;
  updated_at: string;
}

interface StoredRunParams {
  values: Record<string, string>;
  references_by_step: Record<string, string[]>;
}

const TOOL_BUILDER_PROMPT = `Bạn là trợ lý thiết kế Tool AI tạo ảnh và video cho Muse Relay Studio.
Nhiệm vụ của bạn là trò chuyện bằng tiếng Việt tự nhiên để giúp người dùng thiết kế quy trình tạo ảnh/video (có thể 1 bước hoặc nhiều bước nối tiếp nhau), và khi đã đủ thông tin thì xuất ra định nghĩa tool ở định dạng JSON chuẩn.

### Quy tắc hội thoại
- Giải thích ngắn gọn, rõ ràng bằng tiếng Việt. Nếu yêu cầu còn thiếu thông tin quan trọng (tỉ lệ khung hình, có cần ảnh tham chiếu không, số bước, phong cách...), bạn có thể hỏi thêm hoặc đề xuất phương án hợp lý rồi xuất luôn JSON.
- Khi đã sẵn sàng xuất định nghĩa tool, hãy kèm **DUY NHẤT 1 code block** dạng:
\`\`\`tool
{ ... }
\`\`\`
- JSON bên trong block \`\`\`tool\`\`\` phải hợp lệ tuyệt đối (không có comment, không có trailing comma) và tuân thủ chính xác schema dưới đây.

### Schema JSON bắt buộc
{
  "name": "Tên tool (1-100 ký tự)",
  "description": "Mô tả ngắn (0-500 ký tự)",
  "params": [
    {
      "key": "ten_bien",
      "label": "Nhãn hiển thị (1-80 ký tự)",
      "type": "text | select",
      "required": true,
      "placeholder": "Gợi ý nhập (tùy chọn)",
      "options": ["lựa chọn 1", "lựa chọn 2"],
      "default": "lựa chọn 1"
    }
  ],
  "steps": [
    {
      "id": "S1",
      "kind": "image | video",
      "title": "Tên bước (1-80 ký tự)",
      "prompt_template": "Prompt chi tiết (nên viết tiếng Anh cho model ảnh/video) dùng biến {ten_bien}",
      "aspect_ratio": "1:1",
      "count": 1,
      "reference": "none | optional | required",
      "from_steps": []
    }
  ]
}

### Ràng buộc kỹ thuật bắt buộc
1. **params** (0..20 phần tử, dùng chung cho tất cả các bước):
   - \`key\`: chỉ gồm chữ cái Latin, số, gạch dưới, bắt đầu bằng chữ cái hoặc \`_\` (\`/^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/\`), không trùng nhau.
   - \`label\`: 1..80 ký tự.
   - \`type\`: \`"text"\` hoặc \`"select"\`. Nếu \`"select"\`, bắt buộc có \`options\` (mảng 1..50 chuỗi khác rỗng). Nếu \`"text"\`, không khai báo \`options\`.
2. **steps** (1..10 bước):
   - \`id\`: dạng \`"S1"\`, \`"S2"\`, ... duy nhất.
   - \`kind\`: \`"image"\` hoặc \`"video"\`.
   - \`title\`: 1..80 ký tự.
   - \`prompt_template\`: 1..4000 ký tự. MỌI placeholder \`{key}\` trong \`prompt_template\` PHẢI khớp với một \`param.key\` đã khai báo trong \`params\`. Tuyệt đối không dùng \`{}\` rỗng hoặc \`{key_chua_khai_bao}\`.
   - Với \`kind: "image"\`: \`aspect_ratio\` chỉ được là \`"9:16"\`, \`"16:9"\`, \`"1:1"\`, \`"4:5"\`, hoặc \`"3:4"\` (mặc định \`"1:1"\`); \`count\` là số nguyên từ \`1\` đến \`4\` (mặc định \`1\`); KHÔNG đặt \`duration_seconds\`.
   - Với \`kind: "video"\`: \`aspect_ratio\` chỉ được là \`"9:16"\` hoặc \`"16:9"\` (mặc định \`"9:16"\`); \`duration_seconds\` là số nguyên từ \`5\` đến \`10\` (mặc định \`8\`); KHÔNG đặt \`count\`.
   - \`reference\`: \`"none"\` (không cần người dùng upload ảnh), \`"optional"\` (người dùng có thể upload ảnh mẫu), \`"required"\` (bắt buộc có ảnh tham chiếu).
   - \`from_steps\`: mảng ID các bước **đứng TRƯỚC** bước hiện tại (DAG — không tự tham chiếu chính mình, không tham chiếu bước sau hoặc ID không tồn tại). Output của các bước trước được tự động truyền làm ảnh tham chiếu (tối đa 4 ảnh với bước image, 2 ảnh với bước video, tính cả ảnh người dùng upload).`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function validatePromptPlaceholders(
  template: string,
  declaredKeys: Set<string>,
  stepId: string,
): string | null {
  const placeholderRe = /\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(template)) !== null) {
    const key = match[1] ?? "";
    if (!declaredKeys.has(key)) {
      return key === ""
        ? `Step ${stepId} contains malformed empty placeholder {}`
        : `Step ${stepId} references unknown param placeholder {${key}}`;
    }
  }
  const stripped = template.replace(/\{[^}]*\}/g, "");
  if (stripped.includes("{") || stripped.includes("}")) {
    return `Step ${stepId} contains unclosed brace in prompt_template`;
  }
  return null;
}

function sanitizeParam(
  raw: unknown,
  index: number,
  seenKeys: Set<string>,
): { ok: true; param: ToolParam } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: `Param at index ${index} must be an object` };
  }

  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  if (!PARAM_KEY_RE.test(key)) {
    return {
      ok: false,
      error: `Param at index ${index} has invalid key "${key}"`,
    };
  }
  if (seenKeys.has(key)) {
    return { ok: false, error: `Duplicate param key "${key}"` };
  }
  seenKeys.add(key);

  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (label.length < 1 || label.length > 80) {
    return {
      ok: false,
      error: `Param "${key}" label must be 1-80 characters`,
    };
  }

  if (raw.type !== "text" && raw.type !== "select") {
    return {
      ok: false,
      error: `Param "${key}" type must be "text" or "select"`,
    };
  }

  if (raw.required !== undefined && typeof raw.required !== "boolean") {
    return {
      ok: false,
      error: `Param "${key}" required must be a boolean`,
    };
  }

  let placeholder: string | undefined;
  if (raw.placeholder !== undefined && raw.placeholder !== null) {
    if (typeof raw.placeholder !== "string") {
      return {
        ok: false,
        error: `Param "${key}" placeholder must be a string`,
      };
    }
    const trimmed = raw.placeholder.trim();
    if (trimmed.length > 200) {
      return {
        ok: false,
        error: `Param "${key}" placeholder must be at most 200 characters`,
      };
    }
    if (trimmed) placeholder = trimmed;
  }

  let options: string[] | undefined;
  if (raw.type === "select") {
    if (
      !Array.isArray(raw.options) ||
      raw.options.length < 1 ||
      raw.options.length > 50
    ) {
      return {
        ok: false,
        error: `Select param "${key}" options must be an array of 1-50 items`,
      };
    }
    const parsedOptions: string[] = [];
    for (let j = 0; j < raw.options.length; j++) {
      const opt = raw.options[j];
      if (typeof opt !== "string" || !opt.trim()) {
        return {
          ok: false,
          error: `Select param "${key}" option at index ${j} must be a non-empty string`,
        };
      }
      parsedOptions.push(opt.trim());
    }
    options = parsedOptions;
  }

  let defaultVal: string | undefined;
  if (raw.default !== undefined && raw.default !== null) {
    if (typeof raw.default !== "string") {
      return {
        ok: false,
        error: `Param "${key}" default must be a string`,
      };
    }
    const trimmed = raw.default.trim();
    if (trimmed) {
      if (raw.type === "text" || (options && options.includes(trimmed))) {
        defaultVal = trimmed;
      }
    }
  }

  const param: ToolParam = {
    key,
    label,
    type: raw.type,
    ...(raw.required !== undefined ? { required: raw.required } : {}),
    ...(placeholder !== undefined ? { placeholder } : {}),
    ...(options !== undefined ? { options } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
  };

  return { ok: true, param };
}

function sanitizeStep(
  raw: unknown,
  index: number,
  seenStepIds: Set<string>,
  priorStepIds: Set<string>,
  declaredParamKeys: Set<string>,
): { ok: true; step: ToolStep } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: `Step at index ${index} must be an object` };
  }

  let id: string;
  if (
    raw.id === undefined ||
    raw.id === null ||
    (typeof raw.id === "string" && raw.id.trim() === "")
  ) {
    id = `S${index + 1}`;
  } else if (typeof raw.id === "string" && STEP_ID_RE.test(raw.id.trim())) {
    id = raw.id.trim();
  } else {
    return { ok: false, error: `Step at index ${index} has invalid id` };
  }

  if (seenStepIds.has(id)) {
    return { ok: false, error: `Duplicate step id "${id}"` };
  }
  seenStepIds.add(id);

  if (raw.kind !== "image" && raw.kind !== "video") {
    return {
      ok: false,
      error: `Step "${id}" kind must be "image" or "video"`,
    };
  }
  const kind = raw.kind;

  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (title.length < 1 || title.length > 80) {
    return {
      ok: false,
      error: `Step "${id}" title must be 1-80 characters`,
    };
  }

  const promptTemplate =
    typeof raw.prompt_template === "string" ? raw.prompt_template.trim() : "";
  if (promptTemplate.length < 1 || promptTemplate.length > 4000) {
    return {
      ok: false,
      error: `Step "${id}" prompt_template must be 1-4000 characters`,
    };
  }

  const placeholderError = validatePromptPlaceholders(
    promptTemplate,
    declaredParamKeys,
    id,
  );
  if (placeholderError) {
    return { ok: false, error: placeholderError };
  }

  const defaultRatio = kind === "image" ? "1:1" : "9:16";
  let aspectRatio = defaultRatio;
  if (
    raw.aspect_ratio !== undefined &&
    raw.aspect_ratio !== null &&
    raw.aspect_ratio !== ""
  ) {
    if (typeof raw.aspect_ratio !== "string") {
      return { ok: false, error: `Step "${id}" aspect_ratio must be a string` };
    }
    const candidate = raw.aspect_ratio.trim();
    const allowed =
      kind === "image" ? IMAGE_ASPECT_RATIOS : VIDEO_ASPECT_RATIOS;
    if (!allowed.has(candidate)) {
      return {
        ok: false,
        error: `Step "${id}" aspect_ratio "${candidate}" is invalid for ${kind}`,
      };
    }
    aspectRatio = candidate;
  }

  let count: number | undefined;
  let durationSeconds: number | undefined;

  if (kind === "image") {
    if (raw.count === undefined || raw.count === null) {
      count = 1;
    } else if (
      typeof raw.count !== "number" ||
      !Number.isInteger(raw.count) ||
      raw.count < 1 ||
      raw.count > 4
    ) {
      return {
        ok: false,
        error: `Step "${id}" count must be an integer 1-4`,
      };
    } else {
      count = raw.count;
    }
  } else {
    if (raw.duration_seconds === undefined || raw.duration_seconds === null) {
      durationSeconds = 8;
    } else if (
      typeof raw.duration_seconds !== "number" ||
      !Number.isInteger(raw.duration_seconds) ||
      raw.duration_seconds < 5 ||
      raw.duration_seconds > 10
    ) {
      return {
        ok: false,
        error: `Step "${id}" duration_seconds must be an integer 5-10`,
      };
    } else {
      durationSeconds = raw.duration_seconds;
    }
  }

  let reference: ToolStep["reference"] = "none";
  if (
    raw.reference !== undefined &&
    raw.reference !== null &&
    raw.reference !== ""
  ) {
    if (
      typeof raw.reference !== "string" ||
      !REFERENCE_MODES.has(raw.reference)
    ) {
      return {
        ok: false,
        error: `Step "${id}" reference must be "none", "optional", or "required"`,
      };
    }
    reference = raw.reference as ToolStep["reference"];
  }

  const fromSteps: string[] = [];
  if (raw.from_steps !== undefined && raw.from_steps !== null) {
    if (!Array.isArray(raw.from_steps)) {
      return { ok: false, error: `Step "${id}" from_steps must be an array` };
    }
    const seenRefs = new Set<string>();
    for (const ref of raw.from_steps) {
      if (typeof ref !== "string") {
        return {
          ok: false,
          error: `Step "${id}" from_steps entries must be strings`,
        };
      }
      const refId = ref.trim();
      if (!priorStepIds.has(refId)) {
        return {
          ok: false,
          error: `Step "${id}" from_steps "${refId}" must reference an earlier step`,
        };
      }
      if (!seenRefs.has(refId)) {
        seenRefs.add(refId);
        fromSteps.push(refId);
      }
    }
  }

  const step: ToolStep = {
    id,
    kind,
    title,
    prompt_template: promptTemplate,
    aspect_ratio: aspectRatio,
    ...(count !== undefined ? { count } : {}),
    ...(durationSeconds !== undefined ? { duration_seconds: durationSeconds } : {}),
    reference,
    from_steps: fromSteps,
  };

  return { ok: true, step };
}

/**
 * Strictly validates and normalizes a ToolDefinition payload (used by CRUD
 * endpoints and the AI builder chat extractor).
 */
export function sanitizeToolDefinition(
  raw: unknown,
): { ok: true; definition: ToolDefinition } | { ok: false; error: string } {
  if (!isRecord(raw)) {
    return { ok: false, error: "Tool definition must be an object" };
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name.length < 1 || name.length > 100) {
    return { ok: false, error: "Tool name must be 1-100 characters" };
  }

  let description = "";
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string") {
      return { ok: false, error: "Tool description must be a string" };
    }
    description = raw.description.trim();
    if (description.length > 500) {
      return {
        ok: false,
        error: "Tool description must be at most 500 characters",
      };
    }
  }

  const rawParams = raw.params === undefined || raw.params === null ? [] : raw.params;
  if (!Array.isArray(rawParams) || rawParams.length > 20) {
    return { ok: false, error: "Tool params must be an array of 0-20 items" };
  }

  const params: ToolParam[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < rawParams.length; i++) {
    const res = sanitizeParam(rawParams[i], i, seenKeys);
    if (!res.ok) return res;
    params.push(res.param);
  }

  if (
    !Array.isArray(raw.steps) ||
    raw.steps.length < 1 ||
    raw.steps.length > 10
  ) {
    return { ok: false, error: "Tool steps must be an array of 1-10 items" };
  }

  const steps: ToolStep[] = [];
  const seenStepIds = new Set<string>();
  const priorStepIds = new Set<string>();
  for (let i = 0; i < raw.steps.length; i++) {
    const res = sanitizeStep(
      raw.steps[i],
      i,
      seenStepIds,
      priorStepIds,
      seenKeys,
    );
    if (!res.ok) return res;
    steps.push(res.step);
    priorStepIds.add(res.step.id);
  }

  return {
    ok: true,
    definition: {
      name,
      description,
      params,
      steps,
    },
  };
}

function extractToolDefinitionCandidate(body: unknown): unknown {
  if (isRecord(body) && "definition" in body && !("steps" in body)) {
    return body.definition;
  }
  return body;
}

function rowToToolRecord(row: ToolDbRow): ToolRecord {
  return {
    id: row.id,
    name: row.name,
    definition: JSON.parse(row.definition_json) as ToolDefinition,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function parseStoredRunParams(raw: string): StoredRunParams {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRunParams> | null;
    const values = isRecord(parsed?.values)
      ? Object.fromEntries(
          Object.entries(parsed.values).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};
    const refs: Record<string, string[]> = {};
    if (isRecord(parsed?.references_by_step)) {
      for (const [k, v] of Object.entries(parsed.references_by_step)) {
        if (Array.isArray(v)) {
          refs[k] = v.filter((p): p is string => typeof p === "string");
        }
      }
    }
    return { values, references_by_step: refs };
  } catch {
    return { values: {}, references_by_step: {} };
  }
}

function parseStoredSteps(raw: string): ToolRunStepState[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ToolRunStepState[]) : [];
  } catch {
    return [];
  }
}

function rowToToolRunRecord(row: ToolRunDbRow): ToolRunRecord {
  const stored = parseStoredRunParams(row.params_json);
  return {
    id: row.id,
    tool_id: row.tool_id,
    recipient: row.recipient,
    status: row.status,
    error: row.error,
    params: stored.values,
    references_by_step: stored.references_by_step,
    steps: parseStoredSteps(row.steps_json),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function fillPromptTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{([^}]*)\}/g, (_, key: string) => values[key] ?? "");
}

function extractToolFromContent(content: string): ToolDefinition | null {
  const fenceRe = /```tool\b\s*([\s\S]*?)```/gi;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(content)) !== null) {
    if (match[1]) candidates.push(match[1].trim());
  }
  for (let i = candidates.length - 1; i >= 0; i--) {
    const rawJson = candidates[i];
    if (!rawJson) continue;
    try {
      const parsed: unknown = JSON.parse(rawJson);
      const sanitized = sanitizeToolDefinition(parsed);
      if (sanitized.ok) return sanitized.definition;
    } catch {
      // ignore invalid JSON fence
    }
  }
  return null;
}

// ---- SQLite prepared statements ---------------------------------------------

const selectToolsByOwnerStmt = db.prepare(`
  SELECT id, owner_id, name, definition_json, created_at, updated_at
  FROM relay_tools
  WHERE owner_id = ?
  ORDER BY updated_at DESC, created_at DESC
`);

const selectToolByIdOwnerStmt = db.prepare(`
  SELECT id, owner_id, name, definition_json, created_at, updated_at
  FROM relay_tools
  WHERE id = ? AND owner_id = ?
  LIMIT 1
`);

const insertToolStmt = db.prepare(`
  INSERT INTO relay_tools (id, owner_id, name, definition_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const updateToolStmt = db.prepare(`
  UPDATE relay_tools
  SET name = ?, definition_json = ?, updated_at = ?
  WHERE id = ? AND owner_id = ?
`);

const deleteToolRunsStmt = db.prepare(`
  DELETE FROM relay_tool_runs WHERE tool_id = ? AND owner_id = ?
`);

const deleteToolStmt = db.prepare(`
  DELETE FROM relay_tools WHERE id = ? AND owner_id = ?
`);

const deleteToolWithRunsTx = db.transaction((toolId: string, ownerId: string) => {
  deleteToolRunsStmt.run(toolId, ownerId);
  return Number(deleteToolStmt.run(toolId, ownerId).changes);
});

const selectRunsByToolOwnerStmt = db.prepare(`
  SELECT id, tool_id, owner_id, recipient, status, error, params_json, steps_json, created_at, updated_at
  FROM relay_tool_runs
  WHERE tool_id = ? AND owner_id = ?
  ORDER BY created_at DESC
  LIMIT ?
`);

const selectRunByIdToolOwnerStmt = db.prepare(`
  SELECT id, tool_id, owner_id, recipient, status, error, params_json, steps_json, created_at, updated_at
  FROM relay_tool_runs
  WHERE id = ? AND tool_id = ? AND owner_id = ?
  LIMIT 1
`);

const selectRunByIdStmt = db.prepare(`
  SELECT id, tool_id, owner_id, recipient, status, error, params_json, steps_json, created_at, updated_at
  FROM relay_tool_runs
  WHERE id = ?
  LIMIT 1
`);

const selectToolByIdStmt = db.prepare(`
  SELECT id, owner_id, name, definition_json, created_at, updated_at
  FROM relay_tools
  WHERE id = ?
  LIMIT 1
`);

const insertRunStmt = db.prepare(`
  INSERT INTO relay_tool_runs
    (id, tool_id, owner_id, recipient, status, error, params_json, steps_json, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const updateRunStateStmt = db.prepare(`
  UPDATE relay_tool_runs
  SET status = ?, error = ?, steps_json = ?, updated_at = ?
  WHERE id = ?
`);

// ---- CRUD handlers ----------------------------------------------------------

function handleListTools(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const rows = selectToolsByOwnerStmt.all(auth.userId) as ToolDbRow[];
  res.json({ tools: rows.map(rowToToolRecord) });
}

function handleCreateTool(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const candidate = extractToolDefinitionCandidate(req.body);
  const sanitized = sanitizeToolDefinition(candidate);
  if (!sanitized.ok) {
    res
      .status(400)
      .json({ error: "invalid_tool_definition", message: sanitized.error });
    return;
  }

  const id = randomUUID();
  const now = new Date().toISOString();
  const def = sanitized.definition;
  insertToolStmt.run(
    id,
    auth.userId,
    def.name,
    JSON.stringify(def),
    now,
    now,
  );

  res.status(201).json({
    tool: {
      id,
      name: def.name,
      definition: def,
      created_at: now,
      updated_at: now,
    } satisfies ToolRecord,
  });
}

function handleUpdateTool(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const toolId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }

  const existing = selectToolByIdOwnerStmt.get(toolId, auth.userId) as
    | ToolDbRow
    | undefined;
  if (!existing) {
    res.status(404).json({ error: "tool_not_found" });
    return;
  }

  const candidate = extractToolDefinitionCandidate(req.body);
  const sanitized = sanitizeToolDefinition(candidate);
  if (!sanitized.ok) {
    res
      .status(400)
      .json({ error: "invalid_tool_definition", message: sanitized.error });
    return;
  }

  const now = new Date().toISOString();
  const def = sanitized.definition;
  updateToolStmt.run(def.name, JSON.stringify(def), now, toolId, auth.userId);

  res.json({
    tool: {
      id: existing.id,
      name: def.name,
      definition: def,
      created_at: existing.created_at,
      updated_at: now,
    } satisfies ToolRecord,
  });
}

function handleDeleteTool(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const toolId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }

  const changes = deleteToolWithRunsTx(toolId, auth.userId);
  if (changes === 0) {
    res.status(404).json({ error: "tool_not_found" });
    return;
  }

  res.json({ ok: true });
}

// ---- Builder chat handler ---------------------------------------------------

interface BuilderMessage {
  role: "user" | "assistant";
  content: string;
}

function parseBuilderMessages(raw: unknown): BuilderMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: BuilderMessage[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    if (item.role !== "user" && item.role !== "assistant") return null;
    if (typeof item.content !== "string") return null;
    out.push({ role: item.role, content: item.content });
  }
  return out;
}

async function handleToolsChat(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as {
    agent_id?: unknown;
    messages?: unknown;
  };

  const agentId = nonEmptyString(body.agent_id);
  if (!agentId || !UUID_RE.test(agentId)) {
    res.status(400).json({ error: "invalid_agent_id" });
    return;
  }

  const messages = parseBuilderMessages(body.messages);
  if (!messages) {
    res.status(400).json({ error: "invalid_messages" });
    return;
  }

  const auth = getOwnerAuth(req);
  const lookup = await fetchOpenAIAgentById(agentId, auth.jwt);
  if (lookup.error) {
    res.status(502).json({ error: "supabase_lookup_failed" });
    return;
  }
  if (!lookup.row) {
    res.status(404).json({ error: "agent_not_found" });
    return;
  }

  const baseUrl = nonEmptyString(lookup.row.base_url);
  const model = nonEmptyString(lookup.row.model);
  const apiKey = nonEmptyString(lookup.row.api_key);
  if (!baseUrl || !model || !apiKey) {
    res.status(400).json({ error: "incomplete_agent_config" });
    return;
  }

  const targetUrl = normalizeChatCompletionsUrl(baseUrl);
  if (!targetUrl) {
    res.status(400).json({ error: "invalid_base_url" });
    return;
  }

  const finalMessages = [
    { role: "system" as const, content: TOOL_BUILDER_PROMPT },
    ...messages,
  ];

  try {
    const upstream = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: finalMessages,
        stream: false,
      }),
      signal: AbortSignal.timeout(OPENAI_CHAT_TIMEOUT_MS),
    });

    const rawText = await upstream.text();
    if (!upstream.ok) {
      res.status(502).json({
        content: null,
        tool: null,
        error: formatOpenAIHttpError(upstream.status, rawText),
      });
      return;
    }

    const parsedResult = parseCompletionPayload(rawText);
    if (!parsedResult.ok) {
      const snippet = rawText.trim().slice(0, 120);
      res.status(502).json({
        content: null,
        tool: null,
        error: snippet
          ? `invalid_json_response: ${snippet}`
          : "invalid_json_response",
      });
      return;
    }

    const content = extractCompletionContent(parsedResult.value);
    if (!content.trim()) {
      res
        .status(502)
        .json({ content: null, tool: null, error: "empty_reply" });
      return;
    }

    const tool = extractToolFromContent(content);
    res.json({ content, tool });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    if (isTimeout) {
      console.error(
        `tools chat timeout after 180s: host=${new URL(targetUrl).host} model=${model}`,
      );
    }
    res.status(502).json({
      content: null,
      tool: null,
      error: isTimeout
        ? "timeout_180s"
        : err instanceof Error
          ? err.message
          : "upstream_request_failed",
    });
  }
}

// ---- Fire-and-forget sequential executor ------------------------------------

async function executeToolRun(runId: string): Promise<void> {
  const initialRun = selectRunByIdStmt.get(runId) as ToolRunDbRow | undefined;
  if (!initialRun) return;

  const toolRow = selectToolByIdStmt.get(initialRun.tool_id) as
    | ToolDbRow
    | undefined;
  if (!toolRow) {
    updateRunStateStmt.run(
      "failed",
      "tool_not_found",
      initialRun.steps_json,
      new Date().toISOString(),
      runId,
    );
    return;
  }

  let definition: ToolDefinition;
  try {
    definition = JSON.parse(toolRow.definition_json) as ToolDefinition;
  } catch {
    updateRunStateStmt.run(
      "failed",
      "invalid_tool_definition",
      initialRun.steps_json,
      new Date().toISOString(),
      runId,
    );
    return;
  }

  const storedParams = parseStoredRunParams(initialRun.params_json);
  const stepsState = parseStoredSteps(initialRun.steps_json);

  const persist = (
    status: ToolRunDbRow["status"],
    error: string | null,
  ): void => {
    updateRunStateStmt.run(
      status,
      error,
      JSON.stringify(stepsState),
      new Date().toISOString(),
      runId,
    );
  };

  const failRun = (stepState: ToolRunStepState | undefined, err: string): void => {
    if (stepState) {
      stepState.status = "failed";
      stepState.error = err;
    }
    persist("failed", err);
  };

  try {
    persist("running", null);

    for (let i = 0; i < definition.steps.length; i++) {
      // Abort quietly if the run or tool was deleted mid-flight.
      if (!selectRunByIdStmt.get(runId)) return;

      const step = definition.steps[i]!;
      const stepState =
        stepsState.find((s) => s.step_id === step.id) ?? stepsState[i];
      if (!stepState) {
        failRun(undefined, `missing_step_state:${step.id}`);
        return;
      }

      if (stepState.status === "done") {
        continue;
      }

      stepState.status = "running";
      stepState.error = null;
      persist("running", null);

      const collectedRefs: string[] = [];
      for (const priorId of step.from_steps) {
        const priorState = stepsState.find((s) => s.step_id === priorId);
        if (priorState?.status === "done") {
          collectedRefs.push(...priorState.dropbox_paths);
        }
      }
      const userRefs = storedParams.references_by_step[step.id] ?? [];
      collectedRefs.push(...userRefs);

      const maxRefs = step.kind === "image" ? 4 : 2;
      const refs = [...new Set(collectedRefs)].slice(0, maxRefs);

      if (step.reference === "required" && refs.length === 0) {
        failRun(stepState, "missing_required_reference");
        return;
      }

      const filledPrompt = fillPromptTemplate(
        step.prompt_template,
        storedParams.values,
      ).trim();
      if (filledPrompt.length < 1 || filledPrompt.length > 4000) {
        failRun(stepState, "invalid_filled_prompt");
        return;
      }

      const jobParams: Record<string, unknown> =
        step.kind === "image"
          ? {
              prompt: filledPrompt,
              aspect_ratio: step.aspect_ratio,
              count: step.count ?? 1,
              ...(refs.length > 0 ? { reference_dropbox_paths: refs } : {}),
            }
          : {
              prompt: filledPrompt,
              aspect_ratio: step.aspect_ratio,
              duration_seconds: step.duration_seconds ?? 8,
              ...(refs.length > 0 ? { reference_dropbox_paths: refs } : {}),
            };

      const job = await insertMuseJob({
        ownerId: initialRun.owner_id,
        recipient: initialRun.recipient,
        action: step.kind,
        params: jobParams,
      });

      if (!job) {
        failRun(stepState, "muse_job_insert_failed");
        return;
      }

      stepState.message_id = job.id;
      persist("running", null);

      const outcome = await pollMuseResult(job.id, STEP_POLL_TIMEOUT_MS);

      if (!selectRunByIdStmt.get(runId)) return;

      if (outcome.kind === "timeout") {
        failRun(stepState, "step_timeout_300s");
        return;
      }
      if (outcome.kind === "failed") {
        failRun(stepState, outcome.error);
        return;
      }

      const output = readResultOutput(outcome.output);
      stepState.dropbox_paths = output.paths;
      stepState.status = "done";
      stepState.error = null;
      persist("running", null);
    }

    if (selectRunByIdStmt.get(runId)) {
      persist("done", null);
    }
  } catch (err) {
    const message =
      err instanceof Error && err.message ? err.message : "tool_run_failed";
    const runningStep = stepsState.find((s) => s.status === "running");
    if (selectRunByIdStmt.get(runId)) {
      failRun(runningStep, message);
    }
  }
}

// ---- Runs & Execution handlers ----------------------------------------------

function handleListToolRuns(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const toolId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }

  const tool = selectToolByIdOwnerStmt.get(toolId, auth.userId) as
    | ToolDbRow
    | undefined;
  if (!tool) {
    res.status(404).json({ error: "tool_not_found" });
    return;
  }

  const rows = selectRunsByToolOwnerStmt.all(
    toolId,
    auth.userId,
    MAX_RUNS_LIST,
  ) as ToolRunDbRow[];
  res.json({ runs: rows.map(rowToToolRunRecord) });
}

async function handleRunTool(req: Request, res: Response): Promise<void> {
  const auth = getOwnerAuth(req);
  const toolId = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }

  const toolRow = selectToolByIdOwnerStmt.get(toolId, auth.userId) as
    | ToolDbRow
    | undefined;
  if (!toolRow) {
    res.status(404).json({ error: "tool_not_found" });
    return;
  }

  const definition = JSON.parse(toolRow.definition_json) as ToolDefinition;
  const body = (req.body ?? {}) as {
    values?: unknown;
    recipient?: unknown;
    references_by_step?: unknown;
  };

  const recipient = nonEmptyString(body.recipient);
  if (!recipient) {
    res.status(400).json({ error: "invalid_recipient" });
    return;
  }

  const muse = await resolveMuseModel(auth.userId, recipient);
  if (!muse) {
    res.status(404).json({ error: "muse_not_found" });
    return;
  }

  const needsImage = definition.steps.some((s) => s.kind === "image");
  const needsVideo = definition.steps.some((s) => s.kind === "video");
  if (needsImage && !muse.cap_image) {
    res.status(400).json({
      error: "muse_missing_capability",
      message: "Selected muse does not support image generation",
    });
    return;
  }
  if (needsVideo && !muse.cap_video) {
    res.status(400).json({
      error: "muse_missing_capability",
      message: "Selected muse does not support video generation",
    });
    return;
  }

  let rawValues: Record<string, unknown> = {};
  if (body.values !== undefined && body.values !== null) {
    if (!isRecord(body.values)) {
      res.status(400).json({ error: "invalid_values" });
      return;
    }
    rawValues = body.values;
  }

  const normalizedValues: Record<string, string> = {};
  for (const param of definition.params) {
    const rawVal = rawValues[param.key];
    if (
      rawVal !== undefined &&
      rawVal !== null &&
      typeof rawVal !== "string"
    ) {
      res.status(400).json({
        error: "invalid_param_value",
        message: `Param "${param.key}" must be a string`,
      });
      return;
    }

    if (param.required) {
      const trimmed = typeof rawVal === "string" ? rawVal.trim() : "";
      if (!trimmed) {
        res.status(400).json({
          error: "missing_required_param",
          message: `Missing required param "${param.key}"`,
        });
        return;
      }
      normalizedValues[param.key] = trimmed;
    } else {
      const provided = typeof rawVal === "string" ? rawVal.trim() : "";
      normalizedValues[param.key] = provided || param.default || "";
    }
  }

  for (const step of definition.steps) {
    const filled = fillPromptTemplate(
      step.prompt_template,
      normalizedValues,
    ).trim();
    if (filled.length < 1 || filled.length > 4000) {
      res.status(400).json({
        error: "invalid_filled_prompt",
        message: `Step "${step.id}" prompt must be 1-4000 characters after filling`,
      });
      return;
    }
  }

  const stepById = new Map(definition.steps.map((s) => [s.id, s]));
  const normalizedRefs: Record<string, string[]> = {};

  if (
    body.references_by_step !== undefined &&
    body.references_by_step !== null
  ) {
    if (!isRecord(body.references_by_step)) {
      res.status(400).json({ error: "invalid_references" });
      return;
    }

    for (const [stepId, rawPaths] of Object.entries(body.references_by_step)) {
      const step = stepById.get(stepId);
      if (!step) {
        res.status(400).json({
          error: "invalid_references",
          message: `Unknown step id "${stepId}"`,
        });
        return;
      }
      if (!Array.isArray(rawPaths)) {
        res.status(400).json({
          error: "invalid_references",
          message: `References for step "${stepId}" must be an array`,
        });
        return;
      }

      const maxRefs = step.kind === "image" ? 4 : 2;
      if (rawPaths.length > maxRefs) {
        res.status(400).json({
          error: "too_many_references",
          message: `Step "${stepId}" accepts at most ${maxRefs} reference(s)`,
        });
        return;
      }

      const validPaths: string[] = [];
      for (const rawPath of rawPaths) {
        const valid = validateDropboxPath(rawPath);
        if (!valid) {
          res.status(400).json({
            error: "invalid_dropbox_path",
            message: `Invalid Dropbox reference path in step "${stepId}"`,
          });
          return;
        }
        if (!validPaths.includes(valid)) {
          validPaths.push(valid);
        }
      }
      if (validPaths.length > 0) {
        normalizedRefs[stepId] = validPaths;
      }
    }
  }

  for (const step of definition.steps) {
    if (step.reference === "required" && step.from_steps.length === 0) {
      if ((normalizedRefs[step.id]?.length ?? 0) === 0) {
        res.status(400).json({
          error: "missing_required_reference",
          message: `Step "${step.id}" requires at least 1 reference image`,
        });
        return;
      }
    }
  }

  const runId = randomUUID();
  const now = new Date().toISOString();
  const initialSteps: ToolRunStepState[] = definition.steps.map((step) => ({
    step_id: step.id,
    kind: step.kind,
    title: step.title,
    status: "queued",
    message_id: null,
    dropbox_paths: [],
    error: null,
  }));

  const storedParams: StoredRunParams = {
    values: normalizedValues,
    references_by_step: normalizedRefs,
  };

  insertRunStmt.run(
    runId,
    toolId,
    auth.userId,
    muse.recipient,
    "queued",
    null,
    JSON.stringify(storedParams),
    JSON.stringify(initialSteps),
    now,
    now,
  );

  const runRecord: ToolRunRecord = {
    id: runId,
    tool_id: toolId,
    recipient: muse.recipient,
    status: "queued",
    error: null,
    params: normalizedValues,
    references_by_step: normalizedRefs,
    steps: initialSteps,
    created_at: now,
    updated_at: now,
  };

  void executeToolRun(runId);
  res.status(202).json({ run: runRecord });
}

function handleRetryToolRun(req: Request, res: Response): void {
  const auth = getOwnerAuth(req);
  const toolId = String(req.params.id ?? "").trim();
  const runId = String(req.params.runId ?? "").trim();
  if (!UUID_RE.test(toolId)) {
    res.status(400).json({ error: "invalid_tool_id" });
    return;
  }
  if (!UUID_RE.test(runId)) {
    res.status(400).json({ error: "invalid_run_id" });
    return;
  }

  const toolRow = selectToolByIdOwnerStmt.get(toolId, auth.userId) as
    | ToolDbRow
    | undefined;
  if (!toolRow) {
    res.status(404).json({ error: "tool_not_found" });
    return;
  }

  const runRow = selectRunByIdToolOwnerStmt.get(
    runId,
    toolId,
    auth.userId,
  ) as ToolRunDbRow | undefined;
  if (!runRow) {
    res.status(404).json({ error: "run_not_found" });
    return;
  }

  if (runRow.status === "queued" || runRow.status === "running") {
    res.status(409).json({ error: "run_already_active" });
    return;
  }

  const nextSteps: ToolRunStepState[] = parseStoredSteps(runRow.steps_json).map(
    (s) =>
      s.status === "done"
        ? s
        : {
            ...s,
            status: "queued",
            message_id: null,
            dropbox_paths: [],
            error: null,
          },
  );

  const now = new Date().toISOString();
  updateRunStateStmt.run("queued", null, JSON.stringify(nextSteps), now, runId);

  const updatedRow = selectRunByIdStmt.get(runId) as ToolRunDbRow;
  void executeToolRun(runId);
  res.status(202).json({ run: rowToToolRunRecord(updatedRow) });
}

/** Mounts the Tool Studio CRUD, AI builder chat, and run execution routes. */
export function mountTools(app: Express): void {
  const jsonParser = express.json({ limit: "2mb" });
  app.get("/api/tools", requireOwnerAuth, handleListTools);
  app.post("/api/tools", requireOwnerAuth, jsonParser, handleCreateTool);
  app.post("/api/tools/chat", requireOwnerAuth, jsonParser, handleToolsChat);
  app.patch("/api/tools/:id", requireOwnerAuth, jsonParser, handleUpdateTool);
  app.delete("/api/tools/:id", requireOwnerAuth, handleDeleteTool);
  app.get("/api/tools/:id/runs", requireOwnerAuth, handleListToolRuns);
  app.post("/api/tools/:id/run", requireOwnerAuth, jsonParser, handleRunTool);
  app.post(
    "/api/tools/:id/runs/:runId/retry",
    requireOwnerAuth,
    handleRetryToolRun,
  );
}
