import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRailPreference } from "./lib/useRailPreference";
import { PwaInstallPrompt } from "./components/layout/PwaInstallPrompt";
import {
  fetchFleetActivity,
  fetchMe,
  fetchUsageReports,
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
  MuseNotification,
  OpenAIAgent,
  Project,
  ProjectAgent,
} from "./types";
import { AddMuseWizard } from "./components/modals/AddMuseWizard";
import { ConsoleView } from "./components/views/ConsoleView";
import { ConversationRoom } from "./components/views/ConversationRoom";
import { MenuIcon, PanelRightIcon, StarIcon } from "./components/common/Icons";
import { InspectorPanel } from "./components/layout/InspectorPanel";
import { LoginView } from "./components/layout/LoginView";
import {
  ClearMuseHistoryDialog,
  DeleteDialog,
  EditDialog,
  RotateDialog,
} from "./components/modals/MuseManage";
import { MuseRoom } from "./components/views/MuseRoom";
import { NewConversationModal } from "./components/modals/NewConversationModal";
import { Office3DView } from "./components/office/Office3DView";
import { OverviewView } from "./components/views/OverviewView";
import { RuntimeSettingsView } from "./components/views/RuntimeSettingsView";
import { ProjectView } from "./components/views/ProjectView";
import { ProjectWizard } from "./components/modals/ProjectWizard";
import { Sidebar } from "./components/layout/Sidebar";
import { StudioView } from "./components/views/StudioView";
import { ToastHost, toast } from "./components/common/ui";

const INSPECTOR_KEY = "muse_relay_inspector";
const FLEET_POLL_MS = 10000;
const USAGE_REPORTS_POLL_MS = 60000;

function readDesktopInspectorPref(): boolean {
  try {
    return localStorage.getItem(INSPECTOR_KEY) !== "false";
  } catch {
    return true;
  }
}

