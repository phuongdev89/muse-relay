import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLang } from "../../lib/i18n";
import { XIcon } from "../common/Icons";
import { Modal } from "../common/ui";
import { ResourceThumbImage, ResourceVideoPlayer } from "./canvasMedia";
import {
  computePreviewStageFrame,
  getPreviewNeighborLabel,
  previewImageGallery,
  type CanvasPreviewMedia,
  type MediaDimensions,
  type PreviousFrameNodePreview,
} from "./canvasPreview";
import { ImagePreviewNavigation, ImagePreviewNodeStrip } from "./ImagePreviewNavigation";
import { MediaObjective } from "./MediaObjective";
import { PreviousNodeEdgeToggle, PreviousNodePreviewPane } from "./PreviousNodePreviewPanel";

type Gallery = ReturnType<typeof previewImageGallery>;

export interface CinemaFlowPreviewModalProps {
  projectId: string;
  activePreview: CanvasPreviewMedia;
  activeGallery: Gallery | null;
  isImageGallery: boolean;
  isIngredients?: boolean;
  fallbackAspectRatio?: string | null;
  previousFramePreview: PreviousFrameNodePreview | null;
  previousNodeOpen: boolean;
  onTogglePreviousNode: () => void;
  previewObjective: { prompt: string; mediaKey: string } | null;
  hasCharacterReference: boolean;
  objectiveUnavailableReason?: string | null;
  candidateNote?: string | null;
  actions: ReactNode;
  onNavigate: (media: CanvasPreviewMedia) => void;
  onClose: () => void;
}

/**
 * Shared CinemaFlow preview dialog that inspects natural media dimensions to
 * size the stage snugly, places Objective alongside portrait/square media on
 * desktop without inner scrolling, and anchors the wrapped node strip at the bottom.
 */
