import { useCallback, useEffect, useMemo, useState } from "react";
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
} from "./lib/api";
import { getConfig } from "./lib/config";
import { summarizeMuseFleet } from "./lib/format";
import { MC_TAB_LABEL_KEY, tNow, useLang } from "./lib/i18n";
import { DEFAULT_STUDIO_TOOL_ID, findStudioTool } from "./lib/studioTools";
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
import { parseConsoleTab } from "./types";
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

// ---- hash routing -----------------------------------------------------------
// The active room is mirrored into the URL hash so F5 (and back/forward, or
// pasting a link) restores the exact room instead of dropping to the overview.
// pushState in switchRoom keeps the history stack; a popstate/hashchange
// listener applies user-driven navigation. Unknown ids degrade gracefully:
// App's render guards fall back to the overview for unresolved rooms.

function roomToHash(room: ActiveRoom): string {
  if (!room || room.kind === "overview") return "#/overview";
  if (room.kind === "settings") return "#/settings";
  if (room.kind === "studio") {
    const tool = room.toolId || DEFAULT_STUDIO_TOOL_ID;
    if (room.projectId) {
      const base = `#/studio/${tool}/${encodeURIComponent(room.projectId)}`;
      return room.viewMode === "office" ? `${base}/office` : base;
    }
    return `#/studio/${tool}`;
  }
  if (room.kind === "agents") {
    return room.tab === "agents" ? "#/agents" : `#/agents/${room.tab}`;
  }
  if (room.kind === "conversation") {
    return `#/project/${room.projectId}/conv/${room.conversationId}`;
  }
  if (room.kind === "project") return `#/project/${room.projectId}`;
  return `#/muse/${room.recipient}`;
}

function hashToRoom(hash: string): ActiveRoom {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "settings") return { kind: "settings" };
  if (parts[0] === "studio") {
    const toolId = findStudioTool(parts[1]).id;
    let projectId: string | undefined;
    if (parts[2]) {
      try {
        projectId = decodeURIComponent(parts[2]);
      } catch {
        projectId = parts[2];
      }
    }
    const viewMode = parts[3] === "office" ? "office" : undefined;
    return projectId
      ? { kind: "studio", toolId, projectId, ...(viewMode ? { viewMode } : {}) }
      : { kind: "studio", toolId };
  }
  if (parts[0] === "office" && parts[1]) {
    let projectId: string;
    try {
      projectId = decodeURIComponent(parts[1]);
    } catch {
      projectId = parts[1];
    }
    return {
      kind: "studio",
      toolId: DEFAULT_STUDIO_TOOL_ID,
      projectId,
      viewMode: "office",
    };
  }
  if (parts[0] === "agents") {
    if (parts[1] === "dashboard") return { kind: "overview" };
    return { kind: "agents", tab: parseConsoleTab(parts[1]) };
  }
  if (parts[0] === "muse" && parts[1]) {
    return { kind: "muse", recipient: parts[1] };
  }
  if (parts[0] === "project" && parts[1]) {
    if (parts[2] === "conv" && parts[3]) {
      return {
        kind: "conversation",
        projectId: parts[1],
        conversationId: parts[3],
      };
    }
    return { kind: "project", projectId: parts[1] };
  }
  return { kind: "overview" };
}

