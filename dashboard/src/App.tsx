import { Muse2apiView } from "./components/views/Muse2apiView";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useRailPreference } from "./lib/useRailPreference";
import { PwaInstallPrompt } from "./components/layout/PwaInstallPrompt";
import {
  fetchFleetActivity,
  fetchMe,
  FLEET_ACTIVITY_PAGE_SIZE,
  listConversations,
  listMuses,
  listOpenAIAgents,
  listProjectAgents,
  listProjects,
  logoutOwner,
  type UsageReport,
  type OwnerUser,
} from "./lib/api";
import { getConfig } from "./lib/config";
import { summarizeMuseFleet } from "./lib/format";
import { MC_TAB_LABEL_KEY, tNow, useLang } from "./lib/i18n";
import { accessibleRoom, locationToRoom, roomToPath } from "./lib/routes";
import { findStudioTool } from "./lib/studioTools";
import {
  computeUnreadConvIds,
  getReadCursor,
  latestConversationActivity,
  markRead,
  ownerPromptPrefix,
  seedBaseline,
} from "./lib/reads";
import type {
  ActiveRoom,
  Conversation,
  FleetActivityItem,
  Muse,
  OpenAIAgent,
  Project,
  ProjectAgent,
} from "./types";
import { ConsoleView } from "./components/views/ConsoleView";
import { ConversationRoom } from "./components/views/ConversationRoom";
import { MenuIcon, PanelRightIcon, StarIcon } from "./components/common/Icons";
import { InspectorPanel } from "./components/layout/InspectorPanel";
import { LoginView } from "./components/layout/LoginView";
import { NewConversationModal } from "./components/modals/NewConversationModal";
import { Muse4aiAccountsView, Muse4aiDirectView } from "./components/views/Muse4aiViews";
import { listMuse4aiAccounts, loadMuse4aiSettings, type Muse4aiAccount, type Muse4aiSettings } from "./lib/muse4ai";
import { ProjectView } from "./components/views/ProjectView";
import { ProjectWizard } from "./components/modals/ProjectWizard";
import { StudioView } from "./components/views/StudioView";
import { Sidebar } from "./components/layout/Sidebar";
import { ToastHost, toast } from "./components/common/ui";

const INSPECTOR_KEY = "muse_relay_inspector";
const FLEET_POLL_MS = 10000;
const EMPTY_USAGE_REPORTS = new Map<string, UsageReport>();

function readDesktopInspectorPref(): boolean {
  try {
    return localStorage.getItem(INSPECTOR_KEY) !== "false";
  } catch {
    return true;
  }
}

const Office3DView = lazy(() => import("./components/office/Office3DView").then(({ Office3DView }) => ({ default: Office3DView })));

