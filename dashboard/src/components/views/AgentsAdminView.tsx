import { fmtTimeWithAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useHideMuseEmail } from "../../lib/useMuseEmailPreference";
import { museEmailOf } from "../../lib/format";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchCommandStates,
  fetchUsageReports,
  fetchWatcherReports,
  resetMuseGenerationCounters,
  sendUsageRequest,
  sendVersionRequest,
  sendWatcherRequest,
  testOpenAIAgentConnection,
  type RelayCommandKind,
  type RelayCommandState,
  type UsageReport,
  type WatcherReportEntry,
} from "../../lib/api";
import {
  fmtFullTime,
  fmtRelativeAge,
  fmtTime,
  initialsOf,
  museConnectionInfo,
  type MuseFleetSummary,
} from "../../lib/format";
import { useLang } from "../../lib/i18n";
import type { Muse, OpenAIAgent, ProjectAgent } from "../../types";
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  EditIcon,
  FileTextIcon,
  ImageIcon,
  KeyIcon,
  MessageIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StarIcon,
  TrashIcon,
  VideoIcon,
  XIcon,
} from "../common/Icons";
import { DeleteDialog, EditDialog, RotateDialog } from "../modals/MuseManage";
import { ImageAgentTestDialog } from "../image/ImageAgentTestDialog";
import { isImageAgent,useImageText } from "../../lib/imageAgents";
import { DeleteOpenAIDialog, OpenAIAgentModal } from "../modals/OpenAIAgentModal";
import { Chip, copyText, toast } from "../common/ui";
import { UsageBar } from "../chat/UsageBar";

type AgentFilter = "all" | "muse" | "openai";

interface ConnectionTestState {
  testing: boolean;
  ok?: boolean;
  latencyMs?: number;
  reply?: string;
  error?: string;
}

function truncateUuid(uuid: string): string {
  if (uuid.length <= 14) return uuid;
  return `${uuid.slice(0, 8)}…${uuid.slice(-4)}`;
}

const WATCHER_MSG_KEYS = [
  "0_exception",
  "1_pending",
  "2_processing",
  "3_responded",
  "4_failed",
  "inbox_held",
] as const;

const WATCHER_STATE_KEYS = [
  "booting",
  "idle",
  "processing",
  "stuck",
  "gone",
  "done",
] as const;

