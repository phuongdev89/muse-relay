import { useCallback, useEffect, useMemo, useState } from "react";
import { deleteToolProject, getToolProject, listToolProjects } from "../../lib/api";
import { fmtRelativeAge, fmtTime } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import { findStudioTool, studioToolDescription } from "../../lib/studioTools";
import type {
  CinemaFlowProjectState,
  Muse,
  OpenAIAgent,
  ToolProject,
} from "../../types";
import {
  BotIcon,
  EditIcon,
  LayersIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  TrashIcon,
  WandIcon,
} from "../common/Icons";
import { ErrorMsg, Modal, toast } from "../common/ui";
import { ToolProjectModal } from "../modals/ToolProjectModal";
import { CinemaFlowCanvas } from "./CinemaFlowCanvas";
import "./StudioView.css";

function extractProjectSummary(project: ToolProject): {
  topic: string;
  sceneCount: number;
} {
  const st = project.state as Partial<CinemaFlowProjectState> | null;
  const fallbackScenes =
    typeof project.scene_count === "number" && Number.isFinite(project.scene_count)
      ? project.scene_count
      : 0;
  const fallbackTopic = typeof project.topic === "string" ? project.topic.trim() : "";

  if (!st || typeof st !== "object") {
    return { topic: fallbackTopic, sceneCount: fallbackScenes };
  }
  const scenesLen = Array.isArray(st.scenes)
    ? st.scenes.length
    : Array.isArray(st.storyboard?.scenes)
      ? st.storyboard.scenes.length
      : fallbackScenes;
  const topic =
    (typeof st.storyboard?.topic === "string" && st.storyboard.topic.trim()) ||
    (typeof st.topicInput === "string" && st.topicInput.trim()) ||
    fallbackTopic;
  return { topic, sceneCount: scenesLen };
}

