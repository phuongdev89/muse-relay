import { useCallback, useEffect, useMemo, useState } from "react";
import {
  createApiKey,
  deleteApiKey,
  fetchApiKeys,
  fetchRelayUsageSummary,
  fetchUsageSummary,
  revokeApiKey,
  type ApiKeyRow,
  type CreatedApiKey,
  type RelayUsageSummary,
  type UsageSummary,
} from "../../lib/api";
import { fmtDayLabel, fmtRelativeAge, fmtTime, type MuseFleetSummary } from "../../lib/format";
import { tNow, useLang, type I18nKey } from "../../lib/i18n";
import type { ConsoleTab, Muse, OpenAIAgent, ProjectAgent } from "../../types";
import { BarChart, CHART_COLORS, HBarChart, LineChart, type ChartSeries } from "../common/charts";
import {
  CheckIcon,
  ChevronLeftIcon,
  CopyIcon,
  FileTextIcon,
  KeyIcon,
  PanelRightIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
  WrenchIcon,
} from "../common/Icons";
import { Chip, ErrorMsg, Modal, copyText, toast } from "../common/ui";
import { OpenAIAgentModal } from "../modals/OpenAIAgentModal";
import { AgentsAdminView } from "./AgentsAdminView";
import { ApiDocsTab } from "./ApiDocsView";
import { ApiLogsTab } from "./ApiLogsView";
import { MigrationsView } from "./MigrationsView";

type NumDays = 7 | 14 | 30;

const DAY_OPTIONS: NumDays[] = [7, 14, 30];

/** One pane-head per tab: the header carries the function's own title (the
 * same label the sidebar submenu uses), not a fixed "Mission Control" banner.
 * Agents gets a dynamic sub (fleet counts), the rest a static one. */
const TAB_HEAD: Record<ConsoleTab, { titleKey: I18nKey; subKey: I18nKey }> = {
  dashboard: { titleKey: "mc.tabDashboard", subKey: "mc.tabDashboardSub" },
  agents: { titleKey: "mc.tabAgents", subKey: "agents.sub" },
  migrations: { titleKey: "mc.tabMigrations", subKey: "mc.tabMigrationsSub" },
  keys: { titleKey: "mc.tabKeys", subKey: "keys.sub" },
  docs: { titleKey: "mc.tabDocs", subKey: "docs.sub" },
  logs: { titleKey: "mc.tabLogs", subKey: "logs.sub" },
};

/** Mission Control — the admin home. One section per room, selected by the
 * sidebar submenu (prop `tab`); the old in-page tab bar is gone. Sections:
 * Dashboard (usage charts) · Agents · API Keys · API Docs · Request History. */
