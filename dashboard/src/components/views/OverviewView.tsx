import { fmtTimeWithAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchFleetActivity,
  fetchRelayUsageSummary,
  fetchUsageSummary,
  FLEET_ACTIVITY_PAGE_SIZE,
  type RelayUsageSummary,
  type UsageSummary,
} from "../../lib/api";
import {
  fmtClock,
  fmtDayLabel,
  fmtRelativeAge,
  initialsOf,
  isAwaitingTokenClaim,
  museConnectionInfo,
  ownerState,
  summarizeMuseFleet,
  type MuseFleetStatus,
} from "../../lib/format";
import { tNow, useLang, type I18nKey } from "../../lib/i18n";
import type { Conversation, FleetActivityItem, Muse, MuseNotification } from "../../types";
import { BarChart, CHART_COLORS, HBarChart, LineChart, type ChartSeries } from "../common/charts";
import { NotifyKindBadge } from "../chat/ProgressBlock";
import {
  ActivityIcon,
  ChevronRightIcon,
  ImageIcon,
  MessageIcon,
  PanelRightIcon,
  PlusIcon,
  RefreshIcon,
  VideoIcon,
} from "../common/Icons";
import { Chip } from "../common/ui";

type ActivityFilter = "all" | "processing" | "pending" | "done" | "error";

const FILTER_TABS: { key: ActivityFilter; labelKey: I18nKey }[] = [
  { key: "all", labelKey: "ov.filterAll" },
  { key: "processing", labelKey: "ov.filterProcessing" },
  { key: "pending", labelKey: "ov.filterPending" },
  { key: "done", labelKey: "ov.filterDone" },
  { key: "error", labelKey: "ov.filterError" },
];

const FLEET_STATUS_KEY: Record<MuseFleetStatus, I18nKey> = {
  processing: "fleetStatus.processing",
  pending: "fleetStatus.pending",
  error: "fleetStatus.error",
  idle: "fleetStatus.idle",
};

const FLEET_STATUS_CHIP: Record<MuseFleetStatus, string> = {
  processing: "processing",
  pending: "pending",
  error: "failed",
  idle: "idle",
};

function ActionIcon({ action }: { action: string }) {
  if (action === "image") return <ImageIcon size={14} />;
  if (action === "video") return <VideoIcon size={14} />;
  if (action === "command") return <ActivityIcon size={14} />;
  return <MessageIcon size={14} />;
}

// ---- Integrated Dashboard section (API v1 usage KPIs + charts) -------------

type NumDays = 7 | 14 | 30;
const DAY_OPTIONS: NumDays[] = [7, 14, 30];

function dashboardDayData(
  lang: "vi" | "en",
  days: { date: string; chat?: number; image?: number; video?: number; requests?: number; errors?: number }[],
  pick: (row: Record<string, number>) => Record<string, number>,
): { label: string; values: Record<string, number> }[] {
  return days.map((d) => ({
    label: fmtDayLabel(d.date, lang),
    values: pick(d as unknown as Record<string, number>),
  }));
}

