import { isChatAgent, isImageAgent } from "../../lib/imageAgents";
import { useMemo, useState } from "react";
import { createToolProject, updateToolProject } from "../../lib/api";
import { museConnectionInfo } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import type { Muse, OpenAIAgent, ToolProject } from "../../types";
import { CheckIcon, ImageIcon, MessageIcon, VideoIcon, XIcon } from "../common/Icons";
import "./ToolProjectModal.css";
import { ErrorMsg, Modal, toast } from "../common/ui";

export function ToolProjectModal(props: {
  toolId: string;
  toolName: string;
  project: ToolProject | null;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  onClose: () => void;
  onSaved: (project: ToolProject, isNew: boolean) => void;
  onOpenAgentsTab?: () => void;
}) {
  const { toolId, toolName, project, muses, openaiAgents: allOpenaiAgents, onClose, onSaved, onOpenAgentsTab } =
    props;
  const openaiAgents=allOpenaiAgents.filter(isChatAgent);
  const { lang, t } = useLang();
  const isEdit = Boolean(project);

  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const initialController =
    project?.manager?.controller_recipient ??
    (openaiAgents.length === 0 ? muses.find((muse) => muse.cap_chat)?.recipient ?? "" : "");
  const [llmManaged, setLlmManaged] = useState(
    project ? Boolean(project.manager?.enabled) : Boolean(initialController),
  );
  const [controllerRecipient, setControllerRecipient] = useState(initialController);
  const [openaiAgentId, setOpenaiAgentId] = useState<string>(() => {
    if (project?.openai_agent_id && openaiAgents.some((a) => a.id === project.openai_agent_id)) {
      return project.openai_agent_id;
    }
    return openaiAgents[0]?.id ?? "";
  });
  const [selectedMuses, setSelectedMuses] = useState<Set<string>>(() => {
    const validByLower = new Map(
      muses.map((m) => [m.recipient.trim().toLowerCase(), m.recipient]),
    );
    if (project?.muse_recipients?.length) {
      const matched: string[] = [];
      for (const r of project.muse_recipients) {
        const canonical = validByLower.get(r.trim().toLowerCase());
        if (canonical) matched.push(canonical);
      }
      return new Set(matched);
    }
    return new Set();
  });
  const stored = (project?.state ?? {}) as Record<string, unknown>;
  const [productionSettings, setProductionSettings] = useState<Record<string, unknown>>(() => Object.fromEntries(
    ["managerTimeoutSeconds", "qaPassScore", "maxQaFails", "imageQaFailsBeforeFallback", "imageAgentId"].map(key => [key, stored[key] ?? null]),
  ));
  const imageAgents = allOpenaiAgents.filter(agent => isImageAgent(agent) && !agent.archived_at);
  const setSetting = (key: string, value: unknown) => setProductionSettings(current => ({...current, [key]: value}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const productionMuses = muses.filter((muse) =>
    muse.recipient.toLowerCase() !== controllerRecipient.toLowerCase(),
  );
  const productionCount = productionMuses.filter((muse) => selectedMuses.has(muse.recipient)).length;

  function toggleMuse(recipient: string) {
    setSelectedMuses((cur) => {
      const next = new Set(cur);
      if (next.has(recipient)) next.delete(recipient);
      else next.add(recipient);
      return next;
    });
  }

  const coverage = useMemo(() => {
    let imageCount = 0;
    let videoCount = 0;
    for (const m of muses) {
      if (!selectedMuses.has(m.recipient)) continue;
      if (m.recipient.toLowerCase() === controllerRecipient.toLowerCase()) continue;
      if (m.cap_image) imageCount++;
      if (m.cap_video) videoCount++;
    }
    return { imageCount, videoCount };
  }, [muses, selectedMuses, controllerRecipient]);

  async function submit() {
    if (saving) return;
    setError("");

    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (trimmedName.length < 1 || trimmedName.length > 80) {
      setError(t("studio.modalErrName"));
      return;
    }
    if (!controllerRecipient && (!openaiAgentId || !openaiAgents.some((a) => a.id === openaiAgentId))) {
      setError(t("studio.modalErrOpenai"));
      return;
    }
    if (productionCount === 0) {
      setError(t("studio.modalErrMuses"));
      return;
    }

    const recipients = productionMuses.filter((muse) => selectedMuses.has(muse.recipient))
      .map((muse) => muse.recipient);
    setSaving(true);
    const res = project
      ? await updateToolProject(project.id, {
          production_settings: productionSettings,
          name: trimmedName,
          description: trimmedDesc,
          openai_agent_id: controllerRecipient ? "" : openaiAgentId,
          muse_recipients: recipients,
          llm_managed: llmManaged,
          controller_recipient: controllerRecipient || null,
        })
      : await createToolProject({
          tool_id: toolId,
          production_settings: productionSettings,
          name: trimmedName,
          description: trimmedDesc,
          openai_agent_id: controllerRecipient ? "" : openaiAgentId,
          muse_recipients: recipients,
          llm_managed: llmManaged,
          controller_recipient: controllerRecipient || null,
        });
    setSaving(false);

    if (res.error || !res.project) {
      setError(res.error || tNow("api.failed"));
      return;
    }

    toast(
      isEdit
        ? t("studio.updatedToast", { name: res.project.name })
        : t("studio.createdToast", { name: res.project.name }),
    );
    onSaved(res.project, !isEdit);
    if (res.project.manager?.conversation_id) window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    onClose();
  }

  return (
    <Modal open onClose={onClose} labelledBy="tool-proj-modal-title">
      <form className="cinema-project-form" onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}>
        <header className="cinema-project-heading">
          <h2 id="tool-proj-modal-title">
            {isEdit
              ? t("studio.modalEditTitle", { name: project?.name ?? "" })
              : t("studio.modalCreateTitle", { tool: toolName })}
          </h2>
          <button type="button" className="btn-quiet" aria-label={t("common.close")} onClick={onClose}>
            <XIcon size={18} />
          </button>
        </header>

        <div className="cinema-project-fields">
          <label htmlFor="tp-name">{t("studio.modalNameLabel")}
            <input id="tp-name" value={name} maxLength={80} required
              placeholder={t("studio.modalNamePlaceholder")} onChange={(e) => setName(e.target.value)} />
          </label>
          <label htmlFor="tp-desc">{t("studio.modalDescLabel")}
            <textarea id="tp-desc" rows={1} value={description}
              placeholder={t("studio.modalDescPlaceholder")} onChange={(e) => setDescription(e.target.value)} />
          </label>
        </div>

        <div className="cinema-project-model">
          <div className="cinema-project-model-field">
            {openaiAgents.length === 0 && !muses.some((muse) => muse.cap_chat) ? (
              <div className="studio-callout-warn">
                <span>{t("studio.modalOpenaiEmpty")}</span>
                {onOpenAgentsTab && (
                  <button type="button" className="btn-ghost btn-sm" onClick={() => {
                    onClose();
                    onOpenAgentsTab();
                  }}>
                    {t("studio.openAgentsTab")}
                  </button>
                )}
              </div>
            ) : (
              <label htmlFor="tp-agent">{t("studio.modalOpenaiLabel")}
                <select id="tp-agent"
                  value={controllerRecipient ? `muse:${controllerRecipient}` : `openai:${openaiAgentId}`}
                  onChange={(event) => {
                    const [kind, id = ""] = event.target.value.split(":");
                    if (kind === "muse" && !controllerRecipient) setLlmManaged(true);
                    setControllerRecipient(kind === "muse" ? id : "");
                    if (kind === "openai") setOpenaiAgentId(id);
                  }}>
                  <optgroup label="OpenAI">
                    {openaiAgents.map((agent) => (
                      <option key={agent.id} value={`openai:${agent.id}`}>{agent.name} ({agent.model})</option>
                    ))}
                  </optgroup>
                  <optgroup label="Muse">
                    {muses.filter((muse) => muse.cap_chat).map((muse) => (
                      <option key={muse.recipient} value={`muse:${muse.recipient}`}>{muse.name}</option>
                    ))}
                  </optgroup>
                </select>
              </label>
            )}
          </div>
          <label className="cinema-manager-toggle">
            <span>{t("studio.autoProduction")}</span>
            <input type="checkbox" role="switch" checked={llmManaged} onChange={(e) => {
              setLlmManaged(e.target.checked);
            }} />
            <span className="cinema-switch-track" aria-hidden="true" />
          </label>
        </div>

        <fieldset className="cinema-project-muses">
          <legend>{t("studio.modalMusesLabel", { count: productionCount })}</legend>
          <div className="cinema-muse-grid">
            {productionMuses.map((muse) => {
              const conn = museConnectionInfo(muse, lang);
              return (
                <label key={muse.recipient} className="cinema-muse-card">
                  <input type="checkbox" checked={selectedMuses.has(muse.recipient)}
                    onChange={() => toggleMuse(muse.recipient)} aria-label={muse.name} />
                  <span className="cinema-muse-check" aria-hidden="true"><CheckIcon size={12} /></span>
                  <span className="cinema-muse-info">
                    <strong title={muse.name}>{muse.name}</strong>
                    <span className={`cinema-muse-status state-${conn.state}`}>{conn.shortLabel}</span>
                  </span>
                  <span className="cinema-muse-caps">
                    {muse.cap_image && <span role="img" aria-label={t("studio.capImage")} title={t("studio.capImage")}><ImageIcon size={13} /></span>}
                    {muse.cap_video && <span role="img" aria-label={t("studio.capVideo")} title={t("studio.capVideo")}><VideoIcon size={13} /></span>}
                    {muse.cap_chat && <span role="img" aria-label={t("studio.capChat")} title={t("studio.capChat")}><MessageIcon size={13} /></span>}
                  </span>
                </label>
              );
            })}
          </div>
          {muses.length === 0 && <p className="hint">{t("studio.modalMusesEmpty")}</p>}
          {selectedMuses.size > 0 && (
            <div className="cinema-project-coverage" aria-live="polite">
              <span>{t("studio.modalCoverageOk", { img: coverage.imageCount, vid: coverage.videoCount })}</span>
              {coverage.imageCount === 0 && <span className="studio-coverage-warn">{t("studio.modalCoverageWarnNoImg")}</span>}
              {coverage.videoCount === 0 && <span className="studio-coverage-warn">{t("studio.modalCoverageWarnNoVid")}</span>}
            </div>
          )}
        </fieldset>

        <fieldset className="cinema-project-fields">
          <legend>{lang === "vi" ? "Cấu hình sản xuất" : "Production settings"}</legend>
          <p className="hint">{lang === "vi" ? "Để trống để kế thừa global. Giá trị riêng của project được ưu tiên. Giới hạn QA tính cho từng ảnh/video; chạm giới hạn sẽ dừng toàn bộ sản xuất." : "Leave blank to inherit global settings. Project values take priority. The QA limit applies per image/video; reaching it stops production."}</p>
          {([
            ["managerTimeoutSeconds", lang === "vi" ? "Timeout (giây)" : "Timeout (seconds)", 60, 3600],
            ["qaPassScore", lang === "vi" ? "Điểm QA đạt" : "QA pass score", 1, 100],
            ["maxQaFails", lang === "vi" ? "QA fail tối đa sẽ dừng" : "Maximum QA failures before stopping", 1, 100],
          ] as const).map(([key, label, min, max]) => <label key={key} htmlFor={`tp-${key}`}>{label}
            <input id={`tp-${key}`} type="number" min={min} max={max} step={1} placeholder="Global"
              value={productionSettings[key] == null ? "" : String(productionSettings[key])}
              onChange={event => setSetting(key, event.target.value === "" ? null : Number(event.target.value))}/>
          </label>)}
          <label htmlFor="tp-image-agent">{lang === "vi" ? "Agent model ảnh dự phòng" : "Fallback image model"}
            <select id="tp-image-agent" value={String(productionSettings.imageAgentId ?? "")} onChange={event => setSetting("imageAgentId", event.target.value || null)}>
              <option value="">{lang === "vi" ? "Không sử dụng" : "None"}</option>
              {imageAgents.map(agent => <option key={agent.id} value={agent.id}>{agent.name} ({agent.model})</option>)}
            </select>
          </label>
          {Boolean(productionSettings.imageAgentId) && <label htmlFor="tp-image-fails">{lang === "vi" ? "QA ảnh fail tối đa sẽ gọi model ảnh" : "Image QA failures before calling image model"}
            <input id="tp-image-fails" type="number" min={1} max={100} step={1} placeholder="Global"
              value={productionSettings.imageQaFailsBeforeFallback == null ? "" : String(productionSettings.imageQaFailsBeforeFallback)}
              onChange={event => setSetting("imageQaFailsBeforeFallback", event.target.value === "" ? null : Number(event.target.value))}/>
            <span className="hint">{lang === "vi" ? "Tổng QA fail của agent sản xuất + model ảnh chạm giới hạn dừng thì dừng hẳn. Video chỉ áp dụng giới hạn dừng." : "Production-agent plus image-model failures share the stop limit. Video uses only the stop limit."}</span>
          </label>}
        </fieldset>
        <ErrorMsg text={error} />
        <footer className="actions">
          <button type="button" className="btn-ghost" onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className={`btn${saving ? " is-loading" : ""}`}
            disabled={saving || (!controllerRecipient && !openaiAgentId) || muses.length === 0}>
            {saving ? t("common.saving") : isEdit ? t("common.saveChanges") : t("studio.newProject")}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