export function ConsoleView(props: {
  tab: ConsoleTab;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  projectAgents: ProjectAgent[];
  fleetSummary: Map<string, MuseFleetSummary>;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onSwitchTab: (tab: ConsoleTab) => void;
  onRefresh: () => void;
  onAddMuse: () => void;
  onOpenMuseGuide?: (muse: Muse) => void;
  onOpenMuseRoom: (recipient: string) => void;
  onMuseUpdated: (
    recipient: string,
    patch: {
      name?: string;
      email_owner?: string | null;
      dropbox_root?: string;
      cap_chat?: boolean;
      cap_image?: boolean;
      cap_video?: boolean;
    },
  ) => void;
  onMuseRotated?: () => void;
  onMuseDeleted: (recipient: string) => void;
  onOpenAIChanged: () => void;
}) {
  const { t } = useLang();
  const { tab, onSwitchTab, inspectorOpen, onToggleInspector, ...restProps } = props;
  const [oaiCreateOpen, setOaiCreateOpen] = useState(false);
  const [keysCreateOpen, setKeysCreateOpen] = useState(false);
  const [keysRefreshTick, setKeysRefreshTick] = useState(0);
  const head = TAB_HEAD[tab];

  return (
    <section className="console-pane fade" aria-label={t("console.aria")}>
      <div className="pane-head">
        <div className="pane-title-group">
          <h2>{t(head.titleKey)}</h2>
          <span className="sub">
            {tab === "agents"
              ? t("agents.sub", { muses: props.muses.length, openai: props.openaiAgents.length })
              : t(head.subKey)}
          </span>
        </div>
        {(tab === "agents" || tab === "migrations" || tab === "keys" || tab === "docs") && (
          <>
            <span className="grow" />
            <div className="pane-head-actions">
              {tab === "agents" ? (
                <>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => onSwitchTab("migrations")}
                  >
                    <WrenchIcon size={14} />
                    <span>{t("agents.patchesBtn")}</span>
                  </button>
                  <button type="button" className="btn-ghost" onClick={props.onAddMuse}>
                    <PlusIcon size={14} />
                    <span>{t("agents.addMuse")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setOaiCreateOpen(true)}
                  >
                    <PlusIcon size={14} />
                    <span>{t("agents.addOpenAI")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={props.onRefresh}
                    title={t("common.refresh")}
                    aria-label={t("common.refresh")}
                  >
                    <RefreshIcon size={14} />
                    <span className="hide-xs">{t("common.refresh")}</span>
                  </button>
                </>
              ) : tab === "migrations" ? (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => onSwitchTab("agents")}
                >
                  <ChevronLeftIcon size={14} />
                  <span>{t("mig.backToAgents")}</span>
                </button>
              ) : tab === "keys" ? (
                <>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => onSwitchTab("docs")}
                  >
                    <FileTextIcon size={14} />
                    <span>{t("mc.tabDocs")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setKeysCreateOpen(true)}
                  >
                    <PlusIcon size={14} />
                    <span>{t("keys.newBtn")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setKeysRefreshTick((n) => n + 1)}
                    title={t("common.refresh")}
                    aria-label={t("common.refresh")}
                  >
                    <RefreshIcon size={14} />
                    <span className="hide-xs">{t("common.refresh")}</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => onSwitchTab("keys")}
                >
                  <ChevronLeftIcon size={14} />
                  <span>{t("keys.backToKeys")}</span>
                </button>
              )}
              {(tab === "agents" || tab === "migrations") && (
                <button
                  type="button"
                  className={`btn-ghost btn-inspector-toggle${inspectorOpen ? " active" : ""}`}
                  onClick={onToggleInspector}
                  aria-pressed={inspectorOpen}
                  title={t("common.toggleInspector")}
                  aria-label={t("common.toggleInspector")}
                >
                  <PanelRightIcon size={15} />
                  <span className="hide-xs">{t("common.details")}</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {tab === "dashboard" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabDashboard")}>
          <DashboardTab />
        </div>
      )}
      {tab === "agents" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabAgents")}>
          <AgentsAdminView {...restProps} onAddOpenAI={() => setOaiCreateOpen(true)} />
        </div>
      )}
      {tab === "migrations" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabMigrations")}>
          <MigrationsView onFleetChanged={props.onRefresh} />
        </div>
      )}
      {tab === "keys" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabKeys")}>
          <ApiKeysTab
            createOpen={keysCreateOpen}
            onOpenCreate={() => setKeysCreateOpen(true)}
            onCloseCreate={() => setKeysCreateOpen(false)}
            refreshTick={keysRefreshTick}
          />
        </div>
      )}
      {tab === "docs" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabDocs")}>
          <ApiDocsTab />
        </div>
      )}
      {tab === "logs" && (
        <div className="console-tab-panel" role="tabpanel" aria-label={t("mc.tabLogs")}>
          <ApiLogsTab />
        </div>
      )}

      {tab === "agents" && oaiCreateOpen && (
        <OpenAIAgentModal
          agent={null}
          onClose={() => setOaiCreateOpen(false)}
          onSaved={() => props.onOpenAIChanged()}
        />
      )}
    </section>
  );
}

// ---- Dashboard tab: usage KPIs + charts -------------------------------------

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

