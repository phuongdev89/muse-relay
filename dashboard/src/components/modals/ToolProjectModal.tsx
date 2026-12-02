import { useMemo, useState } from "react";
import { createToolProject, updateToolProject } from "../../lib/api";
import { museConnectionInfo } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import type { Muse, OpenAIAgent, ToolProject } from "../../types";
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
  const { toolId, toolName, project, muses, openaiAgents, onClose, onSaved, onOpenAgentsTab } =
    props;
  const { lang, t } = useLang();
  const isEdit = Boolean(project);

  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [llmManaged, setLlmManaged] = useState(Boolean(project?.manager?.enabled));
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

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
      if (m.cap_image) imageCount++;
      if (m.cap_video) videoCount++;
    }
    return { imageCount, videoCount };
  }, [muses, selectedMuses]);

  async function submit() {
    if (saving) return;
    setError("");

    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (trimmedName.length < 1 || trimmedName.length > 80) {
      setError(t("studio.modalErrName"));
      return;
    }
    if (!openaiAgentId || !openaiAgents.some((a) => a.id === openaiAgentId)) {
      setError(t("studio.modalErrOpenai"));
      return;
    }
    if (selectedMuses.size === 0) {
      setError(t("studio.modalErrMuses"));
      return;
    }

    const recipients = [...selectedMuses];
    setSaving(true);
    const res = project
      ? await updateToolProject(project.id, {
          name: trimmedName,
          description: trimmedDesc,
          openai_agent_id: openaiAgentId,
          muse_recipients: recipients,
          llm_managed: llmManaged,
        })
      : await createToolProject({
          tool_id: toolId,
          name: trimmedName,
          description: trimmedDesc,
          openai_agent_id: openaiAgentId,
          muse_recipients: recipients,
          llm_managed: llmManaged,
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
    if (res.project.manager?.enabled) window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    onClose();
  }

  return (
    <Modal open onClose={onClose} labelledBy="tool-proj-modal-title">
      <h2 id="tool-proj-modal-title">
        {isEdit
          ? t("studio.modalEditTitle", { name: project?.name ?? "" })
          : t("studio.modalCreateTitle", { tool: toolName })}
      </h2>
      <p className="lead">{t("studio.modalLead")}</p>

      <label htmlFor="tp-name">{t("studio.modalNameLabel")}</label>
      <input
        id="tp-name"
        value={name}
        maxLength={80}
        placeholder={t("studio.modalNamePlaceholder")}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />

      <label htmlFor="tp-desc">{t("studio.modalDescLabel")}</label>
      <textarea
        id="tp-desc"
        rows={2}
        value={description}
        placeholder={t("studio.modalDescPlaceholder")}
        onChange={(e) => setDescription(e.target.value)}
      />

      <label htmlFor="tp-openai">{t("studio.modalOpenaiLabel")}</label>
      {openaiAgents.length === 0 ? (
        <div className="studio-callout-warn" style={{ margin: "0.25rem 0 0" }}>
          <span>{t("studio.modalOpenaiEmpty")}</span>
          {onOpenAgentsTab && (
            <button
              type="button"
              className="btn-ghost btn-sm"
              onClick={() => {
                onClose();
                onOpenAgentsTab();
              }}
            >
              {t("studio.openAgentsTab")}
            </button>
          )}
        </div>
      ) : (
        <select
          id="tp-openai"
          value={openaiAgentId}
          onChange={(e) => setOpenaiAgentId(e.target.value)}
        >
          {openaiAgents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} ({agent.model})
            </option>
          ))}
        </select>
      )}

      <label className="checkbox-row">
        <input type="checkbox" checked={llmManaged} onChange={e => setLlmManaged(e.target.checked)} />
        {lang === "vi" ? "LLM quản trị" : "LLM production manager"}
      </label>
      <label>{t("studio.modalMusesLabel", { count: selectedMuses.size })}</label>
      <div className="check-list">
        {muses.map((muse) => {
          const conn = museConnectionInfo(muse, lang);
          const checked = selectedMuses.has(muse.recipient);
          return (
            <label key={muse.recipient} className="check-item check-item-split">
              <span className="check-item-left">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleMuse(muse.recipient)}
                />
                <span className="check-item-name">{muse.name}</span>
                <span className={`rail-direct-badge state-${conn.state}`}>
                  {conn.shortLabel}
                </span>
              </span>
              <span className="check-item-right studio-cap-tags">
                {muse.cap_image && (
                  <span className="studio-cap-tag cap-image">{t("studio.capImage")}</span>
                )}
                {muse.cap_video && (
                  <span className="studio-cap-tag cap-video">{t("studio.capVideo")}</span>
                )}
                {muse.cap_chat && (
                  <span className="studio-cap-tag cap-chat">{t("studio.capChat")}</span>
                )}
              </span>
            </label>
          );
        })}
        {muses.length === 0 && <span className="hint">{t("studio.modalMusesEmpty")}</span>}
      </div>

      {selectedMuses.size > 0 && (
        <div className="studio-coverage-box">
          <div className="studio-coverage-ok">
            {t("studio.modalCoverageOk", {
              img: coverage.imageCount,
              vid: coverage.videoCount,
            })}
          </div>
          {coverage.imageCount === 0 && (
            <div className="studio-coverage-warn">{t("studio.modalCoverageWarnNoImg")}</div>
          )}
          {coverage.videoCount === 0 && (
            <div className="studio-coverage-warn">{t("studio.modalCoverageWarnNoVid")}</div>
          )}
        </div>
      )}

      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn${saving ? " is-loading" : ""}`}
          disabled={saving || openaiAgents.length === 0 || muses.length === 0}
          onClick={() => void submit()}
        >
          {saving ? t("common.saving") : isEdit ? t("common.saveChanges") : t("studio.newProject")}
        </button>
        <button type="button" className="btn-ghost" onClick={onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}
