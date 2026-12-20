import type { Muse4aiAccount } from "../../lib/muse4ai";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useHideMuseEmail } from "../../lib/useMuseEmailPreference";
import { useEffect, useMemo, useRef, useState } from "react";
import { type UsageReport } from "../../lib/api";
import { museConnectionInfo, museEmailOf, type MuseFleetSummary } from "../../lib/format";
import { MC_TAB_LABEL_KEY, useLang, type I18nKey } from "../../lib/i18n";
import { DEFAULT_STUDIO_TOOL_ID, STUDIO_TOOLS } from "../../lib/studioTools";
import { useTheme } from "../../lib/theme";
import type {
  ActiveRoom,
  ConsoleTab,
  Conversation,
  ConversationMode,
  Muse,
  Project,
  ProjectAgent,
} from "../../types";
import { MC_TABS } from "../../types";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LayersIcon,
  LogOutIcon,
  MessageIcon,
  MoonIcon,
  OverviewIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  SlidersIcon,
  StarIcon,
  SunIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { usageTone } from "../chat/UsageBar";
import { MarqueeText } from "../common/MarqueeText";
import { LangToggle } from "../common/ui";
import { NavigationLink } from "../common/NavigationLink";

const CONV_MODE_SHORT_KEY: Record<ConversationMode, I18nKey> = {
  muse_single: "convModeShort.muse_single",
  muse_group: "convModeShort.muse_group",
  openai: "convModeShort.openai",
  mixed: "convModeShort.mixed",
};

/** Mission Control submenu expansion persists across sessions ("1"/"0"), read
 * in the state initializer so the first paint never flashes. */
const MC_EXPANDED_KEY = "mr_mc_expanded";
const STUDIO_EXPANDED_KEY = "mr_studio_expanded";

function readMcExpandedPref(): boolean {
  try {
    return localStorage.getItem(MC_EXPANDED_KEY) !== "0";
  } catch {
    return true;
  }
}

function readStudioExpandedPref(): boolean {
  try {
    return localStorage.getItem(STUDIO_EXPANDED_KEY) !== "0";
  } catch {
    return true;
  }
}

/** Small SVG progress ring showing a muse's remaining AI quota (tone-colored
 * like UsageBar). Replaces the dot-live / "Live" badge in direct channels. */
function QuotaRing(props: { used: number | null; remaining?: number; museName: string }) {
  const { t } = useLang();
  const { used, museName } = props;
  const remaining = used === null ? 0 : Math.max(0, Math.min(100, Math.round(props.remaining ?? 100 - used)));
  const tone = used === null ? "idle" : usageTone(used);
  const radius = 6.4;
  const circ = 2 * Math.PI * radius;
  const dash = Math.max(0.6, (remaining / 100) * circ);
  const label = used === null ? t("sidebar.quotaUnknown", { name: museName }) : t("sidebar.quotaAria", { name: museName, remaining });
  return (
    <svg
      className={`quota-ring tone-${tone}`}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
    >
      <title>{label}</title>
      <circle
        className="quota-ring-track"
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        strokeWidth="2.4"
      />
      {remaining > 0 && (
        <circle
          className="quota-ring-fill"
          cx="8"
          cy="8"
          r={radius}
          fill="none"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeDasharray={`${dash} ${circ - dash}`}
          transform="rotate(-90 8 8)"
        />
      )}
    </svg>
  );
}

