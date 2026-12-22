import { museDisplayName } from "../../lib/museDisplayName";
import type { Muse4aiAccount } from "../../lib/muse4ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  controlCinemaManager,
  deleteToolProject,
  getToolProject,
  listToolProjects,
  subscribeToolProjectEvents,
} from "../../lib/api";
import { deskProductionStatusLabels, getDeskProductionStatus } from "../../lib/deskProduction";
import { fmtRelativeAge, fmtTime } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import {
  findStudioTool,
  formatDeskOperator,
  isDeskOrchestrated,
  studioToolDescription,
} from "../../lib/studioTools";
import { buildProjectTimelineEmbed } from "../../lib/timelineEmbed";
import { useDashboardClock } from "../../lib/useDashboardClock";
import type {
  CinemaFlowProjectState,
  Muse,
  OpenAIAgent,
  ToolProject,
} from "../../types";
import {
  BotIcon,
  CheckIcon,
  EditIcon,
  ImageIcon,
  LayersIcon,
  LinkIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StopIcon,
  TrashIcon,
  UsersIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { NavigationLink } from "../common/NavigationLink";
import { ErrorMsg, Modal, toast } from "../common/ui";
import { ToolProjectModal } from "../modals/ToolProjectModal";
import { ResourceThumbImage } from "../studio/canvasMedia";
import { ProjectDoneButton } from "../studio/ProjectDoneButton";
import { CinemaFlowCanvas } from "./CinemaFlowCanvas";
import { CinemaFlowLlmCanvas } from "./CinemaFlowLlmCanvas";
import "./StudioView.css";

type DashboardFilter = "all" | "running" | "active" | "done";

function extractProjectSummary(project: ToolProject): {
  topic: string;
  sceneCount: number;
} {
  const st = project.state as Partial<CinemaFlowProjectState> | null;
  const fallbackScenes =
    typeof project.scene_count === "number" && Number.isFinite(project.scene_count)
      ? project.scene_count
      : 0;
  const fallbackTopic = typeof project.topic === "string" ? project.topic.trim() : "";

  if (!st || typeof st !== "object") {
    return { topic: fallbackTopic, sceneCount: fallbackScenes };
  }
  const scenesLen = Array.isArray(st.scenes)
    ? st.scenes.length
    : Array.isArray(st.storyboard?.scenes)
      ? st.storyboard.scenes.length
      : fallbackScenes;
  const topic =
    (typeof st.storyboard?.topic === "string" && st.storyboard.topic.trim()) ||
    (typeof st.topicInput === "string" && st.topicInput.trim()) ||
    fallbackTopic;
  return { topic, sceneCount: scenesLen };
}

type ManagerTone = "running" | "paused" | "error" | "ready" | "done" | "manual";

function resolveManagerStatus(
  proj: ToolProject,
  t: ReturnType<typeof useLang>["t"],
  now: number,
): { label: string; tone: ManagerTone } {
  if (isDeskOrchestrated(proj)) {
    const status = getDeskProductionStatus(proj.desk_production, now);
    const tone = status === "active" ? "running" : status === "idle" ? "ready" : "paused";
    return { label: t(deskProductionStatusLabels[status]), tone };
  }
  if (!proj.manager?.enabled) {
    return { label: t("studio.statusManual"), tone: "manual" };
  }
  const st = (proj.manager.status || "").toLowerCase();
  if (st === "running") {
    return { label: t("studio.statusRunning"), tone: "running" };
  }
  if (st === "error" || st === "failed" || st === "stopped_error") {
    return { label: t("studio.statusError"), tone: "error" };
  }
  if (st === "paused" || st === "stopped") {
    return { label: t("studio.statusPaused"), tone: "paused" };
  }
  if (st === "completed" || st === "done") {
    return { label: t("studio.doneBadge"), tone: "done" };
  }
  return { label: t("studio.statusReady"), tone: "ready" };
}

export function StudioView(props: {
  toolId: string;
  projectId?: string | null;
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  m4aAccountsError?: string;
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onManagerConversation?: (target: { projectId: string; conversationId: string | null } | null) => void;
  onSelectProject?: (
    projectId: string | null,
    opts?: { replace?: boolean },
  ) => void;
  onOpenAgentsTab?: () => void;
  onCanvasTitleChange?: (title: string | null) => void;
}) {
  const {
    toolId,
    projectId = null,
    muses: legacyMuses,
    m4aAccounts,
    m4aAccountsError,
    openaiAgents,
    inspectorOpen,
    onToggleInspector,
    onManagerConversation,
    onSelectProject,
    onOpenAgentsTab,
    onCanvasTitleChange,
  } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const tool = useMemo(() => findStudioTool(toolId), [toolId]);

  const [projects, setProjects] = useState<ToolProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeProject, setActiveProject] = useState<ToolProject | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [deepLinkLoading, setDeepLinkLoading] = useState<boolean>(() => Boolean(projectId));
  const [failedDeepLinkId, setFailedDeepLinkId] = useState<string | null>(null);
  const [busyProjectIds, setBusyProjectIds] = useState<Set<string>>(() => new Set());

  const [filter, setFilter] = useState<DashboardFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");

  const activeProjectRef = useRef<ToolProject | null>(activeProject);
  activeProjectRef.current = activeProject;
  const projectIdRef = useRef<string | null>(projectId);
  projectIdRef.current = projectId;
  const openRequestIdRef = useRef<string | null>(null);
  const onSelectProjectRef = useRef(onSelectProject);
  onSelectProjectRef.current = onSelectProject;
  const suppressNextConversationRefreshRef = useRef(false);

  const [modalState, setModalState] = useState<{
    open: boolean;
    project: ToolProject | null;
  }>({ open: false, project: null });
  const [deleteTarget, setDeleteTarget] = useState<ToolProject | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [sharingProjectId, setSharingProjectId] = useState<string | null>(null);
  const [timelineShareModal, setTimelineShareModal] = useState<{
    projectName: string;
    url: string;
    readyClips: number;
    totalClips: number;
  } | null>(null);

  const handleShareTimeline = async (proj: ToolProject) => {
    setSharingProjectId(proj.id);
    try {
      const detail = await getToolProject(proj.id);
      if (detail.error || !detail.project) {
        throw new Error(detail.error || "Không tải được thông tin project.");
      }
      const share = await buildProjectTimelineEmbed(proj.id, detail.project.state);
      let copied = false;
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(share.url);
          copied = true;
        }
      } catch {
        copied = false;
      }
      setTimelineShareModal({
        projectName: proj.name,
        url: share.url,
        readyClips: share.readyClips,
        totalClips: share.totalClips,
      });
      if (copied) toast("Đã copy link share Timeline");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Không tạo được link share Timeline.");
    } finally {
      setSharingProjectId(null);
    }
  };

  const muses = useMemo<Muse[]>(() => {
    if (!m4aAccounts) return legacyMuses;
    return m4aAccounts.map((account) => ({
      recipient: account.id,
      name: museDisplayName(account.alias),
      cap_chat: true,
      cap_image: account.media_rotation === true && account.modes?.image !== false,
      cap_video: account.media_rotation === true && account.modes?.video !== false,
      setup_done: true,
      first_connected_at: null,
      last_claim_at: null,
      last_result_at: null,
      token_rotated_at: null,
      created_at: "",
    }));
  }, [legacyMuses, m4aAccounts]);
  const studioRoster = (project: ToolProject) => {
    if (!m4aAccounts) return project.muse_recipients;
    const selected = project.m4a_account_ids == null ? null : new Set(project.m4a_account_ids);
    return muses.filter((muse) => selected === null || selected.has(muse.recipient)).map((muse) => muse.recipient);
  };

  const museMap = useMemo(
    () => new Map(muses.map((m) => [m.recipient.toLowerCase(), m])),
    [muses],
  );
  const openaiMap = useMemo(
    () => new Map(openaiAgents.map((a) => [a.id, a])),
    [openaiAgents],
  );

  const loadProjects = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      const res = await listToolProjects(tool.id);
      if (!silent) setLoading(false);
      if (res.error) {
        if (!silent) setError(res.error);
        return;
      }
      setError("");
      const sorted = [...res.projects].sort(
        (a, b) =>
          Date.parse(b.updated_at || b.created_at) -
          Date.parse(a.updated_at || a.created_at),
      );
      setProjects(sorted);
    },
    [tool.id],
  );

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    if (!projectId) {
      openRequestIdRef.current = null;
      setActiveProject(null);
      setDeepLinkLoading(false);
      setFailedDeepLinkId(null);
      return;
    }
    if (activeProjectRef.current?.id === projectId) {
      setDeepLinkLoading(false);
      setFailedDeepLinkId(null);
      return;
    }
    let cancelled = false;
    setDeepLinkLoading(true);
    setFailedDeepLinkId(null);
    void getToolProject(projectId).then((res) => {
      if (cancelled) return;
      setDeepLinkLoading(false);
      if (res.error || !res.project) {
        setFailedDeepLinkId(projectId);
        toast(res.error || tNow("api.failed"));
        onSelectProjectRef.current?.(null, { replace: true });
        return;
      }
      activeProjectRef.current = res.project;
      setActiveProject(res.project);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const canRenderActiveCanvas = Boolean(
    activeProject && (!projectId || activeProject.id === projectId),
  );

  const deskCanvasId =
    canRenderActiveCanvas && activeProject && isDeskOrchestrated(activeProject)
      ? activeProject.id
      : null;
  const deskStatus = getDeskProductionStatus(activeProject?.desk_production, now);
  const refreshDeskCanvas = useCallback(async (id: string) => {
    const { project: fresh } = await getToolProject(id);
    const current = activeProjectRef.current;
    if (!fresh || current?.id !== id || (projectIdRef.current && projectIdRef.current !== id)) return;
    if ((fresh.state_revision ?? 0) < (current.state_revision ?? 0)) return;
    const currentDesk = current.desk_production;
    const freshDesk = fresh.desk_production;
    if (
      currentDesk && freshDesk && currentDesk.session_id === freshDesk.session_id &&
      freshDesk.command_sequence < currentDesk.command_sequence
    ) return;
    activeProjectRef.current = fresh;
    setActiveProject(fresh);
  }, []);
  useEffect(() => {
    if (!deskCanvasId) return;
    let refreshing = false;
    let pending = false;
    let cancelled = false;
    const refresh = async () => {
      if (refreshing) {
        pending = true;
        return;
      }
      refreshing = true;
      try {
        do {
          pending = false;
          await refreshDeskCanvas(deskCanvasId);
        } while (pending && !cancelled);
      } finally {
        refreshing = false;
      }
    };
    const unsubscribe = subscribeToolProjectEvents(deskCanvasId, { onUpdate: () => void refresh() });
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      cancelled = true;
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [deskCanvasId, refreshDeskCanvas]);

  const activeCanvasTitle =
    canRenderActiveCanvas && activeProject?.name?.trim()
      ? activeProject.name.trim()
      : null;

  useEffect(() => {
    onCanvasTitleChange?.(activeCanvasTitle);
    return () => {
      onCanvasTitleChange?.(null);
    };
  }, [activeCanvasTitle, onCanvasTitleChange]);

  const hasRunningProject = useMemo(
    () => projects.some((p) => p.manager?.status === "running" || p.desk_production?.session_id),
    [projects],
  );

  // Auto-refresh dashboard while any project is running
  useEffect(() => {
    if (canRenderActiveCanvas || !hasRunningProject) return;
    const timer = window.setInterval(() => {
      void loadProjects(true);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [canRenderActiveCanvas, hasRunningProject, loadProjects]);

  // Refresh dashboard when conversation/manager state updates elsewhere
  useEffect(() => {
    if (canRenderActiveCanvas) return;
    const onUpdated = () => {
      if (suppressNextConversationRefreshRef.current) {
        suppressNextConversationRefreshRef.current = false;
        return;
      }
      void loadProjects(true);
    };
    window.addEventListener("cinemaflow:conversation-updated", onUpdated);
    return () => window.removeEventListener("cinemaflow:conversation-updated", onUpdated);
  }, [canRenderActiveCanvas, loadProjects]);

  async function handleOpenProject(proj: ToolProject) {
    openRequestIdRef.current = proj.id;
    setOpeningId(proj.id);
    const res = await getToolProject(proj.id);
    if (openRequestIdRef.current !== proj.id) return;
    setOpeningId(null);
    if (res.error || !res.project) {
      toast(res.error || tNow("api.failed"));
      return;
    }
    if (projectIdRef.current && projectIdRef.current !== res.project.id) return;
    activeProjectRef.current = res.project;
    setActiveProject(res.project);
    onSelectProjectRef.current?.(res.project.id);
  }

  async function handleToggleManager(proj: ToolProject) {
    if (busyProjectIds.has(proj.id)) return;
    const isRunning = proj.manager?.status === "running";
    const action = isRunning ? "stop" : "start";

    setBusyProjectIds((cur) => {
      const next = new Set(cur);
      next.add(proj.id);
      return next;
    });

    try {
      const res = await controlCinemaManager(proj.id, action);
      if (res.error) {
        toast(res.error);
        return;
      }
      setProjects((cur) =>
        cur.map((p) => {
          if (p.id !== proj.id) return p;
          const fallbackManager = p.manager
            ? {
                ...p.manager,
                status: action === "start" ? "running" : "paused",
              }
            : undefined;
          return {
            ...p,
            manager: res.manager ?? fallbackManager,
          };
        }),
      );
      toast(
        action === "start"
          ? t("studio.managerStartedToast", { name: proj.name })
          : t("studio.managerStoppedToast", { name: proj.name }),
      );
      suppressNextConversationRefreshRef.current = true;
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    } finally {
      setBusyProjectIds((cur) => {
        const next = new Set(cur);
        next.delete(proj.id);
        return next;
      });
    }
  }

  function applyUpdatedProject(updated: ToolProject) {
    setProjects((cur) => cur.map((p) => (p.id === updated.id ? updated : p)));
    if (activeProjectRef.current?.id === updated.id) {
      activeProjectRef.current = updated;
      setActiveProject(updated);
    }
  }

  function handleProjectSaved(saved: ToolProject, isNew: boolean) {
    setProjects((cur) => {
      const rest = cur.filter((p) => p.id !== saved.id);
      return [saved, ...rest];
    });
    if (activeProjectRef.current?.id === saved.id || isNew) {
      activeProjectRef.current = saved;
      setActiveProject(saved);
    }
    if (isNew) {
      onSelectProjectRef.current?.(saved.id);
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    const res = await deleteToolProject(deleteTarget.id);
    setDeleting(false);
    if (res.error || !res.ok) {
      setDeleteError(res.error || tNow("api.failed"));
      return;
    }
    const removed = deleteTarget;
    setProjects((cur) => cur.filter((p) => p.id !== removed.id));
    if (activeProject?.id === removed.id || projectId === removed.id) {
      openRequestIdRef.current = null;
      activeProjectRef.current = null;
      setActiveProject(null);
      onSelectProjectRef.current?.(null);
    }
    setDeleteTarget(null);
    window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    toast(t("studio.deletedToast", { name: removed.name }));
  }

  const stats = useMemo(() => {
    let running = 0;
    let active = 0;
    let done = 0;
    for (const p of projects) {
      if (isDeskOrchestrated(p) ? getDeskProductionStatus(p.desk_production, now) === "active" : p.manager?.status === "running") running++;
      if (p.status === "done") done++;
      else active++;
    }
    return { total: projects.length, running, active, done };
  }, [projects, now]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter === "running" && resolveManagerStatus(p, t, now).tone !== "running") return false;
      if (filter === "active" && p.status === "done") return false;
      if (filter === "done" && p.status !== "done") return false;
      if (!q) return true;
      const summary = extractProjectSummary(p);
      return (
        p.name.toLowerCase().includes(q) ||
        (p.description || "").toLowerCase().includes(q) ||
        summary.topic.toLowerCase().includes(q)
      );
    });
  }, [projects, filter, searchQuery, t, now]);

  const modalNode = modalState.open ? (
    <ToolProjectModal
      toolId={tool.id}
      toolName={tool.name}
      project={modalState.project}
      muses={muses}
      m4aAccounts={m4aAccounts}
      openaiAgents={openaiAgents}
      onClose={() => setModalState({ open: false, project: null })}
      onSaved={handleProjectSaved}
      onOpenAgentsTab={onOpenAgentsTab}
    />
  ) : null;

  useEffect(() => {
    if (!canRenderActiveCanvas || !activeProject) {
      onManagerConversation?.(null);
      return;
    }
    onManagerConversation?.({
      projectId: activeProject.id,
      conversationId: activeProject.desk_production?.conversation_id ?? activeProject.manager?.conversation_id ?? null,
    });
  }, [
    canRenderActiveCanvas,
    activeProject?.id,
    activeProject?.manager?.conversation_id,
    activeProject?.desk_production?.conversation_id,
    onManagerConversation,
  ]);

  if (
    !canRenderActiveCanvas &&
    (deepLinkLoading || (Boolean(projectId) && failedDeepLinkId !== projectId))
  ) {
    return (
      <section className="studio-pane" aria-label={t("studio.aria")}>
        <div className="studio-history-scroll">
          <div className="ov-empty-card">
            <p>{t("studio.loadingProjects")}</p>
          </div>
        </div>
        {modalNode}
      </section>
    );
  }

  if (canRenderActiveCanvas && activeProject) {
    const isDeskManaged = isDeskOrchestrated(activeProject);
    const isAutoCanvas = m4aAccounts
      ? isDeskManaged && deskStatus === "active"
      : isDeskManaged
        ? deskStatus === "active" || deskStatus === "idle"
        : Boolean(activeProject.manager?.enabled);
    const CanvasComponent = isAutoCanvas ? CinemaFlowLlmCanvas : CinemaFlowCanvas;
    return (
      <section className="studio-pane studio-canvas-mode" aria-label={tool.name}>
        <CanvasComponent
          key={`${activeProject.id}:${isAutoCanvas ? "llm" : "manual"}`}
          project={m4aAccounts ? { ...activeProject, muse_recipients: studioRoster(activeProject) } : activeProject}
          muses={muses}
          openaiAgents={openaiAgents}
          inspectorOpen={inspectorOpen}
          deskControls={isDeskManaged ? {
            status: deskStatus,
            onRefresh: () => refreshDeskCanvas(activeProject.id),
          } : undefined}
          onToggleInspector={onToggleInspector}
          onBack={() => {
            openRequestIdRef.current = null;
            activeProjectRef.current = null;
            setActiveProject(null);
            onSelectProjectRef.current?.(null);
            void loadProjects();
          }}
          onEditAgents={() => setModalState({ open: true, project: activeProject })}
          onProjectUpdated={(updated) => {
            if (activeProjectRef.current?.id !== updated.id) return;
            if (projectIdRef.current && projectIdRef.current !== updated.id) return;
            applyUpdatedProject(updated);
          }}
        />
        {modalNode}
      </section>
    );
  }

  return (
    <section className="studio-pane" aria-label={t("studio.aria")}>
      <header className="pane-head">
        <div className="pane-title-group">
          <div className="pane-title-row">
            <h2>
              <WandIcon size={20} className="studio-head-icon" /> {tool.name}
            </h2>
            <span className="agent-version-tag">{tool.versionBadge}</span>
            <span className="studio-count-pill">
              {t("studio.projectsCount", { count: projects.length })}
            </span>
          </div>
          <span className="sub">{studioToolDescription(tool, lang)}</span>
        </div>
        <span className="grow" />
        <div className="pane-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setModalState({ open: true, project: null })}
          >
            <PlusIcon size={14} />
            <span>{t("studio.newProject")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void loadProjects()}
            disabled={loading}
          >
            <RefreshIcon size={14} />
            <span>{t("studio.refreshProjects")}</span>
          </button>
          <button
            type="button"
            className={`btn-ghost btn-sm${inspectorOpen ? " active" : ""}`}
            onClick={onToggleInspector}
            aria-pressed={inspectorOpen}
            title={t("insp.titleStudio")}
          >
            <PanelRightIcon size={14} />
          </button>
        </div>
      </header>

      {projects.length > 0 && (
        <div className="studio-command-bar">
          <div className="studio-stats-strip" role="tablist" aria-label={tool.name}>
            {(
              [
                ["all", t("studio.filterAll"), stats.total, ""],
                ["running", t("studio.filterRunning"), stats.running, "tone-running"],
                ["active", t("studio.filterActive"), stats.active, "tone-active"],
                ["done", t("studio.filterDone"), stats.done, "tone-done"],
              ] as const
            ).map(([key, label, count, tone]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`studio-stat-pill${tone ? ` ${tone}` : ""}${key === "running" && stats.running > 0 ? " has-live" : ""}${filter === key ? " is-selected" : ""}`}
                onClick={() => setFilter(key)}
              >
                {key === "running" && <span className="studio-live-dot" aria-hidden="true" />}
                <span className="studio-stat-label">{label}</span>
                <strong className="studio-stat-value">{count}</strong>
              </button>
            ))}
          </div>

          <div className="studio-toolbar-controls">
            <div className="studio-search-wrap">
              <SearchIcon size={14} className="studio-search-icon" />
              <input
                type="search"
                className="studio-search-input"
                value={searchQuery}
                placeholder={t("studio.searchPlaceholder")}
                aria-label={t("studio.searchPlaceholder")}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="studio-search-clear"
                  aria-label={t("studio.clearFilters")}
                  onClick={() => setSearchQuery("")}
                >
                  <XIcon size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {((openaiAgents.length === 0 && !muses.some((muse) => muse.cap_chat)) ||
        muses.length === 0) && (
        <div className="studio-callout-warn">
          <span>{m4aAccountsError || t("studio.needAgentsNotice")}</span>
          {onOpenAgentsTab && (
            <button type="button" className="btn-ghost btn-sm" onClick={onOpenAgentsTab}>
              {t("studio.openAgentsTab")}
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="banner-error" role="alert">
          <span>{t("studio.errLoadProjects", { err: error })}</span>
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void loadProjects()}
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      <div className="studio-history-scroll">
        {loading ? (
          <div className="ov-empty-card">
            <p>{t("studio.loadingProjects")}</p>
          </div>
        ) : projects.length === 0 ? (
          <div className="ov-empty-card studio-empty-card">
            <div className="studio-empty-icon">
              <WandIcon size={24} />
            </div>
            <h3>{t("studio.emptyProjectsTitle", { name: tool.name })}</h3>
            <p>{t("studio.emptyProjectsBody")}</p>
            <button
              type="button"
              className="btn"
              onClick={() => setModalState({ open: true, project: null })}
            >
              <PlusIcon size={15} />
              <span>{t("studio.newProject")}</span>
            </button>
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="ov-empty-card studio-empty-card">
            <div className="studio-empty-icon">
              <SearchIcon size={22} />
            </div>
            <h3>{t("studio.emptyFilteredTitle")}</h3>
            <p>{t("studio.emptyFilteredBody")}</p>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => {
                setFilter("all");
                setSearchQuery("");
              }}
            >
              {t("studio.clearFilters")}
            </button>
          </div>
        ) : (
          <div className="studio-project-grid">
            {filteredProjects.map((proj) => {
              const summary = extractProjectSummary(proj);
              const oai = openaiMap.get(proj.openai_agent_id);
              const stamp = proj.updated_at || proj.created_at;
              const isDone = proj.status === "done";
              const isDesk = isDeskOrchestrated(proj);
              const managerEnabled = Boolean(proj.manager?.enabled);
              const managerStatus = resolveManagerStatus(proj, t, now);
              const isRunning = managerStatus.tone === "running";
              const isBusy = busyProjectIds.has(proj.id);
              const startDisabled = !isRunning && summary.sceneCount === 0;

              const primaryControllerMuse = proj.manager?.controller_recipient
                ? museMap.get(proj.manager.controller_recipient.toLowerCase())
                : undefined;
              const primaryLabel = isDesk
                ? formatDeskOperator(proj)
                : proj.manager?.controller_recipient
                  ? primaryControllerMuse?.name ?? t("studio.missingAgent")
                  : oai
                    ? `${oai.name} · ${oai.model}`
                    : t("studio.missingAgent");

              const secMuseRec = proj.manager?.secondary_controller_recipient;
              const secOpenaiId = proj.manager?.secondary_openai_agent_id;
              const secMuse = secMuseRec
                ? museMap.get(secMuseRec.toLowerCase())
                : undefined;
              const secOpenai = secOpenaiId ? openaiMap.get(secOpenaiId) : undefined;
              const hasSecondary = Boolean(secMuseRec || secOpenaiId);
              const secondaryLabel = secMuseRec
                ? secMuse?.name ?? secMuseRec.slice(0, 8)
                : secOpenai
                  ? `${secOpenai.name} · ${secOpenai.model}`
                  : secOpenaiId
                    ? t("studio.missingAgent")
                    : null;

              const failoverSlot2Active = proj.manager?.active_controller_slot === 2;
              const turnsRemaining = proj.manager?.secondary_turns_remaining ?? 0;

              const workerRecipients = studioRoster(proj).filter((rec) => {
                const lower = rec.toLowerCase();
                if (
                  proj.manager?.controller_recipient &&
                  lower === proj.manager.controller_recipient.toLowerCase()
                ) {
                  return false;
                }
                if (secMuseRec && lower === secMuseRec.toLowerCase()) {
                  return false;
                }
                return true;
              });

              const cardStateClass = isDone
                ? "is-done"
                : managerStatus.tone === "running"
                  ? "is-running"
                  : managerStatus.tone === "error"
                    ? "is-error"
                    : managerStatus.tone === "paused"
                      ? "is-paused"
                      : "";

              const fleetNames = workerRecipients.map((rec) => {
                const m = museMap.get(rec.toLowerCase());
                const caps = [m?.cap_image ? t("studio.capImage") : null, m?.cap_video ? t("studio.capVideo") : null]
                  .filter(Boolean)
                  .join("/");
                const nm = m ? m.name : rec.slice(0, 8);
                return caps ? `${nm} (${caps})` : nm;
              });
              const fleetTooltip = fleetNames.length > 0 ? fleetNames.join(", ") : t("studio.noMusesAssigned");
              const snippetText = summary.topic || proj.description?.trim() || "";

              return (
                <article
                  key={proj.id}
                  className={`studio-project-card${cardStateClass ? ` ${cardStateClass}` : ""}`}
                >
                  <div className="studio-card-accent" aria-hidden="true" />

                  <div className="studio-card-top">
                    <div className="studio-card-thumb" aria-hidden="true">
                      {proj.thumbnail_path ? (
                        <ResourceThumbImage
                          path={proj.thumbnail_path}
                          alt={proj.name}
                          className="studio-card-thumb-img"
                          placeholder={
                            <div className="studio-card-thumb-fallback">
                              <ImageIcon size={17} />
                            </div>
                          }
                        />
                      ) : (
                        <div className="studio-card-thumb-fallback">
                          <WandIcon size={16} />
                          <span className="studio-card-thumb-badge">{tool.shortBadge}</span>
                        </div>
                      )}
                    </div>

                    <div className="studio-card-info">
                      <div className="studio-project-card-head">
                        <div className="studio-project-titles">
                          <h3 title={proj.name}>{proj.name}</h3>
                        </div>
                        <div className="studio-project-badges">
                          <span className={`studio-status-badge tone-${managerStatus.tone}`}>
                            {managerStatus.tone === "running" && (
                              <span className="studio-live-dot" aria-hidden="true" />
                            )}
                            <span>{managerStatus.label}</span>
                          </span>
                          {isDone && (
                            <span className="studio-done-badge">
                              <CheckIcon size={11} />
                              <span>{t("studio.doneBadge")}</span>
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="studio-card-meta">
                        <span className="studio-scene-badge">
                          <LayersIcon size={11} />
                          <span>
                            {summary.sceneCount > 0
                              ? t("studio.scenesBadge", { count: summary.sceneCount })
                              : t("studio.noPlanYet")}
                          </span>
                        </span>

                        <span
                          className={`studio-agent-pill openai${
                            proj.manager?.active_controller_slot === 1 && isRunning
                              ? " is-active-slot"
                              : ""
                          }`}
                          title={primaryLabel}
                        >
                          <BotIcon size={11} />
                          <span className="studio-pill-truncate">{primaryLabel}</span>
                        </span>

                        {!isDesk && hasSecondary && secondaryLabel && failoverSlot2Active && (
                          <span
                            className="studio-agent-pill secondary is-failover-active"
                            title={secondaryLabel}
                          >
                            <span className="studio-backup-tag">{t("studio.failoverActiveBadge")}</span>
                            {turnsRemaining > 0 && (
                              <span className="studio-turns-tag">
                                {t("studio.failoverTurnsLeft", { count: turnsRemaining })}
                              </span>
                            )}
                          </span>
                        )}

                        <span
                          className="studio-fleet-pill"
                          title={fleetTooltip}
                          aria-label={t("studio.fleetLabel")}
                        >
                          <UsersIcon size={11} />
                          <span>
                            {workerRecipients.length > 0
                              ? t("studio.fleetCount", { count: workerRecipients.length })
                              : t("studio.noMusesAssigned")}
                          </span>
                        </span>
                      </div>

                      {snippetText && (
                        <p className="studio-card-snippet" title={snippetText}>
                          {snippetText}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="studio-project-foot">
                    <div className="studio-project-actions">
                      <div className="studio-actions-primary">
                        <NavigationLink
                          room={{ kind: "studio", toolId, projectId: proj.id }}
                          className="btn btn-sm"
                          disabled={openingId === proj.id}
                          onClick={() => void handleOpenProject(proj)}
                        >
                          <PlayIcon size={12} />
                          <span>{t("studio.openCanvas")}</span>
                        </NavigationLink>

                        {!isDesk && managerEnabled && (
                          <button
                            type="button"
                            className={`btn-sm studio-manager-btn ${
                              isRunning ? "is-stop" : "is-start"
                            }${isBusy ? " is-loading" : ""}`}
                            disabled={isBusy || startDisabled}
                            title={startDisabled ? t("studio.needStoryboardTooltip") : undefined}
                            onClick={() => void handleToggleManager(proj)}
                          >
                            {isRunning ? <StopIcon size={12} /> : <PlayIcon size={12} />}
                            <span>
                              {isBusy
                                ? isRunning
                                  ? t("studio.stoppingManager")
                                  : t("studio.startingManager")
                                : isRunning
                                  ? t("studio.stopManager")
                                  : t("studio.startManager")}
                            </span>
                          </button>
                        )}
                      </div>

                      <div className="studio-actions-secondary">
                        {stamp && (
                          <span
                            className="studio-project-time"
                            title={fmtTime(stamp, lang)}
                          >
                            {fmtRelativeAge(stamp, lang, now)}
                          </span>
                        )}
                        <button
                          type="button"
                          className={`btn-ghost btn-sm${sharingProjectId === proj.id ? " is-loading" : ""}`}
                          title="Lấy link share Timeline"
                          aria-label="Lấy link share Timeline"
                          disabled={sharingProjectId === proj.id}
                          onClick={() => void handleShareTimeline(proj)}
                        >
                          <LinkIcon size={12} />
                          <span>{sharingProjectId === proj.id ? "Đang tạo..." : "Share Timeline"}</span>
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          title={t("studio.editProject")}
                          aria-label={t("studio.editProject")}
                          onClick={() => setModalState({ open: true, project: proj })}
                        >
                          <EditIcon size={12} />
                          <span>{t("studio.editProject")}</span>
                        </button>
                        <ProjectDoneButton project={proj} onUpdated={applyUpdatedProject} />
                        <button
                          type="button"
                          className="btn-ghost btn-sm danger"
                          title={t("studio.deleteProject")}
                          aria-label={t("studio.deleteProject")}
                          onClick={() => {
                            setDeleteError("");
                            setDeleteTarget(proj);
                          }}
                        >
                          <TrashIcon size={12} />
                          <span>{t("studio.deleteProject")}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {modalNode}

      {deleteTarget && (
        <Modal
          open
          onClose={() => !deleting && setDeleteTarget(null)}
          labelledBy="studio-delete-title"
        >
          <h2 id="studio-delete-title">
            {t("studio.deleteTitle", { name: deleteTarget.name })}
          </h2>
          <p className="lead">{t("studio.deleteLead")}</p>
          <ErrorMsg text={deleteError} />
          <div className="actions">
            <button
              type="button"
              className={`btn btn-danger${deleting ? " is-loading" : ""}`}
              disabled={deleting}
              onClick={() => void handleDeleteConfirm()}
            >
              {deleting ? t("common.deleting") : t("common.delete")}
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </Modal>
      )}

      {timelineShareModal && (
        <Modal
          open
          onClose={() => setTimelineShareModal(null)}
          labelledBy="studio-share-timeline-title"
        >
          <h2 id="studio-share-timeline-title">
            Link share Timeline · {timelineShareModal.projectName}
          </h2>
          <p className="lead">
            Đã đóng gói {timelineShareModal.readyClips}/{timelineShareModal.totalClips} video trên Timeline (kèm ô chú thích tự lưu).
          </p>
          <input
            type="text"
            readOnly
            value={timelineShareModal.url}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Link share Timeline"
            style={{ width: "100%", marginBottom: 12 }}
          />
          <div className="actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                void navigator.clipboard?.writeText(timelineShareModal.url).then(
                  () => toast("Đã copy link share Timeline"),
                  () => toast("Không copy được tự động, hãy copy từ ô trên."),
                );
              }}
            >
              <LinkIcon size={13} />
              <span>Copy link</span>
            </button>
            <a
              href={timelineShareModal.url}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-ghost"
            >
              Mở Timeline
            </a>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setTimelineShareModal(null)}
            >
              Đóng
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