export default function App() {
  const { t } = useLang();
  const [booted, setBooted] = useState(false);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [currentUser, setCurrentUser] = useState<OwnerUser | null>(null);
  const isAdmin = currentUser?.role === "admin";
  const [muses, setMuses] = useState<Muse[]>([]);
  const [openaiAgents, setOpenaiAgents] = useState<OpenAIAgent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectAgents, setProjectAgents] = useState<ProjectAgent[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [active, setActive] = useState<ActiveRoom>(null);
  const [activeStudioChat, setActiveStudioChat] = useState<{
    projectId: string;
    conversationId: string | null;
  } | null>(null);
  const [studioChatSyncSettledId, setStudioChatSyncSettledId] = useState<string | null>(null);
  const syncedStudioConvoIdRef = useRef<string | null>(null);
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const [fleetItems, setFleetItems] = useState<FleetActivityItem[]>([]);
  const [fleetNotifications, setFleetNotifications] = useState<MuseNotification[]>([]);
  const [fleetLoading, setFleetLoading] = useState(false);
  const [fleetError, setFleetError] = useState("");
  const [fleetUpdatedAt, setFleetUpdatedAt] = useState<Date | null>(null);

  // Latest AI-quota report per lowercase recipient — feeds the Sidebar direct
  // channel progress rings (best-effort display, errors ignored silently).
  const [usageReports, setUsageReports] = useState<Map<string, UsageReport>>(
    new Map(),
  );

  const [museWizard, setMuseWizard] = useState<{
    open: boolean;
    muse: Muse | null;
  }>({ open: false, muse: null });
  const [projectWizard, setProjectWizard] = useState<{
    open: boolean;
    project: Project | null;
  }>({ open: false, project: null });
  const [newConvProject, setNewConvProject] = useState<Project | null>(null);
  const [museDialog, setMuseDialog] = useState<
    "edit" | "rotate" | "delete" | "clear" | null
  >(null);
  const [museRefreshTick, setMuseRefreshTick] = useState(0);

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

  const activeStudioConvoId =
    active?.kind === "studio" &&
    active.projectId &&
    activeStudioChat?.projectId === active.projectId
      ? activeStudioChat.conversationId
      : null;

  useEffect(() => {
    if (!activeStudioConvoId) {
      syncedStudioConvoIdRef.current = null;
      setStudioChatSyncSettledId(null);
      return;
    }
    const conv = conversationsRef.current.find((c) => c.id === activeStudioConvoId);
    const hasProject = conv ? projectsRef.current.some((p) => p.id === conv.project_id) : false;
    if (conv && hasProject) {
      syncedStudioConvoIdRef.current = activeStudioConvoId;
      setStudioChatSyncSettledId(activeStudioConvoId);
      return;
    }
    if (syncedStudioConvoIdRef.current === activeStudioConvoId) {
      return;
    }
    syncedStudioConvoIdRef.current = activeStudioConvoId;
    let alive = true;
    void Promise.all([
      !conv ? loadConversations() : Promise.resolve([]),
      loadProjects(),
    ]).finally(() => {
      if (alive) setStudioChatSyncSettledId(activeStudioConvoId);
    });
    return () => {
      alive = false;
    };
  }, [activeStudioConvoId, loadConversations, loadProjects]);

  const loadFleet = useCallback(async () => {
    const { items, notifications, error } = await fetchFleetActivity(FLEET_ACTIVITY_PAGE_SIZE);
    setFleetLoading(false);
    if (error) {
      setFleetError(error);
      return;
    }
    setFleetError("");
    setFleetItems(items);
    setFleetNotifications(notifications);
    setFleetUpdatedAt(new Date());
  }, []);

  const loadUsageReports = useCallback(async () => {
    const { reports } = await fetchUsageReports();
    setUsageReports(reports);
  }, []);

  const enterApp = useCallback(
    async (user: OwnerUser) => {
      setCurrentUser(user);
      setOwnerEmail(user.email);
      setFleetLoading(true);
      await Promise.all([
        loadMuses(),
        loadOpenAIAgents(),
        loadProjects(),
        loadProjectAgents(),
        loadConversations(),
        loadFleet(),
        loadUsageReports(),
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
      loadUsageReports,
    ],
  );

  // Back/forward drives the active room (switchRoom's pushState does not fire
  // popstate, so no echo loop).
  useEffect(() => {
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
  }, [loadProjects, loadProjectAgents, loadConversations, currentUser?.role]);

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
      setActive(null);
      setMuseDialog(null);
      setMuseWizard({ open: false, muse: null });
      setMobileNavOpen(false);
      setMobileInspectorOpen(false);
    };
    window.addEventListener("mr:session-expired", expire);
    return () => window.removeEventListener("mr:session-expired", expire);
  }, []);

  // Poll fleet activity, muse telemetry, and quota reports while signed in.
  // Paused when the tab is hidden; refreshes immediately when visible again.
  useEffect(() => {
    if (!ownerEmail) return;
    const fleetTimer = setInterval(() => {
      if (document.hidden) return;
      void loadFleet();
      void loadMuses();
      void loadProjects();
      void loadProjectAgents();
      void loadConversations();
    }, FLEET_POLL_MS);
    const usageTimer = setInterval(() => {
      if (document.hidden) return;
      void loadUsageReports();
    }, USAGE_REPORTS_POLL_MS);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void loadFleet();
        void loadMuses();
        void loadProjects();
        void loadProjectAgents();
        void loadConversations();
        void loadUsageReports();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(fleetTimer);
      clearInterval(usageTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [ownerEmail, loadFleet, loadMuses, loadProjects, loadProjectAgents, loadConversations, loadUsageReports]);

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
  const [canvasTitle, setCanvasTitle] = useState<string | null>(null);
  const activeCanvasTitle = active?.kind === "studio" && canvasTitle?.trim() ? canvasTitle.trim() : null;
  useEffect(() => {
    const baseTitle = activeCanvasTitle
      ? `${activeCanvasTitle} — Muse Relay`
      : "Muse Relay — Command Center";
    document.title = unreadCount > 0 ? `(${unreadCount}) ${baseTitle}` : baseTitle;
    return () => {
      document.title = "Muse Relay — Command Center";
    };
  }, [unreadCount, activeCanvasTitle]);

  async function logout() {
    await logoutOwner();
    setOwnerEmail("");
    setCurrentUser(null);
    setMuses([]);
    setOpenaiAgents([]);
    setProjects([]);
    setProjectAgents([]);
    setConversations([]);
    setFleetItems([]);
    setFleetError("");
    setFleetUpdatedAt(null);
    setUsageReports(new Map());
    setActive(null);
    setMobileNavOpen(false);
    setMobileInspectorOpen(false);
    setThreadPaths([]);
  }

  function switchRoom(room: ActiveRoom, opts?: { replace?: boolean }) {
    room = accessibleRoom(room, currentUser?.role);
    setActive(room);
    setMuseDialog(null);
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

  // ---- muse & openai mutations ---------------------------------------------

  function onMuseCreated(muse: Muse) {
    setMuses((cur) =>
      cur.some((m) => m.recipient === muse.recipient) ? cur : [...cur, muse],
    );
    if (active?.kind !== "agents") {
      switchRoom({ kind: "muse", recipient: muse.recipient });
    }
    void loadMuses();
    void loadFleet();
  }

  function onMuseUpdated(
    recipient: string,
    patch: {
      name?: string;
      email_owner?: string | null;
      cap_chat?: boolean;
      cap_image?: boolean;
      cap_video?: boolean;
    },
  ) {
    setMuses((cur) => cur.map((m) => (m.recipient === recipient ? { ...m, ...patch } : m)));
    if (patch.name && Object.keys(patch).length === 1) {
      toast(t("app.toastRenamed"));
    } else {
      toast(t("app.toastMuseUpdated"));
    }
    if (patch.name) void loadProjectAgents();
  }

  function onMuseDeleted(recipient: string) {
    const remaining = muses.filter((m) => m.recipient !== recipient);
    setMuses(remaining);
    setMuseDialog(null);
    if (active?.kind === "muse" && active.recipient === recipient) {
      switchRoom({ kind: "overview" });
    }
    toast(t("app.toastDeletedMuse"));
    void loadFleet();
    void loadProjectAgents();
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

  const activeMuse =
    active?.kind === "muse"
      ? muses.find((m) => m.recipient === active.recipient) ?? null
      : null;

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
    active?.kind === "settings"
      ? t("app.navSettings")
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
                : activeMuse
                  ? activeMuse.name
                  : t("app.navOverview");

  const effectiveInspectorOpen = isDesktop ? desktopInspectorOpen : mobileInspectorOpen;

  return (
    <div id="app-view" className={`fade${railCollapsed ? " rail-collapsed" : ""}`}>
      <PwaInstallPrompt />
      <Sidebar
        isAdmin={isAdmin}
        muses={muses}
        projects={projects}
        projectAgents={projectAgents}
        conversations={conversations}
        unreadConvIds={unreadConvIds}
        fleetSummary={fleetSummary}
        usageReports={usageReports}
        active={active}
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
          <button
            type="button"
            className="btn-quiet mobile-icon-btn"
            onClick={() => setMobileInspectorOpen(true)}
            aria-label={t("app.openInspectorAria")}
          >
            <PanelRightIcon size={17} />
          </button>
        </header>

        <div className="workspace-body">
          <main className="main">
            {active?.kind === "settings" && isAdmin ? (
              <RuntimeSettingsView />
            ) : active?.kind === "office" ? (
              <Office3DView
                muses={muses}
                usageReports={usageReports}
                onOpenMuse={(recipient) => switchRoom({ kind: "muse", recipient })}
              />
            ) : active?.kind === "studio" ? (
              <StudioView
                toolId={active.toolId}
                projectId={active.projectId ?? null}
                muses={muses}
                openaiAgents={openaiAgents}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onManagerConversation={setActiveStudioChat}
                onSelectProject={(projectId, opts) =>
                  switchRoom(
                    {
                      kind: "studio",
                      toolId: active.toolId,
                      ...(projectId ? { projectId } : {}),
                    },
                    opts,
                  )
                }
                onOpenAgentsTab={isAdmin ? () => switchRoom({ kind: "agents", tab: "agents" }) : undefined}
                onCanvasTitleChange={setCanvasTitle}
              />
            ) : active?.kind === "agents" && isAdmin ? (
              <ConsoleView
                tab={active.tab}
                currentUser={currentUser!}
                muses={muses}
                openaiAgents={openaiAgents}
                projectAgents={projectAgents}
                fleetSummary={fleetSummary}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onSwitchTab={(tab) => switchRoom({ kind: "agents", tab })}
                onRefresh={() => {
                  void loadMuses();
                  void loadOpenAIAgents();
                  void loadProjectAgents();
                  void loadFleet();
                }}
                onAddMuse={() => setMuseWizard({ open: true, muse: null })}
                onOpenMuseGuide={(muse) => setMuseWizard({ open: true, muse })}
                onOpenMuseRoom={(recipient) => switchRoom({ kind: "muse", recipient })}
                onMuseUpdated={onMuseUpdated}
                onMuseRotated={() => void loadMuses()}
                onMuseDeleted={onMuseDeleted}
                onOpenAIChanged={onOpenAIChanged}
              />
            ) : active?.kind === "conversation" && activeProject && activeConversation ? (
              <ConversationRoom
                key={activeConversation.id}
                project={activeProject}
                conversation={activeConversation}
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
            ) : activeMuse ? (
              <MuseRoom
                key={activeMuse.recipient}
                muse={activeMuse}
                usageReports={usageReports}
                onRefreshUsage={() => void loadUsageReports()}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                canManage={isAdmin}
                onOpenAction={setMuseDialog}
                onPathsChange={setThreadPaths}
                onMessageSent={() => void loadFleet()}
                refreshTrigger={museRefreshTick}
              />
            ) : (
              <OverviewView
                muses={muses}
                projectsCount={projects.length}
                openaiCount={openaiAgents.length}
                fleetItems={fleetItems}
                fleetNotifications={fleetNotifications}
                loading={fleetLoading}
                error={fleetError}
                updatedAt={fleetUpdatedAt}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onRefresh={() => {
                  void loadMuses();
                  void loadOpenAIAgents();
                  void loadProjects();
                  void loadProjectAgents();
                  void loadConversations();
                  void loadFleet();
                }}
                onOpenMuse={(recipient) => switchRoom({ kind: "muse", recipient })}
                onOpenConversation={(projectId, conversationId) =>
                  switchRoom({ kind: "conversation", projectId, conversationId })
                }
                conversations={conversations}
                onAddMuse={isAdmin ? () => setMuseWizard({ open: true, muse: null }) : undefined}
              />
            )}
          </main>

          <InspectorPanel
            desktopOpen={desktopInspectorOpen && active?.kind !== "office"}
            mobileOpen={mobileInspectorOpen && active?.kind !== "office"}
            onCloseMobile={() => setMobileInspectorOpen(false)}
            active={active}
            studioChatNode={
              active?.kind === "studio" && active.projectId
                ? (() => {
                    if (activeStudioChat?.projectId !== active.projectId) {
                      return (
                        <div className="empty-inline-box" style={{ margin: "12px" }}>
                          <span className="hint">{t("studio.chatLoadingState")}</span>
                        </div>
                      );
                    }
                    if (!activeStudioChat.conversationId) {
                      return (
                        <div className="empty-inline-box" style={{ margin: "12px" }}>
                          <span className="hint">{t("studio.chatEmptyState")}</span>
                        </div>
                      );
                    }
                    const studioConvo = conversations.find(
                      (c) => c.id === activeStudioChat.conversationId,
                    );
                    const studioConvoProject = studioConvo
                      ? projects.find((p) => p.id === studioConvo.project_id) ?? null
                      : null;
                    if (!studioConvo || !studioConvoProject) {
                      const settled = studioChatSyncSettledId === activeStudioChat.conversationId;
                      return (
                        <div className="empty-inline-box" style={{ margin: "12px" }}>
                          <span className="hint">
                            {settled ? t("studio.chatUnavailableState") : t("studio.chatLoadingState")}
                          </span>
                        </div>
                      );
                    }
                    return (
                      <ConversationRoom
                        key={studioConvo.id}
                        project={studioConvoProject}
                        conversation={studioConvo}
                        muses={muses}
                        openaiAgents={openaiAgents}
                        inspectorOpen={false}
                        onToggleInspector={() => {}}
                        onPathsChange={() => {}}
                        onConversationUpdated={loadConversations}
                        onConversationDeleted={() => void loadConversations()}
                        embedded
                      />
                    );
                  })()
                : undefined
            }
            muse={activeMuse}
            museSummary={activeMuse ? fleetSummary.get(activeMuse.recipient) ?? null : null}
            musesCount={muses.length}
            openaiCount={openaiAgents.length}
            project={activeProject}
            projectAgents={activeProjectAgents}
            projectConversationsCount={activeProjectConversations.length}
            conversation={activeConversation}
            muses={muses}
            openaiAgents={openaiAgents}
            threadPaths={threadPaths}
            canManageMuses={isAdmin}
            onMuseAction={(action) => {
              setMobileInspectorOpen(false);
              setMuseDialog(action);
            }}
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

      {isAdmin && activeMuse && museDialog === "edit" && (
        <EditDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onUpdated={onMuseUpdated}
        />
      )}
      {isAdmin && activeMuse && museDialog === "rotate" && (
        <RotateDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onRotated={() => void loadMuses()}
        />
      )}
      {isAdmin && activeMuse && museDialog === "delete" && (
        <DeleteDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onDeleted={onMuseDeleted}
        />
      )}
      {isAdmin && activeMuse && museDialog === "clear" && (
        <ClearMuseHistoryDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onCleared={() => {
            setMuseRefreshTick((n) => n + 1);
            setThreadPaths([]);
            void loadFleet();
          }}
        />
      )}

      {isAdmin && museWizard.open && (
        <AddMuseWizard
          ownerEmail={ownerEmail}
          initialMuse={museWizard.muse}
          onClose={() => setMuseWizard({ open: false, muse: null })}
          onCreated={onMuseCreated}
          onTokenRotated={() => void loadMuses()}
        />
      )}
      {projectWizard.open && (
        <ProjectWizard
          project={projectWizard.project}
          existingAgents={
            projectWizard.project
              ? projectAgents.filter((pa) => pa.project_id === projectWizard.project?.id)
              : []
          }
          muses={muses}
          openaiAgents={openaiAgents}
          onClose={() => setProjectWizard({ open: false, project: null })}
          onSaved={onProjectSaved}
        />
      )}
      {newConvProject && (
        <NewConversationModal
          project={newConvProject}
          projectAgents={projectAgents.filter((pa) => pa.project_id === newConvProject.id)}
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
