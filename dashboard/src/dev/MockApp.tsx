// ⚠️ DEV-ONLY QA HARNESS — never part of the production bundle.
//
// Mounted exclusively when the URL has ?mock=1 AND import.meta.env.DEV is
// true (main.tsx gates the dynamic import behind that const condition, so
// Vite/Rollup tree-shakes this module out of prod builds). Purpose: let QA
// open http://localhost:5173/?mock=1 and see every new screen (Mission
// Control, API Keys, charts, collapsed rail) without logging in.
//
// What it does:
//   1. installMockHarness(): sets a mock local owner token and intercepts
//      window.fetch for /api/* routes with fixture JSON; every unimplemented
//      route returns a 404 JSON.
//   2. MockApp(): renders the app shell directly with fixture data —
//      Sidebar + ConsoleView (Mission Control) + OverviewView — bypassing
//      App.tsx's login/boot flow entirely.
import { useEffect, useMemo, useState } from "react";
import { useRailPreference } from "../lib/useRailPreference";
import { PwaInstallPrompt } from "../components/layout/PwaInstallPrompt";
import { setAuthToken, type ApiKeyRow } from "../lib/api";
import { MessageBubble } from "../components/chat/MessageBubble";
import { MenuIcon, StarIcon } from "../components/common/Icons";
import { Sidebar } from "../components/layout/Sidebar";
import { ToastHost } from "../components/common/ui";
import { ConsoleView } from "../components/views/ConsoleView";
import { ConversationRoom } from "../components/views/ConversationRoom";
import { MuseRoom } from "../components/views/MuseRoom";
import { Office3DView } from "../components/office/Office3DView";
import { OverviewView } from "../components/views/OverviewView";
import { StudioView } from "../components/views/StudioView";
import { getConfig } from "../lib/config";
import { fileName, isGatewayPath } from "../lib/resources";
import { summarizeMuseFleet } from "../lib/format";
import { useLang } from "../lib/i18n";
import { locationToRoom, roomToPath } from "../lib/routes";
import {
  computeUnreadConvIds,
  getReadCursor,
  ownerPromptPrefix,
  seedBaseline,
} from "../lib/reads";
import { newUuid } from "../lib/uuid";
import type { ActiveRoom, CinemaFlowProjectState, ToolProject } from "../types";
import type { MigrationPatchRun, RelayMigration } from "../types";
import {
  MOCK_OWNER_EMAIL,
  MOCK_PUBLIC_BASE_URL,
  mockApiKeys,
  mockConversations,
  mockFleetItems,
  mockMuses,
  mockNotifications,
  mockOpenAIAgents,
  mockProgressByMessage,
  mockProjects,
  mockProjectAgents,
  mockRelaySummary,
  mockUsageReports,
  mockUsageSummary,
  mockWatcherReports,
} from "./fixtures";

function mockHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Deterministic /api/usage/logs fixture (request history tab). `days` bounds
 * row timestamps; volumes are stable so pagination asserts don't flake. */
function buildMockUsageLogs(days: number): Array<{
  id: string;
  created_at: string;
  endpoint: string;
  model: string;
  status: number;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  error: string | null;
  key_id: string | null;
  key_name: string | null;
}> {
  const endpoints = [
    "/v1/models",
    "/v1/chat/completions",
    "/v1/images/generations",
    "/v1/videos/generations",
    "/v1/projects",
    "/v1/conversations",
  ];
  const models = ["muse-ngoc", "muse-binh", "gpt-4o-mini"];
  const rows: ReturnType<typeof buildMockUsageLogs> = [];
  const spanMs = days * 24 * 60 * 60 * 1000;
  for (let i = 0; i < 57; i++) {
    const status = i % 9 === 4 ? 429 : i % 13 === 7 ? 500 : 200;
    const keyIdx = i % 3;
    rows.push({
      id: `log-${String(i + 1).padStart(3, "0")}`,
      created_at: new Date(Date.now() - Math.round((spanMs * (i + 1)) / 58)).toISOString(),
      endpoint: endpoints[i % endpoints.length],
      model: models[i % models.length],
      status,
      latency_ms: 120 + ((i * 83) % 1400),
      prompt_tokens: status < 400 ? 18 + ((i * 31) % 400) : null,
      completion_tokens: status < 400 ? 40 + ((i * 57) % 900) : null,
      error:
        status === 429
          ? "rate_limited: 120 req/min/key"
          : status === 500
            ? "upstream muse unreachable"
            : null,
      key_id: keyIdx === 2 ? null : mockApiKeys[keyIdx].id,
      key_name: keyIdx === 2 ? null : mockApiKeys[keyIdx].name,
    });
  }
  return rows;
}

