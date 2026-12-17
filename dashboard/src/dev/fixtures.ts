// Fixture data for the dev-only QA mock harness (see MockApp.tsx). Plain
// objects shaped like the domain/API types so QA can exercise every view
// without a running backend. Never imported by production code.
import type { ApiKeyRow, UsageReport, UsageSummary, RelayUsageSummary } from "../lib/api";
import type {
  Conversation,
  FleetActivityItem,
  Muse,
  OpenAIAgent,
  Project,
  ProjectAgent,
  RelayMessage,
  RelayResult,
} from "../types";

export const MOCK_PUBLIC_BASE_URL = "https://mock-relay.local";
export const MOCK_OWNER_EMAIL = "qa@muse.local";

const NOW = Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

export const mockMuses: Muse[] = [
  {
    recipient: "11111111-1111-4111-8111-111111111111",
    name: "Muse Ngọc",
    email_owner: "ngoc@muse.local",
    cap_chat: true,
    cap_image: true,
    cap_video: false,
    setup_done: true,
    first_connected_at: iso(72 * HOUR),
    last_claim_at: iso(40_000),
    last_result_at: iso(30_000),
    token_rotated_at: null,
    gen_image_count: 14,
    gen_video_count: 3,
    gen_counter_reset_at: iso(12 * HOUR),
    created_at: iso(30 * 24 * HOUR),
  },
  {
    recipient: "22222222-2222-4222-8222-222222222222",
    name: "Muse Bình",
    email_owner: "binh@muse.local",
    cap_chat: true,
    cap_image: true,
    cap_video: true,
    setup_done: true,
    first_connected_at: iso(10 * 24 * HOUR),
    last_claim_at: iso(9 * MIN),
    last_result_at: iso(8 * MIN),
    token_rotated_at: null,
    gen_image_count: 8,
    gen_video_count: 5,
    gen_counter_reset_at: null,
    created_at: iso(20 * 24 * HOUR),
  },
];

export const mockOpenAIAgents: OpenAIAgent[] = [
  {
    id: "oa-1001",
    name: "GPT-4o Reviewer",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    api_key: "sk-mock-000000000000",
    system_prompt: "You are a concise editorial reviewer.",
    created_at: iso(6 * 24 * HOUR),
  },
];

export const mockProjects: Project[] = [
  {
    id: "proj-1",
    name: "Chiến dịch Mùa Thu",
    description: "Bộ nội dung và tài liệu cho chiến dịch Q4 (mock).",
    created_at: iso(14 * 24 * HOUR),
  },
];

export const mockProjectAgents: ProjectAgent[] = [
  {
    id: "pa-1",
    project_id: "proj-1",
    agent_kind: "muse",
    agent_ref: mockMuses[0].recipient,
    agent_name: mockMuses[0].name,
    created_at: iso(13 * 24 * HOUR),
  },
  {
    id: "pa-2",
    project_id: "proj-1",
    agent_kind: "openai",
    agent_ref: mockOpenAIAgents[0].id,
    agent_name: mockOpenAIAgents[0].name,
    created_at: iso(12 * 24 * HOUR),
  },
];

export const mockConversations: Conversation[] = [
  {
    id: "conv-1",
    project_id: "proj-1",
    title: "Lên ý tưởng kịch bản tuần 48",
    mode: "muse_group",
    group_id: "grp-1",
    participants: [{ kind: "muse", ref: mockMuses[0].recipient, name: mockMuses[0].name }],
    created_at: iso(3 * 24 * HOUR),
  },
  {
    id: "conv-2",
    project_id: "proj-1",
    title: "Review bản thảo landing page",
    mode: "openai",
    group_id: null,
    participants: [
      { kind: "openai", ref: mockOpenAIAgents[0].id, name: mockOpenAIAgents[0].name },
    ],
    created_at: iso(2 * 24 * HOUR),
  },
  // QA Enter-repro room (?mock=1&room=conv-3): mixed conversation bound to the
  // same relay group, so group fan-out sends and the mention rules apply.
  {
    id: "conv-3",
    project_id: "proj-1",
    title: "QA Mixed nhóm (repro Enter)",
    mode: "mixed",
    group_id: "grp-1",
    participants: [
      { kind: "muse", ref: mockMuses[0].recipient, name: mockMuses[0].name },
      { kind: "openai", ref: mockOpenAIAgents[0].id, name: mockOpenAIAgents[0].name },
    ],
    created_at: iso(1 * 24 * HOUR),
  },
];