export function CinemaFlowPreviewModal(props: CinemaFlowPreviewModalProps) {
  const {
    projectId,
    activePreview,
    activeGallery,
    isImageGallery,
    isIngredients = false,
    fallbackAspectRatio,
    previousFramePreview,
    previousNodeOpen,
    onTogglePreviousNode,
    previewObjective,
    hasCharacterReference,
    objectiveUnavailableReason,
    candidateNote,
    actions,
    onNavigate,
    onClose,
  } = props;

  const { t, lang } = useLang();
  const dimsCacheRef = useRef<Map<string, MediaDimensions>>(new Map());
  const [loadedDims, setLoadedDims] = useState<{ path: string; dims: MediaDimensions } | null>(null);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  }));

  useEffect(() => {
    const updateViewport = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", updateViewport);
    return () => window.removeEventListener("resize", updateViewport);
  }, []);

  const handleMediaDimensions = useCallback(
    (path: string, dims: MediaDimensions) => {
      dimsCacheRef.current.set(path, dims);
      setLoadedDims((prev) =>
        prev?.path === path &&
        prev.dims.width === dims.width &&
        prev.dims.height === dims.height
          ? prev
          : { path, dims },
      );
    },
    [],
  );

  const naturalDims =
    loadedDims?.path === activePreview.file_path
      ? loadedDims.dims
      : (dimsCacheRef.current.get(activePreview.file_path) ?? null);

  const hasSideArrows = Boolean(activeGallery && (activeGallery.previous || activeGallery.next));
  const hasPrevOpen = Boolean(previousNodeOpen && previousFramePreview);

  const stageLayout = useMemo(
    () =>
      computePreviewStageFrame({
        naturalDims,
        fallbackAspectRatio,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        hasObjective: Boolean(previewObjective),
        hasPrevNodeOpen: hasPrevOpen,
        hasSideArrows,
        navItemCount: activeGallery?.nodes.length ?? 0,
      }),
    [
      naturalDims,
      fallbackAspectRatio,
      viewport.width,
      viewport.height,
      previewObjective,
      hasPrevOpen,
      hasSideArrows,
      activeGallery?.nodes.length,
    ],
  );

  const mediaBoxStyle: CSSProperties = {
    width: `${stageLayout.width}px`,
    maxWidth: "100%",
    aspectRatio: `${stageLayout.aspectW} / ${stageLayout.aspectH}`,
  };

  const showIngredientsCarousel = Boolean(isIngredients && isImageGallery && activeGallery);

  const dialogStyle: CSSProperties | undefined = showIngredientsCarousel
    ? {
        width: `min(96vw, ${Math.max(stageLayout.dialogWidth ?? 720, stageLayout.width + 360)}px)`,
        maxWidth: "min(96vw, 84rem)",
      }
    : stageLayout.dialogWidth !== null
      ? { width: `min(94vw, ${stageLayout.dialogWidth}px)`, maxWidth: `min(94vw, ${stageLayout.dialogWidth}px)` }
      : undefined;

  const dialogClassName = [
    "cf-preview-dialog",
    `is-${stageLayout.orientation}`,
    previousFramePreview ? "has-prev-btn" : "",
    hasPrevOpen ? "has-prev-open" : "",
    stageLayout.sideBySideObjective ? "has-side-objective" : "",
    showIngredientsCarousel ? "is-ingredients-carousel" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const mediaElement = activeGallery ? (
    <ImagePreviewNavigation
      gallery={activeGallery}
      arrowMode={stageLayout.arrowMode}
      onNavigate={onNavigate}
    >
      <div className="cf-modal-media-box" style={mediaBoxStyle}>
        {isImageGallery ? (
          <ResourceThumbImage
            path={activePreview.file_path}
            alt={activePreview.title}
            fullRes
            onDimensions={(dims) => handleMediaDimensions(activePreview.file_path, dims)}
          />
        ) : (
          <ResourceVideoPlayer
            key={activePreview.file_path}
            path={activePreview.file_path}
            autoPlay
            onDimensions={(dims) => handleMediaDimensions(activePreview.file_path, dims)}
          />
        )}
      </div>
    </ImagePreviewNavigation>
  ) : (
    <div className="cf-preview-stage is-standalone">
      <div className="cf-preview-frame-wrap">
        <div className="cf-modal-media-box" style={mediaBoxStyle}>
          <ResourceVideoPlayer
            key={activePreview.file_path}
            path={activePreview.file_path}
            autoPlay
            onDimensions={(dims) => handleMediaDimensions(activePreview.file_path, dims)}
          />
        </div>
      </div>
    </div>
  );

  const renderNeighborSlot = (
    neighbor: CanvasPreviewMedia | undefined,
    side: "prev" | "next",
  ) => {
    if (!neighbor) {
      return (
        <div
          className={`cf-ingredients-neighbor-slot is-${side} is-empty`}
          aria-hidden="true"
        >
          <div className="cf-ingredients-neighbor-frame" style={{ aspectRatio: `${stageLayout.aspectW} / ${stageLayout.aspectH}` }} />
          <span className="cf-ingredients-neighbor-label is-empty">
            {side === "prev"
              ? (lang === "vi" ? "Không có ảnh trước" : "No previous")
              : (lang === "vi" ? "Không có ảnh sau" : "No next")}
          </span>
        </div>
      );
    }
    const label = getPreviewNeighborLabel(neighbor, activePreview);
    return (
      <button
        type="button"
        className={`cf-ingredients-neighbor-slot is-${side}`}
        onClick={() => onNavigate(neighbor)}
        aria-label={`${side === "prev" ? (lang === "vi" ? "Ảnh trước" : "Previous") : (lang === "vi" ? "Ảnh sau" : "Next")}: ${label}`}
        title={label}
      >
        <div className="cf-ingredients-neighbor-frame" style={{ aspectRatio: `${stageLayout.aspectW} / ${stageLayout.aspectH}` }}>
          <ResourceThumbImage path={neighbor.file_path} alt={label} />
        </div>
        <span className="cf-ingredients-neighbor-label">{label}</span>
      </button>
    );
  };

  const mainStageElement = showIngredientsCarousel && activeGallery ? (
    <div className="cf-ingredients-carousel-row">
      {renderNeighborSlot(activeGallery.previous, "prev")}
      <div className="cf-ingredients-center-slot">{mediaElement}</div>
      {renderNeighborSlot(activeGallery.next, "next")}
    </div>
  ) : (
    mediaElement
  );

  return (
    <Modal
      open
      onClose={onClose}
      labelledBy="cf-preview-title"
      overlayClassName="cf-preview-overlay"
      dialogClassName={dialogClassName}
      dialogStyle={dialogStyle}
      dialogEdge={
        <PreviousNodeEdgeToggle
          previousNode={previousFramePreview}
          open={previousNodeOpen}
          onToggle={onTogglePreviousNode}
        />
      }
    >
      <div className="cf-preview-head">
        <div className="cf-preview-title-wrap">
          <h2 id="cf-preview-title">{activePreview.title}</h2>
          {activePreview.museName && (
            <span className="cf-preview-muse-pill">{activePreview.museName}</span>
          )}
        </div>
        <button
          type="button"
          className="btn-ghost cf-preview-close"
          onClick={onClose}
          aria-label={t("common.close")}
          title={t("common.close")}
        >
          <XIcon size={15} />
        </button>
      </div>

      <div
        className={[
          "cf-preview-body",
          stageLayout.sideBySideObjective ? "is-side-objective" : "is-stacked-objective",
          hasPrevOpen ? "has-prev-open" : "",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <PreviousNodePreviewPane
          previousNode={previousFramePreview}
          open={previousNodeOpen}
        />
        <div className="cf-preview-main">{mainStageElement}</div>
        {previewObjective && (
          <MediaObjective
            key={JSON.stringify([projectId, previewObjective.mediaKey])}
            projectId={projectId}
            kind={activePreview.type}
            hasCharacterReference={hasCharacterReference}
            unavailableReason={objectiveUnavailableReason}
            {...previewObjective}
          />
        )}
      </div>

      {candidateNote && <p className="lead cf-preview-note">{candidateNote}</p>}
      {actions}
      {activeGallery && <ImagePreviewNodeStrip gallery={activeGallery} onNavigate={onNavigate} />}
    </Modal>
  );
}
