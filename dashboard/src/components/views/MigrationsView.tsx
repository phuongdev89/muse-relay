import { useDashboardClock } from "../../lib/useDashboardClock";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  clearAllMigrations,
  createAndDispatchMigration,
  deleteMigration,
  fetchMigrationOverview,
  retryMigrationPatch,
  syncFleetMigrations,
} from "../../lib/api";
import { fmtRelativeAge, fmtTime } from "../../lib/format";
import { useLang } from "../../lib/i18n";
import type {
  MigrationMuseStatus,
  MigrationOverview,
  MigrationPatchRun,
  PatchDirection,
  RelayMigration,
} from "../../types";
import { CheckIcon, CopyIcon, RefreshIcon, TrashIcon } from "../common/Icons";
import { ErrorMsg, Modal, copyText, toast } from "../common/ui";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function bumpPatchSemver(raw: string | null | undefined): string {
  const m = raw?.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return "1.0.1";
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

function truncateKey(raw: string): string {
  if (raw.length <= 16) return raw;
  return `${raw.slice(0, 8)}…${raw.slice(-6)}`;
}

export function MigrationsView(props: { onFleetChanged?: () => void }) {
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const [overview, setOverview] = useState<MigrationOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");

  // Publish form state
  const [direction, setDirection] = useState<PatchDirection>("upgrade");
  const [semver, setSemver] = useState("");
  const [rollbackTargetSeq, setRollbackTargetSeq] = useState<string>("");
  const [targetSemver, setTargetSemver] = useState("");
  const [notes, setNotes] = useState("");
  const [claimTtlMinutes, setClaimTtlMinutes] = useState("30");
  const [prompt, setPrompt] = useState("");
  const [formError, setFormError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const semverTouchedRef = useRef(false);

  // Sync / retry / delete / expand UI state
  const [syncing, setSyncing] = useState(false);
  const [retryingKey, setRetryingKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RelayMigration | "all" | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    const { overview: data, error } = await fetchMigrationOverview();
    if (!silent) setLoading(false);
    if (error || !data) {
      setLoadError(error || t("api.failed"));
      return;
    }
    setLoadError("");
    setOverview(data);
    if (!semverTouchedRef.current) {
      const latestVer = data.migrations[0]?.semver ?? data.muses.find((m) => m.relay_version)?.relay_version;
      setSemver(bumpPatchSemver(latestVer));
    }
  }, [t]);

  useEffect(() => {
    void load(false);
  }, [load]);

  const hasInFlightRuns = useMemo(() => {
    if (!overview) return false;
    return overview.runs.some((r) => r.status === "pending" || r.status === "processing");
  }, [overview]);

  useEffect(() => {
    if (!hasInFlightRuns) return;
    const tmr = window.setInterval(() => {
      void load(true);
    }, 5000);
    return () => window.clearInterval(tmr);
  }, [hasInFlightRuns, load]);

  const migrationsAsc = useMemo(() => {
    if (!overview) return [];
    return [...overview.migrations].sort((a, b) => a.seq - b.seq);
  }, [overview]);

  const runsByMuseAndMigration = useMemo(() => {
    const map = new Map<string, MigrationPatchRun>();
    if (!overview) return map;
    for (const r of overview.runs) {
      map.set(`${r.recipient.toLowerCase()}:${r.migration_id}`, r);
    }
    return map;
  }, [overview]);

  const runsByMigration = useMemo(() => {
    const map = new Map<string, MigrationPatchRun[]>();
    if (!overview) return map;
    for (const r of overview.runs) {
      const list = map.get(r.migration_id) ?? [];
      list.push(r);
      map.set(r.migration_id, list);
    }
    return map;
  }, [overview]);

  const stats = useMemo(() => {
    const migrations = overview?.migrations ?? [];
    const muses = overview?.muses ?? [];
    const runs = overview?.runs ?? [];
    const totalMig = migrations.length;
    const latest = migrations[0] ?? null;
    const activeRuns = runs.filter(
      (r) => r.status === "pending" || r.status === "processing",
    ).length;
    const failedRuns = runs.filter((r) => r.status === "failed").length;

    const readyMuses = muses.filter((m) => m.setup_done !== false);

    let upToDate = 0;
    if (totalMig > 0) {
      for (const m of readyMuses) {
        const allApplied = migrations.every((mig) => {
          const st = runsByMuseAndMigration.get(`${m.recipient.toLowerCase()}:${mig.id}`)?.status;
          return st === "applied" || st === "skipped";
        });
        if (allApplied) upToDate++;
      }
    }

    return {
      totalMig,
      latest,
      totalMuses: readyMuses.length,
      allMusesCount: muses.length,
      upToDate,
      activeRuns,
      failedRuns,
    };
  }, [overview, runsByMuseAndMigration]);

  function onDirectionChange(next: PatchDirection) {
    setDirection(next);
    setFormError("");
    if (next === "rollback" && overview && overview.migrations.length > 0) {
      const candidate = overview.migrations[1] ?? overview.migrations[0];
      setRollbackTargetSeq(String(candidate.seq));
      setSemver(candidate.semver);
      setTargetSemver(candidate.semver);
      semverTouchedRef.current = true;
    } else if (next === "upgrade" && overview) {
      setRollbackTargetSeq("");
      setTargetSemver("");
      const latestVer =
        overview.migrations[0]?.semver ?? overview.muses.find((m) => m.relay_version)?.relay_version;
      setSemver(bumpPatchSemver(latestVer));
      semverTouchedRef.current = false;
    } else {
      setRollbackTargetSeq("");
      setTargetSemver("");
    }
  }

  function onSelectRollbackTarget(seqStr: string) {
    setRollbackTargetSeq(seqStr);
    if (!seqStr || !overview) return;
    const found = overview.migrations.find((m) => String(m.seq) === seqStr);
    if (found) {
      setSemver(found.semver);
      setTargetSemver(found.semver);
      semverTouchedRef.current = true;
    }
  }

  async function handlePublish(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setFormError("");

    const trimmedSemver = semver.trim();
    const trimmedPrompt = prompt.trim();
    const trimmedNotes = notes.trim();
    const trimmedTargetSemver = targetSemver.trim();

    if (!SEMVER_RE.test(trimmedSemver)) {
      setFormError(t("mig.errSemver"));
      return;
    }
    if (!trimmedPrompt) {
      setFormError(t("mig.errPrompt"));
      return;
    }
    if (trimmedTargetSemver && !SEMVER_RE.test(trimmedTargetSemver)) {
      setFormError(t("mig.errSemver"));
      return;
    }

    const parsedTtl = Number(claimTtlMinutes.trim() || "30");
    const validTtl =
      Number.isInteger(parsedTtl) && parsedTtl >= 1 && parsedTtl <= 1440
        ? parsedTtl
        : 30;

    setSubmitting(true);
    const { migration, sync, error } = await createAndDispatchMigration({
      semver: trimmedSemver,
      direction,
      prompt: trimmedPrompt,
      notes: trimmedNotes || undefined,
      claim_ttl_minutes: validTtl,
      target_migration_seq: rollbackTargetSeq ? Number(rollbackTargetSeq) : null,
      target_semver: trimmedTargetSemver || null,
    });
    setSubmitting(false);

    if (error || !migration) {
      setFormError(t("common.errorPrefix", { err: error ?? t("api.failed") }));
      return;
    }

    setPrompt("");
    setNotes("");
    semverTouchedRef.current = false;
    toast(
      sync && sync.queued > 0
        ? t("mig.sentOk", { seq: migration.seq, ver: migration.semver, queued: sync.queued })
        : t("mig.sentSavedNoQueue", { seq: migration.seq, ver: migration.semver }),
    );
    await load(true);
    props.onFleetChanged?.();
  }

  async function handleSync() {
    if (syncing) return;
    setSyncing(true);
    const { sync, error } = await syncFleetMigrations();
    setSyncing(false);
    if (error) {
      toast(t("common.errorPrefix", { err: error }));
      return;
    }
    if (sync && sync.queued > 0) {
      toast(t("mig.syncOk", { queued: sync.queued }));
    } else {
      toast(t("mig.syncNoop"));
    }
    await load(true);
  }

  async function handleRetry(migrationId: string, recipient: string) {
    const key = `${recipient}:${migrationId}`;
    if (retryingKey) return;
    setRetryingKey(key);
    const { queued, errors, error } = await retryMigrationPatch({
      migration_id: migrationId,
      recipient,
    });
    setRetryingKey(null);
    if (error || errors.length > 0) {
      toast(t("common.errorPrefix", { err: error || errors.join(", ") }));
      return;
    }
    if (queued > 0) toast(t("mig.retryOk"));
    await load(true);
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    const res =
      deleteTarget === "all"
        ? await clearAllMigrations()
        : await deleteMigration(deleteTarget.id);
    setDeleting(false);
    if (res.error) {
      setDeleteError(res.error);
      return;
    }
    const deletedItem = deleteTarget;
    setDeleteTarget(null);
    toast(
      deletedItem === "all"
        ? t("mig.clearAllOk")
        : t("mig.deleteOneOk", { seq: deletedItem.seq }),
    );
    await load(true);
    props.onFleetChanged?.();
  }

  function toggleExpanded(id: string) {
    setExpandedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function summarizeMuseProgress(muse: MigrationMuseStatus): {
    doneCount: number;
    tone: "ok" | "wait" | "busy" | "bad" | "muted";
    statusText: string;
    blockedRun: MigrationPatchRun | null;
  } {
    if (muse.setup_done === false) {
      return {
        doneCount: 0,
        tone: "muted",
        statusText: t("mig.museNotSetup"),
        blockedRun: null,
      };
    }
    if (migrationsAsc.length === 0) {
      return {
        doneCount: 0,
        tone: "muted",
        statusText: t("mig.museNoMigrations"),
        blockedRun: null,
      };
    }

    let doneCount = 0;
    let firstUnapplied: { mig: RelayMigration; run: MigrationPatchRun | null } | null = null;

    for (const mig of migrationsAsc) {
      const run = runsByMuseAndMigration.get(`${muse.recipient.toLowerCase()}:${mig.id}`) ?? null;
      if (run?.status === "applied" || run?.status === "skipped") {
        doneCount++;
      } else if (!firstUnapplied) {
        firstUnapplied = { mig, run };
      }
    }

    if (!firstUnapplied) {
      return {
        doneCount,
        tone: "ok",
        statusText: t("mig.museSynced"),
        blockedRun: null,
      };
    }

    const { mig, run } = firstUnapplied;
    if (!run) {
      return {
        doneCount,
        tone: "wait",
        statusText: t("mig.museStepUnqueued", { seq: mig.seq }),
        blockedRun: null,
      };
    }
    if (run.status === "processing") {
      return {
        doneCount,
        tone: "busy",
        statusText: t("mig.museStepProcessing", { seq: mig.seq, ver: mig.semver }),
        blockedRun: null,
      };
    }
    if (run.status === "failed") {
      return {
        doneCount,
        tone: "bad",
        statusText: t("mig.museStepFailed", {
          seq: mig.seq,
          err: run.error || t("api.failed"),
        }),
        blockedRun: run,
      };
    }
    return {
      doneCount,
      tone: "wait",
      statusText: t("mig.museStepPending", { seq: mig.seq, ver: mig.semver }),
      blockedRun: null,
    };
  }

  return (
    <section className="admin-pane fade" aria-label={t("mig.aria")}>
      <div className="overview-scroll">
        <div className="pane-actions keys-toolbar">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => void load(false)}
            disabled={loading}
          >
            <RefreshIcon size={14} />
            <span>{t("common.refresh")}</span>
          </button>
          <button
            type="button"
            className={`btn-ghost${syncing ? " is-loading" : ""}`}
            onClick={() => void handleSync()}
            disabled={syncing || loading}
          >
            <RefreshIcon size={14} />
            <span>{syncing ? t("mig.syncingBtn") : t("mig.syncBtn")}</span>
          </button>
          <span className="grow" />
          {overview?.publicKeyBase64 && (
            <span className="mig-key-pill" title={overview.publicKeyBase64}>
              {t("mig.signingReady", { key: truncateKey(overview.publicKeyBase64) })}
            </span>
          )}
        </div>

        <ErrorMsg text={loadError} />

        {/* KPI Strip */}
        <div className="admin-kpi-grid">
          <div className="admin-kpi-card">
            <span className="admin-kpi-label">{t("mig.kpiTotal")}</span>
            <strong className="admin-kpi-value">{stats.totalMig}</strong>
            <span className="admin-kpi-sub">
              {stats.latest
                ? t("mig.kpiLatest", { ver: stats.latest.semver, seq: stats.latest.seq })
                : t("mig.kpiEmpty")}
            </span>
          </div>
          <div className="admin-kpi-card tone-ok">
            <span className="admin-kpi-label">{t("mig.kpiUpToDate")}</span>
            <strong className="admin-kpi-value">
              {stats.upToDate}/{stats.totalMuses}
            </strong>
            <span className="admin-kpi-sub">
              {t("mig.kpiUpToDateSub", { total: stats.totalMuses })}
            </span>
          </div>
          <div className="admin-kpi-card tone-busy">
            <span className="admin-kpi-label">{t("mig.kpiActive")}</span>
            <strong className="admin-kpi-value">{stats.activeRuns}</strong>
            <span className="admin-kpi-sub">{t("mig.kpiActiveSub")}</span>
          </div>
          <div className="admin-kpi-card tone-wait">
            <span className="admin-kpi-label">{t("mig.kpiAttention")}</span>
            <strong className="admin-kpi-value">{stats.failedRuns}</strong>
            <span className="admin-kpi-sub">
              {t("mig.kpiAttentionSub", {
                failed: stats.failedRuns,
              })}
            </span>
          </div>
        </div>

        {/* Publish Migration Form */}
        <form className="mig-form-card" onSubmit={(e) => void handlePublish(e)}>
          <div className="mig-card-head">
            <div>
              <h3>{t("mig.formTitle")}</h3>
              <p className="mig-card-lead">{t("mig.formLead")}</p>
            </div>
          </div>

          {overview && !overview.signingReady && (
            <div className="banner-error" role="alert">
              <span>{t("mig.signingMissing")}</span>
            </div>
          )}

          <div className="mig-form-row">
            <div className="mig-field">
              <span className="mig-label">{t("mig.dirLabel")}</span>
              <div className="filter-bar" role="radiogroup" aria-label={t("mig.dirLabel")}>
                {(["upgrade", "downgrade", "rollback"] as const).map((dir) => (
                  <button
                    key={dir}
                    type="button"
                    role="radio"
                    aria-checked={direction === dir}
                    className={`filter-bar-tab${direction === dir ? " on" : ""}`}
                    onClick={() => onDirectionChange(dir)}
                  >
                    {dir === "upgrade"
                      ? t("mig.dirUpgrade")
                      : dir === "downgrade"
                        ? t("mig.dirDowngrade")
                        : t("mig.dirRollback")}
                  </button>
                ))}
              </div>
            </div>

            {direction === "rollback" && overview && overview.migrations.length > 0 && (
              <div className="mig-field">
                <label className="mig-label" htmlFor="mig-rb-target">
                  {t("mig.rollbackTargetLabel")}
                </label>
                <select
                  id="mig-rb-target"
                  value={rollbackTargetSeq}
                  onChange={(e) => onSelectRollbackTarget(e.target.value)}
                >
                  <option value="">{t("mig.rollbackTargetCustom")}</option>
                  {overview.migrations.map((m) => (
                    <option key={m.id} value={String(m.seq)}>
                      {`#${m.seq} · v${m.semver} (${m.direction})${m.notes ? ` — ${m.notes}` : ""}`}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="mig-field mig-field-sm">
              <label className="mig-label" htmlFor="mig-semver">
                {t("mig.versionLabel")}
              </label>
              <input
                id="mig-semver"
                value={semver}
                placeholder={t("mig.versionPlaceholder")}
                onChange={(e) => {
                  semverTouchedRef.current = true;
                  setSemver(e.target.value);
                  if (direction === "rollback") setTargetSemver(e.target.value);
                }}
              />
            </div>

            {direction === "downgrade" && (
              <div className="mig-field mig-field-sm">
                <label className="mig-label" htmlFor="mig-target-semver">
                  {t("mig.targetSemverLabel")}
                </label>
                <input
                  id="mig-target-semver"
                  value={targetSemver}
                  placeholder={t("mig.versionPlaceholder")}
                  onChange={(e) => setTargetSemver(e.target.value)}
                />
              </div>
            )}

            <div className="mig-field mig-field-grow">
              <label className="mig-label" htmlFor="mig-notes">
                {t("mig.notesLabel")}
              </label>
              <input
                id="mig-notes"
                value={notes}
                maxLength={500}
                placeholder={t("mig.notesPlaceholder")}
                onChange={(e) => setNotes(e.target.value)}
              />
            </div>

            <div className="mig-field">
              <label className="mig-label" htmlFor="mig-claim-ttl">
                {t("mig.claimTtlLabel")}
              </label>
              <input
                id="mig-claim-ttl"
                type="number"
                min={1}
                max={1440}
                step={1}
                value={claimTtlMinutes}
                title={t("mig.claimTtlHint")}
                onChange={(e) => setClaimTtlMinutes(e.target.value)}
              />
            </div>
          </div>

          <div className="mig-field">
            <label className="mig-label" htmlFor="mig-prompt">
              {t("mig.promptLabel")}
            </label>
            <textarea
              id="mig-prompt"
              className="mig-prompt-input"
              rows={6}
              maxLength={20000}
              value={prompt}
              placeholder={t("mig.promptPlaceholder")}
              onChange={(e) => setPrompt(e.target.value)}
            />
            <span className="mig-hint">{t("mig.promptHint", { count: prompt.length })}</span>
          </div>

          <ErrorMsg text={formError} />

          <div className="mig-form-foot">
            <span className="mig-target-note">
              {t("mig.targetFleetNote", { total: stats.totalMuses })}
            </span>
            <button
              type="submit"
              className={`btn${submitting ? " is-loading" : ""}`}
              disabled={submitting || (overview !== null && !overview.signingReady)}
            >
              {submitting ? t("mig.submittingBtn") : t("mig.submitBtn")}
            </button>
          </div>
        </form>

        {/* Per-Muse Migration Progress */}
        <section className="ov-section" aria-label={t("mig.fleetTitle")}>
          <div className="ov-section-head">
            <h3>{t("mig.fleetTitle")}</h3>
          </div>
          {!overview || overview.muses.length === 0 ? (
            <div className="ov-empty-card">
              <p>{loading ? t("mig.loading") : t("mig.fleetEmpty")}</p>
            </div>
          ) : (
            <div className="mig-muse-grid">
              {overview.muses.map((muse) => {
                const prog = summarizeMuseProgress(muse);
                const total = migrationsAsc.length;
                const pct = total > 0 ? Math.round((prog.doneCount / total) * 100) : 0;
                return (
                  <article key={muse.recipient} className={`mig-muse-card tone-${prog.tone}`}>
                    <div className="mig-muse-head">
                      <div className="mig-muse-id">
                        <strong>{muse.name}</strong>
                        <span className="mig-ver-badge">
                          {muse.relay_version
                            ? `v${muse.relay_version}${muse.patch_seq != null ? ` · #${muse.patch_seq}` : ""}`
                            : t("version.unknown")}
                        </span>
                      </div>
                      <span className={`mig-token-pill ${muse.setup_done === false ? "" : "ok"}`}>
                        {muse.setup_done === false ? t("mig.notSetupBadge") : t("mig.authReady")}
                      </span>
                    </div>

                    <div className="mig-progress-row">
                      <div className="usage-bar-track" aria-hidden="true">
                        <span
                          className={`usage-bar-fill tone-${prog.tone === "bad" ? "bad" : prog.tone === "ok" ? "ok" : "warn"}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="mig-progress-count">
                        {t("mig.progressSteps", { done: prog.doneCount, total })}
                      </span>
                    </div>

                    <div className="mig-muse-foot">
                      <span className={`mig-muse-status tone-${prog.tone}`}>{prog.statusText}</span>
                      {prog.blockedRun && (
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          disabled={retryingKey !== null}
                          onClick={() =>
                            void handleRetry(prog.blockedRun!.migration_id, muse.recipient)
                          }
                        >
                          {retryingKey === `${muse.recipient}:${prog.blockedRun.migration_id}`
                            ? t("mig.retryingBtn")
                            : t("mig.retryBtn")}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>

        {/* Migration History */}
        <section className="ov-section" aria-label={t("mig.historyTitle", { count: stats.totalMig })}>
          <div className="ov-section-head">
            <h3>{t("mig.historyTitle", { count: stats.totalMig })}</h3>
            {overview && overview.migrations.length > 0 && (
              <button
                type="button"
                className="btn-ghost btn-sm danger-text"
                onClick={() => {
                  setDeleteError("");
                  setDeleteTarget("all");
                }}
              >
                <TrashIcon size={13} />
                <span>{t("mig.clearAllBtn")}</span>
              </button>
            )}
          </div>

          {!overview || overview.migrations.length === 0 ? (
            <div className="ov-empty-card">
              <p>{loading ? t("mig.loading") : t("mig.historyEmpty")}</p>
            </div>
          ) : (
            <div className="mig-history-list">
              {overview.migrations.map((mig) => {
                const runs = runsByMigration.get(mig.id) ?? [];
                const appliedCount = runs.filter(
                  (r) => r.status === "applied" || r.status === "skipped",
                ).length;
                const expanded = expandedIds.has(mig.id);
                return (
                  <article key={mig.id} className="mig-history-card">
                    <div className="mig-history-head">
                      <div className="mig-history-title">
                        <span className="mig-seq-pill">{`#${mig.seq}`}</span>
                        <span className={`mig-dir-pill dir-${mig.direction}`}>{mig.direction}</span>
                        <strong className="mig-semver-text">{`v${mig.semver}`}</strong>
                        {mig.target_semver && (
                          <span className="mig-target-tag">
                            {t("mig.rollbackRef", {
                              seq: mig.target_migration_seq ?? "—",
                              ver: mig.target_semver,
                            })}
                          </span>
                        )}
                        {mig.notes && <span className="mig-notes-text">{mig.notes}</span>}
                      </div>
                      <div className="mig-history-meta">
                        <span className="mig-applied-count">
                          {`${appliedCount}/${stats.totalMuses} ${t("mig.statusApplied").toLowerCase()}`}
                        </span>
                        <span className="mig-time" title={fmtTime(mig.created_at, lang)}>
                          {fmtRelativeAge(mig.created_at, lang, now)}
                        </span>
                        <button
                          type="button"
                          className="btn-ghost btn-sm"
                          onClick={() => toggleExpanded(mig.id)}
                        >
                          {expanded ? t("mig.hidePrompt") : t("mig.showPrompt")}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost btn-sm btn-icon-only danger-text"
                          aria-label={t("mig.deleteOneAria", { seq: mig.seq })}
                          title={t("mig.deleteOneAria", { seq: mig.seq })}
                          onClick={() => {
                            setDeleteError("");
                            setDeleteTarget(mig);
                          }}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>

                    {runs.length > 0 && (
                      <div className="mig-run-pills">
                        {overview.muses.map((muse) => {
                          const run = runsByMuseAndMigration.get(
                            `${muse.recipient.toLowerCase()}:${mig.id}`,
                          );
                          if (!run) return null;
                          const label =
                            run.status === "applied"
                              ? t("mig.statusApplied")
                              : run.status === "skipped"
                                ? t("mig.statusSkipped")
                                : run.status === "processing"
                                  ? t("mig.statusProcessing")
                                  : run.status === "failed"
                                    ? t("mig.statusFailed")
                                    : t("mig.statusPending");
                          return (
                            <span
                              key={muse.recipient}
                              className={`mig-run-chip st-${run.status}`}
                              title={run.error ?? undefined}
                            >
                              {(run.status === "applied" || run.status === "skipped") && (
                                <CheckIcon size={11} />
                              )}
                              <span>{`${muse.name}: ${label}`}</span>
                              {run.status === "failed" && (
                                <button
                                  type="button"
                                  className="mig-inline-retry"
                                  disabled={retryingKey !== null}
                                  onClick={() => void handleRetry(mig.id, muse.recipient)}
                                >
                                  {t("mig.retryBtn")}
                                </button>
                              )}
                            </span>
                          );
                        })}
                      </div>
                    )}

                    {expanded && (
                      <div className="mig-prompt-drawer">
                        <div className="mig-prompt-drawer-head">
                          <span className="agent-meta-k">{t("mig.promptLabel")}</span>
                          <button
                            type="button"
                            className="btn-quiet btn-sm"
                            onClick={() => void copyText(mig.prompt, t("common.copied"))}
                          >
                            <CopyIcon size={12} />
                            <span>{t("mig.copyPrompt")}</span>
                          </button>
                        </div>
                        <pre className="mig-prompt-pre">{mig.prompt}</pre>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {deleteTarget && (
        <Modal
          open
          onClose={() => !deleting && setDeleteTarget(null)}
          labelledBy="mig-delete-title"
        >
          <h2 id="mig-delete-title">
            {deleteTarget === "all"
              ? t("mig.clearAllTitle")
              : t("mig.deleteOneTitle", {
                  seq: deleteTarget.seq,
                  ver: deleteTarget.semver,
                })}
          </h2>
          <p className="lead">
            {deleteTarget === "all"
              ? t("mig.clearAllLead")
              : t("mig.deleteOneLead")}
          </p>
          <ErrorMsg text={deleteError} />
          <div className="actions">
            <button
              type="button"
              className={`btn btn-danger${deleting ? " is-loading" : ""}`}
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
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
    </section>
  );
}