export function StudioView(props: {
  toolId: string;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenAgentsTab: () => void;
}) {
  const { toolId, muses, openaiAgents, inspectorOpen, onToggleInspector, onOpenAgentsTab } =
    props;
  const { lang, t } = useLang();
  const tool = useMemo(() => findStudioTool(toolId), [toolId]);

  const [projects, setProjects] = useState<ToolProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeProject, setActiveProject] = useState<ToolProject | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const [modalState, setModalState] = useState<{
    open: boolean;
    project: ToolProject | null;
  }>({ open: false, project: null });
  const [deleteTarget, setDeleteTarget] = useState<ToolProject | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const museMap = useMemo(
    () => new Map(muses.map((m) => [m.recipient, m])),
    [muses],
  );
  const openaiMap = useMemo(
    () => new Map(openaiAgents.map((a) => [a.id, a])),
    [openaiAgents],
  );

  const loadProjects = useCallback(async () => {
    setLoading(true);
    const res = await listToolProjects(tool.id);
    setLoading(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError("");
    const sorted = [...res.projects].sort(
      (a, b) =>
        Date.parse(b.updated_at || b.created_at) -
        Date.parse(a.updated_at || a.created_at),
    );
    setProjects(sorted);
  }, [tool.id]);

  useEffect(() => {
    setActiveProject(null);
    void loadProjects();
  }, [loadProjects]);

  async function handleOpenProject(proj: ToolProject) {
    setOpeningId(proj.id);
    const res = await getToolProject(proj.id);
    setOpeningId(null);
    if (res.error || !res.project) {
      toast(res.error || tNow("api.failed"));
      return;
    }
    setActiveProject(res.project);
  }

  function handleProjectSaved(saved: ToolProject, isNew: boolean) {
    setProjects((cur) => {
      const rest = cur.filter((p) => p.id !== saved.id);
      return [saved, ...rest];
    });
    if (activeProject?.id === saved.id || isNew) {
      setActiveProject(saved);
    }
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    const res = await deleteToolProject(deleteTarget.id);
    setDeleting(false);
    if (res.error || !res.ok) {
      setDeleteError(res.error || tNow("api.failed"));
      return;
    }
    const removed = deleteTarget;
    setProjects((cur) => cur.filter((p) => p.id !== removed.id));
    if (activeProject?.id === removed.id) {
      setActiveProject(null);
    }
    setDeleteTarget(null);
    toast(t("studio.deletedToast", { name: removed.name }));
  }

  const modalNode = modalState.open ? (
    <ToolProjectModal
      toolId={tool.id}
      toolName={tool.name}
      project={modalState.project}
      muses={muses}
      openaiAgents={openaiAgents}
      onClose={() => setModalState({ open: false, project: null })}
      onSaved={handleProjectSaved}
      onOpenAgentsTab={onOpenAgentsTab}
    />
  ) : null;

  if (activeProject) {
    return (
      <section className="studio-pane studio-canvas-mode" aria-label={tool.name}>
        <CinemaFlowCanvas
          project={activeProject}
          muses={muses}
          openaiAgents={openaiAgents}
          inspectorOpen={inspectorOpen}
          onToggleInspector={onToggleInspector}
          onBack={() => {
            setActiveProject(null);
            void loadProjects();
          }}
          onEditAgents={() => setModalState({ open: true, project: activeProject })}
          onProjectUpdated={(updated) => {
            setActiveProject(updated);
            setProjects((cur) =>
              cur.map((p) => (p.id === updated.id ? updated : p)),
            );
          }}
        />
        {modalNode}
      </section>
    );
  }

  return (
    <section className="studio-pane" aria-label={t("studio.aria")}>
      <header className="pane-head">
        <div className="pane-title-group">
          <div className="pane-title-row">
            <h2>
              <WandIcon size={20} className="studio-head-icon" /> {tool.name}
            </h2>
            <span className="agent-version-tag">{tool.versionBadge}</span>
            <span className="studio-count-pill">
              {t("studio.projectsCount", { count: projects.length })}
            </span>
          </div>
          <span className="sub">{studioToolDescription(tool, lang)}</span>
        </div>
        <span className="grow" />
        <div className="pane-actions">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setModalState({ open: true, project: null })}
          >
            <PlusIcon size={14} />
            <span>{t("studio.newProject")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void loadProjects()}
            disabled={loading}
          >
            <RefreshIcon size={14} />
            <span>{t("studio.refreshProjects")}</span>
          </button>
          <button
            type="button"
            className={`btn-ghost btn-sm${inspectorOpen ? " active" : ""}`}
            onClick={onToggleInspector}
            aria-pressed={inspectorOpen}
            title={t("insp.titleStudio")}
          >
            <PanelRightIcon size={14} />
          </button>
        </div>
      </header>

      {(openaiAgents.length === 0 || muses.length === 0) && (
        <div className="studio-callout-warn">
          <span>{t("studio.needAgentsNotice")}</span>
          <button type="button" className="btn-ghost btn-sm" onClick={onOpenAgentsTab}>
            {t("studio.openAgentsTab")}
          </button>
        </div>
      )}

      {error && (
        <div className="banner-error" role="alert">
          <span>{t("studio.errLoadProjects", { err: error })}</span>
          <button
            type="button"
            className="btn-ghost btn-sm"
            onClick={() => void loadProjects()}
          >
            {t("common.retry")}
          </button>
        </div>
      )}

      <div className="studio-history-scroll">
        {loading ? (
          <div className="ov-empty-card">
            <p>{t("studio.loadingProjects")}</p>
          </div>
        ) : projects.length === 0 ? (
          <div className="ov-empty-card studio-empty-card">
            <div className="studio-empty-icon">
              <WandIcon size={24} />
            </div>
            <h3>{t("studio.emptyProjectsTitle", { name: tool.name })}</h3>
            <p>{t("studio.emptyProjectsBody")}</p>
            <button
              type="button"
              className="btn"
              onClick={() => setModalState({ open: true, project: null })}
            >
              <PlusIcon size={15} />
              <span>{t("studio.newProject")}</span>
            </button>
          </div>
        ) : (
          <div className="studio-project-grid">
            {projects.map((proj) => {
              const summary = extractProjectSummary(proj);
              const oai = openaiMap.get(proj.openai_agent_id);
              const stamp = proj.updated_at || proj.created_at;
              return (
                <article key={proj.id} className="studio-project-card">
                  <div className="studio-project-card-head">
                    <div className="studio-project-titles">
                      <h3>{proj.name}</h3>
                      {proj.description && (
                        <p className="studio-project-desc">{proj.description}</p>
                      )}
                    </div>
                    <span className="studio-scene-badge">
                      <LayersIcon size={12} />
                      <span>
                        {summary.sceneCount > 0
                          ? t("studio.scenesBadge", { count: summary.sceneCount })
                          : t("studio.noPlanYet")}
                      </span>
                    </span>
                  </div>

                  {summary.topic && (
                    <div className="studio-project-topic" title={summary.topic}>
                      {summary.topic}
                    </div>
                  )}

                  <div className="studio-project-agents">
                    <span className="studio-agent-pill openai">
                      <BotIcon size={12} />
                      <span>
                        {oai ? `${oai.name} · ${oai.model}` : t("studio.missingAgent")}
                      </span>
                    </span>

                    {proj.muse_recipients.map((rec) => {
                      const m = museMap.get(rec);
                      return (
                        <span key={rec} className="studio-agent-pill muse">
                          <span className="studio-muse-nm">
                            {m ? m.name : rec.slice(0, 8)}
                          </span>
                          {m?.cap_image && (
                            <span className="studio-cap-tag cap-image">
                              {t("studio.capImage")}
                            </span>
                          )}
                          {m?.cap_video && (
                            <span className="studio-cap-tag cap-video">
                              {t("studio.capVideo")}
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>

                  <div className="studio-project-foot">
                    <span
                      className="studio-project-time"
                      title={stamp ? fmtTime(stamp, lang) : ""}
                    >
                      {stamp
                        ? t("studio.updatedAt", { time: fmtRelativeAge(stamp, lang) })
                        : ""}
                    </span>

                    <div className="studio-project-actions">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={openingId === proj.id}
                        onClick={() => void handleOpenProject(proj)}
                      >
                        <PlayIcon size={12} />
                        <span>{t("studio.openCanvas")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={() => setModalState({ open: true, project: proj })}
                      >
                        <EditIcon size={12} />
                        <span>{t("studio.editProject")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm danger"
                        onClick={() => {
                          setDeleteError("");
                          setDeleteTarget(proj);
                        }}
                      >
                        <TrashIcon size={12} />
                        <span>{t("studio.deleteProject")}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {modalNode}

      {deleteTarget && (
        <Modal
          open
          onClose={() => !deleting && setDeleteTarget(null)}
          labelledBy="studio-delete-title"
        >
          <h2 id="studio-delete-title">
            {t("studio.deleteTitle", { name: deleteTarget.name })}
          </h2>
          <p className="lead">{t("studio.deleteLead")}</p>
          <ErrorMsg text={deleteError} />
          <div className="actions">
            <button
              type="button"
              className={`btn btn-danger${deleting ? " is-loading" : ""}`}
              disabled={deleting}
              onClick={() => void handleDeleteConfirm()}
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
