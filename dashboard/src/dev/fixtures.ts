// Fixture data for the dev-only QA mock harness (see MockApp.tsx). Plain
// objects shaped like the domain/API types so QA can exercise every view
// without a running backend. Never imported by production code.
import type { ApiKeyRow, UsageReport, UsageSummary, RelayUsageSummary } from "../lib/api";
import type {
  Conversation,
  FleetActivityItem,
  Muse,
  MuseNotification,
  OpenAIAgent,
  ProgressEntry,
  Project,
  ProjectAgent,
  RelayMessage,
  RelayResult,
  WatcherReport,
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
    last_muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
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
    last_muse_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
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
  museId?: string | null;
}): RelayResult {
  return {
    message_id: input.messageId,
    status: input.ok ? "done" : "failed",
    output: input.ok ? { text: input.text } : {},
    error: input.ok ? null : "mock error: upstream timeout",
    muse_id: input.museId ?? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    worker_chat_id: "chat-mock-01",
    runner_id: "runner-mock-01",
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

export const mockProgressByMessage: Record<string, ProgressEntry[]> = {
  "m-1": [
    {
      id: "prog-m1-1",
      message_id: "m-1",
      claim_id: "claim-m1",
      seq: 1,
      output: { text: "Đã đọc yêu cầu, đang tổng hợp lịch tuần." },
      need_extend_lease: false,
      muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      worker_chat_id: "chat-mock-01",
      runner_id: "runner-mock-01",
      claim_expires_at: new Date(NOW + 25 * MIN).toISOString(),
      created_at: iso(4 * MIN),
    },
    {
      id: "prog-m1-2",
      message_id: "m-1",
      claim_id: "claim-m1",
      seq: 2,
      output: { text: "Đang hoàn thiện 3 mục ưu tiên cho dàn ý scheduling." },
      need_extend_lease: true,
      muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      worker_chat_id: "chat-mock-01",
      runner_id: "runner-mock-01",
      claim_expires_at: new Date(NOW + 30 * MIN).toISOString(),
      created_at: iso(2 * MIN),
    },
  ],
  "m-3": [
    {
      id: "prog-m3-1",
      message_id: "m-3",
      claim_id: "claim-m3",
      seq: 1,
      output: { text: "Đang quét 12 thư chưa đọc trong inbox." },
      need_extend_lease: false,
      muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      worker_chat_id: "chat-mock-01",
      runner_id: "runner-mock-01",
      claim_expires_at: null,
      created_at: iso(3.8 * HOUR),
    },
  ],
  "m-g2": [
    {
      id: "prog-mg2-1",
      message_id: "m-g2",
      claim_id: "claim-mg2",
      seq: 1,
      output: { text: "Đang lên khung 5 phần cho kịch bản tuần 48." },
      need_extend_lease: true,
      muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      worker_chat_id: "chat-mock-02",
      runner_id: "runner-mock-01",
      claim_expires_at: null,
      created_at: iso(75_000),
    },
  ],
};

export const mockNotifications: MuseNotification[] = [
  {
    id: "notif-1",
    recipient: mockMuses[0].recipient,
    thread_id: null,
    kind: "notify",
    text: "Đã đồng bộ xong bộ tài sản ảnh tuần 48 vào thư mục làm việc.",
    dedup_key: "sync-week-48",
    muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    worker_chat_id: "chat-mock-01",
    runner_id: "runner-mock-01",
    created_at: iso(12 * MIN),
  },
  {
    id: "notif-2",
    recipient: mockMuses[1].recipient,
    thread_id: null,
    kind: "error_report",
    text: "Cảnh báo: worker render video gặp lỗi quota tạm thời ở lần thử trước.",
    dedup_key: "err-quota-video",
    muse_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    worker_chat_id: "chat-mock-03",
    runner_id: "runner-mock-02",
    created_at: iso(45 * MIN),
  },
  {
    id: "notif-3",
    recipient: mockMuses[0].recipient,
    thread_id: "grp-1",
    kind: "question",
    text: "Chủ nhân muốn ưu tiên khung dọc 9:16 hay 4:5 cho loạt ảnh tuần 48 ạ?",
    dedup_key: "q-aspect-week-48",
    muse_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    worker_chat_id: "chat-mock-02",
    runner_id: "runner-mock-01",
    created_at: iso(50_000),
  },
];

export const mockWatcherReports: Array<{
  recipient: string;
  result_created_at: string;
  report: WatcherReport;
}> = [
  {
    recipient: mockMuses[0].recipient,
    result_created_at: iso(3 * MIN),
    report: {
      messages: {
        total: 12,
        "0_exception": 0,
        "1_pending": 1,
        "2_processing": 1,
        "3_responded": 10,
        "4_failed": 0,
        inbox_held: 0,
      },
      runners: {
        total: 2,
        booting: 0,
        idle: 1,
        processing: 1,
        stuck: 0,
        gone: 0,
        done: 0,
      },
      workers: {
        total: 3,
        booting: 0,
        idle: 2,
        processing: 1,
        stuck: 0,
        gone: 0,
        done: 0,
      },
    },
  },
  {
    recipient: mockMuses[1].recipient,
    result_created_at: iso(15 * MIN),
    report: {
      messages: {
        total: 6,
        "0_exception": 0,
        "1_pending": 0,
        "2_processing": 0,
        "3_responded": 5,
        "4_failed": 1,
        inbox_held: 1,
      },
      runners: {
        total: 1,
        booting: 0,
        idle: 1,
        processing: 0,
        stuck: 0,
        gone: 0,
        done: 0,
      },
      workers: {
        total: 2,
        booting: 0,
        idle: 1,
        processing: 0,
        stuck: 1,
        gone: 0,
        done: 0,
      },
    },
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