function WatcherSummary({
  entry,
  compact = false,
}: {
  entry: WatcherReportEntry | null;
  compact?: boolean;
}) {
  const { lang, t } = useLang();
  if (!entry) {
    return <span className="watcher-empty">{t("watcher.noData")}</span>;
  }
  const { report, resultAt } = entry;
  const sections: Array<{
    label: string;
    total: number;
    items: Array<{ key: string; count: number; warn: boolean; busy: boolean }>;
  }> = [
    {
      label: t("watcher.messages"),
      total: report.messages.total,
      items: WATCHER_MSG_KEYS.map((k) => ({
        key: k,
        count: report.messages[k],
        warn: k === "0_exception" || k === "4_failed" || k === "inbox_held",
        busy: k === "2_processing" || k === "1_pending",
      })),
    },
    {
      label: t("watcher.runners"),
      total: report.runners.total,
      items: WATCHER_STATE_KEYS.map((k) => ({
        key: k,
        count: report.runners[k],
        warn: k === "stuck" || k === "gone",
        busy: k === "processing" || k === "booting",
      })),
    },
    {
      label: t("watcher.workers"),
      total: report.workers.total,
      items: WATCHER_STATE_KEYS.map((k) => ({
        key: k,
        count: report.workers[k],
        warn: k === "stuck" || k === "gone",
        busy: k === "processing" || k === "booting",
      })),
    },
  ];

  return (
    <div
      className={`watcher-summary${compact ? " is-compact" : ""}`}
      title={resultAt ? fmtFullTime(resultAt, lang) : undefined}
    >
      {sections.map((sec) => {
        const visibleItems = compact ? sec.items.filter((i) => i.count > 0) : sec.items;
        return (
          <div key={sec.label} className="watcher-section-row">
            <span className="watcher-section-label">{sec.label}</span>
            <span className="watcher-pill is-total">
              {t("watcher.total", { total: sec.total })}
            </span>
            {visibleItems.map((it) => (
              <span
                key={it.key}
                className={`watcher-pill${
                  it.count > 0
                    ? it.warn
                      ? " is-warn"
                      : it.busy
                        ? " is-busy"
                        : " is-nonzero"
                    : " is-zero"
                }`}
              >
                {it.key}: {it.count}
              </span>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function AgentsAdminView(props: {
  muses: Muse[];
  openAIOnly?: boolean;
  renderM4aAgents?: (view: "cards" | "table", query: string) => React.ReactNode;
  openaiAgents: OpenAIAgent[];
  projectAgents: ProjectAgent[];
  fleetSummary: Map<string, MuseFleetSummary>;
  onRefresh: () => void;
  onAddMuse?: () => void;
  onOpenMuseGuide?: (muse: Muse) => void;
  onAddOpenAI?: () => void;
  onOpenMuseRoom?: (recipient: string) => void;
  onMuseUpdated?: (
    recipient: string,
    patch: {
      name?: string;
      email_owner?: string | null;
      cap_chat?: boolean;
      cap_image?: boolean;
      cap_video?: boolean;
    },
  ) => void;
  onMuseRotated?: () => void;
  onMuseDeleted?: (recipient: string) => void;
  onOpenAIChanged: () => void;
}) {
  const { muses, openaiAgents, projectAgents, fleetSummary } = props;
  const { lang, t } = useLang();
  const x=useImageText();
  const [imageTest,setImageTest]=useState<OpenAIAgent|null>(null);
  const now = useDashboardClock();
  const hideMuseEmail = useHideMuseEmail();
  const [filter, setFilter] = useState<AgentFilter>("all");
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<"cards" | "table">(() => {
    try { return localStorage.getItem("agents-view-mode") === "table" ? "table" : "cards"; }
    catch { return "cards"; }
  });

  function changeViewMode(mode: "cards" | "table") {
    setViewMode(mode);
    try { localStorage.setItem("agents-view-mode", mode); } catch { /* Storage may be unavailable. */ }
  }

  // Muse dialogs
  const [museAction, setMuseAction] = useState<{
    muse: Muse;
    kind: "edit" | "rotate" | "delete";
  } | null>(null);

  // OpenAI dialogs
  const [oaiModal, setOaiModal] = useState<{ open: boolean; agent: OpenAIAgent | null }>({
    open: false,
    agent: null,
  });
  const [oaiDelete, setOaiDelete] = useState<OpenAIAgent | null>(null);

  // Per-agent connection test state
  const [testResults, setTestResults] = useState<Record<string, ConnectionTestState>>({});

  // v9 AI usage quota reports, keyed by lowercase muse recipient.
  const [usageReports, setUsageReports] = useState<Map<string, UsageReport>>(new Map());
  // RELAY-210 /watcher reports, keyed by lowercase muse recipient.
  const [watcherReports, setWatcherReports] = useState<Map<string, WatcherReportEntry>>(new Map());
  // Latest /usage, /version & /watcher command states per lowercase muse recipient.
  const [commandStates, setCommandStates] = useState<
    Map<string, Partial<Record<RelayCommandKind, RelayCommandState>>>
  >(new Map());
  const [optimisticCommands, setOptimisticCommands] = useState<
    Record<string, { phase: "submitting" | "pending"; sentAtMs: number }>
  >({});
  const [resettingCounters, setResettingCounters] = useState<Record<string, boolean>>({});
  const [counterResetErrors, setCounterResetErrors] = useState<Record<string, string>>({});
  const [counterOverrides, setCounterOverrides] = useState<
    Record<
      string,
      {
        gen_image_count: number;
        gen_video_count: number;
        gen_counter_reset_at: string | null;
      }
    >
  >({});
  const optimisticRef = useRef(optimisticCommands);
  optimisticRef.current = optimisticCommands;
  const submittingCommandsRef = useRef<Set<string>>(new Set());
  const prevActiveRef = useRef<Set<string>>(new Set());
  const onRefreshRef = useRef(props.onRefresh);
  onRefreshRef.current = props.onRefresh;

  useEffect(() => {
    setCounterOverrides({});
  }, [muses]);

  async function handleResetCounters(m: Muse) {
    const recKey = m.recipient.toLowerCase();
    if (resettingCounters[recKey]) return;
    if (!window.confirm(t("agents.genCountersResetConfirm", { name: m.name }))) {
      return;
    }

    setResettingCounters((cur) => ({ ...cur, [recKey]: true }));
    setCounterResetErrors((cur) => {
      if (!(recKey in cur)) return cur;
      const next = { ...cur };
      delete next[recKey];
      return next;
    });

    const { data, error } = await resetMuseGenerationCounters(m.recipient);
    setResettingCounters((cur) => {
      const next = { ...cur };
      delete next[recKey];
      return next;
    });

    if (error || !data) {
      const errMsg = t("agents.genCountersResetErr", {
        err: error ?? "unknown_error",
      });
      setCounterResetErrors((cur) => ({ ...cur, [recKey]: errMsg }));
      toast(errMsg);
      return;
    }

    setCounterOverrides((cur) => ({
      ...cur,
      [recKey]: {
        gen_image_count: data.gen_image_count ?? 0,
        gen_video_count: data.gen_video_count ?? 0,
        gen_counter_reset_at: data.gen_counter_reset_at ?? null,
      },
    }));
    toast(t("agents.genCountersResetDone", { name: m.name }));
    onRefreshRef.current();
  }

  function getMuseCounts(m: Muse): {
    imageCount: number;
    videoCount: number;
    resetAt: string | null;
  } {
    const over = counterOverrides[m.recipient.toLowerCase()];
    return {
      imageCount: over ? over.gen_image_count : Number(m.gen_image_count ?? 0),
      videoCount: over ? over.gen_video_count : Number(m.gen_video_count ?? 0),
      resetAt: over ? over.gen_counter_reset_at : (m.gen_counter_reset_at ?? null),
    };
  }

  const loadUsage = useCallback(async () => {
    const { reports, error } = await fetchUsageReports();
    if (!error) setUsageReports(reports);
  }, []);

  const loadWatcher = useCallback(async () => {
    const { reports, error } = await fetchWatcherReports();
    if (!error) setWatcherReports(reports);
  }, []);

  const loadCommandStates = useCallback(async () => {
    const { states, error } = await fetchCommandStates();
    if (error) return;
    setCommandStates(states);

    const nextActive = new Set<string>();
    let usageCompleted = false;
    let versionCompleted = false;
    let watcherCompleted = false;

    for (const [recipientKey, cmds] of states.entries()) {
      for (const cmd of ["usage", "version", "watcher"] as const) {
        const st = cmds[cmd]?.status;
        const k = `${recipientKey}:${cmd}`;
        if (st === "pending" || st === "processing") {
          nextActive.add(k);
        } else if (prevActiveRef.current.has(k) && st === "done") {
          if (cmd === "usage") usageCompleted = true;
          if (cmd === "version") versionCompleted = true;
          if (cmd === "watcher") watcherCompleted = true;
        }
      }
    }

    const now = Date.now();
    const toDrop = new Set<string>();
    for (const [k, entry] of Object.entries(optimisticRef.current)) {
      if (entry.phase !== "pending") continue;
      const sep = k.lastIndexOf(":");
      const r = sep >= 0 ? k.slice(0, sep) : k;
      const c = (sep >= 0 ? k.slice(sep + 1) : "usage") as RelayCommandKind;
      const row = states.get(r)?.[c];
      const rowMs = row?.createdAt ? Date.parse(row.createdAt) : NaN;
      const confirmedActive = row?.status === "pending" || row?.status === "processing";
      const confirmedNewDone = Number.isFinite(rowMs) && rowMs >= entry.sentAtMs - 5000;
      const timedOut = now - entry.sentAtMs > 30_000;
      if (confirmedNewDone && row?.status === "done") {
        if (c === "usage") usageCompleted = true;
        if (c === "version") versionCompleted = true;
        if (c === "watcher") watcherCompleted = true;
      }
      if (confirmedActive || confirmedNewDone || timedOut) {
        toDrop.add(k);
      }
    }

    if (toDrop.size > 0) {
      setOptimisticCommands((cur) => {
        let changed = false;
        const next = { ...cur };
        for (const k of toDrop) {
          if (k in next) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : cur;
      });
    }

    prevActiveRef.current = nextActive;
    if (usageCompleted) void loadUsage();
    if (versionCompleted) onRefreshRef.current();
    if (watcherCompleted) void loadWatcher();
  }, [loadUsage, loadWatcher]);

  const hasActiveCommand = useMemo(() => {
    if (Object.keys(optimisticCommands).length > 0) return true;
    for (const cmds of commandStates.values()) {
      if (
        cmds.usage?.status === "pending" ||
        cmds.usage?.status === "processing" ||
        cmds.version?.status === "pending" ||
        cmds.version?.status === "processing" ||
        cmds.watcher?.status === "pending" ||
        cmds.watcher?.status === "processing"
      ) {
        return true;
      }
    }
    return false;
  }, [commandStates, optimisticCommands]);

  useEffect(() => {
    if (props.openAIOnly) return;
    void loadUsage();
    void loadWatcher();
    void loadCommandStates();
  }, [loadUsage, loadWatcher, loadCommandStates, props.openAIOnly]);

  useEffect(() => {
    if (props.openAIOnly) return;
    const intervalMs = hasActiveCommand ? 3500 : 15000;
    const tmr = window.setInterval(() => {
      void loadCommandStates();
      if (!hasActiveCommand) {
        void loadUsage();
        void loadWatcher();
      }
    }, intervalMs);
    return () => window.clearInterval(tmr);
  }, [hasActiveCommand, loadCommandStates, loadUsage, loadWatcher, props.openAIOnly]);

  function getCommandBusyState(
    recipient: string,
    cmd: RelayCommandKind,
  ): "submitting" | "pending" | "processing" | null {
    const key = recipient.toLowerCase();
    const keyCmd = `${key}:${cmd}`;
    const opt = optimisticCommands[keyCmd];
    if (opt) return opt.phase;
    const st = commandStates.get(key)?.[cmd]?.status;
    if (st === "pending" || st === "processing") return st;
    return null;
  }

  async function requestCommand(recipient: string, cmd: RelayCommandKind) {
    const key = recipient.toLowerCase();
    const keyCmd = `${key}:${cmd}`;
    if (submittingCommandsRef.current.has(keyCmd)) return;
    if (getCommandBusyState(recipient, cmd)) return;

    submittingCommandsRef.current.add(keyCmd);
    setOptimisticCommands((cur) => ({
      ...cur,
      [keyCmd]: { phase: "submitting", sentAtMs: Date.now() },
    }));

    const { error } =
      cmd === "usage"
        ? await sendUsageRequest(recipient)
        : cmd === "watcher"
          ? await sendWatcherRequest(recipient)
          : await sendVersionRequest(recipient);

    submittingCommandsRef.current.delete(keyCmd);

    if (error) {
      setOptimisticCommands((cur) => {
        const next = { ...cur };
        delete next[keyCmd];
        return next;
      });
      toast(t("common.errorPrefix", { err: error }));
      return;
    }

    setOptimisticCommands((cur) => ({
      ...cur,
      [keyCmd]: { phase: "pending", sentAtMs: Date.now() },
    }));
    toast(t(cmd === "usage" ? "usage.sent" : cmd === "watcher" ? "watcher.sent" : "version.sent"));
    void loadCommandStates();
  }

  // Count how many projects each agent is assigned to
  const projectCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const pa of projectAgents) {
      const k = `${pa.agent_kind}:${pa.agent_ref}`;
      map.set(k, (map.get(k) ?? 0) + 1);
    }
    return map;
  }, [projectAgents]);

  // Fleet KPI metrics
  const fleetMetrics = useMemo(() => {
    let live = 0;
    let sleeping = 0;
    let notSetup = 0;
    let reconnecting = 0;
    let offline = 0;

    for (const m of muses) {
      const c = museConnectionInfo(m, lang, now);
      if (c.state === "live") live++;
      else if (c.state === "sleeping") sleeping++;
      else if (c.state === "not_setup") notSetup++;
      else if (c.state === "reconnecting") reconnecting++;
      else offline++;
    }

    let testedOk = 0;
    for (const a of openaiAgents) {
      if (testResults[a.id]?.ok) testedOk++;
    }

    return {
      live,
      sleeping,
      activeTotal: live + sleeping,
      pendingOrOffline: notSetup + reconnecting + offline,
      notSetup: notSetup + reconnecting,
      offline,
      testedOk,
    };
  }, [muses, openaiAgents, testResults, lang, now]);

  const q = query.trim().toLowerCase();

  const filteredMuses = useMemo(() => {
    if (filter === "openai") return [];
    if (!q) return muses;
    return muses.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.recipient.toLowerCase().includes(q) ||
        (museEmailOf(m, hideMuseEmail) ?? "").toLowerCase().includes(q),
    );
  }, [muses, filter, q, hideMuseEmail]);

  const filteredOpenAI = useMemo(() => {
    if (filter === "muse") return [];
    if (!q) return openaiAgents;
    return openaiAgents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.model.toLowerCase().includes(q) ||
        a.base_url.toLowerCase().includes(q) ||
        a.system_prompt.toLowerCase().includes(q),
    );
  }, [openaiAgents, filter, q]);

  async function runConnectionTest(agent: OpenAIAgent) {
    if(isImageAgent(agent)){setImageTest(agent);return;}
    setTestResults((cur) => ({ ...cur, [agent.id]: { testing: true } }));
    const res = await testOpenAIAgentConnection(agent);
    setTestResults((cur) => ({
      ...cur,
      [agent.id]: {
        testing: false,
        ok: res.ok,
        latencyMs: res.latencyMs,
        reply: res.reply,
        error: res.error,
      },
    }));
  }

  const totalCount = muses.length + openaiAgents.length;
  const visibleCount = filteredMuses.length + filteredOpenAI.length;

  return (
    <section className="admin-pane fade" aria-label={t("agents.aria")}>
      <div className="overview-scroll">
        {/* Top 4-Card Fleet Summary Strip */}
        {!props.openAIOnly && <div className="admin-kpi-grid">
          <div className="admin-kpi-card">
            <span className="admin-kpi-label">{t("agents.kpiTotal")}</span>
            <strong className="admin-kpi-value">{totalCount}</strong>
            <span className="admin-kpi-sub">
              {t("agents.kpiTotalSub", { muses: muses.length, openai: openaiAgents.length })}
            </span>
          </div>
          <div className="admin-kpi-card tone-ok">
            <span className="admin-kpi-label">{t("agents.kpiLive")}</span>
            <strong className="admin-kpi-value">{fleetMetrics.activeTotal}</strong>
            <span className="admin-kpi-sub">
              {fleetMetrics.sleeping > 0
                ? t("agents.kpiLiveSubSplit", {
                    live: fleetMetrics.live,
                    sleeping: fleetMetrics.sleeping,
                  })
                : t("agents.kpiLiveSub")}
            </span>
          </div>
          <div className="admin-kpi-card tone-wait">
            <span className="admin-kpi-label">{t("agents.kpiPendingOffline")}</span>
            <strong className="admin-kpi-value">{fleetMetrics.pendingOrOffline}</strong>
            <span className="admin-kpi-sub">
              {t("agents.kpiPendingOfflineSub", {
                notSetup: fleetMetrics.notSetup,
                offline: fleetMetrics.offline,
              })}
            </span>
          </div>
          <div className="admin-kpi-card tone-busy">
            <span className="admin-kpi-label">{t("agents.kpiOpenAI")}</span>
            <strong className="admin-kpi-value">{openaiAgents.length}</strong>
            <span className="admin-kpi-sub">
              {fleetMetrics.testedOk > 0
                ? t("agents.kpiOpenAITested", { ok: fleetMetrics.testedOk })
                : t("agents.kpiOpenAISub")}
            </span>
          </div>
        </div>}

        {/* Refined Segmented Toolbar */}
        <div className="admin-toolbar">
          {!props.openAIOnly && <div className="filter-bar" role="tablist" aria-label={t("agents.filterAria")}>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "all"}
              className={`filter-bar-tab${filter === "all" ? " on" : ""}`}
              onClick={() => setFilter("all")}
            >
              <span>{t("agents.filterAll")}</span>
              <span className="filter-bar-count">{totalCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "muse"}
              className={`filter-bar-tab${filter === "muse" ? " on" : ""}`}
              onClick={() => setFilter("muse")}
            >
              <span>{t("agents.filterMuse")}</span>
              <span className="filter-bar-count">{muses.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === "openai"}
              className={`filter-bar-tab${filter === "openai" ? " on" : ""}`}
              onClick={() => setFilter("openai")}
            >
              <span>{t("agents.filterOpenAI")}</span>
              <span className="filter-bar-count">{openaiAgents.length}</span>
            </button>
          </div>}

          <div className="filter-bar" role="group" aria-label={t("agents.viewMode")}>
            {(["cards", "table"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className={`filter-bar-tab${viewMode === mode ? " on" : ""}`}
                aria-pressed={viewMode === mode}
                onClick={() => changeViewMode(mode)}
              >
                {t(mode === "cards" ? "agents.viewCards" : "agents.viewTable")}
              </button>
            ))}
          </div>

          <div className="admin-search">
            <SearchIcon size={14} className="admin-search-icon" />
            <input
              type="search"
              value={query}
              placeholder={t("agents.searchPlaceholder")}
              aria-label={t("agents.searchAria")}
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
        </div>

        {props.renderM4aAgents?.(viewMode, query)}
        {visibleCount === 0 ? (!props.renderM4aAgents && (
          <div className="ov-empty-card">
            <p>{totalCount === 0 ? t("agents.emptyAll") : t("agents.emptyFiltered")}</p>
            {totalCount === 0 && (
              <div className="empty-cta-row">
                {!props.openAIOnly && <button type="button" className="btn-ghost" onClick={props.onAddMuse}>
                  <PlusIcon size={14} />
                  <span>{t("agents.addMuseRelay")}</span>
                </button>}
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    props.onAddOpenAI
                      ? props.onAddOpenAI()
                      : setOaiModal({ open: true, agent: null })
                  }
                >
                  <PlusIcon size={14} />
                  <span>{t("agents.addOpenAI")}</span>
                </button>
              </div>
            )}
          </div>
        )) : viewMode === "table" ? (
          <>
          {filteredMuses.length > 0 && <section className="ov-section" aria-label={t("agents.museSectionAria")}>
            <div className="ov-section-head"><h3>{t("agents.filterMuse")} ({filteredMuses.length})</h3></div>
          <div className="agent-table-scroll" tabIndex={0} role="region" aria-label={t("agents.viewTable")}>
            <table className="agent-table">
              <thead>
                <tr>
                  {(["agents.tableName", "agents.tableStatus", "agents.tableDetails", "agents.metaProjects", "agents.metaLastConnection", "agents.genCountersTitle", "usage.title", "watcher.title", "agents.tableActions"] as const).map((key) => (
                    <th key={key} scope="col">{t(key)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredMuses.map((m) => {
                  const conn = museConnectionInfo(m, lang, now);
                  const email = museEmailOf(m, hideMuseEmail);
                  const versionBusy = getCommandBusyState(m.recipient, "version");
                  const usageBusy = getCommandBusyState(m.recipient, "usage");
                  const watcherBusy = getCommandBusyState(m.recipient, "watcher");
                  const activeCount = fleetSummary.get(m.recipient)?.activeCount ?? 0;
                  const recKey = m.recipient.toLowerCase();
                  const watcherEntry = watcherReports.get(recKey) ?? null;
                  const { imageCount, videoCount, resetAt } = getMuseCounts(m);
                  const isResetting = Boolean(resettingCounters[recKey]);
                  const resetError = counterResetErrors[recKey] ?? null;
                  return (
                    <tr key={`muse:${m.recipient}`}>
                      <th scope="row">
                        <strong>{m.name}</strong>
                        {email && <span className="agent-table-secondary">{email}</span>}
                        <span className="agent-meta-copy-wrap">
                          <code title={m.recipient}>{truncateUuid(m.recipient)}</code>
                          <button type="button" className="btn-quiet btn-icon-copy" aria-label={t("agents.copyUuidAria", { name: m.name })} onClick={() => copyText(m.recipient, t("agents.copyUuidToast"))}><CopyIcon size={12} /></button>
                        </span>
                        {m.last_muse_id && (
                          <span className="agent-meta-copy-wrap">
                            <span className="agent-table-secondary">{t("agents.metaMuseId")}:</span>
                            <code title={m.last_muse_id}>{truncateUuid(m.last_muse_id)}</code>
                            <button type="button" className="btn-quiet btn-icon-copy" aria-label={t("agents.copyMuseIdAria", { name: m.name })} onClick={() => copyText(m.last_muse_id!, t("agents.copyMuseIdToast"))}><CopyIcon size={12} /></button>
                          </span>
                        )}
                      </th>
                      <td>
                        <Chip state={conn.chipClass} label={conn.shortLabel} />
                        {activeCount > 0 && <span className="agent-table-secondary">{t("ov.runningJobs", { count: activeCount })}</span>}
                      </td>
                      <td>
                        <span className="agent-meta-copy-wrap">
                          <span title={m.relay_code_sha256 ?? undefined}>{m.relay_version ? `v${m.relay_version}${m.patch_seq != null ? ` (seq ${m.patch_seq})` : ""}` : t("version.unknown")}</span>
                          <button type="button" className="btn-quiet btn-icon-copy" disabled={Boolean(versionBusy)} aria-busy={Boolean(versionBusy)} aria-label={`${t("version.check")} — ${m.name}`} title={t(versionBusy === "processing" ? "version.processing" : versionBusy ? "version.lockedHint" : "version.check")} onClick={() => void requestCommand(m.recipient, "version")}><RefreshIcon size={12} /></button>
                        </span>
                        <span className="agent-table-secondary">{[m.cap_chat && t("composer.tabChat"), m.cap_image && t("composer.tabImage"), m.cap_video && t("composer.tabVideo")].filter(Boolean).join(" · ") || "—"}</span>
                      </td>
                      <td>{projectCounts.get(`muse:${m.recipient}`) ?? 0}</td>
                      <td>
                        {m.last_claim_at ? <time dateTime={m.last_claim_at} title={fmtFullTime(m.last_claim_at, lang)}>{fmtRelativeAge(m.last_claim_at, lang, now)}</time> : t("agents.neverConnected")}
                        {m.last_result_at && <span className="agent-table-secondary" title={fmtFullTime(m.last_result_at, lang)}>{t("agents.metaLastResult")} · {fmtRelativeAge(m.last_result_at, lang, now)}</span>}
                      </td>
                      <td className="agent-table-counters" title={t("agents.genCountersScope")}>
                        <div className="agent-table-counters-inner">
                          <div className="agent-counter-pills">
                            <span className="agent-counter-pill" title={`${t("agents.genCountersImage")}: ${imageCount}`}>
                              <ImageIcon size={12} />
                              <span>{t("agents.genCountersImage")}</span>
                              <strong>{imageCount}</strong>
                            </span>
                            <span className="agent-counter-pill" title={`${t("agents.genCountersVideo")}: ${videoCount}`}>
                              <VideoIcon size={12} />
                              <span>{t("agents.genCountersVideo")}</span>
                              <strong>{videoCount}</strong>
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn-ghost btn-sm agent-counter-reset-btn"
                            disabled={isResetting}
                            aria-busy={isResetting}
                            aria-label={t("agents.genCountersResetAria", { name: m.name })}
                            title={t("agents.genCountersScope")}
                            onClick={() => void handleResetCounters(m)}
                          >
                            {isResetting ? t("agents.genCountersResetting") : t("agents.genCountersReset")}
                          </button>
                        </div>
                        {resetAt && (
                          <span className="agent-table-secondary" title={fmtFullTime(resetAt, lang)}>
                            {t("agents.genCountersSinceReset", { time: fmtRelativeAge(resetAt, lang, now) })}
                          </span>
                        )}
                        {resetError && (
                          <span className="agent-counter-error" role="alert">
                            {resetError}
                          </span>
                        )}
                      </td>
                      <td className="agent-table-usage">
                        <div className="agent-table-usage-inner">
                          <UsageBar report={usageReports.get(m.recipient.toLowerCase()) ?? null} />
                          <button type="button" className="btn-quiet btn-icon-copy" disabled={Boolean(usageBusy)} aria-busy={Boolean(usageBusy)} aria-label={`${t("usage.send")} — ${m.name}`} title={t(usageBusy === "processing" ? "usage.processing" : usageBusy ? "usage.lockedHint" : "usage.send")} onClick={() => void requestCommand(m.recipient, "usage")}><RefreshIcon size={13} /></button>
                        </div>
                      </td>
                      <td className="agent-table-watcher">
                        <div className="agent-table-usage-inner">
                          <WatcherSummary entry={watcherEntry} compact />
                          <button
                            type="button"
                            className={`btn-quiet btn-icon-copy${watcherBusy ? " is-busy" : ""}`}
                            disabled={Boolean(watcherBusy)}
                            aria-busy={Boolean(watcherBusy)}
                            aria-label={`${t("watcher.check")} — ${m.name}`}
                            title={t(watcherBusy === "processing" ? "watcher.processing" : watcherBusy ? "watcher.lockedHint" : "watcher.check")}
                            onClick={() => void requestCommand(m.recipient, "watcher")}
                          >
                            <RefreshIcon size={13} />
                          </button>
                        </div>
                      </td>
                      <td>
                        <div className="agent-table-actions">
                          <button type="button" className="btn-ghost btn-sm" aria-label={t("agents.openDirectRoom")} title={t("agents.openDirectRoom")} onClick={() => props.onOpenMuseRoom?.(m.recipient)}><MessageIcon size={14} /></button>
                          {!conn.setupDone && <button type="button" className="btn-ghost btn-sm" onClick={() => props.onOpenMuseGuide ? props.onOpenMuseGuide(m) : setMuseAction({ muse: m, kind: "rotate" })}>{t("agents.openGuide")}</button>}
                          <button type="button" className="btn-ghost btn-sm" aria-label={t("agents.edit")} title={t("agents.edit")} onClick={() => setMuseAction({ muse: m, kind: "edit" })}><EditIcon size={14} /></button>
                          <button type="button" className="btn-ghost btn-sm" aria-label={t("agents.rotate")} title={t("agents.rotate")} onClick={() => setMuseAction({ muse: m, kind: "rotate" })}><KeyIcon size={14} /></button>
                          <button type="button" className="btn-ghost btn-sm danger-text" aria-label={t("agents.deleteMuseAria", { name: m.name })} onClick={() => setMuseAction({ muse: m, kind: "delete" })}><TrashIcon size={13} /></button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </section>}
          {filteredOpenAI.length > 0 && <section className="ov-section" aria-label={t("agents.openaiSectionAria")}>
            <div className="ov-section-head"><h3>{t("agents.filterOpenAI")} ({filteredOpenAI.length})</h3></div>
            <div className="agent-table-scroll" tabIndex={0} role="region" aria-label={t("agents.openaiSectionAria")}>
            <table className="agent-table agent-table-openai">
              <thead><tr>
                {(["agents.tableName", "agents.tableStatus", "agents.metaEndpoint", "agents.metaProjects", "agents.tableActions"] as const).map(key => <th key={key} scope="col">{t(key)}</th>)}
              </tr></thead>
              <tbody>
                {filteredOpenAI.map((a) => {
                  const testState = testResults[a.id];
                  return (
                    <tr key={`openai:${a.id}`}>
                      <th scope="row"><strong>{a.name}</strong><span className="agent-table-secondary">{a.model}</span></th>
                      <td>
                        <span className={`test-status-pill ${testState?.testing ? "testing" : testState?.ok === true ? "ok" : testState?.ok === false ? "err" : "untested"}`}>
                          {testState?.testing ? t("agents.testTesting") : testState?.ok === true ? t("agents.testOkPill", { ms: testState.latencyMs ?? 0 }) : testState?.ok === false ? t("agents.testErrPill") : t("agents.testUntested")}
                        </span>
                        {testState?.error && <span className="agent-table-secondary" role="status">{testState.error}</span>}
                        {testState?.reply && <span className="agent-table-secondary" role="status">{testState.reply.slice(0, 80)}</span>}
                      </td>
                      <td><code>{a.base_url}</code>{a.system_prompt && <span className="agent-table-prompt" title={a.system_prompt}>{a.system_prompt}</span>}</td>
                      <td>{projectCounts.get(`openai:${a.id}`) ?? 0}</td>
                      <td><div className="agent-table-actions">
                        <button type="button" className="btn-ghost btn-sm" disabled={testState?.testing || Boolean(a.archived_at)} onClick={() => void runConnectionTest(a)}>{t(testState?.testing ? "agents.testTesting" : "agents.testBtn")}</button>
                        <button type="button" className="btn-ghost btn-sm" onClick={() => setOaiModal({ open: true, agent: a })}>{t("common.edit")}</button>
                        <button type="button" className="btn-ghost btn-sm danger-text" aria-label={t("agents.deleteOpenAIAria", { name: a.name })} onClick={() => setOaiDelete(a)}><TrashIcon size={13} /></button>
                      </div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </section>}
          </>
        ) : (
          <>
            {filteredMuses.length > 0 && (
              <section className="ov-section" aria-label={t("agents.museSectionAria")}>
                <div className="ov-section-head">
                  <div className="ov-section-title">
                    <StarIcon size={15} style={{ color: "var(--color-accent)" }} />
                    <h3>
                      {t("agents.filterMuse")} ({filteredMuses.length})
                    </h3>
                  </div>
                </div>

                <div className="agent-admin-grid">
                  {filteredMuses.map((m) => {
                    const email = museEmailOf(m, hideMuseEmail);
                    const summary = fleetSummary.get(m.recipient);
                    const activeCount = summary?.activeCount ?? 0;
                    const pCount = projectCounts.get(`muse:${m.recipient}`) ?? 0;
                    const conn = museConnectionInfo(m, lang, now);

                    const edgeTone =
                      conn.state === "live"
                        ? "ok"
                        : conn.state === "offline"
                          ? "bad"
                          : "wait";

                    const versionBusy = getCommandBusyState(m.recipient, "version");
                    const usageBusy = getCommandBusyState(m.recipient, "usage");
                    const watcherBusy = getCommandBusyState(m.recipient, "watcher");
                    const recKey = m.recipient.toLowerCase();
                    const watcherEntry = watcherReports.get(recKey) ?? null;
                    const { imageCount, videoCount, resetAt } = getMuseCounts(m);
                    const isResetting = Boolean(resettingCounters[recKey]);
                    const resetError = counterResetErrors[recKey] ?? null;

                    return (
                      <article
                        key={m.recipient}
                        className={`agent-card muse-card edge-${edgeTone}`}
                      >
                        <div className="agent-card-head">
                          <div className="fleet-identity">
                            <span className="avatar-wrap">
                              <span
                                className={`avatar-monogram status-${summary?.status ?? "idle"}`}
                              >
                                {initialsOf(m.name)}
                              </span>
                              <span
                                className={`avatar-status-dot ${conn.dotClass}`}
                                aria-hidden="true"
                              />
                            </span>
                            <div className="fleet-name-wrap">
                              <strong className="fleet-name" title={m.name}>
                                {m.name}
                              </strong>
                              {activeCount > 0 && (
                                <div className="agent-sub-tags">
                                  <span className="agent-job-pill">
                                    {t("ov.runningJobs", { count: activeCount })}
                                  </span>
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="muse-head-right">
                            <div className="muse-routing-icons" aria-label={t("mm.capsLabel")}>
                              <span
                                className={`routing-icon-badge cap-chat${m.cap_chat ? "" : " is-off"}`}
                                title={`${t("composer.tabChat")}: ${m.cap_chat ? "ON" : "OFF"}`}
                                aria-label={`${t("composer.tabChat")}: ${m.cap_chat ? "ON" : "OFF"}`}
                              >
                                <MessageIcon size={12} />
                              </span>
                              <span
                                className={`routing-icon-badge cap-image${m.cap_image ? "" : " is-off"}`}
                                title={`${t("composer.tabImage")}: ${m.cap_image ? "ON" : "OFF"}`}
                                aria-label={`${t("composer.tabImage")}: ${m.cap_image ? "ON" : "OFF"}`}
                              >
                                <ImageIcon size={12} />
                              </span>
                              <span
                                className={`routing-icon-badge cap-video${m.cap_video ? "" : " is-off"}`}
                                title={`${t("composer.tabVideo")}: ${m.cap_video ? "ON" : "OFF"}`}
                                aria-label={`${t("composer.tabVideo")}: ${m.cap_video ? "ON" : "OFF"}`}
                              >
                                <VideoIcon size={12} />
                              </span>
                            </div>
                            <Chip state={conn.chipClass} label={conn.shortLabel} />
                          </div>
                        </div>

                        {!conn.setupDone && (
                          <div className="agent-setup-callout">
                            <span className="agent-setup-msg">{t("agents.setupCallout")}</span>
                            <button
                              type="button"
                              className="btn-ghost btn-sm agent-setup-btn"
                              onClick={() => {
                                if (props.onOpenMuseGuide) {
                                  props.onOpenMuseGuide(m);
                                } else {
                                  setMuseAction({ muse: m, kind: "rotate" });
                                }
                              }}
                            >
                              <FileTextIcon size={12} />
                              <span>{t("agents.openGuide")}</span>
                            </button>
                          </div>
                        )}

                        <div className="agent-meta-block">
                          <div className="agent-meta-grid">
                            {email && (
                              <div className="agent-meta-pair">
                                <span className="agent-meta-k">{t("agents.metaEmail")}</span>
                                <span className="agent-meta-v" title={email}>
                                  {email}
                                </span>
                              </div>
                            )}

                            <div className="agent-meta-pair">
                              <span className="agent-meta-k">{t("agents.metaUuid")}</span>
                              <span className="agent-meta-copy-wrap">
                                <code className="agent-meta-code" title={m.recipient}>
                                  {truncateUuid(m.recipient)}
                                </code>
                                <button
                                  type="button"
                                  className="btn-quiet btn-icon-copy"
                                  aria-label={t("agents.copyUuidAria", { name: m.name })}
                                  title={t("agents.copyUuidAria", { name: m.name })}
                                  onClick={() => copyText(m.recipient, t("agents.copyUuidToast"))}
                                >
                                  <CopyIcon size={12} />
                                </button>
                              </span>
                            </div>

                            {m.last_muse_id && (
                              <div className="agent-meta-pair">
                                <span className="agent-meta-k">{t("agents.metaMuseId")}</span>
                                <span className="agent-meta-copy-wrap">
                                  <code className="agent-meta-code" title={m.last_muse_id}>
                                    {truncateUuid(m.last_muse_id)}
                                  </code>
                                  <button
                                    type="button"
                                    className="btn-quiet btn-icon-copy"
                                    aria-label={t("agents.copyMuseIdAria", { name: m.name })}
                                    title={t("agents.copyMuseIdAria", { name: m.name })}
                                    onClick={() => copyText(m.last_muse_id!, t("agents.copyMuseIdToast"))}
                                  >
                                    <CopyIcon size={12} />
                                  </button>
                                </span>
                              </div>
                            )}

                            <div className="agent-meta-pair">
                              <span className="agent-meta-k">{t("agents.metaProjects")}</span>
                              <span className="agent-meta-v">
                                {t("agents.projectsValue", {
                                  count: pCount,
                                  date: fmtTimeWithAge(m.created_at, lang, now),
                                })}
                              </span>
                            </div>

                            <div className="agent-meta-pair">
                              <span className="agent-meta-k">{t("agents.metaVersion")}</span>
                              <span className="agent-meta-copy-wrap">
                                <span
                                  className="agent-meta-v"
                                  title={m.relay_code_sha256 ? `sha256: ${m.relay_code_sha256}` : undefined}
                                >
                                  {m.relay_version
                                    ? `v${m.relay_version}${m.patch_seq != null ? ` (seq ${m.patch_seq})` : ""}`
                                    : t("version.unknown")}
                                </span>
                                <button
                                  type="button"
                                  className={`btn-quiet btn-icon-copy agent-inline-refresh${versionBusy ? " is-busy" : ""}`}
                                  disabled={Boolean(versionBusy)}
                                  aria-busy={Boolean(versionBusy)}
                                  onClick={() => void requestCommand(m.recipient, "version")}
                                  title={
                                    versionBusy === "processing"
                                      ? t("version.processing")
                                      : versionBusy
                                        ? t("version.lockedHint")
                                        : t("version.check")
                                  }
                                  aria-label={`${t("version.check")} — ${m.name}`}
                                >
                                  <RefreshIcon size={12} />
                                </button>
                              </span>
                            </div>
                          </div>

                          <div className="agent-last-result">
                            <span className="agent-meta-k">{t("agents.metaLastConnection")}</span>
                            {m.last_claim_at ? (
                              <time
                                className="agent-last-result-v"
                                dateTime={m.last_claim_at}
                                title={fmtFullTime(m.last_claim_at, lang)}
                              >
                                {fmtRelativeAge(m.last_claim_at, lang, now)}
                              </time>
                            ) : (
                              <span className="agent-last-result-v">{t("agents.neverConnected")}</span>
                            )}
                          </div>

                          {m.last_result_at && (
                            <div className="agent-last-result">
                              <span className="agent-meta-k">{t("agents.metaLastResult")}</span>
                              <span
                                className="agent-last-result-v"
                                title={fmtTime(m.last_result_at, lang)}
                              >
                                {fmtRelativeAge(m.last_result_at, lang, now)}
                              </span>
                            </div>
                          )}
                        </div>

                        {/* Generation counters (Relay Image & Video attempts since enabled / reset) */}
                        <div className="agent-counters-row">
                          <div className="agent-usage-head">
                            <span
                              className="agent-usage-title"
                              title={t("agents.genCountersScope")}
                            >
                              {t("agents.genCountersTitle")}
                            </span>
                            <button
                              type="button"
                              className="btn-ghost btn-sm agent-counter-reset-btn"
                              disabled={isResetting}
                              aria-busy={isResetting}
                              aria-label={t("agents.genCountersResetAria", { name: m.name })}
                              onClick={() => void handleResetCounters(m)}
                            >
                              {isResetting ? t("agents.genCountersResetting") : t("agents.genCountersReset")}
                            </button>
                          </div>
                          <div className="agent-counter-pills">
                            <span className="agent-counter-pill" title={`${t("agents.genCountersImage")}: ${imageCount}`}>
                              <ImageIcon size={13} />
                              <span>{t("agents.genCountersImage")}</span>
                              <strong>{imageCount}</strong>
                            </span>
                            <span className="agent-counter-pill" title={`${t("agents.genCountersVideo")}: ${videoCount}`}>
                              <VideoIcon size={13} />
                              <span>{t("agents.genCountersVideo")}</span>
                              <strong>{videoCount}</strong>
                            </span>
                          </div>
                          <div className="agent-counter-meta">
                            <span className="agent-counter-scope">{t("agents.genCountersScope")}</span>
                            {resetAt && (
                              <span
                                className="agent-counter-reset-at"
                                title={fmtFullTime(resetAt, lang)}
                              >
                                {t("agents.genCountersSinceReset", {
                                  time: fmtRelativeAge(resetAt, lang, now),
                                })}
                              </span>
                            )}
                          </div>
                          {resetError && (
                            <p className="agent-counter-error" role="alert">
                              {resetError}
                            </p>
                          )}
                        </div>

                        {/* v9 AI usage quota ("hạn mức") with inline icon refresh */}
                        <div className="agent-usage-row">
                          <div className="agent-usage-head">
                            <span className="agent-usage-title">{t("usage.title")}</span>
                            <button
                              type="button"
                              className={`btn-quiet btn-icon-copy agent-inline-refresh${usageBusy ? " is-busy" : ""}`}
                              disabled={Boolean(usageBusy)}
                              aria-busy={Boolean(usageBusy)}
                              onClick={() => void requestCommand(m.recipient, "usage")}
                              title={
                                usageBusy === "processing"
                                  ? t("usage.processing")
                                  : usageBusy
                                    ? t("usage.lockedHint")
                                    : t("usage.send")
                              }
                              aria-label={`${t("usage.send")} — ${m.name}`}
                            >
                              <RefreshIcon size={13} />
                            </button>
                          </div>
                          <UsageBar
                            report={usageReports.get(m.recipient.toLowerCase()) ?? null}
                          />
                        </div>

                        {/* RELAY-210 /watcher report & trigger */}
                        <div className="agent-watcher-row">
                          <div className="agent-usage-head">
                            <span className="agent-usage-title">{t("watcher.title")}</span>
                            <button
                              type="button"
                              className={`btn-quiet btn-icon-copy agent-inline-refresh${watcherBusy ? " is-busy" : ""}`}
                              disabled={Boolean(watcherBusy)}
                              aria-busy={Boolean(watcherBusy)}
                              onClick={() => void requestCommand(m.recipient, "watcher")}
                              title={
                                watcherBusy === "processing"
                                  ? t("watcher.processing")
                                  : watcherBusy
                                    ? t("watcher.lockedHint")
                                    : t("watcher.check")
                              }
                              aria-label={`${t("watcher.check")} — ${m.name}`}
                            >
                              <RefreshIcon size={13} />
                            </button>
                          </div>
                          <WatcherSummary entry={watcherEntry} />
                        </div>

                        <div className="agent-card-actions">
                          <div className="agent-card-actions-row">
                            <button
                              type="button"
                              className="btn-ghost btn-sm agent-btn-primary"
                              onClick={() => props.onOpenMuseRoom?.(m.recipient)}
                            >
                              <MessageIcon size={13} />
                              <span>{t("agents.openDirectRoom")}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => setMuseAction({ muse: m, kind: "edit" })}
                            >
                              <EditIcon size={13} />
                              <span>{t("agents.edit")}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => setMuseAction({ muse: m, kind: "rotate" })}
                            >
                              <KeyIcon size={13} />
                              <span>{t("agents.rotate")}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm btn-icon-only danger-text"
                              aria-label={t("agents.deleteMuseAria", { name: m.name })}
                              title={t("agents.deleteMuseAria", { name: m.name })}
                              onClick={() => setMuseAction({ muse: m, kind: "delete" })}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}

            {filteredOpenAI.length > 0 && (
              <section className="ov-section" aria-label={t("agents.openaiSectionAria")}>
                <div className="ov-section-head">
                  <div className="ov-section-title">
                    <BotIcon size={16} style={{ color: "var(--color-busy)" }} />
                    <h3>
                      {t("agents.filterOpenAI")} ({filteredOpenAI.length})
                    </h3>
                  </div>
                </div>

                <div className="agent-admin-grid">
                  {filteredOpenAI.map((a) => {
                    const testState = testResults[a.id];
                    const pCount = projectCounts.get(`openai:${a.id}`) ?? 0;

                    const statusPill = testState?.testing ? (
                      <span className="test-status-pill testing">{t("agents.testTesting")}</span>
                    ) : testState?.ok === true ? (
                      <span className="test-status-pill ok">
                        {t("agents.testOkPill", { ms: testState.latencyMs ?? 0 })}
                      </span>
                    ) : testState?.ok === false ? (
                      <span className="test-status-pill err">{t("agents.testErrPill")}</span>
                    ) : (
                      <span className="test-status-pill untested">{t("agents.testUntested")}</span>
                    );

                    return (
                      <article key={a.id} className="agent-card openai-card edge-busy">
                        <div className="agent-card-head">
                          <div className="fleet-identity">
                            <span className="avatar-monogram openai">
                              <BotIcon size={16} />
                            </span>
                            <div className="fleet-name-wrap">
                              <strong className="fleet-name" title={a.name}>
                                {a.name}
                              </strong>
                              <span className="agent-kind-tag openai">
                                {a.archived_at ? x("archiveTag") : isImageAgent(a) ? x("image") : a.wire_api === "responses"
                                  ? "OpenAI Responses"
                                  : a.wire_api === "anthropic"
                                    ? "Anthropic Messages"
                                    : "Chat Completions"}
                              </span>
                            </div>
                          </div>
                          <div className="openai-header-pills">
                            <span className="model-pill" title={a.model}>
                              {a.model}
                            </span>
                            {statusPill}
                          </div>
                        </div>

                        <div className="agent-meta-block">
                          <div className="agent-meta-grid">
                            <div className="agent-meta-pair span-2">
                              <span className="agent-meta-k">{t("agents.metaEndpoint")}</span>
                              <code className="agent-meta-code" title={a.base_url}>
                                {a.base_url}
                              </code>
                            </div>

                            <div className="agent-meta-pair span-2">
                              <span className="agent-meta-k">{t("agents.metaProjects")}</span>
                              <span className="agent-meta-v">
                                {t("agents.projectsValue", {
                                  count: pCount,
                                  date: fmtTimeWithAge(a.created_at, lang, now),
                                })}
                              </span>
                            </div>
                          </div>
                        </div>

                        {a.system_prompt && (
                          <div className="agent-prompt-box" title={a.system_prompt}>
                            <span className="agent-prompt-label">{t("agents.metaPrompt")}</span>
                            <p className="agent-prompt-text">{a.system_prompt}</p>
                          </div>
                        )}

                        {testState && !testState.testing && (
                          <div
                            className={`conn-status ${testState.ok ? "ok" : "err"}`}
                            role="status"
                          >
                            {testState.ok ? (
                              <>
                                <CheckIcon size={13} />
                                <span>
                                  {t("agents.testOkMsg", { ms: testState.latencyMs ?? 0 })}
                                  {testState.reply ? ` · "${testState.reply.slice(0, 36)}"` : ""}
                                </span>
                              </>
                            ) : (
                              <span>
                                {t("common.errorPrefix", { err: testState.error ?? "" })}
                              </span>
                            )}
                          </div>
                        )}

                        <div className="agent-card-actions">
                          <div className="agent-card-actions-row">
                            <button
                              type="button"
                              className={`btn-ghost btn-sm agent-btn-primary${testState?.testing ? " is-loading" : ""}`}
                              disabled={testState?.testing || Boolean(a.archived_at)}
                              onClick={() => void runConnectionTest(a)}
                            >
                              <PlugIcon size={13} />
                              <span>
                                {isImageAgent(a) ? x("test") : testState?.testing ? t("agents.testTesting") : t("agents.testBtn")}
                              </span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => setOaiModal({ open: true, agent: a })}
                            >
                              <EditIcon size={13} />
                              <span>{t("common.edit")}</span>
                            </button>
                            <button
                              type="button"
                              className="btn-ghost btn-sm btn-icon-only danger-text"
                              aria-label={t("agents.deleteOpenAIAria", { name: a.name })}
                              title={t("agents.deleteOpenAIAria", { name: a.name })}
                              onClick={() => setOaiDelete(a)}
                            >
                              <TrashIcon size={13} />
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>

      {museAction?.kind === "edit" && (
        <EditDialog
          muse={museAction.muse}
          onClose={() => setMuseAction(null)}
          onUpdated={(recipient, patch) => {
            props.onMuseUpdated?.(recipient, patch);
            setMuseAction(null);
          }}
        />
      )}
      {museAction?.kind === "rotate" && (
        <RotateDialog
          muse={museAction.muse}
          onClose={() => setMuseAction(null)}
          onRotated={() => props.onMuseRotated?.()}
        />
      )}
      {museAction?.kind === "delete" && (
        <DeleteDialog
          muse={museAction.muse}
          onClose={() => setMuseAction(null)}
          onDeleted={(recipient) => {
            props.onMuseDeleted?.(recipient);
            setMuseAction(null);
          }}
        />
      )}

      {imageTest && <ImageAgentTestDialog agent={imageTest} onClose={()=>setImageTest(null)}/>}
      {oaiModal.open && (
        <OpenAIAgentModal
          agent={oaiModal.agent}
          onClose={() => setOaiModal({ open: false, agent: null })}
          onSaved={() => props.onOpenAIChanged()}
        />
      )}

      {oaiDelete && (
        <DeleteOpenAIDialog
          agent={oaiDelete}
          onClose={() => setOaiDelete(null)}
          onDeleted={() => props.onOpenAIChanged()}
        />
      )}
    </section>
  );
}
