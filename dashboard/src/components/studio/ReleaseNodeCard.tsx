import type { MouseEvent as ReactMouseEvent } from "react";
import { getResourceTempLink } from "../../lib/api";
import {
  buildStoreZip,
  getConnectedReleaseVideos,
  RELEASE_NODE_KEY,
  resolveReleaseZipEntries,
  sanitizeReleaseFilenameBase,
  type StoreZipInput,
} from "../../lib/releaseZip";
import type { CinemaFlowEdge, CinemaFlowNodePosition, CinemaFlowSceneState } from "../../types";
import { DownloadIcon, FolderIcon, LinkIcon, RefreshIcon, TrashIcon, VideoIcon } from "../common/Icons";
import { toast } from "../common/ui";

export async function downloadReleaseZipArchive(params: {
  projectName: string;
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[];
  videoEdges: CinemaFlowEdge[];
}): Promise<boolean> {
  const entries = resolveReleaseZipEntries(params.scenes, params.videoEdges);
  if (entries.length === 0) {
    toast("Chưa có video đã chốt nào nối vào Release.");
    return false;
  }

  const zipInputs: StoreZipInput[] = [];
  for (const entry of entries) {
    const linkRes = await getResourceTempLink(entry.filePath);
    if (!linkRes.link) {
      throw new Error(linkRes.error || `Không lấy được link tải cho ${entry.zipFilename}`);
    }
    const resp = await fetch(linkRes.link);
    if (!resp.ok) {
      throw new Error(`Tải ${entry.zipFilename} thất bại (HTTP ${resp.status})`);
    }
    const buf = await resp.arrayBuffer();
    zipInputs.push({
      filename: entry.zipFilename,
      data: new Uint8Array(buf),
    });
  }

  const zipBytes = buildStoreZip(zipInputs);
  const blobBuffer = zipBytes.buffer.slice(
    zipBytes.byteOffset,
    zipBytes.byteOffset + zipBytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([blobBuffer], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${sanitizeReleaseFilenameBase(params.projectName || "project")}_release.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  toast(`Đã đóng gói ${zipInputs.length} video vào file ZIP.`);
  return true;
}

export function ReleaseNodeCard(props: {
  position: CinemaFlowNodePosition;
  width: number;
  portInYOffset?: number;
  scenes: Pick<CinemaFlowSceneState, "plan" | "video">[];
  videoEdges: CinemaFlowEdge[];
  isPortCompatible: boolean;
  isPortHovered: boolean;
  isDownloadingZip: boolean;
  isRefreshing?: boolean;
  refreshError?: string | null;
  onInputPortClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  onConnectAllVideos?: () => void;
  onDownloadZip: () => void;
  onTransferToCalendar: () => void;
  onRefresh?: () => void | Promise<void>;
  onDelete?: () => void;
}) {
  const {
    position,
    width,
    scenes,
    videoEdges,
    isPortCompatible,
    isPortHovered,
    isDownloadingZip,
    isRefreshing = false,
    refreshError = null,
    onInputPortClick,
    onConnectAllVideos,
    onDownloadZip,
    onTransferToCalendar,
    onRefresh,
    onDelete,
  } = props;

  const connectedVideos = getConnectedReleaseVideos(scenes, videoEdges);
  const resolvedEntries = resolveReleaseZipEntries(scenes, videoEdges);
  const resolvedByScene = new Map(resolvedEntries.map((entry) => [entry.sceneIndex, entry]));
  const readyCount = resolvedEntries.length;
  const unconnectedCount = Math.max(0, scenes.length - connectedVideos.length);

  return (
    <div
      className={`cf-node cf-node-release${readyCount > 0 ? " ready" : ""}`}
      style={{
        left: position.x,
        top: position.y,
        width,
      }}
    >
      <button
        type="button"
        className={`cf-port cf-port-in-top cf-port-release${isPortCompatible ? " compatible" : ""}${isPortHovered ? " hovered" : ""}`}
        data-port-in={RELEASE_NODE_KEY}
        disabled={!onInputPortClick}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onInputPortClick?.(e);
        }}
        title="Nhận kết nối từ cổng dưới các node Video"
        aria-label="Cổng vào node Release"
      />

      <div className="cf-node-head" data-drag-node={RELEASE_NODE_KEY}>
        <span className="cf-node-title">
          <VideoIcon size={13} />
          <span>Release</span>
        </span>
        <div className="cf-row-actions">
          <span className={`cf-node-badge ${readyCount > 0 ? "ok" : "purple"}`}>
            {readyCount}/{connectedVideos.length} chốt
          </span>
          {onRefresh && (
            <button
              type="button"
              className="btn-ghost btn-xs cf-node-refresh-btn nodrag"
              disabled={isRefreshing || isDownloadingZip}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                void onRefresh();
              }}
              title={isRefreshing ? "Đang tải lại..." : "Làm mới dữ liệu Release"}
              aria-label={isRefreshing ? "Đang tải lại..." : "Làm mới dữ liệu Release"}
            >
              <RefreshIcon size={12} className={isRefreshing ? "cf-spin" : undefined} />
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              className="btn-ghost btn-xs cf-release-del-btn nodrag"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              title="Xóa node Release"
              aria-label="Xóa node Release"
            >
              <TrashIcon size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="cf-node-body nodrag">
        {isRefreshing && (
          <div className="cf-node-refresh-status" role="status">
            Đang tải lại dữ liệu...
          </div>
        )}
        {refreshError && (
          <div className="cf-error-banner" role="alert">
            {refreshError}
          </div>
        )}
        {connectedVideos.length === 0 ? (
          <div className="cf-release-empty">
            Nối các node video vào cổng bên trái để gom các video đã chốt.
          </div>
        ) : (
          <div className="cf-release-list nowheel">
            {connectedVideos.map((item) => {
              const resolved = resolvedByScene.get(item.sceneIndex);
              return (
                <div
                  key={item.sceneIndex}
                  className={`cf-release-item${item.isFinalized ? " finalized" : " pending"}`}
                >
                  <span className="cf-release-item-name" title={resolved?.zipFilename || item.nodeName}>
                    {resolved ? resolved.zipFilename : item.nodeName}
                  </span>
                  <span className={`cf-release-item-status${item.isFinalized ? " ok" : ""}`}>
                    {item.isFinalized ? "Đã chốt" : "Chưa chốt"}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {onConnectAllVideos && unconnectedCount > 0 && (
          <button
            type="button"
            className="btn-ghost btn-xs cf-full-btn"
            onClick={onConnectAllVideos}
          >
            <LinkIcon size={12} />
            <span>Nối tất cả video ({unconnectedCount})</span>
          </button>
        )}

        <div className="cf-release-actions">
          <button
            type="button"
            className="btn btn-sm cf-full-btn"
            disabled={isDownloadingZip || readyCount === 0}
            onClick={onDownloadZip}
            title={
              readyCount === 0
                ? "Cần ít nhất 1 node video đã chốt nối vào Release"
                : `Tải ${readyCount} video đã chốt dạng ZIP`
            }
          >
            <DownloadIcon size={13} />
            <span>
              {isDownloadingZip ? "Đang đóng gói ZIP..." : `Download ZIP (${readyCount})`}
            </span>
          </button>

          <button
            type="button"
            className="btn-ghost btn-sm cf-full-btn"
            disabled={isDownloadingZip || readyCount === 0}
            onClick={onTransferToCalendar}
            title={
              readyCount === 0
                ? "Cần ít nhất 1 node video đã chốt nối vào Release"
                : `Chuyển ${readyCount} video đã chốt sang Calendar (03_visuals)`
            }
          >
            <FolderIcon size={13} />
            <span>Chuyển qua Calendar</span>
          </button>
          <div className="cf-release-calendar-note">
            Đẩy từng video đã chốt vào <code>03_visuals</code> (<code>category=clips</code>)
          </div>
        </div>
      </div>
    </div>
  );
}