function makeMockSvgDataUrl(label: string, bg = "#1e293b", accent = "#f59e0b"): string {
  const safe = label.replace(/[<>&"']/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="420" viewBox="0 0 320 420"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg}"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs><rect width="320" height="420" rx="16" fill="url(#g)"/><circle cx="160" cy="170" r="64" fill="${accent}" fill-opacity="0.22" stroke="${accent}" stroke-width="3"/><text x="160" y="176" text-anchor="middle" fill="#f8fafc" font-family="monospace" font-size="18" font-weight="700">${safe}</text><text x="160" y="275" text-anchor="middle" fill="#94a3b8" font-family="sans-serif" font-size="13">CinemaFlow QA Mock</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function buildMockCinemaFlowProject(): ToolProject {
  const state: CinemaFlowProjectState = {
    version: "2026-11-26",
    topicInput: "Golden artisan pancakes — QA layout check",
    sceneCount: 3,
    aspectRatio: "9:16",
    genCountPerNode: 4,
    defaultVideoDuration: 6,
    autoSequential: false,
    autoReuseImages: true,
    characterImages: [],
    storyboard: {
      topic: "Golden artisan pancakes — QA layout check",
      category: "culinary",
      totalDurationSeconds: 17,
      dependencyExplanation: "S01 -> S02 -> S03",
      scenes: [
        {
          id: "S01",
          nameVi: "Pancake mở màn",
          role: "hook",
          durationSeconds: 5,
          editorialTrimNotes: "",
          startPrompt: "Golden pancake stack on ceramic plate",
          endPrompt: "Maple syrup drizzled over pancake stack",
          videoPrompt: "Slow motion maple syrup cascade over fluffy pancakes",
          scaleAnchorDesc: "Plate diameter 24cm",
          stateChange: "Dry stack → Syruped stack",
        },
        {
          id: "S02",
          nameVi: "Rót bột vào chảo",
          role: "setup",
          durationSeconds: 6,
          editorialTrimNotes: "",
          startPrompt: "Melted butter in gourmet skillet",
          endPrompt: "Three golden pancakes bubbling in pan",
          videoPrompt: "Ladle pours smooth batter forming circular discs",
          scaleAnchorDesc: "Skillet 28cm",
          stateChange: "Butter → Cooking batter",
        },
        {
          id: "S03",
          nameVi: "Lật bánh & thưởng thức",
          role: "reward",
          durationSeconds: 6,
          editorialTrimNotes: "",
          startPrompt: "Spatula sliding under toasted pancake",
          endPrompt: "Plated stack garnished with berries",
          videoPrompt: "Chef flips pancake and plates with berries",
          scaleAnchorDesc: "Fork & plate",
          stateChange: "In skillet → Plated reward",
        },
      ],
    },
    scenes: [
      {
        plan: {
          id: "S01",
          nameVi: "Pancake mở màn",
          role: "hook",
          durationSeconds: 5,
          editorialTrimNotes: "",
          startPrompt: "Golden pancake stack on ceramic plate",
          endPrompt: "Maple syrup drizzled over pancake stack",
          videoPrompt: "Slow motion maple syrup cascade over fluffy pancakes",
          scaleAnchorDesc: "Plate diameter 24cm",
          stateChange: "Dry stack → Syruped stack",
        },
        startFrame: {
          prompt: "Golden pancake stack on ceramic plate",
          candidates: [],
          selected: {
            id: "qa-s1-start",
            file_path: "/mock/S01_START.png",
            muse_name: mockMuses[0].name,
          },
        },
        endFrame: {
          prompt: "Maple syrup drizzled over pancake stack",
          candidates: [],
          selected: {
            id: "qa-s1-end",
            file_path: "/mock/S01_END.png",
            muse_name: mockMuses[1].name,
          },
        },
        video: {
          file_path: "/mock/S01_VIDEO.mp4",
          muse_name: mockMuses[1].name,
          lastRenderDuration: 5,
          customVideoPrompt: "Slow motion maple syrup cascade over fluffy pancakes",
        },
      },
      {
        plan: {
          id: "S02",
          nameVi: "Rót bột vào chảo",
          role: "setup",
          durationSeconds: 6,
          editorialTrimNotes: "",
          startPrompt: "Melted butter in gourmet skillet",
          endPrompt: "Three golden pancakes bubbling in pan",
          videoPrompt: "Ladle pours smooth batter forming circular discs",
          scaleAnchorDesc: "Skillet 28cm",
          stateChange: "Butter → Cooking batter",
        },
        startFrame: {
          prompt: "Melted butter in gourmet skillet",
          candidates: [],
          selected: {
            id: "qa-s2-start",
            file_path: "/mock/S02_START.png",
            muse_name: mockMuses[0].name,
          },
        },
        endFrame: {
          prompt: "Three golden pancakes bubbling in pan",
          candidates: [
            {
              id: "qa-s2-c1",
              file_path: "/mock/S02_CAND_1.png",
              muse_name: mockMuses[0].name,
            },
            {
              id: "qa-s2-c2",
              file_path: "/mock/S02_CAND_2.png",
              muse_name: mockMuses[1].name,
            },
          ],
          selected: null,
        },
        video: {
          file_path: null,
          customVideoPrompt: "Ladle pours smooth batter forming circular discs",
        },
      },
      {
        plan: {
          id: "S03",
          nameVi: "Lật bánh & thưởng thức",
          role: "reward",
          durationSeconds: 6,
          editorialTrimNotes: "",
          startPrompt: "Spatula sliding under toasted pancake",
          endPrompt: "Plated stack garnished with berries",
          videoPrompt: "Chef flips pancake and plates with berries",
          scaleAnchorDesc: "Fork & plate",
          stateChange: "In skillet → Plated reward",
        },
        startFrame: {
          prompt: "Spatula sliding under toasted pancake",
          candidates: [],
          selected: null,
        },
        endFrame: {
          prompt: "Plated stack garnished with berries",
          candidates: [],
          selected: null,
        },
        video: {
          file_path: null,
          customVideoPrompt: "Chef flips pancake and plates with berries",
        },
      },
    ],
    nodePositions: {},
    imageEdges: [
      { id: "qa-img-0", from: "start_0", to: "end_0" },
      { id: "qa-img-1", from: "end_0", to: "start_1" },
      { id: "qa-img-2", from: "start_1", to: "end_1" },
      { id: "qa-img-3", from: "end_1", to: "start_2" },
      { id: "qa-img-4", from: "start_2", to: "end_2" },
    ],
    videoEdges: [{ id: "qa-vid-0-1", from: "video_0", to: "video_1" }],
  };

  return {
    id: "cf-mock-1",
    tool_id: "cinemaflow",
    name: "CinemaFlow QA Demo",
    description: "Mock 3-scene workflow for visual node-height and edge QA",
    openai_agent_id: mockOpenAIAgents[0].id,
    manager: {
      enabled: 1,
      status: "idle",
      conversation_id: "conv-cf-mock-1",
      group_id: "grp-cf-mock-1",
      chat_project_id: "prj-cf-mock-1",
      controller_recipient: null,
      secondary_openai_agent_id: null,
      secondary_controller_recipient: null,
      active_controller_slot: 1,
      secondary_turns_remaining: 0,
    },
    muse_recipients: mockMuses.map((m) => m.recipient),
    status: "active",
    state,
    topic: state.topicInput,
    scene_count: 3,
    state_revision: 1,
    created_at: new Date(Date.now() - 3600_000).toISOString(),
    updated_at: new Date().toISOString(),
  };
}

function buildMockIngredientsProjects(): ToolProject[] {
  const now = Date.now();
  return [
    {
      id: "ing-mock-1",
      tool_id: "ingredients",
      name: "Chiến dịch giới thiệu trà ô long mùa thu — bản mở rộng 40 giây cho kênh dọc",
      description: "1 ảnh đầu + 2 ảnh giữ nhận diện nhân vật, mô tả trạng thái kết thúc trong prompt.",
      openai_agent_id: "",
      orchestrator: "desk",
      desk_operator: {
        credential_id: "cred-1",
        credential_name: "muse-desk",
        agent_name: "Antigravity",
        model: "Gemini 4 Hydrogen",
      },
      desk_production: {
        status: "active",
        connected: true,
        expires_at: new Date(now + 60_000).toISOString(),
        command_sequence: 3,
        group_id: null,
        session_id: "sess-ing-1",
        conversation_id: null,
        chat_project_id: null,
      },
      muse_recipients: mockMuses.map((m) => m.recipient),
      status: "active",
      state: {},
      topic: "Rót trà ô long ấm trong tiệm gỗ chiều thu, chuyển dần sang cận cảnh chén trà bốc khói",
      scene_count: 5,
      thumbnail_path: "gw://mock-thumb-ing-1/opening.png",
      state_revision: 4,
      created_at: new Date(now - 7200_000).toISOString(),
      updated_at: new Date(now - 120_000).toISOString(),
    },
    {
      id: "ing-mock-2",
      tool_id: "ingredients",
      name: "Review máy pha cà phê mini tại nhà",
      description: "Chạy tự động theo nguyên liệu cảnh mở đầu.",
      openai_agent_id: mockOpenAIAgents[0].id,
      orchestrator: "cinema_manager",
      manager: {
        enabled: 1,
        status: "running",
        conversation_id: "conv-ing-mock-2",
        group_id: "grp-ing-mock-2",
        chat_project_id: "prj-ing-mock-2",
        controller_recipient: null,
        secondary_openai_agent_id: null,
        secondary_controller_recipient: null,
        active_controller_slot: 1,
        secondary_turns_remaining: 0,
      },
      muse_recipients: mockMuses.slice(0, 2).map((m) => m.recipient),
      status: "active",
      state: {},
      topic: "Chiết xuất espresso crema vàng óng trên bàn đá",
      scene_count: 4,
      thumbnail_path: "gw://mock-thumb-ing-2/hero.png",
      state_revision: 2,
      created_at: new Date(now - 86400_000).toISOString(),
      updated_at: new Date(now - 600_000).toISOString(),
    },
    {
      id: "ing-mock-3",
      tool_id: "ingredients",
      name: "Lookbook áo khoác linen tối giản",
      description: "",
      openai_agent_id: mockOpenAIAgents[0].id,
      orchestrator: "cinema_manager",
      manager: {
        enabled: 0,
        status: "idle",
        conversation_id: "conv-ing-mock-3",
        group_id: "grp-ing-mock-3",
        chat_project_id: "prj-ing-mock-3",
      },
      muse_recipients: mockMuses.map((m) => m.recipient),
      status: "done",
      state: {},
      topic: "Dạo bước dưới nắng sớm qua hành lang bê tông",
      scene_count: 3,
      thumbnail_path: null,
      state_revision: 8,
      created_at: new Date(now - 3 * 86400_000).toISOString(),
      updated_at: new Date(now - 86400_000).toISOString(),
    },
  ];
}

/** Installs the fetch intercept covering the local owner + v1 gateway surface. */
export function installMockHarness(): void {
  setAuthToken("mock-owner-token");
  let keys: ApiKeyRow[] = [...mockApiKeys];
  let mockMuseRows = [...mockMuses];
  let mockToolProjects: ToolProject[] = [buildMockCinemaFlowProject(), ...buildMockIngredientsProjects()];

  // QA send log: every intercepted submit_message edge call lands here so the
  // Enter-repro script can assert "did the send actually happen" without a
  // backend. window.__sendLog = [{at, kind, ...payload}]
  const sendLog: Record<string, unknown>[] = [];
  (window as unknown as { __sendLog: Record<string, unknown>[] }).__sendLog = sendLog;

  let mockMigrations: RelayMigration[] = [
    {
      id: "mig-1",
      seq: 1,
      semver: "1.1.0",
      direction: "upgrade",
      target_migration_seq: null,
      target_semver: null,
      prompt: "Cập nhật relay.py hỗ trợ /version và header X-Relay-Version.",
      notes: "Thêm tracking phiên bản",
      created_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    },
  ];
  let mockPatchRuns: MigrationPatchRun[] = [
    {
      patch_id: "pat-1",
      recipient: mockMuses[0].recipient,
      migration_id: "mig-1",
      migration_seq: 1,
      version_seq: 1,
      semver: "1.1.0",
      direction: "upgrade",
      status: "applied",
      error: null,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      claimed_at: new Date(Date.now() - 100 * 60_000).toISOString(),
      completed_at: new Date(Date.now() - 99 * 60_000).toISOString(),
      attempts: 1,
      created_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    },
    {
      patch_id: "pat-2",
      recipient: mockMuses[1].recipient,
      migration_id: "mig-1",
      migration_seq: 1,
      version_seq: 1,
      semver: "1.1.0",
      direction: "upgrade",
      status: "pending",
      error: null,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      claimed_at: null,
      completed_at: null,
      attempts: 0,
      created_at: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    },
  ];

  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  const mockGatewayFiles = new Map<
    string,
    { blob: Blob; objectUrl: string; name: string; size: number; contentType: string }
  >();

  const readHeader = (headers: HeadersInit | undefined, key: string): string | null => {
    if (!headers) return null;
    const target = key.toLowerCase();
    if (headers instanceof Headers) return headers.get(key);
    if (Array.isArray(headers)) {
      const hit = headers.find(([k]) => k.toLowerCase() === target);
      return hit ? hit[1] : null;
    }
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return v;
    }
    return null;
  };

  const parseGatewayId = (mediaPath: string): string | null => {
    if (!isGatewayPath(mediaPath)) return null;
    const id = mediaPath.trim().slice("gw://".length).split("/").filter(Boolean)[0];
    return id || null;
  };

  const handleMockUpload = (initReq: RequestInit | undefined, isFilesEndpoint: boolean) => {
    const rawHeaderName = readHeader(initReq?.headers, "x-file-name");
    let decodedHeaderName = "";
    if (rawHeaderName) {
      try {
        decodedHeaderName = decodeURIComponent(rawHeaderName);
      } catch {
        decodedHeaderName = rawHeaderName;
      }
    }
    const body = initReq?.body;
    let blob: Blob | null = null;
    let fallbackName = "upload.bin";
    if (body instanceof FormData) {
      const entry = body.get("file");
      if (entry instanceof File) {
        blob = entry;
        fallbackName = entry.name || fallbackName;
      }
    } else if (body instanceof Blob) {
      blob = body;
      if (body instanceof File && body.name) fallbackName = body.name;
    }
    const rawName = decodedHeaderName || fallbackName;
    const safeName = rawName.split(/[\\/]/).filter(Boolean).pop() || "upload.bin";
    const size = blob ? blob.size : 1024;
    const id = newUuid();
    const gwPath = `gw://${id}/${safeName}`;
    if (blob) {
      mockGatewayFiles.set(id, {
        blob,
        objectUrl: URL.createObjectURL(blob),
        name: safeName,
        size,
        contentType: blob.type || "application/octet-stream",
      });
    }
    const contentType = blob?.type || "application/octet-stream";
    return respond(
      {
        id,
        path: gwPath,
        file_path: gwPath,
        url: `/api/files/${id}`,
        name: safeName,
        size,
        mime_type: contentType,
      },
      isFilesEndpoint ? 201 : 200,
    );
  };

  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    let path = url;
    let daysParam = 14;
    try {
      const parsed = new URL(url, window.location.origin);
      path = parsed.pathname;
      const rawDays = Number(parsed.searchParams.get("days") ?? 14);
      daysParam = rawDays === 7 || rawDays === 30 ? rawDays : 14;
    } catch {
      // keep the raw url as the path
    }

    if (path === "/api/config") {
      return respond({
        publicBaseUrl: MOCK_PUBLIC_BASE_URL,
        ownerDisplayName: "QA Owner",
        fileStorage: "gateway",
        patchPublicKey: "bW9jay1lZDI1NTE5LXB1YmtleS0zMmJ5dGVzMDAwMDAwMDA=",
        authConfigured: true,
      });
    }

    if (path === "/api/auth/me" && method === "GET") {
      return respond({
        user: {
          id: "mock-owner-user",
          email: MOCK_OWNER_EMAIL,
          displayName: "QA Owner",
          role: "admin",
          workspaceOwnerId: "qa-owner",
        },
      });
    }

    if (path === "/api/auth/login" && method === "POST") {
      return respond({
        token: "mock-owner-token",
        user: {
          id: "mock-owner-user",
          email: MOCK_OWNER_EMAIL,
          displayName: "QA Owner",
          role: "admin",
          workspaceOwnerId: "qa-owner",
        },
      });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      return respond({ ok: true });
    }

    if (path === "/api/desk/credentials") {
      if (method === "GET") {
        return respond({ credentials: keys.filter((key) => key.kind === "desk").map(({ key, ...row }) => ({ ...row, token: key })) });
      }
      if (method === "POST") {
        const { name } = JSON.parse(String(init?.body ?? "{}"));
        const created: ApiKeyRow = {
          id: newUuid(),
          kind: "desk",
          name,
          prefix: "sk-desk-",
          key: `sk-desk-${mockHex(21)}A`,
          created_at: new Date().toISOString(),
          last_used_at: null,
          revoked_at: null,
          expires_at: null,
        };
        keys = [created, ...keys];
        return respond({ ...created, token: created.key }, 201);
      }
    }

    if (path === "/api/keys") {
      if (method === "GET") return respond({ keys: keys.filter((key) => key.kind !== "desk") });
      if (method === "POST") {
        let name = "Mock key";
        let expiresAt: string | null = null;
        try {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            name?: unknown;
            expires_at?: unknown;
          };
          if (typeof body.name === "string" && body.name.trim()) name = body.name.trim().slice(0, 64);
          if (typeof body.expires_at === "string") expiresAt = body.expires_at;
        } catch {
          // default name stands
        }
        const prefix = `mrk_${mockHex(2)}`;
        const created: ApiKeyRow = {
          id: newUuid(),
          name,
          prefix,
          created_at: new Date().toISOString(),
          key: `${prefix}.${mockHex(24)}`,
          last_used_at: null,
          revoked_at: null,
          expires_at: expiresAt,
        };
        keys = [created, ...keys];
        // contract: the full secret rides on the 201 body — and stays visible
        // in the list (owner call: keys are never re-hidden)
        return respond({ ...created }, 201);
      }
    }

    const revokeMatch = path.match(/^\/api\/(?:keys|desk\/credentials)\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      keys = keys.map((k) =>
        k.id === revokeMatch[1] ? { ...k, revoked_at: new Date().toISOString() } : k,
      );
      return respond({ ok: true });
    }

    const deleteMatch = path.match(/^\/api\/(?:keys|desk\/credentials)\/([^/]+)$/);
    if (deleteMatch && method === "DELETE") {
      keys = keys.filter((k) => k.id !== deleteMatch[1]);
      return respond({ ok: true });
    }

    if (path === "/api/usage/summary") return respond(mockUsageSummary(daysParam));
    if (path === "/api/usage/relay-summary") return respond(mockRelaySummary(daysParam));

    if (path === "/api/patches/migrations") {
      if (method === "GET") {
        return respond({
          migrations: [...mockMigrations].sort((a, b) => b.seq - a.seq),
          muses: mockMuseRows.map((m, idx) => ({
            recipient: m.recipient,
            name: m.name,
            setup_done: m.setup_done || Boolean(m.last_claim_at),
            relay_version: idx === 0 ? "1.1.0" : "1.0.0",
            patch_seq: idx === 0 ? 1 : 0,
            has_patch_token: true,
            version_checked_at: m.last_claim_at,
            last_claim_at: m.last_claim_at,
          })),
          runs: mockPatchRuns,
          signingReady: true,
          publicKeyBase64: "bW9jay1lZDI1NTE5LXB1YmtleS0zMmJ5dGVzMDAwMDAwMDA=",
        });
      }
      if (method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        } catch {
          // ignore
        }
        const seq = (mockMigrations[mockMigrations.length - 1]?.seq ?? 0) + 1;
        const mig = {
          id: `mig-${seq}`,
          seq,
          semver: String(body.semver ?? "1.2.0"),
          direction: (body.direction as "upgrade" | "downgrade" | "rollback") ?? "upgrade",
          target_migration_seq:
            typeof body.target_migration_seq === "number" ? body.target_migration_seq : null,
          target_semver: typeof body.target_semver === "string" ? body.target_semver : null,
          prompt: String(body.prompt ?? ""),
          notes: typeof body.notes === "string" ? body.notes : null,
          created_at: new Date().toISOString(),
        };
        mockMigrations = [...mockMigrations, mig];
        let queued = 0;
        for (const m of mockMuseRows) {
          mockPatchRuns = [
            ...mockPatchRuns,
            {
              patch_id: `pat-${seq}-${m.recipient.slice(0, 4)}`,
              recipient: m.recipient,
              migration_id: mig.id,
              migration_seq: seq,
              version_seq: seq,
              semver: mig.semver,
              direction: mig.direction,
              status: "pending",
              error: null,
              expires_at: new Date(Date.now() + 86_400_000).toISOString(),
              claimed_at: null,
              completed_at: null,
              attempts: 0,
              created_at: new Date().toISOString(),
            },
          ];
          queued++;
        }
        return respond({
          migration: mig,
          sync: {
            queued,
            skippedNoToken: [],
            skippedNotSetup: [],
            skippedAtVersion: [],
            failedBlocked: [],
            errors: [],
          },
        }, 201);
      }
      if (method === "DELETE") {
        mockMigrations = [];
        mockPatchRuns = mockPatchRuns.filter((r) => r.status === "applied" || r.status === "processing");
        return respond({ cleared: true });
      }
    }

    if (path.startsWith("/api/agents/muses/") && method === "DELETE") {
      const delRec = decodeURIComponent(path.slice("/api/agents/muses/".length)).toLowerCase();
      mockMuseRows = mockMuseRows.filter((m) => m.recipient.toLowerCase() !== delRec);
      mockPatchRuns = mockPatchRuns.filter((r) => r.recipient.toLowerCase() !== delRec);
      return respond({ deleted: delRec });
    }

    if (path.startsWith("/api/agents/openai/") && method === "DELETE") {
      const delId = decodeURIComponent(path.slice("/api/agents/openai/".length));
      return respond({ deleted: delId });
    }

    if (path.startsWith("/api/patches/migrations/") && method === "DELETE") {
      const delId = decodeURIComponent(path.slice("/api/patches/migrations/".length));
      mockMigrations = mockMigrations.filter((m) => m.id !== delId);
      mockPatchRuns = mockPatchRuns.filter((r) => r.migration_id !== delId);
      return respond({ deleted: delId });
    }

    if (path === "/api/patches/sync" && method === "POST") {
      return respond({
        sync: {
          queued: 0,
          skippedNoToken: [],
          skippedNotSetup: [],
          skippedAtVersion: [],
          failedBlocked: [],
          errors: [],
        },
      });
    }

    if (path === "/api/patches/retry" && method === "POST") {
      return respond({ queued: 1, errors: [] });
    }

    // ---- Mock Gateway file endpoints (inline SVG / Blob for QA) ---
    if (path === "/api/files/upload" && method === "POST") {
      return handleMockUpload(init, true);
    }

    if (path === "/api/resources/upload" && method === "POST") {
      return handleMockUpload(init, false);
    }

    if (path === "/api/resources/distribute" && method === "POST") {
      let sourcePaths: string[] = [];
      let targetRecipients: string[] = [];
      try {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          source_paths?: unknown;
          target_recipients?: unknown;
        };
        if (Array.isArray(body.source_paths)) {
          sourcePaths = body.source_paths.filter((p): p is string => typeof p === "string");
        }
        if (Array.isArray(body.target_recipients)) {
          targetRecipients = body.target_recipients.filter((r): r is string => typeof r === "string");
        }
      } catch {
        // default empty
      }
      const pathsByRecipient: Record<string, string[]> = {};
      for (const r of targetRecipients) {
        pathsByRecipient[r] = [...sourcePaths];
      }
      return respond({ paths_by_recipient: pathsByRecipient });
    }

    const mockFileGetMatch = path.match(/^\/api\/files\/([^/]+)$/);
    if (mockFileGetMatch && method === "GET") {
      const fileId = decodeURIComponent(mockFileGetMatch[1]);
      const stored = mockGatewayFiles.get(fileId);
      if (stored) {
        return new Response(stored.blob, {
          status: 200,
          headers: { "Content-Type": stored.contentType },
        });
      }
      const svgUrl = makeMockSvgDataUrl(fileId.slice(0, 12) || "FILE", "#0f172a", "#38bdf8");
      const svgText = decodeURIComponent(svgUrl.replace(/^data:image\/svg\+xml;utf8,/, ""));
      return new Response(new Blob([svgText], { type: "image/svg+xml" }), {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }

    if (path === "/api/resources/thumb" && method === "POST") {
      let mediaPath = "/mock/image.png";
      let variant: "card" | "preview" = "card";
      try {
        const body = JSON.parse(String(init?.body ?? "{}")) as { path?: unknown; variant?: unknown };
        if (typeof body.path === "string" && body.path) mediaPath = body.path;
        if (body.variant === "preview") variant = "preview";
      } catch {
        // default path
      }
      const gwId = parseGatewayId(mediaPath);
      const stored = gwId ? mockGatewayFiles.get(gwId) : undefined;
      if (stored && stored.blob.type.startsWith("image/")) {
        return new Response(stored.blob, {
          status: 200,
          headers: { "Content-Type": stored.blob.type },
        });
      }
      const label = fileName(mediaPath).replace(/\.[^.]+$/, "") || (variant === "preview" ? "PREVIEW" : "MOCK");
      const svgUrl = makeMockSvgDataUrl(label);
      const svgText = decodeURIComponent(svgUrl.replace(/^data:image\/svg\+xml;utf8,/, ""));
      return new Response(new Blob([svgText], { type: "image/svg+xml" }), {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }

    if (path === "/api/resources/temp-link" && method === "POST") {
      let mediaPath = "/mock/image.png";
      try {
        const body = JSON.parse(String(init?.body ?? "{}")) as { path?: unknown };
        if (typeof body.path === "string" && body.path) mediaPath = body.path;
      } catch {
        // default path
      }
      const gwId = parseGatewayId(mediaPath);
      const stored = gwId ? mockGatewayFiles.get(gwId) : undefined;
      if (stored) {
        return respond({
          link: stored.objectUrl,
          name: stored.name,
          size: stored.size,
          path: mediaPath,
        });
      }
      const name = fileName(mediaPath) || "mock.png";
      const label = name.replace(/\.[^.]+$/, "");
      return respond({
        link: makeMockSvgDataUrl(label, "#0f172a", "#38bdf8"),
        name,
        path: mediaPath,
      });
    }

    // ---- Mock Tool Studio Projects (/api/tools/projects*) --------------------
    if (path === "/api/tools/projects") {
      if (method === "GET") {
        const reqToolId = new URL(url, window.location.origin).searchParams.get("tool_id")?.trim();
        const filtered = reqToolId
          ? mockToolProjects.filter((p) => p.tool_id === reqToolId)
          : mockToolProjects;
        return respond({ projects: filtered });
      }
      if (method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        } catch {
          // ignore
        }
        const prodSettings =
          body.production_settings &&
          typeof body.production_settings === "object" &&
          !Array.isArray(body.production_settings)
            ? (body.production_settings as Record<string, unknown>)
            : null;
        const created: ToolProject = {
          id: `cf-${mockHex(4)}`,
          tool_id: typeof body.tool_id === "string" ? body.tool_id : "cinemaflow",
          name: typeof body.name === "string" ? body.name : "New CinemaFlow Project",
          description: typeof body.description === "string" ? body.description : "",
          openai_agent_id:
            typeof body.openai_agent_id === "string"
              ? body.openai_agent_id
              : mockOpenAIAgents[0].id,
          manager: {
            enabled: body.llm_managed ? 1 : 0,
            status: "idle",
            conversation_id: `conv-${mockHex(4)}`,
            group_id: `grp-${mockHex(4)}`,
            chat_project_id: `prj-${mockHex(4)}`,
            controller_recipient:
              typeof body.controller_recipient === "string" ? body.controller_recipient : null,
            secondary_openai_agent_id:
              typeof body.secondary_openai_agent_id === "string"
                ? body.secondary_openai_agent_id
                : null,
            secondary_controller_recipient:
              typeof body.secondary_controller_recipient === "string"
                ? body.secondary_controller_recipient
                : null,
            active_controller_slot: 1,
            secondary_turns_remaining: 0,
          },
          muse_recipients: Array.isArray(body.muse_recipients)
            ? (body.muse_recipients as string[])
            : mockMuses.map((m) => m.recipient),
          status: body.status === "done" ? "done" : "active",
          state: prodSettings,
          state_revision: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        mockToolProjects = [created, ...mockToolProjects];
        return respond({ project: created }, 201);
      }
    }

    const toolProjMatch = path.match(/^\/api\/tools\/projects\/([^/]+)$/);
    if (toolProjMatch) {
      const projId = decodeURIComponent(toolProjMatch[1]);
      if (method === "GET") {
        const found = mockToolProjects.find((p) => p.id === projId);
        return found
          ? respond({ project: found, active_jobs: [] })
          : respond({ error: "not_found" }, 404);
      }
      if (method === "PATCH") {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        } catch {
          // ignore
        }
        mockToolProjects = mockToolProjects.map((p) => {
          if (p.id !== projId) return p;
          const prodSettings =
            body.production_settings &&
            typeof body.production_settings === "object" &&
            !Array.isArray(body.production_settings)
              ? (body.production_settings as Record<string, unknown>)
              : null;
          const baseState =
            body.state !== undefined
              ? (body.state as Record<string, unknown> | null)
              : (p.state as Record<string, unknown> | null);
          const nextState = prodSettings
            ? { ...(baseState ?? {}), ...prodSettings }
            : baseState;
          const hasManagerPatch =
            body.llm_managed !== undefined ||
            body.controller_recipient !== undefined ||
            body.secondary_openai_agent_id !== undefined ||
            body.secondary_controller_recipient !== undefined;
          return {
            ...p,
            ...(typeof body.name === "string" ? { name: body.name } : {}),
            ...(typeof body.description === "string" ? { description: body.description } : {}),
            ...(typeof body.openai_agent_id === "string"
              ? { openai_agent_id: body.openai_agent_id }
              : {}),
            ...(Array.isArray(body.muse_recipients)
              ? { muse_recipients: body.muse_recipients as string[] }
              : {}),
            ...(body.status === "active" || body.status === "done"
              ? { status: body.status }
              : {}),
            ...(body.state !== undefined || prodSettings ? { state: nextState } : {}),
            ...(hasManagerPatch
              ? {
                  manager: {
                    enabled:
                      body.llm_managed !== undefined
                        ? body.llm_managed
                          ? 1
                          : 0
                        : (p.manager?.enabled ?? 0),
                    status: p.manager?.status ?? "idle",
                    conversation_id: p.manager?.conversation_id ?? `conv-${mockHex(4)}`,
                    group_id: p.manager?.group_id ?? `grp-${mockHex(4)}`,
                    chat_project_id: p.manager?.chat_project_id ?? `prj-${mockHex(4)}`,
                    controller_recipient:
                      body.controller_recipient !== undefined
                        ? typeof body.controller_recipient === "string"
                          ? body.controller_recipient
                          : null
                        : (p.manager?.controller_recipient ?? null),
                    secondary_openai_agent_id:
                      body.secondary_openai_agent_id !== undefined
                        ? typeof body.secondary_openai_agent_id === "string"
                          ? body.secondary_openai_agent_id
                          : null
                        : (p.manager?.secondary_openai_agent_id ?? null),
                    secondary_controller_recipient:
                      body.secondary_controller_recipient !== undefined
                        ? typeof body.secondary_controller_recipient === "string"
                          ? body.secondary_controller_recipient
                          : null
                        : (p.manager?.secondary_controller_recipient ?? null),
                    active_controller_slot: p.manager?.active_controller_slot ?? 1,
                    secondary_turns_remaining: p.manager?.secondary_turns_remaining ?? 0,
                  },
                }
              : {}),
            state_revision: (p.state_revision ?? 0) + 1,
            updated_at: new Date().toISOString(),
          };
        });
        const updated = mockToolProjects.find((p) => p.id === projId);
        return updated ? respond({ project: updated }) : respond({ error: "not_found" }, 404);
      }
      if (method === "DELETE") {
        mockToolProjects = mockToolProjects.filter((p) => p.id !== projId);
        return respond({ ok: true });
      }
    }

    const toolManagerMatch = path.match(/^\/api\/tools\/projects\/([^/]+)\/manager$/);
    if (toolManagerMatch && method === "POST") {
      const projId = decodeURIComponent(toolManagerMatch[1]);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      } catch {
        // ignore
      }
      const found = mockToolProjects.find((p) => p.id === projId);
      if (!found) return respond({ error: "not_found" }, 404);
      const action = body.action === "stop" ? "stop" : "start";
      const nextManager = {
        enabled: found.manager?.enabled ?? 1,
        status: action === "start" ? "running" : "paused",
        conversation_id: found.manager?.conversation_id ?? `conv-${mockHex(4)}`,
        group_id: found.manager?.group_id ?? `grp-${mockHex(4)}`,
        chat_project_id: found.manager?.chat_project_id ?? `prj-${mockHex(4)}`,
        controller_recipient:
          body.controller_recipient !== undefined
            ? typeof body.controller_recipient === "string"
              ? body.controller_recipient
              : null
            : (found.manager?.controller_recipient ?? null),
        secondary_openai_agent_id:
          body.secondary_openai_agent_id !== undefined
            ? typeof body.secondary_openai_agent_id === "string"
              ? body.secondary_openai_agent_id
              : null
            : (found.manager?.secondary_openai_agent_id ?? null),
        secondary_controller_recipient:
          body.secondary_controller_recipient !== undefined
            ? typeof body.secondary_controller_recipient === "string"
              ? body.secondary_controller_recipient
              : null
            : (found.manager?.secondary_controller_recipient ?? null),
        active_controller_slot: (found.manager?.active_controller_slot ?? 1) as 1 | 2,
        secondary_turns_remaining: found.manager?.secondary_turns_remaining ?? 0,
      };
      mockToolProjects = mockToolProjects.map((p) =>
        p.id === projId ? { ...p, manager: nextManager, updated_at: new Date().toISOString() } : p,
      );
      return respond({ manager: nextManager });
    }

    const toolNodeGenLlmMatch = path.match(
      /^\/api\/tools\/projects\/([^/]+)\/nodes\/generate-llm-image$/,
    );
    if (toolNodeGenLlmMatch && method === "POST") {
      const projId = decodeURIComponent(toolNodeGenLlmMatch[1]);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      } catch {
        // ignore
      }
      const found = mockToolProjects.find((p) => p.id === projId);
      if (!found) return respond({ error: "not_found" }, 404);
      const nodeKey = typeof body.node_key === "string" ? body.node_key : "";
      const agentId = typeof body.agent_id === "string" ? body.agent_id : "";
      const agent = mockOpenAIAgents.find((a) => a.id === agentId);
      const gwId = `mock-llm-${mockHex(4)}`;
      const candidate = {
        id: `llm-${mockHex(4)}`,
        file_path: `gw://${gwId}/${nodeKey || "node"}.png`,
        muse_recipient: agentId || undefined,
        muse_name: agent?.name ?? "LLM Image",
        created_at: new Date().toISOString(),
      };
      const match = /^(asset|start|end)_(\d+)$/.exec(nodeKey);
      const rawState = (found.state && typeof found.state === "object"
        ? { ...(found.state as Record<string, unknown>) }
        : {}) as Record<string, unknown>;
      let candidates: unknown[] = [candidate];
      if (match) {
        const kind = match[1];
        const index = Number(match[2]);
        if (kind === "asset" && Array.isArray(rawState.assets)) {
          const nextAssets = rawState.assets.map((asset, idx) => {
            if (idx !== index || !asset || typeof asset !== "object") return asset;
            const a = asset as Record<string, unknown>;
            const prevCands = Array.isArray(a.candidates) ? a.candidates : [];
            candidates = [...prevCands, candidate];
            return { ...a, candidates };
          });
          rawState.assets = nextAssets;
        } else if ((kind === "start" || kind === "end") && Array.isArray(rawState.scenes)) {
          const frameKey = kind === "start" ? "startFrame" : "endFrame";
          const nextScenes = rawState.scenes.map((scene, idx) => {
            if (idx !== index || !scene || typeof scene !== "object") return scene;
            const sc = scene as Record<string, unknown>;
            const frame =
              sc[frameKey] && typeof sc[frameKey] === "object"
                ? (sc[frameKey] as Record<string, unknown>)
                : {};
            const prevCands = Array.isArray(frame.candidates) ? frame.candidates : [];
            candidates = [...prevCands, candidate];
            return { ...sc, [frameKey]: { ...frame, candidates } };
          });
          rawState.scenes = nextScenes;
        }
      }
      const nextRevision = (found.state_revision ?? 0) + 1;
      const nextUpdatedAt = new Date().toISOString();
      mockToolProjects = mockToolProjects.map((p) =>
        p.id === projId
          ? { ...p, state: rawState, state_revision: nextRevision, updated_at: nextUpdatedAt }
          : p,
      );
      return respond({
        ok: true,
        candidate,
        candidates,
        state_revision: nextRevision,
        updated_at: nextUpdatedAt,
      });
    }

    const toolJobsMatch = path.match(/^\/api\/tools\/projects\/([^/]+)\/jobs$/);
    if (toolJobsMatch && method === "GET") {
      const projId = decodeURIComponent(toolJobsMatch[1]);
      const found = mockToolProjects.find((p) => p.id === projId) ?? null;
      return respond({ jobs: [], project: found });
    }

    const toolJobsCancelAllMatch = path.match(
      /^\/api\/tools\/projects\/([^/]+)\/jobs\/cancel-all$/,
    );
    if (toolJobsCancelAllMatch && method === "POST") {
      return respond({ ok: true });
    }

    const toolJobCancelMatch = path.match(
      /^\/api\/tools\/projects\/([^/]+)\/jobs\/([^/]+)\/cancel$/,
    );
    if (toolJobCancelMatch && method === "POST") {
      return respond({ ok: true });
    }

    // ---- /api/usage/logs (request history, Dev A contract) --------------------
    if (path === "/api/usage/logs") {
      const parsed = new URL(url, window.location.origin);
      const keyId = parsed.searchParams.get("key_id");
      const outcome = parsed.searchParams.get("outcome");
      if (keyId && !/^[0-9a-fA-F-]{36}$/.test(keyId)) {
        return respond({ error: "invalid_key_id" }, 400);
      }
      if (outcome && outcome !== "ok" && outcome !== "error") {
        return respond({ error: "invalid_outcome" }, 400);
      }
      const limit = Math.min(200, Math.max(1, Number(parsed.searchParams.get("limit") ?? 50)));
      const offset = Math.max(0, Number(parsed.searchParams.get("offset") ?? 0));
      const all = buildMockUsageLogs(daysParam);
      const filtered = all.filter((row) => {
        if (keyId && row.key_id !== keyId) return false;
        if (outcome === "ok" && row.status >= 400) return false;
        if (outcome === "error" && row.status < 400) return false;
        return true;
      });
      return respond({ logs: filtered.slice(offset, offset + limit), total: filtered.length });
    }

    // ---- QA Enter-repro: /api/messages/submit (direct + group fan-out) ------
    if (path === "/api/messages/submit" && method === "POST") {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      } catch {
        // unparseable — still log a stub so the repro can see the attempt
      }
      const params = (body.params ?? {}) as Record<string, unknown>;
      sendLog.push({
        at: new Date().toISOString(),
        kind: body.group_id ? "group" : "direct",
        group_id: body.group_id ?? null,
        recipient: body.recipient ?? null,
        action: body.action ?? null,
        prompt: params.prompt ?? "",
        owner_name: body.owner_name ?? null,
      });
      if (body.group_id) {
        return respond({
          group_id: body.group_id,
          message_ids: [],
          status: "pending",
          expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        });
      }
      return respond({
        message_id: `mock-${mockHex(12)}`,
        status: "pending",
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      });
    }

    const askProgressMatch = path.match(/^\/api\/messages\/([^/]+)\/ask-progress$/);
    if (askProgressMatch && method === "POST") {
      const targetMsgId = decodeURIComponent(askProgressMatch[1]);
      if (targetMsgId === "m-timeout") {
        return respond({
          ok: false,
          timed_out: true,
          target_message_id: targetMsgId,
          message: "worker chưa phản hồi",
        });
      }
      const progList = mockProgressByMessage[targetMsgId] ?? [];
      const lastProg = progList[progList.length - 1];
      return respond({
        ok: true,
        timed_out: false,
        command_message_id: `cmd-prog-${mockHex(4)}`,
        target_message_id: targetMsgId,
        result_status: "done",
        progress: {
          message_id: targetMsgId,
          state: "processing",
          progress_seq: lastProg?.seq ?? 1,
          last_progress_text:
            lastProg?.output?.text ?? "Worker đang xử lý tác vụ, chưa có bước tiếp theo.",
          last_progress_at: lastProg?.created_at ?? new Date().toISOString(),
          claim_expires_at:
            lastProg?.claim_expires_at ?? new Date(Date.now() + 25 * 60_000).toISOString(),
        },
      });
    }

    if (path === "/api/muses" && method === "GET") {
      return respond({ data: mockMuseRows });
    }
    const resetCountersMatch = path.match(/^\/api\/muses\/([^/]+)\/reset-counters$/);
    if (resetCountersMatch && method === "POST") {
      const targetRec = decodeURIComponent(resetCountersMatch[1]).toLowerCase();
      const idx = mockMuseRows.findIndex((m) => m.recipient.toLowerCase() === targetRec);
      if (idx < 0) return respond({ error: "muse_not_found" }, 404);
      const resetAt = new Date().toISOString();
      const updated = {
        ...mockMuseRows[idx],
        gen_image_count: 0,
        gen_video_count: 0,
        gen_counter_reset_at: resetAt,
      };
      mockMuseRows[idx] = updated;
      return respond({ ok: true, data: updated });
    }
    if (path === "/api/openai-agents" && method === "GET") {
      return respond({ data: mockOpenAIAgents });
    }
    if (path === "/api/projects" && method === "GET") {
      return respond({ data: mockProjects });
    }
    if (path === "/api/project-agents" && method === "GET") {
      return respond({ data: mockProjectAgents });
    }
    if (path === "/api/conversations" && method === "GET") {
      return respond({ data: mockConversations });
    }
    if (path === "/api/fleet/activity" && method === "GET") {
      return respond({ items: mockFleetItems, notifications: mockNotifications });
    }
    if (path === "/api/fleet/usage-reports" && method === "GET") {
      return respond({ rows: [] });
    }
    if (path === "/api/fleet/watcher-reports" && method === "GET") {
      return respond({ rows: mockWatcherReports });
    }
    if (path === "/api/fleet/command-states" && method === "GET") {
      return respond({ rows: [] });
    }
    if (path === "/api/office/fleet" && method === "GET") {
      return respond({
        room: {
          project_id: "fleet",
          room_title: "Agent Office 3D",
          conversation_id: null,
          briefing_active: false,
          sound_enabled: true,
          approved_docs_count: 0,
          zones: [],
          updated_at: new Date().toISOString(),
        },
        director: null,
        members: mockMuseRows.map((m, idx) => ({
          id: `mock-member-${m.recipient}`,
          project_id: "fleet",
          member_kind: "muse",
          member_ref: m.recipient,
          display_name: m.name,
          login_handle: m.recipient,
          role_label: "Muse",
          zone_id: "default",
          avatar_color: idx % 2 === 0 ? "#38bdf8" : "#f59e0b",
          desk_slot: idx,
          bunk_slot: idx,
          mood_state: "neutral",
          mood_until: null,
          is_active: true,
          created_at: m.created_at,
          live_status: idx === 0 ? "working" : "idle_awake",
          activity_state: idx === 0 ? "working" : "idle",
          active_jobs_count: idx === 0 ? 3 : 0,
          bubble_text: idx === 0 ? "Đang xử lý 3 hồ sơ cùng lúc" : null,
          bubble_kind: idx === 0 ? "work" : null,
          muse_online: true,
          setup_done: m.setup_done,
          last_claim_at: m.last_claim_at,
        })),
        tasks: [],
        pendingApprovals: [],
        approvedDocsCount: 0,
        projects: mockToolProjects
          .filter((p) => p.status !== "done")
          .map((p) => ({ id: p.id, name: p.name })),
        guests: Array.from(
          new Map(
            mockConversations
              .filter((c) => c.group_id || c.mode === "muse_group")
              .map((c) => [
                c.group_id ?? c.id,
                {
                  id: c.group_id ?? c.id,
                  name: c.title,
                  project_id: c.project_id ?? null,
                },
              ]),
          ).values(),
        ),
        recentApprovals: [],
      });
    }

    const museThreadMatch = path.match(/^\/api\/muses\/([^/]+)\/thread$/);
    if (museThreadMatch && method === "GET") {
      const targetRec = decodeURIComponent(museThreadMatch[1]).toLowerCase();
      const threadIdParam = new URL(url, window.location.origin).searchParams.get("thread_id");
      const items = mockFleetItems
        .filter(
          (it) =>
            it.recipient.toLowerCase() === targetRec &&
            (threadIdParam ? it.threadId === threadIdParam : !it.threadId),
        )
        .map((it) => ({
          message: it.message,
          result: it.result,
          ...(mockProgressByMessage[it.message.id]
            ? { progress: mockProgressByMessage[it.message.id] }
            : {}),
        }));
      const notifications = mockNotifications.filter(
        (n) =>
          n.recipient.toLowerCase() === targetRec &&
          (threadIdParam ? n.thread_id === threadIdParam : n.thread_id === null),
      );
      return respond({ items, notifications });
    }

    const groupThreadMatch = path.match(/^\/api\/groups\/([^/]+)\/thread$/);
    if (groupThreadMatch && method === "GET") {
      const groupId = decodeURIComponent(groupThreadMatch[1]);
      const groupItems = mockFleetItems.filter((it) => it.threadId === groupId);
      const posts = groupItems.map((it, idx) => ({
        message_id: it.message.id,
        group_id: groupId,
        from_kind: it.result ? "muse" : "owner",
        from_name: it.result
          ? mockMuseRows.find((m) => m.recipient === it.recipient)?.name ?? "Muse"
          : "QA Owner",
        turn: idx + 1,
        batch_id: it.message.id,
        created_at: it.message.created_at,
      }));
      const notifications = mockNotifications.filter((n) => n.thread_id === groupId);
      return respond({
        posts,
        members: mockMuseRows.map((m) => ({ muse_recipient: m.recipient, name: m.name })),
        rules: null,
        messages: groupItems.map((it) => it.message),
        results: groupItems.map((it) => it.result).filter(Boolean),
        muses: mockMuseRows.map((m) => ({ recipient: m.recipient, name: m.name })),
        progress_by_message: mockProgressByMessage,
        notifications,
      });
    }

    const oaiMsgsMatch = path.match(/^\/api\/conversations\/([^/]+)\/openai-messages$/);
    if (oaiMsgsMatch) {
      const convId = decodeURIComponent(oaiMsgsMatch[1]);
      if (method === "GET") {
        return respond({ data: [] });
      }
      if (method === "POST") {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        } catch {
          // fall through with empty body
        }
        const row: Record<string, unknown> = {
          id: `mock-oai-${mockHex(10)}`,
          conversation_id: convId,
          role: body.role === "agent" ? "agent" : "owner",
          agent_ref: body.agent_ref ?? null,
          agent_name: String(body.agent_name ?? ""),
          content: String(body.content ?? ""),
          file_paths: Array.isArray(body.file_paths) ? body.file_paths : [],
          reply_to: body.reply_to ?? null,
          status: body.status === "failed" ? "failed" : "done",
          error: body.error ?? null,
          turn: null,
          claimed_at: null,
          created_at: new Date().toISOString(),
        };
        return respond({ data: row }, 201);
      }
    }

    if (/^\/api\/openai-messages\/[^/]+$/.test(path) && method === "PATCH") {
      return respond({ ok: true });
    }
    if (/^\/api\/openai-messages\/[^/]+\/claim$/.test(path) && method === "POST") {
      return respond({ claimed: true });
    }
    if (/^\/api\/groups\/[^/]+\/rules$/.test(path) && method === "PATCH") {
      return respond({ ok: true });
    }
    if (/^\/api\/conversations\/[^/]+\/system-prompt$/.test(path) && method === "PATCH") {
      return respond({ ok: true });
    }

    // unknown routes miss on purpose
    return respond({ error: "mock-harness: route not implemented" }, 404);
  }) as typeof window.fetch;
}

