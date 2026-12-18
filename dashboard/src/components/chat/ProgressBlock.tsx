import { fmtFullTime, fmtTime } from "../../lib/format";
import { useLang } from "../../lib/i18n";
import type { MuseNotification, ProgressEntry, WorkerProgressProbe } from "../../types";
import { RefreshIcon } from "../common/Icons";
import { MarkdownBody } from "./MarkdownBody";
import { ResourceCards } from "./MessageBubble";

export function NotifyKindBadge({ kind }: { kind: MuseNotification["kind"] }) {
  const { t } = useLang();
  return <span className={`notify-kind-badge kind-${kind}`}>{t(`notify.kind.${kind}`)}</span>;
}

export function ProgressTimeline(props: {
  progress?: ProgressEntry[];
  mentionNames?: string[];
  includeAll?: boolean;
}) {
  const { lang, t } = useLang();
  const entries = props.progress;
  if (!entries || entries.length === 0) return null;

  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  return (
    <div className="progress-timeline" aria-label="Progress updates">
      {sorted.map((entry) => {
        const text = entry.output?.text?.trim() ?? "";
        const paths = entry.output?.file_paths ?? [];
        return (
          <div key={entry.id || `${entry.claim_id}-${entry.seq}`} className="progress-entry">
            <div className="progress-entry-head">
              <span className="progress-seq-pill">{t("progress.seq", { seq: entry.seq })}</span>
              {entry.need_extend_lease && (
                <span className="progress-lease-pill">{t("progress.leaseExtended")}</span>
              )}
              <time
                className="progress-time"
                dateTime={entry.created_at}
                title={fmtFullTime(entry.created_at, lang)}
              >
                {fmtTime(entry.created_at, lang)}
              </time>
            </div>
            {paths.length > 0 && <ResourceCards paths={paths} />}
            {text && (
              <div className="progress-entry-body">
                <MarkdownBody
                  text={text}
                  mentionNames={props.mentionNames}
                  includeAll={props.includeAll}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export interface ProgressProbeUiState {
  loading: boolean;
  result?: WorkerProgressProbe;
}

export function AskProgressControl(props: {
  messageId: string;
  probeState?: ProgressProbeUiState;
  onAsk: (messageId: string) => void;
}) {
  const { lang, t } = useLang();
  const loading = Boolean(props.probeState?.loading);
  const probe = props.probeState?.result;

  return (
    <div className="ask-progress-wrap">
      <button
        type="button"
        className="btn-ghost btn-sm ask-progress-btn"
        disabled={loading}
        aria-busy={loading}
        onClick={() => props.onAsk(props.messageId)}
      >
        <RefreshIcon size={12} className={loading ? "spin" : undefined} />
        <span>{loading ? t("progress.asking") : t("progress.askBtn")}</span>
      </button>

      {probe && (
        <div
          className={`progress-probe-banner${
            probe.timed_out
              ? " is-timeout"
              : probe.ok && probe.progress
                ? ` state-${probe.progress.state}`
                : " is-error"
          }`}
          role="status"
        >
          {probe.timed_out ? (
            <span className="progress-probe-msg">{t("progress.timeout")}</span>
          ) : probe.ok && probe.progress ? (
            <>
              <div className="progress-probe-head">
                <span className={`progress-probe-state state-${probe.progress.state}`}>
                  {t(`progress.state.${probe.progress.state}`)}
                </span>
                {probe.progress.progress_seq != null && (
                  <span className="progress-seq-pill">
                    {t("progress.probeSeq", { seq: probe.progress.progress_seq })}
                  </span>
                )}
                {probe.progress.last_progress_at && (
                  <time
                    className="progress-probe-meta"
                    dateTime={probe.progress.last_progress_at}
                    title={fmtFullTime(probe.progress.last_progress_at, lang)}
                  >
                    {t("progress.probeLastAt", {
                      time: fmtTime(probe.progress.last_progress_at, lang),
                    })}
                  </time>
                )}
                {probe.progress.claim_expires_at && (
                  <time
                    className="progress-probe-meta"
                    dateTime={probe.progress.claim_expires_at}
                    title={fmtFullTime(probe.progress.claim_expires_at, lang)}
                  >
                    {t("progress.probeLease", {
                      time: fmtTime(probe.progress.claim_expires_at, lang),
                    })}
                  </time>
                )}
              </div>
              {probe.progress.last_progress_text && (
                <div className="progress-probe-text">{probe.progress.last_progress_text}</div>
              )}
            </>
          ) : (
            <span className="progress-probe-msg">
              {probe.error || probe.message || probe.raw_text || t("api.failed")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