function DashboardTab() {
  const { lang, t } = useLang();
  const [days, setDays] = useState<NumDays>(14);
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  const [relay, setRelay] = useState<RelayUsageSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async (d: NumDays) => {
    setLoading(true);
    const [s, r] = await Promise.all([fetchUsageSummary(d), fetchRelayUsageSummary(d)]);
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
  }, [days, load]);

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

  return (
    <div className="overview-scroll">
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

      {!loading && !error && summary && summary.days.length === 0 ? (
        <div className="ov-empty-card">
          <p>{t("console.emptyData")}</p>
        </div>
      ) : (
        <>
          <section className="ov-section" aria-label={t("console.chartRequestsAria")}>
            <div className="ov-section-head">
              <div className="ov-section-title">
                <h3>{t("console.chartRequestsTitle")}</h3>
              </div>
            </div>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
              ) : (
                <LineChart
                  data={requestData}
                  series={requestSeries}
                  ariaLabel={t("console.chartRequestsAria")}
                  area
                />
              )}
            </div>
          </section>

          <section className="ov-section" aria-label={t("console.chartRelayAria")}>
            <div className="ov-section-head">
              <div className="ov-section-title">
                <h3>{t("console.chartRelayTitle")}</h3>
              </div>
            </div>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
              ) : (
                <BarChart
                  data={relayData}
                  series={relaySeries}
                  ariaLabel={t("console.chartRelayAria")}
                />
              )}
            </div>
          </section>

          <section className="ov-section" aria-label={t("console.chartModelAria")}>
            <div className="ov-section-head">
              <div className="ov-section-title">
                <h3>{t("console.chartModelTitle")}</h3>
              </div>
            </div>
            <div className="chart-card">
              {loading ? (
                <div className="chart-skeleton">
                  <div className="skeleton-line w-70" />
                  <div className="skeleton-line w-40" />
                </div>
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
          </section>

          <section className="ov-section" aria-label={t("console.byKeyAria")}>
            <div className="ov-section-head">
              <div className="ov-section-title">
                <h3>{t("console.byKeyTitle")}</h3>
              </div>
            </div>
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
          </section>
        </>
      )}
    </div>
  );
}

// ---- API Keys tab ------------------------------------------------------------

type KeyStatus = "active" | "revoked" | "expired";

function apiKeyStatus(row: ApiKeyRow): KeyStatus {
  if (row.revoked_at) return "revoked";
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return "expired";
  return "active";
}

const KEY_CHIP: Record<KeyStatus, { state: string; labelKey: I18nKey }> = {
  active: { state: "idle", labelKey: "keys.statusActive" },
  revoked: { state: "failed", labelKey: "keys.statusRevoked" },
  expired: { state: "expired", labelKey: "keys.statusExpired" },
};

