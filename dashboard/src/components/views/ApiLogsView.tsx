import { fmtTimeWithAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
// Request History — embedded section inside Mission Control's API Keys view.
// Reads the frozen server contract
// GET /api/usage/logs?days&key_id&outcome&limit&offset → {logs,total}
// (400 invalid_key_id / invalid_outcome on bad params — the UI only sends
// valid shapes). Filter bar (days / key / outcome) + status-chip table with
// offset pagination and a real empty state.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchApiKeys,
  fetchUsageLogs,
  type ApiKeyRow,
  type UsageLogRow,
} from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { Chip } from "../common/ui";
import { ChevronLeftIcon, ChevronRightIcon, RefreshIcon } from "../common/Icons";

const PAGE_SIZE = 50;

type Days = 7 | 14 | 30;
const DAY_OPTIONS: Days[] = [7, 14, 30];

type Outcome = "all" | "ok" | "error";

export function ApiLogsTab(props?: { keys?: ApiKeyRow[]; refreshTick?: number }) {
  const { lang, t } = useLang();
  const now = useDashboardClock();

  const [days, setDays] = useState<Days>(14);
  const [keyId, setKeyId] = useState("");
  const [outcome, setOutcome] = useState<Outcome>("all");
  const [fetchedKeys, setFetchedKeys] = useState<ApiKeyRow[]>([]);
  const keys = props?.keys ?? fetchedKeys;

  const [logs, setLogs] = useState<UsageLogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const loadKeys = useCallback(async () => {
    const res = await fetchApiKeys();
    if (res.error) return; // dropdown stays on "all keys" — non-fatal
    setFetchedKeys(res.keys);
  }, []);

  // Monotonic sequence guard: rapid filter changes fire overlapping requests
  // — only the latest response may land in state, otherwise a slow older
  // response overwrites fresh results.
  const loadSeqRef = useRef(0);
  const load = useCallback(
    async (atOffset: number) => {
      const seq = ++loadSeqRef.current;
      setLoading(true);
      const res = await fetchUsageLogs({
        days,
        ...(keyId ? { keyId } : {}),
        ...(outcome !== "all" ? { outcome } : {}),
        limit: PAGE_SIZE,
        offset: atOffset,
      });
      if (seq !== loadSeqRef.current) return;
      setLoading(false);
      if (res.error) {
        setError(res.error);
        return;
      }
      setError("");
      setLogs(res.data?.logs ?? []);
      setTotal(res.data?.total ?? 0);
    },
    [days, keyId, outcome],
  );

  useEffect(() => {
    if (props?.keys === undefined) {
      void loadKeys();
    }
  }, [props?.keys, loadKeys]);

  // Clear selected key filter if that key was deleted from the parent list.
  useEffect(() => {
    if (props?.keys && keyId && !props.keys.some((k) => k.id === keyId)) {
      setKeyId("");
    }
  }, [props?.keys, keyId]);

  // Any filter change resets to page 0 and refetches.
  useEffect(() => {
    setOffset(0);
    void load(0);
  }, [load]);

  const offsetRef = useRef(0);
  offsetRef.current = offset;
  const lastRefreshTickRef = useRef(props?.refreshTick ?? 0);
  useEffect(() => {
    const tick = props?.refreshTick ?? 0;
    if (tick === lastRefreshTickRef.current) return;
    lastRefreshTickRef.current = tick;
    void load(offsetRef.current);
  }, [props?.refreshTick, load]);

  const goTo = (next: number) => {
    setOffset(next);
    void load(next);
  };

  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + logs.length, total);
  const hasPrev = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;

  return (
    <section className="ov-section logs-section" aria-label={t("logs.aria")}>
      <div className="ov-section-head">
        <div className="ov-section-title">
          <h3>{t("logs.title")}</h3>
        </div>
        <span className="ov-section-sub">{t("logs.sub")}</span>
      </div>

      <div className="filter-bar logs-filter" role="group" aria-label={t("logs.filtersAria")}>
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

        <select
          className="logs-key-select"
          value={keyId}
          aria-label={t("logs.keyAria")}
          onChange={(e) => setKeyId(e.target.value)}
        >
          <option value="">{t("logs.keyAll")}</option>
          {keys.map((k) => (
            <option key={k.id} value={k.id}>
              {k.name}
            </option>
          ))}
        </select>

        <div className="filter-pills" role="group" aria-label={t("logs.filtersAria")}>
          {(["all", "ok", "error"] as Outcome[]).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={outcome === option}
              className={`filter-pill${outcome === option ? " on" : ""}`}
              onClick={() => setOutcome(option)}
            >
              {option === "all"
                ? t("logs.outcomeAll")
                : option === "ok"
                  ? t("logs.outcomeOk")
                  : t("logs.outcomeErr")}
            </button>
          ))}
        </div>

        <span className="grow" />
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() => goTo(offset)}
          aria-label={t("common.refresh")}
        >
          <RefreshIcon size={14} />
        </button>
      </div>

      {error && (
        <div className="banner-error" role="alert">
          <span>{t("logs.loadErr", { err: error })}</span>
          <button type="button" className="btn-ghost btn-sm" onClick={() => goTo(offset)}>
            {t("common.retry")}
          </button>
        </div>
      )}

      {loading ? (
        <div className="activity-skeletons" aria-label={t("logs.aria")}>
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skeleton-row">
              <div className="skeleton-line w-30" />
              <div className="skeleton-line w-70" />
            </div>
          ))}
        </div>
      ) : !error && logs.length === 0 ? (
        <div className="ov-empty-card">
          <p>{t("logs.empty")}</p>
        </div>
      ) : (
        !error && (
          <div className="keys-scroll">
            <div className="keys-table logs-table" role="table" aria-label={t("logs.tableAria")}>
              <div className="keys-head" role="row">
                <span role="columnheader">{t("logs.colTime")}</span>
                <span role="columnheader">{t("logs.colKey")}</span>
                <span role="columnheader">{t("logs.colEndpoint")}</span>
                <span role="columnheader">{t("logs.colModel")}</span>
                <span role="columnheader">{t("logs.colStatus")}</span>
                <span role="columnheader" className="keys-num">
                  {t("logs.colLatency")}
                </span>
                <span role="columnheader">{t("logs.colError")}</span>
              </div>
              {logs.map((row) => (
                <div className="keys-row" role="row" key={row.id}>
                  <span role="cell" className="keys-time">
                    {fmtTimeWithAge(row.created_at, lang, now)}
                  </span>
                  <span role="cell" className="keys-name" title={row.key_name ?? row.key_id ?? ""}>
                    {row.key_name ?? row.key_id ?? t("logs.unknownKey")}
                  </span>
                  <span role="cell">
                    <code className="logs-endpoint" title={row.endpoint}>
                      {row.endpoint}
                    </code>
                  </span>
                  <span role="cell">
                    <span className="logs-model" title={row.model}>
                      {row.model || "—"}
                    </span>
                  </span>
                  <span role="cell">
                    {/* 2xx → success tone, 4xx/5xx → danger tone */}
                    <Chip
                      state={row.status < 400 ? "idle" : "failed"}
                      label={String(row.status)}
                    />
                  </span>
                  <span role="cell" className="keys-num">
                    {row.latency_ms}
                  </span>
                  <span role="cell">
                    <span className="logs-error" title={row.error ?? undefined}>
                      {row.error ?? "—"}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )
      )}

      {!loading && !error && total > 0 && (
        <div className="pane-actions logs-pagination">
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={!hasPrev}
            onClick={() => goTo(Math.max(0, offset - PAGE_SIZE))}
            aria-label={t("logs.pagePrev")}
          >
            <ChevronLeftIcon size={13} />
            <span>{t("logs.pagePrev")}</span>
          </button>
          <span className="logs-page-info">
            {t("logs.pageOf", { from, to, total })}
          </span>
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={!hasNext}
            onClick={() => goTo(offset + PAGE_SIZE)}
            aria-label={t("logs.pageNext")}
          >
            <span>{t("logs.pageNext")}</span>
            <ChevronRightIcon size={13} />
          </button>
        </div>
      )}
    </section>
  );
}
