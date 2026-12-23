import { useLang } from "../../lib/i18n";
import { RefreshIcon, XIcon } from "../common/Icons";
import {
  formatSlotErrorReason,
  type CanvasJobSlotRow,
} from "./canvasJobProgress";

export function CanvasJobPlaceholderCard({
  row,
  onStopTracking,
  onResubmit,
  onCancelRemote,
}: {
  row: CanvasJobSlotRow;
  onStopTracking: (row: CanvasJobSlotRow) => void;
  onResubmit: (row: CanvasJobSlotRow) => void;
  onCancelRemote: (row: CanvasJobSlotRow) => void;
}) {
  const { t } = useLang();
  const isNeedsReview = row.status === "needs_review";
  const isBusy = row.pendingAction !== null;
  const reason = isNeedsReview ? formatSlotErrorReason(row.error) : "";
  const idTag = row.m4aJobId
    ? `#${row.index + 1} · ${row.m4aJobId.slice(0, 8)}`
    : `#${row.index + 1}`;

  const statusLabel =
    row.status === "needs_review"
      ? t("cf.jobStatusNeedsReview")
      : row.status === "running"
        ? t("cf.jobStatusRunning")
        : t("cf.jobStatusQueued");

  return (
    <div
      className={`cf-cand-tile cf-job-placeholder-card${isNeedsReview ? " is-needs-review" : ""}`}
      data-slot-status={row.status}
      data-slot-index={row.index}
      data-m4a-job-id={row.m4aJobId ?? ""}
      aria-live="polite"
    >
      <div className="cf-job-card-head">
        <span className="cf-job-progress-index">{idTag}</span>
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

      <div className="cf-job-card-body">
        {isBusy || !isNeedsReview ? (
          <span className="cf-spinner sm" aria-hidden="true" />
        ) : (
          <span className="cf-job-review-dot" aria-hidden="true" />
        )}
        <span className="cf-job-progress-status">{statusLabel}</span>
        {row.museName && (
          <span className="cf-job-progress-muse" title={row.museName}>
            {row.museName}
          </span>
        )}
        {reason && (
          <div className="cf-job-progress-error" title={reason}>
            {reason}
          </div>
        )}
      </div>
    </div>
  );
}
