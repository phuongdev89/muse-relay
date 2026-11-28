// ⚠️ DEV-ONLY QA HARNESS — never part of the production bundle.
//
// Mounted exclusively when the URL has ?mock=1 AND import.meta.env.DEV is
// true (main.tsx gates the dynamic import behind that const condition, so
// Vite/Rollup tree-shakes this module out of prod builds). Purpose: let QA
// open http://localhost:5173/?mock=1 and see every new screen (Mission
// Control, API Keys, charts, collapsed rail) without logging in.
//
// What it does:
//   1. installMockHarness(): seeds a fake Supabase session into localStorage
//      (so getOwnerJwt() in lib/api.ts resolves) and intercepts window.fetch
//      for /api/keys*, /api/usage/* and /api/config with fixture JSON; every
//      other URL (including Supabase REST calls) gets a 404 JSON.
//   2. MockApp(): renders the app shell directly with fixture data —
//      Sidebar + ConsoleView (Mission Control) + OverviewView — bypassing
//      App.tsx's login/boot flow entirely.
import { useMemo, useState } from "react";
import type { ApiKeyRow } from "../lib/api";
import { MessageBubble } from "../components/chat/MessageBubble";
import { MenuIcon, StarIcon } from "../components/common/Icons";
import { Sidebar } from "../components/layout/Sidebar";
import { ToastHost } from "../components/common/ui";
import { ConsoleView } from "../components/views/ConsoleView";
import { OverviewView } from "../components/views/OverviewView";
import { summarizeMuseFleet } from "../lib/format";
import { useLang } from "../lib/i18n";
import type { ActiveRoom } from "../types";
import {
  MOCK_OWNER_EMAIL,
  MOCK_SUPABASE_URL,
  mockApiKeys,
  mockConversations,
  mockFleetItems,
  mockMuses,
  mockOpenAIAgents,
  mockProjects,
  mockProjectAgents,
  mockRelaySummary,
  mockUsageReports,
  mockUsageSummary,
} from "./fixtures";

function mockHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Seeds the localStorage session key derived from the mock Supabase URL so
 * supabase-js getSession() resolves without any network call. */
function seedMockSupabaseSession(): void {
  const hostLabel = MOCK_SUPABASE_URL.replace(/^https?:\/\//, "").split(".")[0];
  try {
    localStorage.setItem(
      `sb-${hostLabel}-auth-token`,
      JSON.stringify({
        access_token: "mock-owner-jwt",
        token_type: "bearer",
        expires_in: 315360000,
        expires_at: Math.floor(Date.now() / 1000) + 315360000,
        refresh_token: "mock-refresh-token",
        user: {
          id: "mock-owner-user",
          aud: "authenticated",
          role: "authenticated",
          email: MOCK_OWNER_EMAIL,
          email_confirmed_at: new Date().toISOString(),
          app_metadata: { provider: "email", providers: ["email"] },
          user_metadata: {},
          identities: [],
          created_at: new Date().toISOString(),
        },
      }),
    );
  } catch {
    // storage unavailable — keys tab will just show its error state
  }
}

/** Installs the fetch intercept covering the v1 gateway surface. */
export function installMockHarness(): void {
  seedMockSupabaseSession();
  let keys: ApiKeyRow[] = [...mockApiKeys];

  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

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
        supabaseUrl: MOCK_SUPABASE_URL,
        supabasePublishableKey: "mock-anon-key",
        ownerDisplayName: "QA Owner",
        dropboxConfigured: true,
      });
    }

    if (path === "/api/keys") {
      if (method === "GET") return respond({ keys });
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
          id: crypto.randomUUID(),
          name,
          prefix,
          created_at: new Date().toISOString(),
          last_used_at: null,
          revoked_at: null,
          expires_at: expiresAt,
        };
        keys = [created, ...keys];
        // contract: the full secret rides on the 201 body, shown exactly once
        return respond({ ...created, key: `${prefix}.${mockHex(24)}` }, 201);
      }
    }

    const revokeMatch = path.match(/^\/api\/keys\/([^/]+)\/revoke$/);
    if (revokeMatch && method === "POST") {
      keys = keys.map((k) =>
        k.id === revokeMatch[1] ? { ...k, revoked_at: new Date().toISOString() } : k,
      );
      return respond({ ok: true });
    }

    const deleteMatch = path.match(/^\/api\/keys\/([^/]+)$/);
    if (deleteMatch && method === "DELETE") {
      keys = keys.filter((k) => k.id !== deleteMatch[1]);
      return respond({ ok: true });
    }

    if (path === "/api/usage/summary") return respond(mockUsageSummary(daysParam));
    if (path === "/api/usage/relay-summary") return respond(mockRelaySummary(daysParam));

    // supabase REST, dropbox proxy, unknown routes — every one misses on purpose
    return respond({ error: "mock-harness: route not implemented" }, 404);
  }) as typeof window.fetch;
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
          notes="queue wait 41s · render 2 clips @1080x1920 · s3→dropbox bridge ok"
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
  const [active, setActive] = useState<ActiveRoom>({ kind: "overview" });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const { t } = useLang();
  const [inspectorOpen, setInspectorOpen] = useState(true);
  // Same mr_rail_collapsed persistence contract as App.tsx so QA can verify
  // the collapsed-rail reload behaviour too.
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("mr_rail_collapsed") === "1";
    } catch {
      return false;
    }
  });

  const toggleRailCollapse = () =>
    setRailCollapsed((cur) => {
      const next = !cur;
      try {
        localStorage.setItem("mr_rail_collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });

  const fleetSummary = useMemo(() => summarizeMuseFleet(mockMuses, mockFleetItems), []);
  const usageReports = useMemo(() => new Map(mockUsageReports), []);

  if (showBubbles) return <MockBubbles />;

  // QA shell only exposes the two admin surfaces; project/muse rooms clamp
  // back to the overview (they need the full App boot flow to be meaningful).
  const room: ActiveRoom = active?.kind === "agents" ? { kind: "agents" } : { kind: "overview" };
  const switchRoom = (next: ActiveRoom) =>
    setActive(next && next.kind === "agents" ? { kind: "agents" } : { kind: "overview" });

  return (
    <div id="app-view" className={`fade${railCollapsed ? " rail-collapsed" : ""}`}>
      <Sidebar
        muses={mockMuses}
        projects={mockProjects}
        projectAgents={mockProjectAgents}
        conversations={mockConversations}
        fleetSummary={fleetSummary}
        usageReports={usageReports}
        active={room}
        ownerEmail={MOCK_OWNER_EMAIL}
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
          {room.kind === "agents" ? (
            <ConsoleView
              muses={mockMuses}
              openaiAgents={mockOpenAIAgents}
              projectAgents={mockProjectAgents}
              fleetSummary={fleetSummary}
              inspectorOpen={inspectorOpen}
              onToggleInspector={() => setInspectorOpen((cur) => !cur)}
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