export default function App() {
  const { t } = useLang();
  const [booted, setBooted] = useState(false);
  const [ownerEmail, setOwnerEmail] = useState("");
  const [muses, setMuses] = useState<Muse[]>([]);
  const [openaiAgents, setOpenaiAgents] = useState<OpenAIAgent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectAgents, setProjectAgents] = useState<ProjectAgent[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [active, setActive] = useState<ActiveRoom>(null);

  const [fleetItems, setFleetItems] = useState<FleetActivityItem[]>([]);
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

  const loadFleet = useCallback(async () => {
    const { items, error } = await fetchFleetActivity(FLEET_ACTIVITY_PAGE_SIZE);
    setFleetLoading(false);
    if (error) {
      setFleetError(error);
      return;
    }
    setFleetError("");
    setFleetItems(items);
    setFleetUpdatedAt(new Date());
  }, []);

  const loadUsageReports = useCallback(async () => {
    const { reports } = await fetchUsageReports();
    setUsageReports(reports);
  }, []);

  const enterApp = useCallback(
    async (email: string) => {
      setOwnerEmail(email);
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
      // Restore the room encoded in the URL hash (F5 / pasted link). Invalid
      // ids fall back to the overview via App's render guards.
      const restored = hashToRoom(window.location.hash);
      setActive((cur) => cur ?? restored);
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

  // Back/forward + manual hash edits drive the active room (switchRoom's
  // pushState does not fire these events, so no echo loop).
  useEffect(() => {
    const apply = () => {
      const next = hashToRoom(window.location.hash);
      if (next?.kind === "conversation") {
        void Promise.all([loadProjects(), loadProjectAgents(), loadConversations()]).then(() => setActive(next));
        return;
      }
      setActive(next);
    };
    window.addEventListener("hashchange", apply);
    window.addEventListener("popstate", apply);
    return () => {
      window.removeEventListener("hashchange", apply);
      window.removeEventListener("popstate", apply);
    };
  }, [loadProjects, loadProjectAgents, loadConversations]);

  useEffect(() => {
    const refresh = () => { void loadProjects(); void loadProjectAgents(); void loadConversations(); };
    window.addEventListener("cinemaflow:conversation-updated", refresh);
    return () => window.removeEventListener("cinemaflow:conversation-updated", refresh);
  }, [loadProjects, loadProjectAgents, loadConversations]);

  useEffect(() => {
    (async () => {
      const { user } = await fetchMe();
      if (user?.email) await enterApp(user.email);
      setBooted(true);
    })();
  }, [enterApp]);

  // Poll fleet activity, muse telemetry, and quota reports while signed in.
  // Paused when the tab is hidden; refreshes immediately when visible again.
  useEffect(() => {
    if (!ownerEmail) return;
    const fleetTimer = setInterval(() => {
      if (document.hidden) return;
      void loadFleet();
      void loadMuses();
    }, FLEET_POLL_MS);
    const usageTimer = setInterval(() => {
      if (document.hidden) return;
      void loadUsageReports();
    }, USAGE_REPORTS_POLL_MS);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        void loadFleet();
        void loadMuses();
        void loadUsageReports();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(fleetTimer);
      clearInterval(usageTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [ownerEmail, loadFleet, loadMuses, loadUsageReports]);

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

  // While a conversation is open, keep advancing its cursor: on every fleet
  // refresh, mark it read up to its latest counted activity (or "now" when
  // the feed page carries nothing for it). Bumping readsVersion only when the
  // cursor really moved keeps this effect loop-free.
  useEffect(() => {
    if (!activeConvId) return;
    const conv = conversations.find((c) => c.id === activeConvId);
    if (!conv) return;
    const latest = latestConversationActivity(fleetItems, conv, ownerPrefix);
    if (markRead(activeConvId, latest ?? new Date().toISOString())) {
      setReadsVersion((v) => v + 1);
    }
  }, [activeConvId, conversations, fleetItems, ownerPrefix]);

  // Unread set handed to the Sidebar. The open conversation is cleared at
  // render time too — belt & braces against the 10s poll window before the
  // markRead effect above runs.
  const unreadConvIds = useMemo(() => {
    void readsVersion; // recompute whenever a cursor advances
    const unread = computeUnreadConvIds(conversations, fleetItems, ownerPrefix, getReadCursor);
    if (activeConvId) unread.delete(activeConvId);
    return unread;
  }, [conversations, fleetItems, ownerPrefix, readsVersion, activeConvId]);

  async function logout() {
    await logoutOwner();
    setOwnerEmail("");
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
    setActive(room);
    setMuseDialog(null);
    setThreadPaths([]);
    const hash = roomToHash(room);
    if (window.location.hash !== hash) {
      if (opts?.replace) {
        history.replaceState(null, "", hash);
      } else {
        history.pushState(null, "", hash);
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
        <LoginView onSignedIn={(email) => enterApp(email)} />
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
        muses={muses}
        projects={projects}
        projectAgents={projectAgents}
        conversations={conversations}
        unreadConvIds={unreadConvIds}
        fleetSummary={fleetSummary}
        usageReports={usageReports}
        active={active}
        ownerEmail={ownerEmail}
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
            {active?.kind === "settings" ? (
              <RuntimeSettingsView />
            ) : active?.kind === "studio" ? (
              <StudioView
                toolId={active.toolId}
                projectId={active.projectId ?? null}
                viewMode={active.viewMode ?? "canvas"}
                muses={muses}
                openaiAgents={openaiAgents}
                inspectorOpen={effectiveInspectorOpen}
                onToggleInspector={toggleInspector}
                onSelectProject={(projectId, opts) =>
                  switchRoom(
                    {
                      kind: "studio",
                      toolId: active.toolId,
                      ...(projectId
                        ? {
                            projectId,
                            ...(opts?.viewMode ? { viewMode: opts.viewMode } : {}),
                          }
                        : {}),
                    },
                    opts,
                  )
                }
                onOpenAgentsTab={() => switchRoom({ kind: "agents", tab: "agents" })}
              />
            ) : active?.kind === "agents" ? (
              <ConsoleView
                tab={active.tab}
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
                onAddMuse={() => setMuseWizard({ open: true, muse: null })}
              />
            )}
          </main>

          <InspectorPanel
            desktopOpen={
              desktopInspectorOpen &&
              !(active?.kind === "studio" && active?.viewMode === "office")
            }
            mobileOpen={
              mobileInspectorOpen &&
              !(active?.kind === "studio" && active?.viewMode === "office")
            }
            onCloseMobile={() => setMobileInspectorOpen(false)}
            active={active}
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
          />
        </div>
      </div>

      {activeMuse && museDialog === "edit" && (
        <EditDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onUpdated={onMuseUpdated}
        />
      )}
      {activeMuse && museDialog === "rotate" && (
        <RotateDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onRotated={() => void loadMuses()}
        />
      )}
      {activeMuse && museDialog === "delete" && (
        <DeleteDialog
          muse={activeMuse}
          onClose={() => setMuseDialog(null)}
          onDeleted={onMuseDeleted}
        />
      )}
      {activeMuse && museDialog === "clear" && (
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

      {museWizard.open && (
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