export function Sidebar(props: {
  isAdmin?: boolean;
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  projects: Project[];
  projectAgents: ProjectAgent[];
  conversations: Conversation[];
  /** conversation ids with fleet activity newer than the stored read cursor
   * (computed in App via lib/reads.ts); drives the unread dot + bold title */
  unreadConvIds: Set<string>;
  fleetSummary: Map<string, MuseFleetSummary>;
  /** latest AI-quota report per lowercase recipient (UsageBar source data) */
  usageReports: Map<string, UsageReport>;
  active: ActiveRoom;
  mobileOpen: boolean;
  /** desktop rail collapse (persisted in App via mr_rail_collapsed) */
  collapsed: boolean;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onSwitchRoom: (room: ActiveRoom) => void;
  onAddProject: () => void;
  onEditProject: (project: Project) => void;
  onNewConversation: (project: Project) => void;
  onLogout: () => void;
}) {
  const {
    muses,
    projects,
    projectAgents,
    conversations,
    unreadConvIds,
    fleetSummary,
    usageReports,
    active,
    mobileOpen,
    onCloseMobile,
  } = props;

  const [query, setQuery] = useState("");
  const [directExpanded, setDirectExpanded] = useState(() => {
    try { return localStorage.getItem("mr_direct_expanded") !== "0"; }
    catch { return true; }
  });
  const showDirectChannels = directExpanded || Boolean(query.trim());

  function toggleDirectExpanded() {
    const next = !directExpanded;
    setDirectExpanded(next);
    try { localStorage.setItem("mr_direct_expanded", next ? "1" : "0"); } catch { /* Storage may be unavailable. */ }
  }

  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => new Set());
  const [mcExpanded, setMcExpanded] = useState<boolean>(() => readMcExpandedPref());
  const [mcFlyoutOpen, setMcFlyoutOpen] = useState(false);
  const mcNode = useRef<HTMLDivElement>(null);
  const mcFlyoutTrigger = useRef<HTMLButtonElement>(null);
  const [studioExpanded, setStudioExpanded] = useState<boolean>(() => readStudioExpandedPref());
  const { theme, setTheme } = useTheme();
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const hideMuseEmail = useHideMuseEmail();

  const activeMcTab: ConsoleTab | null = active?.kind === "agents" ? active.tab : null;
  const activeStudioToolId: string | null = active?.kind === "studio" ? active.toolId : null;

  useEffect(() => {
    if (!props.collapsed) setMcFlyoutOpen(false);
  }, [props.collapsed]);

  useEffect(() => {
    if (!mcFlyoutOpen) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !mcNode.current?.contains(event.target)) {
        setMcFlyoutOpen(false);
      }
    }
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [mcFlyoutOpen]);

  function toggleMcExpanded() {
    setMcExpanded((cur) => {
      const next = !cur;
      try {
        localStorage.setItem(MC_EXPANDED_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  function expandMc() {
    setMcExpanded((cur) => {
      if (cur) return cur;
      try {
        localStorage.setItem(MC_EXPANDED_KEY, "1");
      } catch {
        // ignore
      }
      return true;
    });
  }

  function toggleStudioExpanded() {
    setStudioExpanded((cur) => {
      const next = !cur;
      try {
        localStorage.setItem(STUDIO_EXPANDED_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  function expandStudio() {
    setStudioExpanded((cur) => {
      if (cur) return cur;
      try {
        localStorage.setItem(STUDIO_EXPANDED_KEY, "1");
      } catch {
        // ignore
      }
      return true;
    });
  }

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseMobile();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileOpen, onCloseMobile]);

  const totalActiveJobs = useMemo(() => {
    let total = 0;
    for (const s of fleetSummary.values()) total += s.activeCount;
    return total;
  }, [fleetSummary]);

  const agentCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const pa of projectAgents) {
      map.set(pa.project_id, (map.get(pa.project_id) ?? 0) + 1);
    }
    return map;
  }, [projectAgents]);

  const convsByProject = useMemo(() => {
    const map = new Map<string, Conversation[]>();
    for (const c of conversations) {
      const list = map.get(c.project_id) ?? [];
      list.push(c);
      map.set(c.project_id, list);
    }
    return map;
  }, [conversations]);

  const q = query.trim().toLowerCase();

  const filteredProjects = useMemo(() => {
    if (!q) {
      return projects.map((p) => ({
        project: p,
        convs: convsByProject.get(p.id) ?? [],
      }));
    }
    const res: { project: Project; convs: Conversation[] }[] = [];
    for (const p of projects) {
      const allConvs = convsByProject.get(p.id) ?? [];
      const projMatches = p.name.toLowerCase().includes(q);
      const matchingConvs = allConvs.filter((c) => c.title.toLowerCase().includes(q));
      if (projMatches || matchingConvs.length > 0) {
        res.push({
          project: p,
          convs: projMatches ? allConvs : matchingConvs,
        });
      }
    }
    return res;
  }, [projects, convsByProject, q]);

  const filteredMuses = useMemo(() => {
    if (!q) return muses;
    return muses.filter((m) => {
      const email = museEmailOf(m, hideMuseEmail)?.toLowerCase() ?? "";
      return (
        m.name.toLowerCase().includes(q) ||
        m.recipient.toLowerCase().includes(q) ||
        email.includes(q)
      );
    });
  }, [muses, q, hideMuseEmail]);

  function selectRoom(room: ActiveRoom) {
    props.onSwitchRoom(room);
    onCloseMobile();
  }

  function toggleProjectExpand(projectId: string) {
    setCollapsedProjects((cur) => {
      const next = new Set(cur);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  function expandProject(projectId: string) {
    setCollapsedProjects((cur) => {
      if (!cur.has(projectId)) return cur;
      const next = new Set(cur);
      next.delete(projectId);
      return next;
    });
  }

  return (
    <>
      {mobileOpen && (
        <div
          className="drawer-scrim rail-scrim"
          aria-hidden="true"
          onClick={onCloseMobile}
        />
      )}
      <aside
        className={`rail${mobileOpen ? " mobile-open" : ""}`}
        aria-label={t("sidebar.navAria")}
      >
        <div className="rail-head">
          <div className="wordmark">
            <StarIcon size={18} />
            <span>Muse Relay</span>
          </div>
          <span className="grow" />
          <button
            type="button"
            className="btn-quiet rail-collapse-btn"
            onClick={props.onToggleCollapse}
            aria-expanded={!props.collapsed}
            title={props.collapsed ? t("sidebar.expandRail") : t("sidebar.collapseRail")}
            aria-label={props.collapsed ? t("sidebar.expandRail") : t("sidebar.collapseRail")}
          >
            {props.collapsed ? <ChevronRightIcon size={14} /> : <ChevronLeftIcon size={14} />}
          </button>
          <button
            type="button"
            className="btn-quiet rail-close"
            onClick={onCloseMobile}
            aria-label={t("sidebar.closeAria")}
          >
            <XIcon size={16} />
          </button>
        </div>

        <nav className="rail-top-nav" aria-label={t("sidebar.topNavAria")}>
          <NavigationLink
            room={{ kind: "overview" }}
            className={`rail-nav-item${active?.kind === "overview" ? " active" : ""}`}
            onClick={() => selectRoom({ kind: "overview" })}
            title={t("sidebar.overview")}
          >
            <OverviewIcon size={16} />
            <span className="nm">{t("sidebar.overview")}</span>
            {!props.m4aAccounts && totalActiveJobs > 0 && (
              <span
                className="rail-badge busy"
                title={t("sidebar.activeJobsTitle", { count: totalActiveJobs })}
              >
                {totalActiveJobs}
              </span>
            )}
          </NavigationLink>



          {/* Mission Control — expandable node (same chevron pattern as the
           * project tree) with one sub-item per section; the in-page tab bar
           * is gone, the sidebar drives the room entirely. */}
          {props.isAdmin && <div
            className="proj-node mc-node"
            ref={mcNode}
            onPointerLeave={() => {
              if (!mcNode.current?.querySelector(".proj-convs :focus")) setMcFlyoutOpen(false);
            }}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setMcFlyoutOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !mcFlyoutOpen) return;
              setMcFlyoutOpen(false);
              mcFlyoutTrigger.current?.focus();
              event.stopPropagation();
            }}
          >
            <div className={`proj-head${activeMcTab ? " active" : ""}`}>
              <button
                type="button"
                className="proj-chevron"
                aria-expanded={mcExpanded}
                aria-label={mcExpanded ? t("mc.collapseAria") : t("mc.expandAria")}
                title={mcExpanded ? t("mc.collapseAria") : t("mc.expandAria")}
                onClick={toggleMcExpanded}
              >
                {mcExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
              </button>
              <NavigationLink
                room={{ kind: "agents", tab: activeMcTab ?? "agents" }}
                className="proj-link mc-inline-trigger"
                onClick={() => {
                  expandMc();
                  selectRoom({ kind: "agents", tab: activeMcTab ?? "agents" });
                }}
                title={t("sidebar.agents")}
              >
                <SlidersIcon size={14} className="proj-icon" />
                <span className="nm">{t("sidebar.agents")}</span>
              </NavigationLink>
              <button
                type="button"
                ref={mcFlyoutTrigger}
                className="proj-link mc-flyout-trigger"
                aria-label={t("sidebar.agents")}
                aria-expanded={mcFlyoutOpen}
                title={t("sidebar.agents")}
                onPointerEnter={(event) => {
                  if (event.pointerType === "mouse") setMcFlyoutOpen(true);
                }}
                onClick={() => setMcFlyoutOpen(true)}
              >
                <SlidersIcon size={14} className="proj-icon" />
              </button>
            </div>
            {(mcExpanded || mcFlyoutOpen) && (
              <div
                className={`proj-convs${mcExpanded ? " mc-inline-open" : ""}${mcFlyoutOpen ? " mc-flyout-open" : ""}`}
                role="group"
                aria-label={t("mc.aria")}
              >
                {MC_TABS.map((tab) => {
                  const isTabActive =
                    activeMcTab === tab ||
                    (tab === "agents" && activeMcTab === "migrations") ||
                    (tab === "keys" && activeMcTab === "docs");
                  return (
                    <NavigationLink
                      key={tab}
                      room={{ kind: "agents", tab }}
                      className={`conv-nav-item${isTabActive ? " active" : ""}`}
                      onClick={() => {
                        if (mcFlyoutOpen) mcFlyoutTrigger.current?.focus();
                        setMcFlyoutOpen(false);
                        selectRoom({ kind: "agents", tab });
                      }}
                      title={t(MC_TAB_LABEL_KEY[tab])}
                    >
                      <span className="nm">{t(MC_TAB_LABEL_KEY[tab])}</span>
                    </NavigationLink>
                  );
                })}
                <NavigationLink
                  room={{ kind: "settings" }}
                  className={`conv-nav-item${active?.kind === "settings" ? " active" : ""}`}
                  onClick={() => {
                    if (mcFlyoutOpen) mcFlyoutTrigger.current?.focus();
                    setMcFlyoutOpen(false);
                    selectRoom({ kind: "settings" });
                  }}
                  title={t("sidebar.settings")}
                >
                  <span className="nm">{t("sidebar.settings")}</span>
                </NavigationLink>
              </div>
            )}
          </div>}

          <div className="proj-node">
            <div className={`proj-head${activeStudioToolId || active?.kind === "office" ? " active" : ""}`}>
              <button
                type="button"
                className="proj-chevron"
                aria-expanded={studioExpanded}
                aria-label={studioExpanded ? t("studio.collapseAria") : t("studio.expandAria")}
                title={studioExpanded ? t("studio.collapseAria") : t("studio.expandAria")}
                onClick={toggleStudioExpanded}
              >
                {studioExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
              </button>
              <NavigationLink
                room={
                  active?.kind === "office"
                    ? { kind: "office" }
                    : { kind: "studio", toolId: activeStudioToolId ?? DEFAULT_STUDIO_TOOL_ID }
                }
                className="proj-link"
                onClick={() => {
                  expandStudio();
                  selectRoom(
                    active?.kind === "office"
                      ? { kind: "office" }
                      : {
                          kind: "studio",
                          toolId: activeStudioToolId ?? DEFAULT_STUDIO_TOOL_ID,
                        },
                  );
                }}
                title={t("sidebar.studio")}
              >
                <WandIcon size={14} className="proj-icon" />
                <span className="nm">{t("sidebar.studio")}</span>
              </NavigationLink>
            </div>
            {studioExpanded && (
              <div className="proj-convs" role="group" aria-label={t("studio.aria")}>
                <NavigationLink
                  room={{ kind: "office" }}
                  className={`conv-nav-item${active?.kind === "office" ? " active" : ""}`}
                  onClick={() => selectRoom({ kind: "office" })}
                  title={t("office3d.title")}
                >
                  <span className="nm">{t("office3d.title")}</span>
                </NavigationLink>
                {STUDIO_TOOLS.map((tool) => (
                  <NavigationLink
                    key={tool.id}
                    room={{ kind: "studio", toolId: tool.id }}
                    className={`conv-nav-item${activeStudioToolId === tool.id ? " active" : ""}`}
                    onClick={() => selectRoom({ kind: "studio", toolId: tool.id })}
                    title={tool.name}
                  >
                    <span className="nm">{tool.name}</span>
                    <span className="conv-nav-hint">{tool.versionBadge}</span>
                  </NavigationLink>
                ))}
              </div>
            )}
          </div>
        </nav>

        <div className="rail-search">
          <SearchIcon size={14} className="rail-search-icon" />
          <input
            type="search"
            value={query}
            placeholder={t("sidebar.searchPlaceholder")}
            aria-label={t("sidebar.searchAria")}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="rail-search-clear"
              onClick={() => setQuery("")}
              aria-label={t("sidebar.clearSearchAria")}
            >
              <XIcon size={13} />
            </button>
          )}
        </div>

        <div className="rail-scroll">
          {/* Project-Centric Tree */}
          <nav className="rail-section" aria-label={t("sidebar.projectsAria")}>
            <div className="rail-label-row">
              <span className="rail-label">
                {t("sidebar.projectsLabel", { count: projects.length })}
              </span>
              <button
                type="button"
                className="rail-add-icon"
                onClick={() => {
                  onCloseMobile();
                  props.onAddProject();
                }}
                title={t("sidebar.newProject")}
                aria-label={t("sidebar.newProject")}
              >
                <PlusIcon size={14} />
              </button>
            </div>

            <div className="proj-tree">
              {filteredProjects.map(({ project, convs }) => {
                const isProjActive =
                  active?.kind === "project" && active.projectId === project.id;
                const hasActiveConv =
                  active?.kind === "conversation" && active.projectId === project.id;
                const isExpanded =
                  Boolean(q) || hasActiveConv || !collapsedProjects.has(project.id);
                const agentCount = agentCountByProject.get(project.id) ?? 0;

                return (
                  <div key={project.id} className="proj-node">
                    <div className={`proj-head${isProjActive ? " active" : ""}`}>
                      <button
                        type="button"
                        className="proj-chevron"
                        aria-expanded={isExpanded}
                        aria-label={
                          isExpanded
                            ? t("sidebar.collapseProj", { name: project.name })
                            : t("sidebar.expandProj", { name: project.name })
                        }
                        onClick={() => toggleProjectExpand(project.id)}
                      >
                        {isExpanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                      </button>

                      <NavigationLink
                        room={{ kind: "project", projectId: project.id }}
                        className="proj-link"
                        onClick={() => {
                          expandProject(project.id);
                          selectRoom({ kind: "project", projectId: project.id });
                        }}
                        title={project.name}
                      >
                        <LayersIcon size={14} className="proj-icon" />
                        <span className="nm">
                          <MarqueeText text={project.name} />
                        </span>
                        <span
                          className="rail-badge"
                          title={t("sidebar.agentsInProj", { count: agentCount })}
                        >
                          {agentCount}
                        </span>
                      </NavigationLink>

                      <div className="proj-quick-actions">
                        <button
                          type="button"
                          className="proj-action-btn"
                          title={t("sidebar.newConv")}
                          aria-label={t("sidebar.newConvIn", { name: project.name })}
                          onClick={() => {
                            onCloseMobile();
                            props.onNewConversation(project);
                          }}
                        >
                          <PlusIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="proj-action-btn"
                          title={t("sidebar.projSettings")}
                          aria-label={t("sidebar.projSettingsOf", { name: project.name })}
                          onClick={() => {
                            onCloseMobile();
                            props.onEditProject(project);
                          }}
                        >
                          <SettingsIcon size={12} />
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="proj-convs">
                        {convs.length === 0 ? (
                          <span className="proj-conv-empty">{t("sidebar.noConvs")}</span>
                        ) : (
                          convs.map((c) => {
                            const isConvActive =
                              active?.kind === "conversation" &&
                              active.conversationId === c.id;
                            // Unread dot: accent dot ahead of the name + bold
                            // title. Independent of the busy job badge (that
                            // one tracks running jobs; the dot tracks read
                            // state — both can show at once). The open
                            // conversation is always read by render time
                            // (App markRead clears its id from the set).
                            const isConvUnread = unreadConvIds.has(c.id);
                            return (
                              <NavigationLink
                                key={c.id}
                                room={{ kind: "conversation", projectId: project.id, conversationId: c.id }}
                                className={`conv-nav-item${isConvActive ? " active" : ""}${
                                  isConvUnread ? " unread" : ""
                                }`}
                                onClick={() =>
                                  selectRoom({
                                    kind: "conversation",
                                    projectId: project.id,
                                    conversationId: c.id,
                                  })
                                }
                                title={
                                  isConvUnread
                                    ? `${c.title} — ${t("sidebar.unreadAria")}`
                                    : c.title
                                }
                                aria-label={
                                  isConvUnread
                                    ? `${c.title} — ${t("sidebar.unreadAria")}`
                                    : undefined
                                }
                              >
                                {isConvUnread && (
                                  <span className="conv-unread-dot" aria-hidden="true" />
                                )}
                                <MessageIcon size={12} className="conv-nav-icon" />
                                <span className="nm">
                                  <MarqueeText text={c.title} />
                                </span>
                                <span className="conv-nav-hint">
                                  {t(CONV_MODE_SHORT_KEY[c.mode])} · {c.participants.length}
                                </span>
                              </NavigationLink>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {filteredProjects.length === 0 && (
                <span className="rail-empty">
                  {projects.length === 0
                    ? t("sidebar.noProjects")
                    : t("sidebar.noMatchingProjects")}
                </span>
              )}
            </div>
          </nav>

          {/* Direct 1:1 Muse Channels */}
          <nav className="rail-section" aria-label={t("sidebar.directAria")}>
            <div className="rail-label-row">
              <button
                type="button"
                className="rail-direct-toggle"
                aria-expanded={showDirectChannels}
                aria-controls="sidebar-direct-channels"
                onClick={toggleDirectExpanded}
              >
                {showDirectChannels ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
                <span className="rail-label">{t("sidebar.directLabel", { count: props.m4aAccounts?.length ?? muses.length })}</span>
              </button>
            </div>

            <div id="sidebar-direct-channels" className="rail-rooms" hidden={!showDirectChannels}>
              {props.m4aAccounts?.filter((account) => !q || account.alias.toLowerCase().includes(q)).map((account) => (
                <NavigationLink key={account.id}
                  room={{ kind: "m4a", accountId: account.id }}
                  className={`room${active?.kind === "m4a" && active.accountId === account.id ? " active" : ""}`}
                  onClick={() => selectRoom({ kind: "m4a", accountId: account.id })}
                  title={account.alias}>
                  <span className="room-quota">
                    <QuotaRing used={account.quota?.weekly_used_percent ?? null} museName={account.alias} />
                  </span>
                  <span className="nm"><MarqueeText text={account.alias} /></span>
                </NavigationLink>
              ))}
              {props.m4aAccounts?.length === 0 && <span className="rail-empty">
                {lang === "vi" ? "Chưa có tài khoản Muse4AI" : "No Muse4AI accounts"}
              </span>}
              {!props.m4aAccounts && filteredMuses.map((m) => {
                const isMuseActive =
                  active?.kind === "muse" && active.recipient === m.recipient;
                const conn = museConnectionInfo(m, lang, now);
                const summary = fleetSummary.get(m.recipient);
                const activeJobs = summary?.activeCount ?? 0;
                const email = museEmailOf(m, hideMuseEmail);
                const report = usageReports.get(m.recipient.toLowerCase()) ?? null;

                return (
                  <NavigationLink
                    key={m.recipient}
                    room={{ kind: "muse", recipient: m.recipient }}
                    className={`room${isMuseActive ? " active" : ""}`}
                    onClick={() => selectRoom({ kind: "muse", recipient: m.recipient })}
                    title={`${m.name}${email ? ` (${email})` : ""} · ${conn.label} (${conn.detail})`}
                  >
                    {(report || activeJobs > 0) && (
                      <span className={`room-quota${report ? "" : " room-quota-no-report"}`}>
                        {report && <QuotaRing used={report.weeklyUsedPercent} remaining={report.weeklyRemainingPercent} museName={m.name} />}
                        {activeJobs > 0 && (
                          <span
                            className="room-quota-jobs"
                            aria-label={t("sidebar.activeJobsTitle", { count: activeJobs })}
                          >
                            {activeJobs}
                          </span>
                        )}
                      </span>
                    )}
                    <span className="room-meta">
                      <span className="nm">
                        <MarqueeText text={m.name} />
                      </span>
                      {email && (
                        <span className="room-sub">
                          <MarqueeText text={email} />
                        </span>
                      )}
                    </span>
                    {activeJobs > 0 ? (
                      <span
                        className="rail-badge busy"
                        title={t("sidebar.activeJobsTitle", { count: activeJobs })}
                      >
                        {activeJobs}
                      </span>
                    ) : (
                      /* text status badge — visible in EVERY state (live
                       * included), right of the muse name; no dot attached */
                      <span className={`rail-direct-badge state-${conn.state}`}>
                        {conn.shortLabel}
                      </span>
                    )}
                  </NavigationLink>
                );
              })}

              {!props.m4aAccounts && filteredMuses.length === 0 && (
                <span className="rail-empty">
                  {muses.length === 0 ? t("sidebar.noMuses") : t("sidebar.noMatchingMuses")}
                </span>
              )}
            </div>
          </nav>
        </div>

        <div className="rail-foot">
          <div className="rail-controls-row">
            <div className="theme-toggle" role="radiogroup" aria-label={t("sidebar.themeAria")}>
              <button
                type="button"
                role="radio"
                aria-checked={theme === "dark"}
                className={`theme-opt${theme === "dark" ? " on" : ""}`}
                onClick={() => setTheme("dark")}
                title={t("login.dark")}
                aria-label={t("login.dark")}
              >
                <MoonIcon size={13} />
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={theme === "light"}
                className={`theme-opt${theme === "light" ? " on" : ""}`}
                onClick={() => setTheme("light")}
                title={t("login.light")}
                aria-label={t("login.light")}
              >
                <SunIcon size={13} />
              </button>
            </div>
            <LangToggle compact />
            <button
              type="button"
              className="btn-quiet btn-logout"
              onClick={props.onLogout}
              title={t("sidebar.logout")}
              aria-label={t("sidebar.logout")}
            >
              <LogOutIcon size={14} />
            </button>
          </div>
        </div>
        {import.meta.env.VITE_BUILD_COMMIT_LABEL && (
          <footer className="rail-build-label" title={import.meta.env.VITE_BUILD_COMMIT_LABEL}>
            {import.meta.env.VITE_BUILD_COMMIT_LABEL}
          </footer>
        )}
      </aside>
    </>
  );
}