function DashboardSection({ refreshTick }: { refreshTick: number }) {
  const { lang, t } = useLang();
  const [days, setDays] = useState<NumDays>(14);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [relay, setRelay] = useState<RelayUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const loadSeqRef = useRef(0);

  const load = useCallback(async (d: NumDays) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    const [s, r] = await Promise.all([fetchUsageSummary(d), fetchRelayUsageSummary(d)]);
    if (seq !== loadSeqRef.current) return;
    if (s.error || r.error) {
      setError(s.error || r.error || tNow("api.failed"));
    } else {
      setError("");
      setSummary(s.summary);
      setRelay(r.summary);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load(days);
  }, [days, refreshTick, load]);

  const requestSeries: ChartSeries[] = useMemo(
    () => [
      { key: "requests", label: t("chart.seriesRequests"), color: CHART_COLORS[0] },
      { key: "errors", label: t("chart.seriesErrors"), color: CHART_COLORS[3] },
    ],
    [t],
  );
  const relaySeries: ChartSeries[] = useMemo(
    () => [
      { key: "chat", label: t("chart.seriesChat"), color: CHART_COLORS[0] },
      { key: "image", label: t("chart.seriesImage"), color: CHART_COLORS[1] },
      { key: "video", label: t("chart.seriesVideo"), color: CHART_COLORS[2] },
    ],
    [t],
  );

  const requestData = useMemo(
    () =>
      summary
        ? dashboardDayData(lang, summary.days, (row) => ({
            requests: row.requests ?? 0,
            errors: row.errors ?? 0,
          }))
        : [],
    [summary, lang],
  );

  const relayData = useMemo(
    () =>
      relay
        ? dashboardDayData(lang, relay.days, (row) => ({
            chat: row.chat ?? 0,
            image: row.image ?? 0,
            video: row.video ?? 0,
          }))
        : [],
    [relay, lang],
  );

  const avgLatency = useMemo(() => {
    if (!summary || summary.days.length === 0) return null;
    const totalRequests = summary.days.reduce((s, d) => s + d.requests, 0);
    if (totalRequests <= 0) return null;
    return Math.round(
      summary.days.reduce((s, d) => s + d.avg_latency_ms * d.requests, 0) / totalRequests,
    );
  }, [summary]);

  const hasAnyDays = (summary?.days.length ?? 0) > 0 || (relay?.days.length ?? 0) > 0;

  return (
    <section className="ov-section" aria-label={t("mc.tabDashboard")}>
      <div className="ov-section-head">
        <div className="ov-section-title">
          <ActivityIcon size={16} />
          <h3>{t("mc.tabDashboard")}</h3>
        </div>
        <div className="filter-pills" role="group" aria-label={t("console.daysAria")}>
          {DAY_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={days === option}
              className={`filter-pill${days === option ? " on" : ""}`}
              onClick={() => setDays(option)}
            >
              {t("console.days", { days: option })}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="banner-error" role="alert">
          <span>{t("console.loadErr", { err: error })}</span>
          <button type="button" className="btn-ghost btn-sm" onClick={() => void load(days)}>
            {t("common.retry")}
          </button>
        </div>
      )}

      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-label">{t("console.kpiRequests")}</span>
          <strong className="kpi-value">
            {loading || !summary ? "—" : summary.totals.requests}
          </strong>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">{t("console.kpiSuccess")}</span>
          <strong className="kpi-value">
            {/* server contract: success_rate is a 0–1 ratio (4 decimals) */}
            {loading || !summary
              ? "—"
              : `${Math.round(summary.totals.success_rate * 100)}%`}
          </strong>
        </div>
        <div className="kpi-card kpi-bad">
          <span className="kpi-label">{t("console.kpiErrors")}</span>
          <strong className="kpi-value">
            {loading || !summary ? "—" : summary.totals.errors}
          </strong>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">{t("console.kpiLatency")}</span>
          <strong className="kpi-value">
            {!loading && summary && avgLatency !== null ? (
              <>
                {avgLatency} <span className="kpi-unit">{t("console.unitMs")}</span>
              </>
            ) : (
              "—"
            )}
          </strong>
        </div>
      </div>

      {!loading && !error && !hasAnyDays ? (
        <div className="ov-empty-card">
          <p>{t("console.emptyData")}</p>
        </div>
      ) : (
        <div className="ov-charts-grid">
          <div className="ov-chart-panel">
            <h4 className="ov-chart-title">{t("console.chartRequestsTitle")}</h4>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
              ) : requestData.length === 0 ? (
                <p className="chart-empty">{t("console.emptyData")}</p>
              ) : (
                <LineChart
                  data={requestData}
                  series={requestSeries}
                  ariaLabel={t("console.chartRequestsAria")}
                  area
                />
              )}
            </div>
          </div>

          <div className="ov-chart-panel">
            <h4 className="ov-chart-title">{t("console.chartRelayTitle")}</h4>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
              ) : relayData.length === 0 ? (
                <p className="chart-empty">{t("console.emptyData")}</p>
              ) : (
                <BarChart
                  data={relayData}
                  series={relaySeries}
                  ariaLabel={t("console.chartRelayAria")}
                />
              )}
            </div>
          </div>

          <div className="ov-chart-panel">
            <h4 className="ov-chart-title">{t("console.chartModelTitle")}</h4>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
              ) : (summary?.by_model ?? []).length === 0 ? (
                <p className="chart-empty">{t("console.emptyData")}</p>
              ) : (
                <HBarChart
                  data={(summary?.by_model ?? []).map((m) => ({
                    label: m.model,
                    value: m.requests,
                  }))}
                  ariaLabel={t("console.chartModelAria")}
                  color={CHART_COLORS[0]}
                />
              )}
            </div>
          </div>

          <div className="ov-chart-panel">
            <h4 className="ov-chart-title">{t("console.byKeyTitle")}</h4>
            <div className="chart-card">
              {!loading && (summary?.by_key ?? []).length === 0 ? (
                <p className="chart-empty">{t("console.byKeyEmpty")}</p>
              ) : (
                <div className="keys-table keys-table-compact" role="table" aria-label={t("console.byKeyAria")}>
                  <div className="keys-head" role="row">
                    <span role="columnheader">{t("console.colKey")}</span>
                    <span role="columnheader" className="keys-num">
                      {t("console.colRequests")}
                    </span>
                  </div>
                  {(summary?.by_key ?? []).map((row) => (
                    <div className="keys-row" role="row" key={row.key_id || "deleted"}>
                      {/* deleted keys ride usage rows with key_id null (FK on
                       * delete set null) — show an explicit placeholder, never
                       * an empty cell */}
                      <span role="cell" className="keys-name">
                        {row.key_name || row.key_id || t("keys.deletedKey")}
                      </span>
                      <span role="cell" className="keys-num">
                        {row.requests}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

export function OverviewView(props: {
  muses: Muse[];
  projectsCount: number;
  openaiCount: number;
  fleetItems: FleetActivityItem[];
  fleetNotifications?: MuseNotification[];
  /** all project conversations — used to resolve an activity's thread_id back
   * to the exact conversation room (group posts carry group_id in thread_id). */
  conversations: Conversation[];
  loading: boolean;
  error: string;
  updatedAt: Date | null;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onRefresh: () => void;
  onOpenMuse: (recipient: string) => void;
  onOpenConversation: (projectId: string, conversationId: string) => void;
  onAddMuse?: () => void;
}) {
  const {
    muses,
    projectsCount,
    openaiCount,
    fleetItems,
    fleetNotifications = [],
    conversations,
    loading,
    error,
    updatedAt,
  } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const [usageRefreshTick, setUsageRefreshTick] = useState(0);

  // ---- infinite scroll accumulation ----------------------------------------
  // props.fleetItems is the live-polled first page (App refreshes it every
  // 10s); extraItems holds pages fetched beyond it via the sentinel observer.
  const [extraItems, setExtraItems] = useState<FleetActivityItem[]>([]);
  const [extraNotifications, setExtraNotifications] = useState<MuseNotification[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const accumulatedItems = useMemo(() => {
    const seen = new Set<string>();
    const merged: FleetActivityItem[] = [];
    for (const it of [...fleetItems, ...extraItems]) {
      if (seen.has(it.message.id)) continue;
      seen.add(it.message.id);
      merged.push(it);
    }
    merged.sort((a, b) => b.message.created_at.localeCompare(a.message.created_at));
    return merged;
  }, [fleetItems, extraItems]);

  const accumulatedNotifications = useMemo(() => {
    const seen = new Set<string>();
    const merged: MuseNotification[] = [];
    for (const n of [...fleetNotifications, ...extraNotifications]) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      merged.push(n);
    }
    merged.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return merged;
  }, [fleetNotifications, extraNotifications]);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || loading) return;
    setLoadingMore(true);
    try {
      const { items, notifications } = await fetchFleetActivity(
        FLEET_ACTIVITY_PAGE_SIZE,
        accumulatedItems.length,
      );
      if (items.length === 0 && notifications.length === 0) {
        setHasMore(false);
        return;
      }
      if (items.length > 0) setExtraItems((cur) => [...cur, ...items]);
      if (notifications.length > 0) setExtraNotifications((cur) => [...cur, ...notifications]);
      if (items.length < FLEET_ACTIVITY_PAGE_SIZE) setHasMore(false);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, loading, accumulatedItems.length]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore();
      },
      { rootMargin: "240px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [loadMore, hasMore]);

  const museByRecipient = useMemo(
    () => new Map(muses.map((m) => [m.recipient, m])),
    [muses],
  );

  const fleetSummary = useMemo(
    () => summarizeMuseFleet(muses, accumulatedItems),
    [muses, accumulatedItems],
  );

  const kpis = useMemo(() => {
    let processing = 0;
    let pending = 0;
    let errorOrExpired = 0;
    let done = 0;

    for (const item of accumulatedItems) {
      const st = ownerState(
        item.message.status,
        item.message.expires_at,
        item.message.claim_expires_at,
      );
      if (st === "processing") processing++;
      else if (st === "pending") pending++;
      else if (st === "done") done++;
      else errorOrExpired++;
    }

    return { processing, pending, errorOrExpired, done };
  }, [accumulatedItems]);

  const filteredActivity = useMemo(() => {
    if (filter === "all") return accumulatedItems;
    return accumulatedItems.filter((item) => {
      const st = ownerState(
        item.message.status,
        item.message.expires_at,
        item.message.claim_expires_at,
      );
      if (filter === "error") return st === "failed" || st === "expired";
      return st === filter;
    });
  }, [accumulatedItems, filter]);

  const recentFeedEntries = useMemo(() => {
    const entries: Array<
      | { kind: "item"; sortAt: string; key: string; item: FleetActivityItem }
      | { kind: "notify"; sortAt: string; key: string; notif: MuseNotification }
    > = [];
    for (const item of filteredActivity) {
      entries.push({
        kind: "item",
        sortAt: item.message.created_at,
        key: `item-${item.message.id}`,
        item,
      });
    }
    for (const n of accumulatedNotifications) {
      if (filter === "all" || (filter === "error" && n.kind === "error_report")) {
        entries.push({
          kind: "notify",
          sortAt: n.created_at,
          key: `notify-${n.id}`,
          notif: n,
        });
      }
    }
    entries.sort((a, b) => b.sortAt.localeCompare(a.sortAt));
    return entries;
  }, [accumulatedNotifications, filter, filteredActivity]);

  /** Group/conversation posts carry thread_id — route them to the exact room;
   * plain direct-channel activity falls back to the muse's direct channel. */
  function openThreadTarget(recipient: string, threadId: string | null) {
    if (threadId) {
      const conv =
        conversations.find((c) => c.id === threadId) ??
        conversations.find((c) => c.group_id === threadId);
      if (conv) {
        props.onOpenConversation(conv.project_id, conv.id);
        return;
      }
    }
    props.onOpenMuse(recipient);
  }

  function openActivity(item: FleetActivityItem) {
    openThreadTarget(item.recipient, item.threadId);
  }

  const showSkeleton = loading && fleetItems.length === 0 && !error;

  return (
    <section className="overview-pane fade" aria-label={t("ov.aria")}>
      <div className="pane-head">
        <div className="pane-title-group">
          <h2>{t("ov.title")}</h2>
          <span className="sub">
            {updatedAt
              ? t("ov.updated", { time: `${fmtClock(updatedAt, lang)} · ${fmtRelativeAge(updatedAt.toISOString(), lang, now)}` })
              : t("ov.loading")}{" "}
            · {t("ov.autoRefresh")}
          </span>
        </div>
        <span className="grow" />
        <div className="pane-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => {
              props.onRefresh();
              setUsageRefreshTick((n) => n + 1);
            }}
          >
            <RefreshIcon size={14} />
            <span>{t("common.refresh")}</span>
          </button>
          <button
            type="button"
            className={`btn-ghost btn-inspector-toggle${props.inspectorOpen ? " active" : ""}`}
            onClick={props.onToggleInspector}
            aria-pressed={props.inspectorOpen}
            title={t("common.toggleInspector")}
            aria-label={t("common.toggleInspector")}
          >
            <PanelRightIcon size={15} />
            <span className="hide-xs">{t("common.details")}</span>
          </button>
        </div>
      </div>

      <div className="overview-scroll">
        {error && (
          <div className="banner-error" role="alert">
            <span>{t("ov.loadErr", { err: error })}</span>
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                props.onRefresh();
                setUsageRefreshTick((n) => n + 1);
              }}
            >
              {t("common.retry")}
            </button>
          </div>
        )}

        {/* Fleet KPI Strip */}
        <div className="kpi-grid">
          <div className="kpi-card">
            <span className="kpi-label">{t("ov.kpiSystem")}</span>
            <strong className="kpi-value">
              {muses.length + openaiCount} <span className="kpi-unit">{t("ov.unitAgent")}</span> ·{" "}
              {projectsCount} <span className="kpi-unit">{t("ov.unitProject")}</span>
            </strong>
          </div>
          <div className="kpi-card kpi-busy">
            <span className="kpi-label">{t("ov.kpiProcessing")}</span>
            <strong className="kpi-value">{showSkeleton ? "—" : kpis.processing}</strong>
          </div>
          <div className="kpi-card kpi-wait">
            <span className="kpi-label">{t("ov.kpiPending")}</span>
            <strong className="kpi-value">{showSkeleton ? "—" : kpis.pending}</strong>
          </div>
          <div className="kpi-card kpi-bad">
            <span className="kpi-label">{t("ov.kpiErrors")}</span>
            <strong className="kpi-value">{showSkeleton ? "—" : kpis.errorOrExpired}</strong>
          </div>
        </div>

        {/* Muse Fleet Status Cards */}
        <section className="ov-section" aria-label={t("ov.fleetAria")}>
          <div className="ov-section-head">
            <h3>{t("ov.fleetTitle", { count: muses.length })}</h3>
            {props.onAddMuse && <button type="button" className="btn-ghost btn-sm" onClick={props.onAddMuse}>
              <PlusIcon size={14} />
              <span>{t("ov.addMuse")}</span>
            </button>}
          </div>

          {muses.length === 0 ? (
            <div className="ov-empty-card">
              <p>{t("ov.emptyFleet")}</p>
              {props.onAddMuse && <button type="button" className="btn" onClick={props.onAddMuse}>
                <PlusIcon size={15} />
                <span>{t("ov.addFirstMuse")}</span>
              </button>}
            </div>
          ) : (
            <div className="fleet-grid">
              {muses.map((m) => {
                const summary = fleetSummary.get(m.recipient);
                const status = summary?.status ?? "idle";
                const conn = museConnectionInfo(m, lang, now);
                const latest = summary?.latest ?? null;
                const latestPreview =
                  latest?.result?.error ||
                  latest?.result?.output?.text ||
                  latest?.message.params.prompt ||
                  t("ov.noRequests");
                return (
                  <button
                    key={m.recipient}
                    type="button"
                    className={`fleet-card status-${status}`}
                    onClick={() => props.onOpenMuse(m.recipient)}
                  >
                    <div className="fleet-card-top">
                      <div className="fleet-identity">
                        <span className={`avatar-monogram status-${status}`}>
                          {initialsOf(m.name)}
                        </span>
                        <div className="fleet-name-wrap">
                          <span className="fleet-name">{m.name}</span>
                          <span
                            className="fleet-root"
                            title={m.last_muse_id ? `X-Muse-Id: ${m.last_muse_id}` : undefined}
                          >
                            <code>
                              {m.relay_version
                                ? `v${m.relay_version}`
                                : m.last_muse_id
                                  ? m.last_muse_id.slice(0, 8)
                                  : m.recipient.slice(0, 8)}
                            </code>
                          </span>
                        </div>
                      </div>
                      <Chip state={FLEET_STATUS_CHIP[status]} label={t(FLEET_STATUS_KEY[status])} />
                    </div>

                    <div className="fleet-conn-row">
                      <Chip state={conn.chipClass} label={conn.shortLabel} />
                      <span className="fleet-conn-age">
                        {isAwaitingTokenClaim(m)
                          ? t("ov.awaitingToken")
                          : m.last_claim_at
                            ? t("conn.pollDetail", { age: fmtRelativeAge(m.last_claim_at, lang, now) })
                            : t("ov.notPolled")}
                      </span>
                    </div>

                    {m.runner_progress && (
                      <div className="fleet-conn-age">
                        {lang === "vi" ? "Báo cáo lần thức" : "Wake activity report"}
                        {` · ${m.runner_progress.stage} · ${fmtTimeWithAge(m.runner_progress.at, lang, now)}`}
                      </div>
                    )}

                    <p className="fleet-preview">{latestPreview}</p>

                    <div className="fleet-card-foot">
                      <span className="fleet-time">
                        {latest
                          ? t("ov.activeAt", { time: fmtTimeWithAge(latest.message.created_at, lang, now) })
                          : t("ov.createdAt", { time: fmtTimeWithAge(m.created_at, lang, now) })}
                      </span>
                      <span className="fleet-cta">
                        {summary && summary.activeCount > 0 ? (
                          <span className="fleet-active-pill">
                            {t("ov.runningJobs", { count: summary.activeCount })}
                          </span>
                        ) : (
                          <span className="fleet-jump">
                            {t("ov.openRoom")} <ChevronRightIcon size={13} />
                          </span>
                        )}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Integrated Dashboard: API v1 usage KPIs & charts */}
        <DashboardSection refreshTick={usageRefreshTick} />

        {/* Filterable Recent Activity Feed */}
        <section className="ov-section" aria-label={t("ov.recentAria")}>
          <div className="ov-section-head">
            <div className="ov-section-title">
              <ActivityIcon size={16} />
              <h3>{t("ov.recentTitle")}</h3>
            </div>
            <div className="filter-pills" role="tablist" aria-label={t("ov.filterAria")}>
              {FILTER_TABS.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.key}
                  className={`filter-pill${filter === tab.key ? " on" : ""}`}
                  onClick={() => setFilter(tab.key)}
                >
                  {t(tab.labelKey)}
                </button>
              ))}
            </div>
          </div>

          {showSkeleton ? (
            <div className="activity-skeletons">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton-row">
                  <div className="skeleton-line w-30" />
                  <div className="skeleton-line w-70" />
                </div>
              ))}
            </div>
          ) : recentFeedEntries.length === 0 ? (
            <div className="ov-empty-feed">
              {accumulatedItems.length === 0 && accumulatedNotifications.length === 0
                ? t("ov.emptyFeed")
                : t("ov.emptyFeedFiltered")}
            </div>
          ) : (
            <div className="activity-list">
              {recentFeedEntries.map((entry) => {
                if (entry.kind === "notify") {
                  const n = entry.notif;
                  const muse = museByRecipient.get(n.recipient);
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      className="activity-row"
                      title={n.muse_id ? `X-Muse-Id: ${n.muse_id}` : undefined}
                      onClick={() => openThreadTarget(n.recipient, n.thread_id)}
                    >
                      <span className="activity-action-icon action-command">
                        <ActionIcon action="command" />
                      </span>
                      <span className="activity-body">
                        <span className="activity-top">
                          <span className="activity-muse">{muse?.name ?? n.recipient.slice(0, 8)}</span>
                          <NotifyKindBadge kind={n.kind} />
                          <span className="activity-time">{fmtTimeWithAge(n.created_at, lang, now)}</span>
                        </span>
                        <span className="activity-prompt">{n.text || t("ov.noContent")}</span>
                      </span>
                      <span className="activity-right">
                        <ChevronRightIcon size={14} className="activity-arrow" />
                      </span>
                    </button>
                  );
                }

                const item = entry.item;
                const muse = museByRecipient.get(item.recipient);
                const st = ownerState(
                  item.message.status,
                  item.message.expires_at,
                  item.message.claim_expires_at,
                );
                const promptText = item.message.params.prompt ?? t("ov.noContent");
                const replySnippet =
                  st === "failed"
                    ? item.result?.error
                    : item.result?.output?.text ||
                      (item.message.action === "command" ? item.result?.output?.notes : null) ||
                      (item.result?.output?.file_paths?.length
                        ? t("ov.filesCount", {
                            count: item.result.output.file_paths.length,
                          })
                        : null);
                return (
                  <button
                    key={entry.key}
                    type="button"
                    className="activity-row"
                    title={item.result?.muse_id ? `X-Muse-Id: ${item.result.muse_id}` : undefined}
                    onClick={() => openActivity(item)}
                  >
                    <span className={`activity-action-icon action-${item.message.action}`}>
                      <ActionIcon action={item.message.action} />
                    </span>
                    <span className="activity-body">
                      <span className="activity-top">
                        <span className="activity-muse">{muse?.name ?? item.recipient.slice(0, 8)}</span>
                        <span className="activity-mode">{item.message.action}</span>
                        <span className="activity-time">{fmtTimeWithAge(item.message.created_at, lang, now)}</span>
                      </span>
                      <span className="activity-prompt">{promptText}</span>
                      {replySnippet && (
                        <span className={`activity-reply${st === "failed" ? " err" : ""}`}>
                          {replySnippet}
                        </span>
                      )}
                    </span>
                    <span className="activity-right">
                      <Chip state={st} />
                      <ChevronRightIcon size={14} className="activity-arrow" />
                    </span>
                  </button>
                );
              })}

              {/* infinite-scroll sentinel: fetch the next page when it scrolls
               * into view; hidden once the feed is exhausted */}
              {hasMore && (
                <div className="activity-sentinel" ref={sentinelRef}>
                  {loadingMore ? t("ov.loadingMore") : ""}
                </div>
              )}
              {!hasMore && (accumulatedItems.length > 0 || accumulatedNotifications.length > 0) && (
                <div className="activity-sentinel is-end">{t("ov.feedEnd")}</div>
              )}
            </div>
          )}
        </section>
      </div>
    </section>
  );
}