function ApiKeysTab(props: {
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
  refreshTick: number;
}) {
  const { lang, t } = useLang();
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [createdKey, setCreatedKey] = useState<CreatedApiKey | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ApiKeyRow | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await fetchApiKeys();
    setLoading(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError("");
    // newest first so a fresh key is visible without scrolling
    setKeys([...res.keys].sort((a, b) => b.created_at.localeCompare(a.created_at)));
  }, []);

  useEffect(() => {
    void load();
  }, [load, props.refreshTick]);

  async function confirmRevoke(row: ApiKeyRow) {
    if (busy) return;
    setBusy(true);
    const res = await revokeApiKey(row.id);
    setBusy(false);
    setRevokingId(null);
    if (res.error) {
      toast(t("keys.revokeErr", { err: res.error }));
      return;
    }
    toast(t("keys.revokeOk"));
    void load();
  }

  return (
    <div className="overview-scroll">
      {error && (
        <div className="banner-error" role="alert">
          <span>{t("keys.loadErr", { err: error })}</span>
          <button type="button" className="btn-ghost btn-sm" onClick={() => void load()}>
            {t("common.retry")}
          </button>
        </div>
      )}

      {loading ? (
        <div className="activity-skeletons">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton-row">
              <div className="skeleton-line w-30" />
              <div className="skeleton-line w-70" />
            </div>
          ))}
        </div>
      ) : !error && keys.length === 0 ? (
        <div className="ov-empty-card">
          <p>{t("keys.empty")}</p>
          <button type="button" className="btn" onClick={props.onOpenCreate}>
            <PlusIcon size={15} />
            <span>{t("keys.newBtn")}</span>
          </button>
        </div>
      ) : (
        !error && (
          <div className="keys-scroll">
            <div className="keys-table" role="table" aria-label={t("keys.aria")}>
              <div className="keys-head" role="row">
                <span role="columnheader">{t("keys.colName")}</span>
                <span role="columnheader">{t("keys.colKey")}</span>
                <span role="columnheader">{t("keys.colCreated")}</span>
                <span role="columnheader">{t("keys.colLastUsed")}</span>
                <span role="columnheader">{t("keys.colStatus")}</span>
                <span role="columnheader" className="keys-head-actions">
                  {t("keys.colActions")}
                </span>
              </div>
              {keys.map((row) => {
                const status = apiKeyStatus(row);
                const chip = KEY_CHIP[status];
                const secret = row.key;
                return (
                  <div className="keys-row" role="row" key={row.id}>
                    <span role="cell" className="keys-name" title={row.name}>
                      {row.name}
                    </span>
                    <span role="cell" className="keys-keycell">
                      <code className="keys-prefix" title={secret ?? row.prefix}>
                        {secret ?? `${row.prefix}••••••••`}
                      </code>
                      {secret && (
                        <button
                          type="button"
                          className="btn-quiet btn-icon-copy"
                          aria-label={t("keys.copyBtn")}
                          title={t("keys.copyBtn")}
                          onClick={() => void copyText(secret, t("keys.copied"))}
                        >
                          <CopyIcon size={12} />
                        </button>
                      )}
                    </span>
                    <span role="cell" className="keys-time">
                      {fmtTime(row.created_at, lang)}
                    </span>
                    <span role="cell" className="keys-time">
                      {row.last_used_at
                        ? fmtRelativeAge(row.last_used_at, lang)
                        : t("keys.neverUsed")}
                    </span>
                    <span role="cell">
                      <Chip state={chip.state} label={t(chip.labelKey)} />
                    </span>
                    <span role="cell" className="keys-actions">
                      {revokingId === row.id ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busy}
                            onClick={() => void confirmRevoke(row)}
                          >
                            {t("keys.revokeConfirm")}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            onClick={() => setRevokingId(null)}
                          >
                            {t("common.cancel")}
                          </button>
                        </>
                      ) : (
                        <>
                          {status === "active" && (
                            <button
                              type="button"
                              className="btn-ghost btn-sm"
                              onClick={() => setRevokingId(row.id)}
                            >
                              {t("keys.revokeBtn")}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn-ghost btn-sm btn-icon-only danger-text"
                            aria-label={t("keys.deleteTitle", { name: row.name })}
                            title={t("keys.deleteTitle", { name: row.name })}
                            onClick={() => setConfirmDelete(row)}
                          >
                            <TrashIcon size={13} />
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )
      )}

      {props.createOpen && (
        <CreateKeyModal
          onClose={props.onCloseCreate}
          onCreated={(key) => {
            props.onCloseCreate();
            setCreatedKey(key);
            void load();
          }}
        />
      )}

      {createdKey && (
        <Modal open onClose={() => setCreatedKey(null)} labelledBy="nk-done-title">
          <h2 id="nk-done-title">{t("keys.createdTitle")}</h2>
          <p className="lead">{t("keys.createdLead")}</p>
          <div className="token-panel">
            <div className="tp-head">
              <KeyIcon size={15} />
              <span>{createdKey.name}</span>
            </div>
            <KeySecretRow token={createdKey.key} />
            <p className="token-note">{t("keys.createdLead")}</p>
          </div>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setCreatedKey(null)}>
              {t("keys.createdDone")}
            </button>
          </div>
        </Modal>
      )}

      {confirmDelete && (
        <DeleteKeyModal
          row={confirmDelete}
          onClose={() => setConfirmDelete(null)}
          onDeleted={() => {
            setConfirmDelete(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

/** Full API key secret row: code + copy button. Copy failures (the owner
 * hits this on non-secure LAN http) MUST be surfaced: the success state only
 * flips on a real `true` from copyText, and a "Select key" affordance
 * appears so the key can be copied manually. */
function KeySecretRow({ token }: { token: string }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);

  function selectKeyManually() {
    const code = document.getElementById("onetime-key-value");
    if (!code) return;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(code);
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  return (
    <div>
      <div className="token-row">
        <code id="onetime-key-value" className="token-value">{token}</code>
        <button
          type="button"
          className="btn-ghost btn-copy-token"
          onClick={() => {
            void copyText(token, t("keys.copied")).then((ok) => {
              if (ok) {
                setFailed(false);
                setCopied(true);
                setTimeout(() => setCopied(false), 1800);
              } else {
                setCopied(false);
                setFailed(true);
              }
            });
          }}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          <span>{copied ? t("keys.copied") : t("keys.copyBtn")}</span>
        </button>
      </div>
      {failed && (
        <div role="alert">
          <ErrorMsg text={t("keys.copyErr")} />
          <button type="button" className="btn-ghost btn-sm" onClick={selectKeyManually}>
            <span>{t("keys.selectKeyBtn")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function CreateKeyModal(props: {
  onClose: () => void;
  onCreated: (key: CreatedApiKey) => void;
}) {
  const { t } = useLang();
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const todayIso = useMemo(() => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }, []);

  async function submit() {
    const trimmed = name.trim();
    if (trimmed.length < 1 || trimmed.length > 64) {
      setError(t("keys.nameErr"));
      return;
    }
    if (saving) return;
    setSaving(true);
    setError("");
    let expiresAt: string | undefined;
    if (expiry) {
      const parsed = new Date(`${expiry}T23:59:59`);
      expiresAt = Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
    }
    const res = await createApiKey(trimmed, expiresAt);
    setSaving(false);
    if (res.error || !res.key) {
      setError(t("keys.createErr", { err: res.error ?? "" }));
      return;
    }
    toast(t("keys.createdTitle"));
    props.onCreated(res.key);
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="nk-title">
      <h2 id="nk-title">{t("keys.createTitle")}</h2>
      <label htmlFor="nk-name">{t("keys.nameLabel")}</label>
      <input
        id="nk-name"
        value={name}
        maxLength={64}
        placeholder={t("keys.namePlaceholder")}
        autoComplete="off"
        onChange={(e) => setName(e.target.value)}
      />
      <label htmlFor="nk-expiry">{t("keys.expiryLabel")}</label>
      <input
        id="nk-expiry"
        type="date"
        min={todayIso}
        value={expiry}
        onChange={(e) => setExpiry(e.target.value)}
      />
      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn${saving ? " is-loading" : ""}`}
          disabled={saving}
          onClick={() => void submit()}
        >
          {saving ? t("common.saving") : t("keys.createBtn")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}

function DeleteKeyModal(props: {
  row: ApiKeyRow;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useLang();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    setError("");
    const res = await deleteApiKey(props.row.id);
    setDeleting(false);
    if (res.error) {
      setError(t("keys.deleteErr", { err: res.error }));
      return;
    }
    toast(t("keys.deleteOk"));
    props.onDeleted();
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="kd-title">
      <h2 id="kd-title">{t("keys.deleteTitle", { name: props.row.name })}</h2>
      <p className="lead">{t("keys.deleteLead")}</p>
      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn btn-danger${deleting ? " is-loading" : ""}`}
          disabled={deleting}
          onClick={() => void remove()}
        >
          {deleting ? t("common.deleting") : t("keys.deleteConfirm")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.keep")}
        </button>
      </div>
    </Modal>
  );
}