/** QA Enter-repro room mount (?mock=1&room=<spec>): renders the REAL room
 * components against fixture data — spec "conv-1" (muse_group), "conv-3"
 * (mixed, bound to grp-1) or "muse:<recipient>" (direct 1:1). Sends are
 * intercepted by installMockHarness and logged to window.__sendLog. */
function MockRoom({ spec }: { spec: string }) {
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const usageReports = useMemo(() => new Map(mockUsageReports), []);
  const conversation = mockConversations.find((c) => c.id === spec) ?? null;
  const muse =
    spec.startsWith("muse:")
      ? mockMuses.find((m) => m.recipient === spec.slice(5)) ?? null
      : null;

  if (conversation) {
    return (
      <main className="main">
        <ConversationRoom
          project={mockProjects[0]}
          conversation={conversation}
          muses={mockMuses}
          openaiAgents={mockOpenAIAgents}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((cur) => !cur)}
          onPathsChange={() => undefined}
          onConversationDeleted={() => undefined}
          onMessageSent={() => undefined}
        />
      </main>
    );
  }
  if (muse) {
    return (
      <main className="main">
        <MuseRoom
          canManage
          muse={muse}
          usageReports={usageReports}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setInspectorOpen((cur) => !cur)}
          onOpenAction={() => undefined}
          onPathsChange={() => undefined}
        />
      </main>
    );
  }
  return (
    <main className="main">
      <div className="ov-empty-card">
        <p>Unknown mock room: {spec}</p>
      </div>
    </main>
  );
}

