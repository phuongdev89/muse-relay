import { fmtFullTime, fmtTime } from "../../lib/format";
import { useLang } from "../../lib/i18n";
import type { MuseNotification, ProgressEntry, WorkerProgressProbe } from "../../types";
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

export function AskProgressControl(_props: {
  messageId: string;
  probeState?: ProgressProbeUiState;
  onAsk: (messageId: string) => void;
}) {
  // Temporarily hidden until Muse workers implement the /progress command.
  return null;
}
