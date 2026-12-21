import { useEffect, useRef, type ReactNode } from "react";
import { deskProductionStatusLabels } from "../../lib/deskProduction";
import { useLang } from "../../lib/i18n";
import { findStudioTool } from "../../lib/studioTools";
import type { DeskProductionStatus } from "../../types";
import { BotIcon, ChevronLeftIcon, EditIcon, FileTextIcon, ImageIcon, LockIcon, PanelRightIcon, PlusIcon, VideoIcon } from "../common/Icons";

function HeaderDropdown({ label, trigger, children }: {
  label: string;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const dropdown = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);

  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      const element = dropdown.current;
      if (element?.open && event.target instanceof Node && !element.contains(event.target)) {
        element.open = false;
      }
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, []);

  function close(restoreFocus: boolean) {
    if (dropdown.current) dropdown.current.open = false;
    if (restoreFocus) summary.current?.focus();
  }

  return (
    <details
      className="cf-header-dropdown"
      ref={dropdown}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && event.currentTarget.open) {
          event.stopPropagation();
          close(true);
        }
      }}
    >
      <summary ref={summary} className="btn-ghost btn-sm" title={label} aria-label={label}>
        {trigger}
      </summary>
      <div className="cf-header-menu" onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("button:not(:disabled)")) close(true);
      }}>
        {children}
      </div>
    </details>
  );
}

interface CanvasProjectHeaderProps {
  projectName: string;
  toolId: string;
  saveStatus: "saved" | "saving" | "dirty" | "error";
  inspectorOpen: boolean;
  onBack: () => void;
  onToggleInspector: () => void;
  onAddCharacter?: () => void;
  onAddAsset?: () => void;
  onAddTimeline?: () => void;
  onAddRelease?: () => void;
  doneAction: ReactNode;
  agentName: string;
  isDesk: boolean;
  deskProductionStatus?: DeskProductionStatus;
  deskQualityTier?: "fast" | "balanced" | "strict" | null;
  imageWorkers: number;
  videoWorkers: number;
  onEditAgents: () => void;
  onShowRules: () => void;
  onShowGuide?: () => void;
  notice?: ReactNode;
}