/** QA fixture: message bubbles with verbose notes so the i18n'd Verbose
 * toggle (VI "Ghi chú kỹ") can be screenshot without an authenticated app.
 * The third bubble reproduces the v10 pending-openai typing-dots render
 * (a muse tagged a collaborator; the row is dispatching upstream).
 * Open with ?mock=1&bubbles=1 — switch language via the main shell first or
 * localStorage muse_relay_lang, since this view has no sidebar. */
function MockBubbles() {
  return (
    <main className="main" style={{ padding: "var(--space-lg)" }}>
      <div className="thread" style={{ maxWidth: 720, margin: "0 auto" }}>
        <MessageBubble
          side="owner"
          who="Owner"
          timeLabel="10:24"
          state="done"
          notes="params: model muse-video/nyx · aspect 9:16 · 8s · count 2"
          copyValue="Sample owner prompt"
        >
          <p>Làm cho em 2 video intro 8 giây, khung dọc 9:16 nhé.</p>
        </MessageBubble>
        <MessageBubble
          side="muse"
          who="Nyx"
          timeLabel="10:26"
          state="done"
          notes="queue wait 41s · render 2 clips @1080x1920 · gateway files ok"
        >
          <p>Xong rồi nhé — 2 clip đã nằm trong thư mục /nyx/videos/intro/, mỗi clip 8s 1080x1920.</p>
        </MessageBubble>
        <MessageBubble
          side="muse"
          who="GLM Proxy"
          timeLabel=""
          state="processing"
        >
          <div className="body typing-dots" role="status" aria-label="GLM Proxy đang soạn">
            <span />
            <span />
            <span />
          </div>
        </MessageBubble>
      </div>
    </main>
  );
}

