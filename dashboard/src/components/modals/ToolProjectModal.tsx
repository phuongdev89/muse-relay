import type { Muse4aiAccount } from "../../lib/muse4ai";
import { useMemo, useState } from "react";
import { createToolProject, updateToolProject } from "../../lib/api";
import { museConnectionInfo } from "../../lib/format";
import { tNow, useLang } from "../../lib/i18n";
import { isChatAgent, isImageAgent } from "../../lib/imageAgents";
import { formatDeskOperator, isDeskOrchestrated } from "../../lib/studioTools";
import type { Muse, OpenAIAgent, ToolProject } from "../../types";
import { CheckIcon, ImageIcon, LockIcon, MessageIcon, VideoIcon, XIcon } from "../common/Icons";
import { ErrorMsg, Modal, toast } from "../common/ui";
import "./ToolProjectModal.css";

function parseAgentSelection(value: string): { kind: "openai" | "muse" | ""; id: string } {
  if (!value) return { kind: "", id: "" };
  const idx = value.indexOf(":");
  if (idx === -1) return { kind: "", id: "" };
  const kind = value.slice(0, idx);
  const id = value.slice(idx + 1);
  if (kind === "openai" || kind === "muse") return { kind, id };
  return { kind: "", id: "" };
}

export function ToolProjectModal(props: {
  toolId: string;
  toolName: string;
  project: ToolProject | null;
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  openaiAgents: OpenAIAgent[];
  onClose: () => void;
  onSaved: (project: ToolProject, isNew: boolean) => void;
  onOpenAgentsTab?: () => void;
}) {
  const {
    toolId,
    toolName,
    project,
    muses,
    m4aAccounts,
    openaiAgents: allOpenaiAgents,
    onClose,
    onSaved,
    onOpenAgentsTab,
  } = props;
  const openaiAgents = useMemo(() => allOpenaiAgents.filter(isChatAgent), [allOpenaiAgents]);
  const chatMuses = useMemo(() => m4aAccounts ? [] : muses.filter((muse) => muse.cap_chat), [muses, m4aAccounts]);
  const { lang, t } = useLang();
  const isEdit = Boolean(project);
  const initialController = m4aAccounts ? "" : (
    project?.manager?.controller_recipient ??
    (openaiAgents.length === 0 ? chatMuses[0]?.recipient ?? "" : "")
  );
  const [productionMode, setProductionMode] = useState<"manual" | "desk" | "openai">(() =>
    isDeskOrchestrated(project)
      ? "desk"
      : project
        ? project.manager?.enabled
          ? "openai"
          : "manual"
        : initialController
          ? "openai"
          : "manual",
  );
  const isDesk = productionMode === "desk";
  const llmManaged = productionMode === "openai";

  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [controllerRecipient, setControllerRecipient] = useState(initialController);
  const [openaiAgentId, setOpenaiAgentId] = useState<string>(() => {
    if (project?.openai_agent_id && openaiAgents.some((a) => a.id === project.openai_agent_id)) {
      return project.openai_agent_id;
    }
    return openaiAgents[0]?.id ?? "";
  });

  const [secondarySelection, setSecondarySelection] = useState<string>(() => {
    const secMuse = project?.manager?.secondary_controller_recipient;
    if (
      secMuse &&
      secMuse.toLowerCase() !== initialController.toLowerCase() &&
      chatMuses.some((m) => m.recipient.toLowerCase() === secMuse.toLowerCase())
    ) {
      const canonical =
        chatMuses.find((m) => m.recipient.toLowerCase() === secMuse.toLowerCase())?.recipient ??
        secMuse;
      return `muse:${canonical}`;
    }
    const secOpenai = project?.manager?.secondary_openai_agent_id;
    const primaryOpenai = initialController
      ? ""
      : project?.openai_agent_id && openaiAgents.some((a) => a.id === project.openai_agent_id)
        ? project.openai_agent_id
        : openaiAgents[0]?.id ?? "";
    if (
      secOpenai &&
      secOpenai !== primaryOpenai &&
      openaiAgents.some((a) => a.id === secOpenai)
    ) {
      return `openai:${secOpenai}`;
    }
    return "";
  });

  const secondaryParsed = parseAgentSelection(secondarySelection);
  const secondaryControllerRecipient =
    secondaryParsed.kind === "muse" ? secondaryParsed.id : null;
  const secondaryOpenaiAgentId =
    secondaryParsed.kind === "openai" ? secondaryParsed.id : null;

  const [selectedMuses, setSelectedMuses] = useState<Set<string> | null>(() => {
    if (m4aAccounts) return project?.m4a_account_ids == null ? null : new Set(project.m4a_account_ids);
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

  const [rosterChanged, setRosterChanged] = useState(false);
  const stored = (project?.state ?? {}) as Record<string, unknown>;
  const imageAgents = useMemo(
    () => allOpenaiAgents.filter((agent) => isImageAgent(agent) && !agent.archived_at),
    [allOpenaiAgents],
  );
  const [productionSettings, setProductionSettings] = useState<Record<string, unknown>>(() => {
    const initial = Object.fromEntries(
      [
        "managerTimeoutSeconds",
        "qaPassScore",
        "maxQaFails",
        "imageQaFailsBeforeFallback",
        "imageAgentId",
      ].map((key) => [key, stored[key] ?? null]),
    );
    const rawImageAgentId = typeof initial.imageAgentId === "string" ? initial.imageAgentId : "";
    if (!rawImageAgentId || !imageAgents.some((a) => a.id === rawImageAgentId)) {
      initial.imageAgentId = null;
    }
    return initial;
  });
  const setSetting = (key: string, value: unknown) =>
    setProductionSettings((current) => ({ ...current, [key]: value }));

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const productionMuses = useMemo(
    () =>
      muses.filter((muse) => {
        const lower = muse.recipient.toLowerCase();
        if (controllerRecipient && lower === controllerRecipient.toLowerCase()) return false;
        if (
          secondaryControllerRecipient &&
          lower === secondaryControllerRecipient.toLowerCase()
        ) {
          return false;
        }
        return true;
      }),
    [muses, controllerRecipient, secondaryControllerRecipient],
  );

  const selectedRecipients = productionMuses.filter((muse) =>
    selectedMuses === null || selectedMuses.has(muse.recipient),
  );
  const productionCount = selectedRecipients.length;

  const secondaryOpenaiOptions = useMemo(
    () =>
      openaiAgents.filter(
        (agent) => !(!controllerRecipient && agent.id === openaiAgentId),
      ),
    [openaiAgents, controllerRecipient, openaiAgentId],
  );

  const secondaryMuseOptions = useMemo(
    () =>
      chatMuses.filter(
        (muse) =>
          !(
            controllerRecipient &&
            muse.recipient.toLowerCase() === controllerRecipient.toLowerCase()
          ),
      ),
    [chatMuses, controllerRecipient],
  );

  function toggleMuse(recipient: string) {
    setRosterChanged(true);
    setSelectedMuses((cur) => {
      const next = new Set(cur ?? productionMuses.map((muse) => muse.recipient));
      if (next.has(recipient)) next.delete(recipient);
      else next.add(recipient);
      return next;
    });
  }

  function checkAllMuses() {
    setRosterChanged(true);
    if (m4aAccounts) {
      setSelectedMuses(null);
      return;
    }
    setSelectedMuses((cur) => {
      const next = new Set(cur ?? productionMuses.map((muse) => muse.recipient));
      for (const muse of productionMuses) next.add(muse.recipient);
      return next;
    });
  }

  function uncheckAllMuses() {
    setRosterChanged(true);
    setSelectedMuses((cur) => {
      const next = new Set(cur ?? productionMuses.map((muse) => muse.recipient));
      for (const muse of productionMuses) next.delete(muse.recipient);
      return next;
    });
  }

  const coverage = useMemo(() => {
    let imageCount = 0;
    let videoCount = 0;
    for (const m of productionMuses) {
      if (selectedMuses && !selectedMuses.has(m.recipient)) continue;
      if (m.cap_image) imageCount++;
      if (m.cap_video) videoCount++;
    }
    return { imageCount, videoCount };
  }, [productionMuses, selectedMuses]);

  async function submit() {
    if (saving) return;
    setError("");

    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (trimmedName.length < 1 || trimmedName.length > 80) {
      setError(t("studio.modalErrName"));
      return;
    }
    if (
      !isDesk &&
      (!m4aAccounts || llmManaged) &&
      !controllerRecipient &&
      (!openaiAgentId || !openaiAgents.some((a) => a.id === openaiAgentId))
    ) {
      setError(t("studio.modalErrOpenai"));
      return;
    }
    if (productionCount === 0 && !m4aAccounts) {
      setError(t("studio.modalErrMuses"));
      return;
    }

    const recipients = selectedRecipients.map((muse) => muse.recipient);
    const roster = m4aAccounts
      ? { m4a_account_ids: project && !rosterChanged ? undefined : selectedMuses === null ? null : recipients }
      : { muse_recipients: recipients };
    setSaving(true);
    const res = project
      ? await updateToolProject(project.id, {
          production_settings: productionSettings,
          name: trimmedName,
          description: trimmedDesc,
          orchestrator: isDesk ? "desk" : "cinema_manager",
          openai_agent_id: isDesk ? undefined : controllerRecipient ? "" : openaiAgentId,
          ...roster,
          llm_managed: isDesk ? false : llmManaged,
          ...(isDesk
            ? {}
            : {
                controller_recipient: controllerRecipient || null,
                secondary_openai_agent_id: secondaryOpenaiAgentId || null,
                secondary_controller_recipient: secondaryControllerRecipient || null,
              }),
        })
      : await createToolProject({
          tool_id: toolId,
          production_settings: productionSettings,
          name: trimmedName,
          description: trimmedDesc,
          openai_agent_id: controllerRecipient ? "" : openaiAgentId,
          ...roster,
          llm_managed: llmManaged,
          controller_recipient: controllerRecipient || null,
          secondary_openai_agent_id: secondaryOpenaiAgentId || null,
          secondary_controller_recipient: secondaryControllerRecipient || null,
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
    if (res.project.manager?.conversation_id) {
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
    }
    onClose();
  }

  const hasControllerChoices = openaiAgents.length > 0 || chatMuses.length > 0;

  return (
    <Modal open wide onClose={onClose} labelledBy="tool-proj-modal-title">
      <form
        className="cinema-project-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="cinema-project-heading">
          <h2 id="tool-proj-modal-title">
            {isEdit
              ? t("studio.modalEditTitle", { name: project?.name ?? "" })
              : t("studio.modalCreateTitle", { tool: toolName })}
          </h2>
          <button
            type="button"
            className="btn-quiet"
            aria-label={t("common.close")}
            onClick={onClose}
          >
            <XIcon size={18} />
          </button>
        </header>

        <div className="cinema-project-fields">
          <label htmlFor="tp-name">
            {t("studio.modalNameLabel")}
            <input
              id="tp-name"
              value={name}
              maxLength={80}
              required
              placeholder={t("studio.modalNamePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label htmlFor="tp-desc">
            {t("studio.modalDescLabel")}
            <textarea
              id="tp-desc"
              rows={1}
              value={description}
              placeholder={t("studio.modalDescPlaceholder")}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        </div>

        <div className="cinema-project-controller-box">
          <div className="cinema-project-model">
            <div className="cinema-project-model-field">
              {isDesk ? (
                <label htmlFor="tp-desk-agent">
                  {t("studio.deskOperatorLabel")}
                  <div className="cinema-desk-locked-field">
                    <LockIcon size={13} />
                    <input
                      id="tp-desk-agent"
                      type="text"
                      readOnly
                      disabled
                      value={formatDeskOperator(project)}
                    />
                  </div>
                </label>
              ) : !hasControllerChoices ? (
                <div className="studio-callout-warn">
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
                <label htmlFor="tp-agent">
                  {t("studio.modalOpenaiLabel")}
                  <select
                    id="tp-agent"
                    value={
                      controllerRecipient
                        ? `muse:${controllerRecipient}`
                        : `openai:${openaiAgentId}`
                    }
                    onChange={(event) => {
                      const parsed = parseAgentSelection(event.target.value);
                      if (parsed.kind === "muse" && !controllerRecipient && !isDesk) {
                        setProductionMode("openai");
                      }
                      const nextControllerRecipient = parsed.kind === "muse" ? parsed.id : "";
                      const nextOpenaiId = parsed.kind === "openai" ? parsed.id : openaiAgentId;
                      setControllerRecipient(nextControllerRecipient);
                      if (parsed.kind === "openai") setOpenaiAgentId(parsed.id);

                      const sec = parseAgentSelection(secondarySelection);
                      if (
                        (parsed.kind === "openai" &&
                          sec.kind === "openai" &&
                          sec.id === nextOpenaiId) ||
                        (parsed.kind === "muse" &&
                          sec.kind === "muse" &&
                          sec.id.toLowerCase() === nextControllerRecipient.toLowerCase())
                      ) {
                        setSecondarySelection("");
                      }
                    }}
                  >
                    {openaiAgents.length > 0 && (
                      <optgroup label="OpenAI">
                        {openaiAgents.map((agent) => (
                          <option key={agent.id} value={`openai:${agent.id}`}>
                            {agent.name} ({agent.model})
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {chatMuses.length > 0 && (
                      <optgroup label="Muse">
                        {chatMuses.map((muse) => (
                          <option key={muse.recipient} value={`muse:${muse.recipient}`}>
                            {muse.name}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </label>
              )}
            </div>
            {isEdit ? (
              <label htmlFor="tp-production-mode">
                {t("studio.productionModeLabel")}
                <select
                  id="tp-production-mode"
                  value={productionMode}
                  onChange={(event) => {
                    const next = event.target.value as "manual" | "desk" | "openai";
                    setProductionMode(next);
                  }}
                >
                  <option value="manual">{t("studio.modeManual")}</option>
                  <option value="desk">{t("studio.modeDesk")}</option>
                  <option value="openai">{t("studio.modeOpenai")}</option>
                </select>
              </label>
            ) : (
              <label className="cinema-manager-toggle">
                <span>{t("studio.autoProduction")}</span>
                <input
                  type="checkbox"
                  role="switch"
                  checked={llmManaged}
                  onChange={(e) => {
                    setProductionMode(e.target.checked ? "openai" : "manual");
                  }}
                />
                <span className="cinema-switch-track" aria-hidden="true" />
              </label>
            )}
          </div>

          {isEdit && (
            <p className="hint cinema-desk-lock-hint">
              <span>{t("studio.modeHandoffHint")}</span>
            </p>
          )}

          {!isDesk && hasControllerChoices && (
            <div className="cinema-secondary-controller">
              <label htmlFor="tp-secondary-agent">
                {t("studio.modalSecondaryControllerLabel")}
                <select
                  id="tp-secondary-agent"
                  value={secondarySelection}
                  onChange={(event) => setSecondarySelection(event.target.value)}
                >
                  <option value="">{t("studio.modalSecondaryControllerNone")}</option>
                  {secondaryOpenaiOptions.length > 0 && (
                    <optgroup label="OpenAI">
                      {secondaryOpenaiOptions.map((agent) => (
                        <option key={agent.id} value={`openai:${agent.id}`}>
                          {agent.name} ({agent.model})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {secondaryMuseOptions.length > 0 && (
                    <optgroup label="Muse">
                      {secondaryMuseOptions.map((muse) => (
                        <option key={muse.recipient} value={`muse:${muse.recipient}`}>
                          {muse.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </label>
              <p className="hint">{t("studio.modalSecondaryControllerHint")}</p>
            </div>
          )}
        </div>

        <fieldset className="cinema-project-muses">
          <legend className="cinema-sr-only">
            {t("studio.modalMusesLabel", { count: productionCount })}
          </legend>
          <div className="cinema-muses-head">
            <span className="cinema-muses-title" aria-hidden="true">
              {t("studio.modalMusesLabel", { count: productionCount })}
            </span>
            <div className="cinema-muses-actions">
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={checkAllMuses}
                disabled={
                  productionMuses.length === 0 || productionCount === productionMuses.length
                }
              >
                {t("studio.checkAllMuses")}
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={uncheckAllMuses}
                disabled={productionCount === 0}
              >
                {t("studio.uncheckAllMuses")}
              </button>
            </div>
          </div>

          <div className="cinema-muse-grid">
            {productionMuses.map((muse) => {
              const account = m4aAccounts?.find(({ id }) => id === muse.recipient);
              const conn = account ? null : museConnectionInfo(muse, lang);
              return (
                <label key={muse.recipient} className="cinema-muse-card">
                  <input
                    type="checkbox"
                    checked={selectedMuses === null || selectedMuses.has(muse.recipient)}
                    onChange={() => toggleMuse(muse.recipient)}
                    aria-label={muse.name}
                  />
                  <span className="cinema-muse-check" aria-hidden="true">
                    <CheckIcon size={12} />
                  </span>
                  <span className="cinema-muse-info">
                    <strong title={muse.name}>{muse.name}</strong>
                    <span className={`cinema-muse-status${conn ? ` state-${conn.state}` : ""}`}>
                      {conn?.shortLabel ?? account?.employee?.name ?? account?.group}
                    </span>
                  </span>
                  <span className="cinema-muse-caps">
                    {muse.cap_image && (
                      <span
                        role="img"
                        aria-label={t("studio.capImage")}
                        title={t("studio.capImage")}
                      >
                        <ImageIcon size={13} />
                      </span>
                    )}
                    {muse.cap_video && (
                      <span
                        role="img"
                        aria-label={t("studio.capVideo")}
                        title={t("studio.capVideo")}
                      >
                        <VideoIcon size={13} />
                      </span>
                    )}
                    {muse.cap_chat && (
                      <span
                        role="img"
                        aria-label={t("studio.capChat")}
                        title={t("studio.capChat")}
                      >
                        <MessageIcon size={13} />
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
          {muses.length === 0 && <p className="hint">{t("studio.modalMusesEmpty")}</p>}
          {productionCount > 0 && (
            <div className="cinema-project-coverage" aria-live="polite">
              <span>
                {t("studio.modalCoverageOk", {
                  img: coverage.imageCount,
                  vid: coverage.videoCount,
                })}
              </span>
              {coverage.imageCount === 0 && (
                <span className="studio-coverage-warn">
                  {t("studio.modalCoverageWarnNoImg")}
                </span>
              )}
              {coverage.videoCount === 0 && (
                <span className="studio-coverage-warn">
                  {t("studio.modalCoverageWarnNoVid")}
                </span>
              )}
            </div>
          )}
        </fieldset>

        <fieldset className="cinema-project-section cinema-project-image-section">
          <legend>{t("studio.modalImageSectionTitle")}</legend>
          <p className="hint">{t("studio.modalImageSectionDesc")}</p>
          <div className="cinema-image-section-grid">
            <label htmlFor="tp-image-agent">
              {t("studio.modalImageAgentLabel")}
              <select
                id="tp-image-agent"
                value={String(productionSettings.imageAgentId ?? "")}
                onChange={(event) => setSetting("imageAgentId", event.target.value || null)}
              >
                <option value="">{t("studio.modalSecondaryControllerNone")}</option>
                {imageAgents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.name} ({agent.model})
                  </option>
                ))}
              </select>
            </label>
            {Boolean(productionSettings.imageAgentId) && (
              <label htmlFor="tp-image-fails">
                {t("studio.modalImageFailsLabel")}
                <input
                  id="tp-image-fails"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  placeholder="Global"
                  value={
                    productionSettings.imageQaFailsBeforeFallback == null
                      ? ""
                      : String(productionSettings.imageQaFailsBeforeFallback)
                  }
                  onChange={(event) =>
                    setSetting(
                      "imageQaFailsBeforeFallback",
                      event.target.value === "" ? null : Number(event.target.value),
                    )
                  }
                />
                <span className="hint">{t("studio.modalImageFailsHint")}</span>
              </label>
            )}
          </div>
        </fieldset>

        <fieldset className="cinema-project-section cinema-project-production-section">
          <legend>{t("studio.modalProductionTitle")}</legend>
          <p className="hint">{t("studio.modalProductionDesc")}</p>
          <div className="cinema-production-grid">
            {(
              [
                ["managerTimeoutSeconds", t("studio.modalTimeoutLabel"), 60, 3600],
                ["qaPassScore", t("studio.modalQaScoreLabel"), 1, 100],
                ["maxQaFails", t("studio.modalMaxQaFailsLabel"), 1, 100],
              ] as const
            ).map(([key, label, min, max]) => (
              <label key={key} htmlFor={`tp-${key}`}>
                {label}
                <input
                  id={`tp-${key}`}
                  type="number"
                  min={min}
                  max={max}
                  step={1}
                  placeholder="Global"
                  value={
                    productionSettings[key] == null ? "" : String(productionSettings[key])
                  }
                  onChange={(event) =>
                    setSetting(
                      key,
                      event.target.value === "" ? null : Number(event.target.value),
                    )
                  }
                />
              </label>
            ))}
          </div>
        </fieldset>

        <ErrorMsg text={error} />
        <footer className="actions">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            className={`btn${saving ? " is-loading" : ""}`}
            disabled={saving || (!isDesk && (!m4aAccounts || llmManaged) && !controllerRecipient && !openaiAgentId) || (!m4aAccounts && muses.length === 0)}
          >
            {saving
              ? t("common.saving")
              : isEdit
                ? t("common.saveChanges")
                : t("studio.newProject")}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