export function CanvasProjectHeader({
  projectName, toolId, saveStatus, inspectorOpen, onBack, onToggleInspector,
  onAddCharacter, onAddAsset, onAddTimeline, onAddRelease, doneAction,
  agentName, isDesk, deskProductionStatus, deskQualityTier, imageWorkers, videoWorkers, onEditAgents, onShowRules, onShowGuide, notice,
}: CanvasProjectHeaderProps) {
  const { lang, t } = useLang();
  const vi = lang === "vi";
  const saveLabel = {
    saved: t("cf.saveStatusSaved"),
    saving: t("cf.saveStatusSaving"),
    dirty: t("cf.saveStatusDirty"),
    error: t("cf.saveStatusError"),
  }[saveStatus];
  const addLabel = vi ? "Thêm node" : "Add node";
  const { name: toolName, shortBadge } = findStudioTool(toolId);
  const deskRunning = deskProductionStatus === "active";

  return (
    <header className="cf-topbar">
      <div className="cf-topbar-left">
        <button type="button" className="btn-ghost btn-sm cf-header-back" onClick={onBack}
          aria-label={t("cf.backToProjects")} title={t("cf.backToProjects")}>
          <ChevronLeftIcon size={14} />
          <span>{vi ? "Dự án" : "Projects"}</span>
        </button>
        <span className="cf-header-tool-badge" title={toolName}>{shortBadge}</span>
        <strong className="cf-project-title" title={projectName}>{projectName}</strong>
        <span className={`cf-save-pill state-${saveStatus}`} role="status" title={saveLabel}>
          {saveLabel}
        </span>
      </div>

      <div className="cf-header-agents">
        <span className={`cf-agent-pill cf-header-controller${isDesk ? "" : " openai"}`}
          title={deskProductionStatus ? `${agentName} · ${t(deskProductionStatusLabels[deskProductionStatus])}` : agentName}>
          {deskRunning ? <LockIcon size={12} /> : <BotIcon size={12} />}
          <span>{agentName}</span>
        </span>
        <button type="button" className="btn-ghost btn-sm cf-header-icon" onClick={onEditAgents}
          disabled={deskRunning}
          title={t("cf.editAgents")} aria-label={t("cf.editAgents")}>
          <EditIcon size={14} />
        </button>
        <span className="cf-header-worker-count" role="img" aria-label={t("cf.rotatingImgMuses", { count: imageWorkers })}
          title={t("cf.rotatingImgMuses", { count: imageWorkers })}>
          <ImageIcon size={13} />
          <span>{imageWorkers}</span>
        </span>
        <span className="cf-header-worker-count" role="img" aria-label={t("cf.rotatingVidMuses", { count: videoWorkers })}
          title={t("cf.rotatingVidMuses", { count: videoWorkers })}>
          <VideoIcon size={13} />
          <span>{videoWorkers}</span>
        </span>
        {isDesk && deskQualityTier && (
          <span className="cf-agent-pill cf-header-notice desk-tier">{t("cf.deskTierBadge", { tier: deskQualityTier })}</span>
        )}
        {notice}
      </div>

      <div className="cf-topbar-right">
        {!deskRunning && (
          <HeaderDropdown label={addLabel} trigger={<><PlusIcon size={14} /><span>{addLabel}</span></>}>
            {onAddCharacter && (
              <button type="button" className="btn-ghost btn-sm" onClick={onAddCharacter} title={t("cf.addCharacterTitle")}>
                {vi ? "Nhân vật" : "Character"}
              </button>
            )}
            {onAddAsset && <button type="button" className="btn-ghost btn-sm" onClick={onAddAsset}>{vi ? "Tài sản" : "Asset"}</button>}
            <button type="button" className="btn-ghost btn-sm" disabled={!onAddTimeline} onClick={onAddTimeline}>Timeline</button>
            <button type="button" className="btn-ghost btn-sm" disabled={!onAddRelease} onClick={onAddRelease}>Release</button>
          </HeaderDropdown>
        )}
        {doneAction}
        <button type="button" className="btn-ghost btn-sm cf-header-icon cf-header-rules" onClick={onShowRules}
          title={t("cf.knowledgeBtn")} aria-label={t("cf.knowledgeBtn")}>
          <span aria-hidden="true">?</span>
        </button>
        {onShowGuide && (
          <button type="button" className="btn-ghost btn-sm cf-header-icon" onClick={onShowGuide}
            title={vi ? "Hướng dẫn Studio" : "Studio guide"} aria-label={vi ? "Hướng dẫn Studio" : "Studio guide"}>
            <FileTextIcon size={14} />
          </button>
        )}
        <button type="button" className={`btn-ghost btn-sm cf-header-icon${inspectorOpen ? " active" : ""}`}
          onClick={onToggleInspector} aria-pressed={inspectorOpen} title={vi ? "Chat dự án" : "Project chat"}
          aria-label={vi ? "Chat dự án" : "Project chat"}>
          <PanelRightIcon size={15} />
        </button>
      </div>
    </header>
  );
}

export function CanvasViewportControls({ zoom, onZoom, onFit, onAutoArrange, stats }: {
  zoom: number;
  onZoom: (delta: number) => void;
  onFit: () => void;
  onAutoArrange?: () => void;
  stats: ReactNode;
}) {
  const { t } = useLang();
  return (
    <div className="cf-viewport-controls nowheel nodrag"
      onMouseDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}>
      {stats}
      <div className="cf-zoom-bar">
        <button type="button" className="cf-zoom-btn" onClick={() => onZoom(-0.15)}
          title={t("cf.zoomOut")} aria-label={t("cf.zoomOut")}>−</button>
        <span className="cf-zoom-pct">{Math.round(zoom * 100)}%</span>
        <button type="button" className="cf-zoom-btn" onClick={() => onZoom(0.15)}
          title={t("cf.zoomIn")} aria-label={t("cf.zoomIn")}>+</button>
        <button type="button" className="cf-zoom-btn cf-fit-btn" onClick={onFit}
          title={t("cf.fitView")} aria-label={t("cf.fitView")}>Fit</button>
        {onAutoArrange && (
          <button type="button" className="cf-zoom-btn cf-arrange-btn" onClick={onAutoArrange}
            title={t("cf.autoArrange")} aria-label={t("cf.autoArrange")}>Auto arrange</button>
        )}
      </div>
    </div>
  );
}
