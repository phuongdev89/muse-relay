import { useLang } from "../../lib/i18n";
import { ChevronLeftIcon, ChevronRightIcon, ImageIcon } from "../common/Icons";
import { ResourceThumbImage } from "./canvasMedia";
import type { PreviousFrameNodePreview } from "./canvasPreview";

/** Expand/collapse toggle pinned to the left border edge of the image preview modal. */
export function PreviousNodeEdgeToggle(props: {
  previousNode: PreviousFrameNodePreview | null;
  open: boolean;
  onToggle: () => void;
}) {
  const { previousNode, open, onToggle } = props;
  const { t } = useLang();
  if (!previousNode) return null;
  const label = open ? t("cf.prevNodeHide") : t("cf.prevNodeShow");
  return (
    <button
      type="button"
      className={`cf-prev-node-edge-btn${open ? " active" : ""}`}
      aria-expanded={open}
      aria-label={label}
      title={`${label} (${previousNode.nodeLabel})`}
      onClick={onToggle}
    >
      {open ? <ChevronRightIcon size={16} /> : <ChevronLeftIcon size={16} />}
    </button>
  );
}

/** Side panel displaying the previous node's frame image alongside the active preview. */
export function PreviousNodePreviewPane(props: {
  previousNode: PreviousFrameNodePreview | null;
  open: boolean;
}) {
  const { previousNode, open } = props;
  const { t } = useLang();
  if (!open || !previousNode) return null;

  return (
    <aside
      className="cf-prev-node-pane"
      aria-label={t("cf.prevNodeTitle", { label: previousNode.nodeLabel })}
    >
      <div className="cf-prev-node-header">
        <span className="cf-prev-node-title">
          {t("cf.prevNodeTitle", { label: previousNode.nodeLabel })}
        </span>
        {previousNode.file_path && (
          <span
            className={`cf-node-badge ${previousNode.isApproved ? "green" : "cyan"}`}
          >
            {previousNode.isApproved
              ? t("cf.prevNodeApproved")
              : t("cf.prevNodeCandidate")}
          </span>
        )}
      </div>
      <div className="cf-prev-node-media-box">
        {previousNode.file_path ? (
          <ResourceThumbImage
            path={previousNode.file_path}
            alt={previousNode.nodeLabel}
            fullRes
          />
        ) : (
          <div className="cf-prev-node-empty">
            <ImageIcon size={22} />
            <span>{t("cf.prevNodeEmpty")}</span>
          </div>
        )}
      </div>
      {previousNode.museName && (
        <div className="cf-prev-node-meta">
          <span className="cf-muse-pill sm">{previousNode.museName}</span>
        </div>
      )}
    </aside>
  );
}