function fixtureMessage(input: {
  id: string;
  recipient: string;
  action: RelayMessage["action"];
  status: RelayMessage["status"];
  createdMsAgo: number;
  prompt: string;
}): RelayMessage {
  return {
    id: input.id,
    recipient: input.recipient,
    action: input.action,
    params: { prompt: input.prompt },
    status: input.status,
    attempts: input.status === "failed" ? 2 : 1,
    created_at: iso(input.createdMsAgo),
    expires_at: new Date(NOW - input.createdMsAgo + 30 * MIN).toISOString(),
    claim_expires_at: new Date(NOW - input.createdMsAgo + 10 * MIN).toISOString(),
  };
}

function fixtureResult(input: {
  messageId: string;
  ok: boolean;
  createdMsAgo: number;
  text: string;
}): RelayResult {
  return {
    message_id: input.messageId,
    status: input.ok ? "done" : "failed",
    output: input.ok ? { text: input.text } : {},
    error: input.ok ? null : "mock error: upstream timeout",
    created_at: iso(input.createdMsAgo),
  };
}

export const mockFleetItems: FleetActivityItem[] = [
  // ---- unread-indicator QA fixtures (sidebar dots) ---------------------------
  // m-g2: muse reply fanned out to grp-1 (conv-1 & conv-3). Prompt carries the
  // "[<sender>]: " prefix produced by server/src/relay/groups.ts
  // fanoutGroupMessage. This row lands AFTER the 5-minute read baseline the
  // MockApp seeds, so it lights the unread dot on both conversations.
  {
    recipient: mockMuses[0].recipient,
    threadId: "grp-1",
    message: fixtureMessage({
      id: "m-g2",
      recipient: mockMuses[0].recipient,
      action: "chat",
      status: "done",
      createdMsAgo: 90_000,
      prompt: "[Muse Ngọc]: Dàn ý tuần 48 đã xong — chủ nhân xem giúp nhé.",
    }),
    result: fixtureResult({
      messageId: "m-g2",
      ok: true,
      createdMsAgo: 60_000,
      text: "Đã soạn 5 phần dàn ý và xuất vào /muse-ngoc/drafts/.",
    }),
  },
  // m-g1: owner utterance in the same group — newer than the read baseline but
  // skipped by the unread computation (owner prefix = the owner's own writing),
  // proving the dot is driven solely by the muse reply above.
  {
    recipient: mockMuses[1].recipient,
    threadId: "grp-1",
    message: fixtureMessage({
      id: "m-g1",
      recipient: mockMuses[1].recipient,
      action: "chat",
      status: "done",
      createdMsAgo: 3 * MIN,
      prompt: "[QA Owner]: Chốt dàn ý tuần 48 giúp mình trước 15h nhé.",
    }),
    result: null,
  },
  {
    recipient: mockMuses[0].recipient,
    threadId: null,
    message: fixtureMessage({
      id: "m-1",
      recipient: mockMuses[0].recipient,
      action: "chat",
      status: "processing",
      createdMsAgo: 5 * MIN,
      prompt: "Viết dàn ý bài đăng tuần này về chủ đề scheduling.",
    }),
    result: null,
  },
  {
    recipient: mockMuses[1].recipient,
    threadId: "conv-1",
    message: fixtureMessage({
      id: "m-2",
      recipient: mockMuses[1].recipient,
      action: "image",
      status: "done",
      createdMsAgo: 55 * MIN,
      prompt: "Ảnh banner mùa thu tông ấm, 2 ảnh.",
    }),
    result: fixtureResult({
      messageId: "m-2",
      ok: true,
      createdMsAgo: 50 * MIN,
      text: "Đã xuất 2 ảnh lên Gateway.",
    }),
  },
  {
    recipient: mockMuses[0].recipient,
    threadId: null,
    message: fixtureMessage({
      id: "m-3",
      recipient: mockMuses[0].recipient,
      action: "chat",
      status: "done",
      createdMsAgo: 4 * HOUR,
      prompt: "Tóm tắt inbox và đề xuất 3 việc ưu tiên.",
    }),
    result: fixtureResult({
      messageId: "m-3",
      ok: true,
      createdMsAgo: 3.5 * HOUR,
      text: "Đã tóm tắt 12 tin; ưu tiên: duyệt banner, trả mail đối tác, chốt lịch tuần.",
    }),
  },
  {
    recipient: mockMuses[1].recipient,
    threadId: "conv-2",
    message: fixtureMessage({
      id: "m-4",
      recipient: mockMuses[1].recipient,
      action: "video",
      status: "failed",
      createdMsAgo: 26 * HOUR,
      prompt: "Video giới thiệu 8 giây cho landing page.",
    }),
    result: fixtureResult({
      messageId: "m-4",
      ok: false,
      createdMsAgo: 25 * HOUR,
      text: "",
    }),
  },
];