export default function App() {
  const { t, lang } = useLang();
  const [booted, setBooted] = useState(false);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [currentUser, setCurrentUser] = useState<OwnerUser | null>(null);
  const isAdmin = currentUser?.role === "admin";
  const usesMuse2api = currentUser?.apiMode === "muse2api";
  const [m4aSettings, setM4aSettings] = useState<Muse4aiSettings | null>(null);
  const [m4aSettingsError, setM4aSettingsError] = useState("");
  const [m4aSettingsLoading, setM4aSettingsLoading] = useState(true);
  const [m4aAccounts, setM4aAccounts] = useState<Muse4aiAccount[]>([]);
  const [m4aAccountsError, setM4aAccountsError] = useState("");
  const [m4aAccountsLoading, setM4aAccountsLoading] = useState(false);
  const m4aReady = m4aSettings?.configured === true;
  const vi = lang === "vi";

  const refreshM4aSettings = useCallback(async () => {
    setM4aSettingsLoading(true);
    const result = await loadMuse4aiSettings();
    setM4aSettings(result.settings);
    setM4aSettingsError(result.error ?? "");
    setM4aSettingsLoading(false);
  }, []);

  const refreshM4aAccounts = useCallback(async () => {
    setM4aAccountsLoading(true);
    const result = await listMuse4aiAccounts();
    if (!result.error) setM4aAccounts(result.accounts);
    setM4aAccountsError(result.error ?? "");
    setM4aAccountsLoading(false);
  }, []);

  useEffect(() => {
    if (ownerEmail && !usesMuse2api) void refreshM4aSettings();
  }, [ownerEmail, usesMuse2api, refreshM4aSettings]);

  useEffect(() => {
    if (!ownerEmail || !m4aReady) return;
    void refreshM4aAccounts();
    const timer = window.setInterval(() => { if (!document.hidden) void refreshM4aAccounts(); }, 60_000);
    return () => window.clearInterval(timer);
  }, [ownerEmail, m4aReady, refreshM4aAccounts]);
  const [muses, setMuses] = useState<Muse[]>([]);
  const [openaiAgents, setOpenaiAgents] = useState<OpenAIAgent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectAgents, setProjectAgents] = useState<ProjectAgent[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [m4aCreateOpen, setM4aCreateOpen] = useState(false);
  const [active, setActive] = useState<ActiveRoom>(null);
  const [studioChat, setStudioChat] = useState<{ projectId: string; conversationId: string | null } | null>(null);
  const [loadedStudioChatId, setLoadedStudioChatId] = useState<string | null>(null);
  const studioChatId = active?.kind === "studio" && active.projectId === studioChat?.projectId
    ? studioChat?.conversationId ?? null : null;
  const activeStudioTool = active?.kind === "studio" ? active.toolId : null;
  const activeOffice = active?.kind === "office";
  const studioUsesM4a = m4aSettings?.studio_provider !== "relay_helper";
  useEffect(() => {
    if ((activeStudioTool || activeOffice) && m4aReady && studioUsesM4a) void refreshM4aAccounts();
  }, [activeStudioTool, activeOffice, m4aReady, studioUsesM4a, refreshM4aAccounts]);
  const [fleetItems, setFleetItems] = useState<FleetActivityItem[]>([]);

  const [projectWizard, setProjectWizard] = useState<{
    open: boolean;
    project: Project | null;
  }>({ open: false, project: null });
  const [newConvProject, setNewConvProject] = useState<Project | null>(null);

  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  // Initialized straight from localStorage so the rail never flashes wide on
  // first paint for users who collapsed it in a previous session.
  const [railCollapsed, toggleRailCollapse] = useRailPreference();
  const [desktopInspectorOpen, setDesktopInspectorOpen] = useState<boolean>(() =>
    readDesktopInspectorPref(),
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1100px)").matches : true,
  );
  const [threadPaths, setThreadPaths] = useState<string[]>([]);
  // Sidebar unread dots read their cursors from localStorage (lib/reads.ts).
  // This counter exists only to re-render App (and re-hand the unread set to
  // the Sidebar) when a cursor actually advances — markRead itself writes
  // storage without touching app state.
  const [readsVersion, setReadsVersion] = useState(0);

  useEffect(() => {
    const mqDesktop = window.matchMedia("(min-width: 1100px)");
    const mqTabletUp = window.matchMedia("(min-width: 769px)");
    const onDesktopChange = (e: MediaQueryListEvent) => {
      setIsDesktop(e.matches);
      if (e.matches) setMobileInspectorOpen(false);
    };
    const onTabletUpChange = (e: MediaQueryListEvent) => {
      if (e.matches) setMobileNavOpen(false);
    };
    mqDesktop.addEventListener("change", onDesktopChange);
    mqTabletUp.addEventListener("change", onTabletUpChange);
    return () => {
      mqDesktop.removeEventListener("change", onDesktopChange);
      mqTabletUp.removeEventListener("change", onTabletUpChange);
    };
  }, []);

  const loadMuses = useCallback(async () => {
    const { data, error } = await listMuses();
    if (error) toast(tNow("app.errLoadMuses", { err: error }));
    setMuses(data);
    return data;
  }, []);

  const loadOpenAIAgents = useCallback(async () => {
    const { data, error } = await listOpenAIAgents();
    if (error) toast(tNow("app.errLoadOpenAI", { err: error }));
    setOpenaiAgents(data);
    return data;
  }, []);

  const loadProjects = useCallback(async () => {
    const { data, error } = await listProjects();
    if (error) toast(tNow("app.errLoadProjects", { err: error }));
    setProjects(data);
    return data;
  }, []);

  const loadProjectAgents = useCallback(async () => {
    const { data, error } = await listProjectAgents();
    if (error) toast(tNow("app.errLoadProjectAgents", { err: error }));
    setProjectAgents(data);
    return data;
  }, []);

  const loadConversations = useCallback(async () => {
    const { data, error } = await listConversations();
    if (error) toast(tNow("app.errLoadConvs", { err: error }));
    setConversations(data);
    return data;
  }, []);

  useEffect(() => {
    if (!studioChatId || !ownerEmail) {
      setLoadedStudioChatId(null);
      return;
    }
    let cancelled = false;
    void Promise.all([loadProjects(), loadProjectAgents(), loadConversations()]).finally(() => {
      if (!cancelled) setLoadedStudioChatId(studioChatId);
    });
    return () => { cancelled = true; };
  }, [studioChatId, ownerEmail, loadProjects, loadProjectAgents, loadConversations]);

  const loadFleet = useCallback(async () => {
    const { items, error } = await fetchFleetActivity(FLEET_ACTIVITY_PAGE_SIZE);
    if (error) return;
    setFleetItems(items);
  }, []);

  const enterApp = useCallback(
    async (user: OwnerUser) => {
      setCurrentUser(user);
      setOwnerEmail(user.email);
      if (user.apiMode === "muse2api") return;
      await Promise.all([
        loadMuses(),
        loadOpenAIAgents(),
        loadProjects(),
        loadProjectAgents(),
        loadConversations(),
        loadFleet(),
      ]);
      // Restore the room encoded in the URL pathname (or legacy #/... hash).
      const requested = locationToRoom(window.location);
      const restored = accessibleRoom(requested, user.role);
      if (window.location.hash.startsWith("#/") || window.location.pathname === "/" || restored !== requested) {
        history.replaceState(null, "", roomToPath(restored));
      }
      setActive(restored);
    },
    [
      loadMuses,
      loadOpenAIAgents,
      loadProjects,
      loadProjectAgents,
      loadConversations,
      loadFleet,
    ],
  );

  // Back/forward drives the active room (switchRoom's pushState does not fire
  // popstate, so no echo loop).
  useEffect(() => {
    if (usesMuse2api) return;
    const apply = () => {
      const requested = locationToRoom(window.location);
      const next = accessibleRoom(requested, currentUser?.role);
      if (next !== requested) history.replaceState(null, "", roomToPath(next));
      if (next?.kind === "conversation") {
        void Promise.all([loadProjects(), loadProjectAgents(), loadConversations()]).then(() => setActive(next));
        return;
      }
      setActive(next);
    };
    window.addEventListener("popstate", apply);
    return () => {
      window.removeEventListener("popstate", apply);
    };
  }, [loadProjects, loadProjectAgents, loadConversations, currentUser?.role, usesMuse2api]);

  useEffect(() => {
    const refresh = () => { void loadProjects(); void loadProjectAgents(); void loadConversations(); };
    window.addEventListener("cinemaflow:conversation-updated", refresh);
    return () => window.removeEventListener("cinemaflow:conversation-updated", refresh);
  }, [loadProjects, loadProjectAgents, loadConversations]);

  useEffect(() => {
    (async () => {
      const { user } = await fetchMe();
      if (user?.email) await enterApp(user);
      setBooted(true);
    })();
  }, [enterApp]);

  useEffect(() => {
    const expire = () => {
      setOwnerEmail("");
      setCurrentUser(null);
      setM4aSettings(null);
      setM4aSettingsLoading(true);
      setM4aAccounts([]);
      setActive(null);
      setMobileNavOpen(false);
      setMobileInspectorOpen(false);
    };
    window.addEventListener("mr:session-expired", expire);
    return () => window.removeEventListener("mr:session-expired", expire);
  }, []);

  // Refresh project history while signed in. The historical thread activity
  // remains the basis for unread project conversations.
  useEffect(() => {
    if (!ownerEmail || projects.length === 0) return;
    const fleetTimer = setInterval(() => {
      if (document.hidden) return;
      void loadFleet();
      void loadProjects();
      void loadConversations();
    }, FLEET_POLL_MS);
    const agentTimer = setInterval(() => {
      if (!document.hidden) void loadProjectAgents();
    }, 60_000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void loadFleet();
        void loadProjects();
        void loadProjectAgents();
        void loadConversations();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(fleetTimer);
      clearInterval(agentTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [ownerEmail, projects.length, loadFleet, loadProjects, loadProjectAgents, loadConversations]);

  // ---- sidebar unread read-state (client-side, lib/reads.ts) ----------------

  // Group fan-out prompts carry a "[<sender>]: " prefix (fanoutGroupMessage);
  // utterances with the owner prefix are the owner's own writing and never
  // count as unread. loadRuntimeConfig() completed before App renders
  // (main.tsx boot gate), so getConfig() is safe here.
  const ownerPrefix = useMemo(() => ownerPromptPrefix(getConfig().ownerDisplayName), []);

  // First-boot baseline: conversations loaded without a cursor get "now", so
  // a fresh browser never paints unread dots for history it has not seen.
  // Idempotent (only fills missing entries) and writes no app state — no loop.
  useEffect(() => {
    if (conversations.length === 0) return;
    seedBaseline(conversations.map((c) => c.id), new Date().toISOString());
  }, [conversations]);

  const activeConvId = active?.kind === "conversation" ? active.conversationId : null;

  const [tabVisible, setTabVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const updateVisibility = () => setTabVisible(!document.hidden);
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  useEffect(() => {
    if (!activeConvId || !tabVisible || document.hidden) return;
    const conv = conversations.find((c) => c.id === activeConvId);
    if (!conv) return;
    const latest = latestConversationActivity(fleetItems, conv, ownerPrefix);
    if (markRead(activeConvId, latest ?? new Date().toISOString())) {
      setReadsVersion((v) => v + 1);
    }
  }, [activeConvId, conversations, fleetItems, ownerPrefix, tabVisible]);

  const unreadConvIds = useMemo(() => {
    void readsVersion; // recompute whenever a cursor advances
    const unread = computeUnreadConvIds(conversations, fleetItems, ownerPrefix, getReadCursor);
    if (activeConvId && tabVisible) unread.delete(activeConvId);
    return unread;
  }, [conversations, fleetItems, ownerPrefix, readsVersion, activeConvId, tabVisible]);

  const unreadCount = ownerEmail ? unreadConvIds.size : 0;
  useEffect(() => {
    const baseTitle = "Muse Relay";
    document.title = unreadCount > 0 ? `(${unreadCount}) ${baseTitle}` : baseTitle;
  }, [unreadCount]);

  async function logout() {
    await logoutOwner();
    setOwnerEmail("");
    setCurrentUser(null);
    setM4aSettings(null);
    setM4aSettingsLoading(true);
    setM4aAccounts([]);
    setMuses([]);
    setOpenaiAgents([]);
    setProjects([]);
    setProjectAgents([]);
    setConversations([]);
    setFleetItems([]);
    setActive(null);
    setMobileNavOpen(false);
    setMobileInspectorOpen(false);
    setThreadPaths([]);
  }

  function switchRoom(room: ActiveRoom, opts?: { replace?: boolean }) {
    room = accessibleRoom(room, currentUser?.role);
    setActive(room);
    setThreadPaths([]);
    const path = roomToPath(room);
    if (window.location.pathname !== path || Boolean(window.location.hash)) {
      if (opts?.replace) {
        history.replaceState(null, "", path);
      } else {
        history.pushState(null, "", path);
      }
    }
  }

  function toggleInspector() {
    if (isDesktop) {
      setDesktopInspectorOpen((cur) => {
        const next = !cur;
        try {
          localStorage.setItem(INSPECTOR_KEY, String(next));
        } catch {
          // ignore
        }
        return next;
      });
    } else {
      setMobileInspectorOpen((cur) => !cur);
    }
  }

  function onOpenAIChanged() {
    void loadOpenAIAgents();
    void loadProjectAgents();
  }

  // ---- project & conversation mutations ------------------------------------

  function onProjectSaved(projectId: string, isNew: boolean) {
    void Promise.all([loadProjects(), loadProjectAgents()]).then(() => {
      if (isNew) {
        switchRoom({ kind: "project", projectId });
      }
    });
  }

  function onProjectDeleted(projectId: string) {
    setProjects((cur) => cur.filter((p) => p.id !== projectId));
    if (
      (active?.kind === "project" && active.projectId === projectId) ||
      (active?.kind === "conversation" && active.projectId === projectId)
    ) {
      switchRoom({ kind: "overview" });
    }
    void loadProjects();
    void loadProjectAgents();
    void loadConversations();
  }

  function onConversationCreated(conv: Conversation) {
    setConversations((cur) => [...cur, conv]);
    void loadConversations();
    switchRoom({
      kind: "conversation",
      projectId: conv.project_id,
      conversationId: conv.id,
    });
  }

  function onConversationDeleted(projectId: string, conversationId: string) {
    setConversations((cur) => cur.filter((c) => c.id !== conversationId));
    void loadConversations();
    switchRoom({ kind: "project", projectId });
  }

  const fleetSummary = useMemo(
    () => summarizeMuseFleet(muses, fleetItems),
    [muses, fleetItems],
  );

  if (!booted) return <div className="boot-screen">MUSE RELAY…</div>;

  if (!ownerEmail) {
    return (
      <>
        <LoginView onSignedIn={enterApp} />
        <ToastHost />
      </>
    );
  }

  if (usesMuse2api) return <><Muse2apiView onLogout={logout} /><ToastHost /></>;

  const showM4aSettings = active?.kind === "settings" ||
    (!m4aReady && (!active || active.kind === "overview" || active.kind === "m4a"));
  const navigationRoom: ActiveRoom = showM4aSettings ? { kind: "settings" } : active;

  const selectedM4aAccount = active?.kind === "m4a"
    ? m4aAccounts.find((account) => account.id === active.accountId)
    : undefined;
  const renderM4aAgents = (viewMode?: "cards" | "table", query?: string) => !m4aReady ? (
    <section className="m4a-pane">
      <button type="button" className="btn" onClick={() => switchRoom({ kind: "settings" })}>
        {vi ? "Kết nối Muse4AI" : "Connect Muse4AI"}
      </button>
    </section>
  ) : (
    <Muse4aiAccountsView accounts={m4aAccounts} error={m4aAccountsError} loading={m4aAccountsLoading}
      onOpen={(accountId) => switchRoom({ kind: "m4a", accountId })}
      onAccountSaved={isAdmin ? (saved) => {
        setM4aAccounts((accounts) => accounts.map((account) => account.id === saved.id ? { ...account, ...saved } : account));
      } : undefined}
      onAccountCreated={isAdmin ? (created) => {
        setM4aAccounts((accounts) => [...accounts.filter((a) => a.id !== created.id), created]);
      } : undefined}
      onAccountDeleted={isAdmin ? (deletedId) => {
        setM4aAccounts((accounts) => accounts.filter((account) => account.id !== deletedId));
      } : undefined}
      createOpen={m4aCreateOpen}
      onCloseCreate={() => setM4aCreateOpen(false)}
      viewMode={viewMode} query={query}
      onRefresh={viewMode ? undefined : () => void refreshM4aAccounts()} />
  );

  const activeProjectId =
    active?.kind === "project" || active?.kind === "conversation"
      ? active.projectId
      : null;
  const activeProject = activeProjectId
    ? projects.find((p) => p.id === activeProjectId) ?? null
    : null;
  const activeProjectAgents = activeProjectId
    ? projectAgents.filter((pa) => pa.project_id === activeProjectId)
    : [];
  const activeProjectConversations = activeProjectId
    ? conversations.filter((c) => c.project_id === activeProjectId)
    : [];
  const activeConversation =
    active?.kind === "conversation"
      ? conversations.find((c) => c.id === active.conversationId) ?? null
      : null;

  const mobileTitle =
    showM4aSettings
      ? t("app.navSettings")
      : selectedM4aAccount
        ? selectedM4aAccount.alias
      : active?.kind === "office"
        ? t("office3d.title")
        : active?.kind === "studio"
          ? findStudioTool(active.toolId).name
          : active?.kind === "agents"
            ? t(MC_TAB_LABEL_KEY[active.tab])
            : activeConversation
              ? activeConversation.title
              : activeProject
                ? activeProject.name
                : t("app.navOverview");

  const showInspector = active?.kind === "project" || active?.kind === "conversation" || active?.kind === "studio";
  const effectiveInspectorOpen = isDesktop ? desktopInspectorOpen : mobileInspectorOpen;

  const studioConversation = studioChatId ? conversations.find(item => item.id === studioChatId) : undefined;
  const studioConversationProject = studioConversation
    ? projects.find(item => item.id === studioConversation.project_id)
    : undefined;
  const studioChatNode = active?.kind === "studio" && active.projectId
    ? studioConversation && studioConversationProject ? (
      <ConversationRoom
        key={studioConversation.id}
        project={studioConversationProject}
        conversation={studioConversation}
        projectAgents={projectAgents.filter(agent => agent.project_id === studioConversationProject.id)}
        muses={muses}
        openaiAgents={openaiAgents}
        legacyTransportReadOnly={studioUsesM4a}
        m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
        inspectorOpen={false}
        onToggleInspector={toggleInspector}
        onPathsChange={setThreadPaths}
        onConversationUpdated={() => void loadConversations()}
        onConversationDeleted={onConversationDeleted}
        onMessageSent={() => void loadFleet()}
        embedded
      />
    ) : (
      <div className="empty-inline-box" role="status">
        {t(studioChat?.projectId === active.projectId && !studioChatId
          ? "studio.chatEmptyState"
          : studioChatId && loadedStudioChatId === studioChatId
            ? "studio.chatUnavailableState" : "studio.chatLoadingState")}
      </div>
    )
    : undefined;

  return (
    <div id="app-view" className={`fade${railCollapsed ? " rail-collapsed" : ""}`}>
      <PwaInstallPrompt />
      <Sidebar
        isAdmin={isAdmin}
        m4aAccounts={m4aAccounts}
        muses={muses}
        projects={projects}
        projectAgents={projectAgents}
        conversations={conversations}
        unreadConvIds={unreadConvIds}
        fleetSummary={fleetSummary}
        usageReports={EMPTY_USAGE_REPORTS}
        active={navigationRoom}
        mobileOpen={mobileNavOpen}
        collapsed={railCollapsed}
        onToggleCollapse={toggleRailCollapse}
        onCloseMobile={() => setMobileNavOpen(false)}
        onSwitchRoom={switchRoom}
        onAddProject={() => setProjectWizard({ open: true, project: null })}
        onEditProject={(project) => setProjectWizard({ open: true, project })}
        onNewConversation={(project) => setNewConvProject(project)}
        onLogout={logout}
      />

      <div className="workspace-col">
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
            <span>{mobileTitle}</span>
          </div>
          {showInspector && <button
            type="button"
            className="btn-quiet mobile-icon-btn"
            onClick={() => setMobileInspectorOpen(true)}
            aria-label={t("app.openInspectorAria")}
          >
            <PanelRightIcon size={17} />
          </button>}
        </header>

        <div className="workspace-body">
          <main className="main">
            {showM4aSettings ? (
              m4aSettingsLoading ? (
                <section className="m4a-pane" role="status">
                  {vi ? "Đang tải cài đặt Muse4AI…" : "Loading Muse4AI settings…"}
                </section>
              ) : (
                <section className="m4a-pane">
                  <h2>{vi ? "Kết nối Muse4AI" : "Muse4AI connection"}</h2>
                  <p role="status">{m4aSettingsError || (m4aReady
                    ? (vi ? "Muse4AI đã được cấu hình trên máy chủ Relay." : "Muse4AI is configured on the Relay server.")
                    : (vi ? "Điền MUSE4AI_BASE_URL và MUSE4AI_API_KEY trong .env của Relay."
                      : "Set MUSE4AI_BASE_URL and MUSE4AI_API_KEY in Relay’s .env file."))}</p>
                  {m4aReady ? (
                    <button type="button" className="btn-ghost" onClick={() => switchRoom({ kind: "overview" })}>
                      {vi ? "Xem tài khoản Muse4AI" : "View Muse4AI accounts"}
                    </button>
                  ) : (
                    <button type="button" className="btn-ghost" onClick={() => void refreshM4aSettings()}>
                      {t("common.refresh")}
                    </button>
                  )}
                </section>
              )
            ) : active?.kind === "m4a" ? (
              selectedM4aAccount ? <Muse4aiDirectView key={selectedM4aAccount.id} account={selectedM4aAccount} /> : (
                <section className="m4a-pane" role="status">
                  {m4aAccountsLoading
                    ? (vi ? "Đang tải tài khoản…" : "Loading accounts…")
                    : (m4aAccountsError || (vi ? "Không tìm thấy tài khoản Muse4AI." : "Muse4AI account not found."))}
                </section>
              )
            ) : active?.kind === "studio" ? (
              <StudioView
                toolId={active.toolId}
                projectId={active.projectId}
                muses={muses}
                m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
                m4aAccountsError={studioUsesM4a ? m4aAccountsError : undefined}
                openaiAgents={openaiAgents}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onManagerConversation={setStudioChat}
                onSelectProject={(projectId, opts) => switchRoom({
                  kind: "studio",
                  toolId: active.toolId,
                  ...(projectId ? { projectId } : {}),
                }, opts)}
                onOpenAgentsTab={() => switchRoom({ kind: "agents", tab: "agents" })}
              />
            ) : active?.kind === "office" ? (
              <Suspense fallback={<div aria-busy="true" />}>
                <Office3DView
                  muses={muses}
                  m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
                  m4aError={studioUsesM4a ? m4aAccountsError : undefined}
                  onRefreshM4a={refreshM4aAccounts}
                  onOpenMuse={(recipient) => switchRoom(studioUsesM4a
                    ? { kind: "m4a", accountId: recipient }
                    : { kind: "muse", recipient })}
                />
              </Suspense>
            ) : active?.kind === "muse" ? (
              <section className="m4a-pane">
                <h2>{vi ? "Kênh cũ đã ngừng sử dụng" : "Legacy channel retired"}</h2>
                <p>{vi ? "Chọn một tài khoản Muse4AI trong danh sách kênh trực tiếp."
                  : "Select a Muse4AI account under direct channels."}</p>
              </section>
            ) : active?.kind === "agents" && isAdmin ? (
              <ConsoleView
                tab={active.tab}
                currentUser={currentUser!}
                m4aAgents={renderM4aAgents}
                m4aReady={m4aReady}
                onConnectMuse4ai={() => switchRoom({ kind: "settings" })}
                onProxiesChanged={() => { if (m4aReady) void refreshM4aAccounts(); }}
                onAddMuse={m4aReady && isAdmin ? () => setM4aCreateOpen(true) : undefined}
                muses={muses}
                openaiAgents={openaiAgents}
                projectAgents={projectAgents}
                fleetSummary={fleetSummary}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onSwitchTab={(tab) => switchRoom({ kind: "agents", tab })}
                onRefresh={() => {
                  if (m4aReady) void refreshM4aAccounts();
                  void loadOpenAIAgents();
                  void loadProjectAgents();
                }}
                onOpenAIChanged={onOpenAIChanged}
              />
            ) : active?.kind === "conversation" && activeProject && activeConversation ? (
              <ConversationRoom
                key={activeConversation.id}
                project={activeProject}
                conversation={activeConversation}
                legacyTransportReadOnly={studioUsesM4a}
                m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
                projectAgents={activeProjectAgents}
                muses={muses}
                openaiAgents={openaiAgents}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onPathsChange={setThreadPaths}
                onConversationDeleted={onConversationDeleted}
                onConversationUpdated={() => void loadConversations()}
                onMessageSent={() => void loadFleet()}
              />
            ) : active?.kind === "project" && activeProject ? (
              <ProjectView
                key={activeProject.id}
                project={activeProject}
                projectAgents={activeProjectAgents}
                conversations={activeProjectConversations}
                muses={muses}
                openaiAgents={openaiAgents}
                fleetSummary={fleetSummary}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onEditProject={() => setProjectWizard({ open: true, project: activeProject })}
                onNewConversation={() => setNewConvProject(activeProject)}
                onOpenConversation={(conversationId) =>
                  switchRoom({
                    kind: "conversation",
                    projectId: activeProject.id,
                    conversationId,
                  })
                }
                onProjectDeleted={onProjectDeleted}
                onProjectAgentsChanged={() => void loadProjectAgents()}
                onConversationsChanged={() => void loadConversations()}
              />
            ) : renderM4aAgents()}
            {import.meta.env.VITE_BUILD_COMMIT_LABEL && (
              <footer className="body-build-footer" title={import.meta.env.VITE_BUILD_COMMIT_LABEL}>
                {import.meta.env.VITE_BUILD_COMMIT_LABEL}
              </footer>
            )}
          </main>

          <InspectorPanel
            desktopOpen={desktopInspectorOpen && showInspector}
            mobileOpen={mobileInspectorOpen && showInspector}
            onCloseMobile={() => setMobileInspectorOpen(false)}
            active={active}
            studioChatNode={studioChatNode}
            muse={null}
            museSummary={null}
            musesCount={0}
            openaiCount={openaiAgents.length}
            project={activeProject}
            projectAgents={activeProjectAgents}
            projectConversationsCount={activeProjectConversations.length}
            conversation={activeConversation}
            muses={muses}
            openaiAgents={openaiAgents}
            threadPaths={threadPaths}
            canManageMuses={false}
            onMuseAction={() => {}}
            onEditProject={
              activeProject
                ? () => setProjectWizard({ open: true, project: activeProject })
                : undefined
            }
            onNewConversation={
              activeProject ? () => setNewConvProject(activeProject) : undefined
            }
            onConversationUpdated={() => void loadConversations()}
          />
        </div>
      </div>

      {projectWizard.open && (
        <ProjectWizard
          project={projectWizard.project}
          existingAgents={
            projectWizard.project
              ? projectAgents.filter((pa) => pa.project_id === projectWizard.project?.id)
              : []
          }
          muses={studioUsesM4a ? [] : muses}
          m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
          openaiAgents={openaiAgents}
          onClose={() => setProjectWizard({ open: false, project: null })}
          onSaved={onProjectSaved}
        />
      )}
      {newConvProject && (
        <NewConversationModal
          project={newConvProject}
          projectAgents={projectAgents.filter((pa) => pa.project_id === newConvProject.id)}
          m4aAccounts={studioUsesM4a ? m4aAccounts : undefined}
          muses={muses}
          openaiAgents={openaiAgents}
          onClose={() => setNewConvProject(null)}
          onEditProjectAgents={() => setProjectWizard({ open: true, project: newConvProject })}
          onCreated={onConversationCreated}
        />
      )}
      <ToastHost />
    </div>
  );
}
