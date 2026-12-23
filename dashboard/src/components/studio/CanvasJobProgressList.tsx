import { useLang } from "../../lib/i18n";
import { RefreshIcon, XIcon } from "../common/Icons";
import {
  formatSlotErrorReason,
  type CanvasJobSlotRow,
} from "./canvasJobProgress";

export function CanvasJobProgressList({
  rows,
  onStopTracking,
  onResubmit,
  onCancelRemote,
}: {
  rows: CanvasJobSlotRow[];
  onStopTracking: (row: CanvasJobSlotRow) => void;
  onResubmit: (row: CanvasJobSlotRow) => void;
  onCancelRemote: (row: CanvasJobSlotRow) => void;
}) {
  const { t } = useLang();
  if (rows.length === 0) return null;

  const statusLabel = (status: CanvasJobSlotRow["status"]) => {
    if (status === "needs_review") return t("cf.jobStatusNeedsReview");
    if (status === "running") return t("cf.jobStatusRunning");
    return t("cf.jobStatusQueued");
  };

  return (
    <div className="cf-job-progress-list" role="list" aria-live="polite">
      {rows.map((row) => {
        const isNeedsReview = row.status === "needs_review";
        const isBusy = row.pendingAction !== null;
        const reason = isNeedsReview ? formatSlotErrorReason(row.error) : "";
        const idTag = row.m4aJobId
          ? `#${row.index + 1} · ${row.m4aJobId.slice(0, 8)}`
          : `#${row.index + 1}`;
        return (
          <div
            key={row.key}
            role="listitem"
            className={`cf-job-progress-row${isNeedsReview ? " is-needs-review" : ""}`}
            data-slot-status={row.status}
            data-slot-index={row.index}
            data-m4a-job-id={row.m4aJobId ?? ""}
          >
            <div className="cf-job-progress-main">
              {isBusy || !isNeedsReview ? (
                <span className="cf-spinner sm" aria-hidden="true" />
              ) : (
                <span className="cf-job-review-dot" aria-hidden="true" />
              )}
              <span className="cf-job-progress-index">{idTag}</span>
              <span className="cf-job-progress-status">
                {statusLabel(row.status)}
              </span>
              {row.museName && (
                <span className="cf-job-progress-muse" title={row.museName}>
                  {row.museName}
                </span>
              )}
              <div className="cf-job-progress-actions">
                {isNeedsReview ? (
                  <>
                    <button
                      type="button"
                      className="cf-job-action-btn resubmit"
                      aria-label={t("cf.jobSlotResubmit")}
                      title={t("cf.jobSlotResubmit")}
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onResubmit(row);
                      }}
                    >
                      <RefreshIcon size={12} />
                    </button>
                    <button
                      type="button"
                      className="cf-job-action-btn cancel"
                      aria-label={t("cf.jobSlotCancelRemote")}
                      title={t("cf.jobSlotCancelRemote")}
                      disabled={isBusy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCancelRemote(row);
                      }}
                    >
                      <XIcon size={12} />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="cf-job-action-btn cancel"
                    aria-label={t("cf.jobSlotStopTracking")}
                    title={t("cf.jobSlotStopTracking")}
                    disabled={isBusy}
                    onClick={(e) => {
                      e.stopPropagation();
                      onStopTracking(row);
                    }}
                  >
                    <XIcon size={12} />
                  </button>
                )}
              </div>
            </div>
            {reason && (
              <div className="cf-job-progress-error" title={reason}>
                {reason}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