export const mockUsageReports: [string, UsageReport][] = [
  [
    mockMuses[0].recipient.toLowerCase(),
    {
      plan: "Plus",
      weeklyUsedPercent: 42,
      weeklyRemainingPercent: 58,
      weeklyResetAt: iso(3 * 24 * HOUR),
      additionalTokensUsedPercent: 10,
      additionalTokensRemaining: "31B",
      checkedAt: iso(30 * MIN),
      resultAt: iso(30 * MIN),
    },
  ],
  [
    mockMuses[1].recipient.toLowerCase(),
    {
      plan: "Pro",
      weeklyUsedPercent: 78,
      weeklyRemainingPercent: 22,
      weeklyResetAt: iso(2 * 24 * HOUR),
      additionalTokensUsedPercent: 45,
      additionalTokensRemaining: "12B",
      checkedAt: iso(2 * HOUR),
      resultAt: iso(2 * HOUR),
    },
  ],
];

// ---- /api/usage/* fixture builders ------------------------------------------

export const mockApiKeys: ApiKeyRow[] = [
  {
    id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e01",
    name: "CI Deploy",
    prefix: "mrk_a1b2",
    key: "mrk_a1b2.9f2e8d4c7a1b3e6f0d5c8a2b4e7f1d9c",
    created_at: iso(2 * 24 * HOUR),
    last_used_at: iso(35 * MIN),
    revoked_at: null,
    expires_at: null,
  },
  {
    id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e02",
    name: "Analytics Bot",
    prefix: "mrk_c3d4",
    key: "mrk_c3d4.4a7b0e2d9c5f8a1e3b6d0c4f7a2e9b5d",
    created_at: iso(9 * 24 * HOUR),
    last_used_at: iso(4 * 24 * HOUR),
    revoked_at: iso(3 * 24 * HOUR),
    expires_at: null,
  },
  {
    id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e03",
    name: "Legacy Script",
    prefix: "mrk_e5f6",
    // pre-20261129001600 row: key_secret column absent, so no secret to show
    key: null,
    created_at: iso(40 * 24 * HOUR),
    last_used_at: iso(31 * 24 * HOUR),
    revoked_at: null,
    expires_at: iso(5 * 24 * HOUR),
  },
];

function dayList(count: number): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(NOW - i * 24 * HOUR);
    const pad = (n: number) => String(n).padStart(2, "0");
    out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  }
  return out;
}

export function mockUsageSummary(days: number): UsageSummary {
  const list = dayList(days);
  let requests = 0;
  let errors = 0;
  let latencyWeighted = 0;
  const dayRows = list.map((date, i) => {
    // gentle weekday/workload wave so charts have a readable shape
    const wave = 0.75 + 0.25 * Math.sin((i / Math.max(1, list.length - 1)) * Math.PI * 2);
    const req = Math.max(8, Math.round(140 * wave + (i % 3) * 12));
    const err = req > 120 ? 6 + (i % 4) : 1 + (i % 3);
    const avg = 480 + ((i * 37) % 320);
    requests += req;
    errors += err;
    latencyWeighted += avg * req;
    return { date, requests: req, errors: err, avg_latency_ms: avg };
  });
  const models = [
    { model: "gpt-4o-mini", share: 0.46 },
    { model: "claude-sonnet-4-5", share: 0.27 },
    { model: "deepseek-chat", share: 0.17 },
    { model: "gemini-2.5-pro", share: 0.1 },
  ];
  return {
    days: dayRows,
    by_model: models.map((m) => ({
      model: m.model,
      requests: Math.round(requests * m.share),
      errors: Math.max(1, Math.round(errors * m.share)),
    })),
    by_key: [
      { key_id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e01", key_name: "CI Deploy", requests: Math.round(requests * 0.62) },
      { key_id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e03", key_name: "Legacy Script", requests: Math.round(requests * 0.25) },
      { key_id: "9f1c2b3e-4a5d-4c6e-8f70-1a2b3c4d5e04", key_name: "QA harness key", requests: Math.round(requests * 0.13) },
    ],
    totals: {
      requests,
      errors,
      success_rate: requests > 0 ? (requests - errors) / requests : 0,
    },
  };
}

export function mockRelaySummary(days: number): RelayUsageSummary {
  const list = dayList(days);
  return {
    days: list.map((date, i) => {
      const wave = 0.6 + 0.4 * Math.sin((i / Math.max(1, list.length - 1)) * Math.PI * 1.5);
      const chat = Math.max(2, Math.round(46 * wave));
      const image = Math.max(1, Math.round(16 * wave) + (i % 3));
      const video = i % 4 === 0 ? 2 : i % 5 === 0 ? 1 : 0;
      const failed = i % 6 === 0 ? 1 : 0;
      return {
        date,
        chat,
        image,
        video,
        done: chat + image + video - failed,
        failed,
      };
    }),
  };
}