/** Minimal app shell with fixture data — Sidebar + Mission Control + Overview. */
export function MockApp() {
  // Bubbles fixture view (?mock=1&bubbles=1): Verbose-toggle i18n evidence.
  // Checked AFTER the hooks so hook order stays unconditional per mount.
  const showBubbles = useMemo(
    () => new URLSearchParams(window.location.search).has("bubbles"),
    [],
  );
  // ?mock=1&room=<spec> mounts the real ConversationRoom / MuseRoom against
  // fixtures for the Enter-send repro (see MockRoom below).
  const roomSpec = useMemo(
    () => new URLSearchParams(window.location.search).get("room") ?? "",
    [],
  );
  const [active, setActive] = useState<ActiveRoom>(() =>
    // Mirror App.tsx path routing so QA can verify /agents/<tab>, /office, and /studio/<toolId>/<projectId> deep links.
    locationToRoom(window.location),
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const { t } = useLang();
  const [inspectorOpen, setInspectorOpen] = useState(true);
  // Same mr_rail_collapsed persistence contract as App.tsx so QA can verify
  // the collapsed-rail reload behaviour too.
  const [railCollapsed, toggleRailCollapse] = useRailPreference();

  // Mirror App.tsx back/forward handling so QA can drive the room via History API.
  useEffect(() => {
    const apply = () => {
      setActive(locationToRoom(window.location));
    };
    window.addEventListener("popstate", apply);
    return () => {
      window.removeEventListener("popstate", apply);
    };
  }, []);

  const fleetSummary = useMemo(() => summarizeMuseFleet(mockMuses, mockFleetItems), []);
  const usageReports = useMemo(() => new Map(mockUsageReports), []);

  // Static read-state for the unread-dot QA capture: baseline every fixture
  // conversation's cursor 5 minutes back, so the muse group reply (m-g2,
  // 90s ago) lands AFTER the cursor and lights the dot on conv-1/conv-3 (both
  // bound to grp-1); the owner utterance fixture (m-g1) is skipped by design.
  // The mock shell never opens a conversation room, so markRead never fires
  // here and the dots stay lit — exactly what QA needs to screenshot.
  const unreadConvIds = useMemo(() => {
    seedBaseline(
      mockConversations.map((c) => c.id),
      new Date(Date.now() - 5 * 60_000).toISOString(),
    );
    return computeUnreadConvIds(
      mockConversations,
      mockFleetItems,
      ownerPromptPrefix(getConfig().ownerDisplayName),
      getReadCursor,
    );
  }, []);

  if (showBubbles) return <MockBubbles />;
  if (roomSpec) return <MockRoom spec={roomSpec} />;

  // QA shell exposes overview, office, admin surfaces, and Tool Studio (/studio/cinemaflow/<projectId>).
  const room: ActiveRoom =
    active?.kind === "agents"
      ? { kind: "agents", tab: active.tab }
      : active?.kind === "office"
        ? { kind: "office" }
        : active?.kind === "studio"
          ? {
              kind: "studio",
              toolId: active.toolId,
              ...(active.projectId ? { projectId: active.projectId } : {}),
            }
          : { kind: "overview" };
  const switchRoom = (next: ActiveRoom, opts?: { replace?: boolean }) => {
    const normalized: ActiveRoom =
      next?.kind === "agents"
        ? { kind: "agents", tab: next.tab }
        : next?.kind === "office"
          ? { kind: "office" }
          : next?.kind === "studio"
            ? {
                kind: "studio",
                toolId: next.toolId,
                ...(next.projectId ? { projectId: next.projectId } : {}),
              }
            : { kind: "overview" };
    setActive(normalized);
    const targetPath = roomToPath(normalized);
    const targetUrl = `${targetPath}${window.location.search}`;
    if (window.location.pathname !== targetPath || Boolean(window.location.hash)) {
      if (opts?.replace) history.replaceState(null, "", targetUrl);
      else history.pushState(null, "", targetUrl);
    }
  };

  return (
    <div id="app-view" className={`fade${railCollapsed ? " rail-collapsed" : ""}`}>
      <PwaInstallPrompt />
      <Sidebar
        isAdmin
        muses={mockMuses}
        projects={mockProjects}
        projectAgents={mockProjectAgents}
        conversations={mockConversations}
        unreadConvIds={unreadConvIds}
        fleetSummary={fleetSummary}
        usageReports={usageReports}
        active={room}
        mobileOpen={mobileNavOpen}
        collapsed={railCollapsed}
        onToggleCollapse={toggleRailCollapse}
        onCloseMobile={() => setMobileNavOpen(false)}
        onSwitchRoom={switchRoom}
        onAddProject={() => undefined}
        onEditProject={() => undefined}
        onNewConversation={() => undefined}
        onLogout={() => undefined}
      />

      <div className="workspace-col">
        {/* Same mobile topbar as App.tsx so QA can open the drawer at 375px. */}
        <header className="mobile-topbar">
          <button
            type="button"
            className="btn-quiet mobile-icon-btn"
            onClick={() => setMobileNavOpen(true)}
            aria-label={t("app.openNavAria")}
          >
            <MenuIcon size={18} />
          </button>
          <div className="mobile-topbar-title">
            <StarIcon size={15} className="mobile-brand-star" />
            <span>Muse Relay</span>
          </div>
        </header>
        <main className="main">
          {room.kind === "office" ? (
            <Office3DView
              muses={mockMuses}
              usageReports={usageReports}
              onOpenMuse={() => switchRoom({ kind: "overview" })}
            />
          ) : room.kind === "studio" ? (
            <StudioView
              toolId={room.toolId}
              projectId={room.projectId ?? null}
              muses={mockMuses}
              openaiAgents={mockOpenAIAgents}
              inspectorOpen={inspectorOpen}
              onToggleInspector={() => setInspectorOpen((cur) => !cur)}
              onSelectProject={(projectId, opts) =>
                switchRoom(
                  {
                    kind: "studio",
                    toolId: room.toolId,
                    ...(projectId ? { projectId } : {}),
                  },
                  opts,
                )
              }
              onOpenAgentsTab={() => switchRoom({ kind: "agents", tab: "agents" })}
            />
          ) : room.kind === "agents" ? (
            <ConsoleView
              tab={room.tab}
              currentUser={{ id: "mock-owner-user", email: MOCK_OWNER_EMAIL, displayName: "QA Owner", role: "admin", workspaceOwnerId: "mock-owner-user", apiMode: "muse4ai" }}
              muses={mockMuses}
              openaiAgents={mockOpenAIAgents}
              projectAgents={mockProjectAgents}
              fleetSummary={fleetSummary}
              inspectorOpen={inspectorOpen}
              onToggleInspector={() => setInspectorOpen((cur) => !cur)}
              onSwitchTab={(tab) => switchRoom({ kind: "agents", tab })}
              onRefresh={() => undefined}
              onAddMuse={() => undefined}
              onOpenMuseRoom={() => switchRoom({ kind: "overview" })}
              onMuseUpdated={() => undefined}
              onMuseRotated={() => undefined}
              onMuseDeleted={() => undefined}
              onOpenAIChanged={() => undefined}
            />
          ) : (
            <OverviewView
              muses={mockMuses}
              projectsCount={mockProjects.length}
              openaiCount={mockOpenAIAgents.length}
              fleetItems={mockFleetItems}
              fleetNotifications={mockNotifications}
              conversations={mockConversations}
              loading={false}
              error=""
              updatedAt={new Date()}
              inspectorOpen={inspectorOpen}
              onToggleInspector={() => setInspectorOpen((cur) => !cur)}
              onRefresh={() => undefined}
              onOpenMuse={() => switchRoom({ kind: "overview" })}
              onOpenConversation={() => switchRoom({ kind: "overview" })}
              onAddMuse={() => undefined}
            />
          )}
        </main>
      </div>

      <ToastHost />
    </div>
  );
}
