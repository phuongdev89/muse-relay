import type { Muse4aiAccount } from "../../lib/muse4ai";
import { isImageAgent,useImageText } from "../../lib/imageAgents";
import { useMemo, useState } from "react";
import { createProject, syncProjectAgents, updateProject } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import { CheckIcon } from "../common/Icons";
import "./ToolProjectModal.css";
import type { Muse, OpenAIAgent, Project, ProjectAgent, ProjectAgentKind } from "../../types";
import { ErrorMsg, Modal, toast } from "../common/ui";

interface SelectedAgent {
  agent_kind: ProjectAgentKind;
  agent_ref: string;
  agent_name: string;
}

export function ProjectWizard(props: {
  project: Project | null;
  existingAgents: ProjectAgent[];
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  openaiAgents: OpenAIAgent[];
  onClose: () => void;
  onSaved: (projectId: string, isNew: boolean) => void;
}) {
  const { t } = useLang();
  const x=useImageText();
  const isEdit = Boolean(props.project);
  const [name, setName] = useState(props.project?.name ?? "");
  const [description, setDescription] = useState(props.project?.description ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [m4aChanged, setM4aChanged] = useState(false);

  const [picked, setPicked] = useState<Map<string, SelectedAgent>>(() => {
    const map = new Map<string, SelectedAgent>();
    const museMap = new Map(props.muses.map((m) => [m.recipient, m.name]));
    const oaiMap = new Map(props.openaiAgents.map((a) => [a.id, a.name]));

    for (const pa of props.existingAgents) {
      const liveName =
        pa.agent_kind === "muse"
          ? museMap.get(pa.agent_ref) ?? pa.agent_name
          : oaiMap.get(pa.agent_ref) ?? pa.agent_name;
      map.set(`${pa.agent_kind}:${pa.agent_ref}`, {
        agent_kind: pa.agent_kind,
        agent_ref: pa.agent_ref,
        agent_name: liveName,
      });
    }
    if (!props.project) {
      for (const account of props.m4aAccounts ?? []) {
        map.set(`m4a:${account.id}`, { agent_kind: "m4a", agent_ref: account.id, agent_name: account.alias });
      }
    }
    return map;
  });

  const allOptions = useMemo(() => {
    const list: (SelectedAgent & { sub: string })[] = [];
    for (const m of props.muses) {
      list.push({
        agent_kind: "muse",
        agent_ref: m.recipient,
        agent_name: m.name,
        sub: m.relay_version ? `Muse Relay · v${m.relay_version}` : "Muse Relay",
      });
    }
    for (const account of props.m4aAccounts ?? []) {
      list.push({ agent_kind: "m4a", agent_ref: account.id, agent_name: account.alias, sub: "M4A" });
    }
    for (const a of props.openaiAgents.filter(a=>!a.archived_at)) {
      list.push({
        agent_kind: "openai",
        agent_ref: a.id,
        agent_name: a.name,
        sub: `${isImageAgent(a) ? x("image")+" · " : ""}${a.model}`,
      });
    }
    return list;
  }, [props.muses, props.openaiAgents, props.m4aAccounts, x]);

  function toggle(item: SelectedAgent) {
    const key = `${item.agent_kind}:${item.agent_ref}`;
    if (item.agent_kind === "m4a") setM4aChanged(true);
    setPicked((cur) => {
      const next = new Map(cur);
      if (next.has(key)) next.delete(key);
      else next.set(key, item);
      return next;
    });
  }

  async function submit() {
    if (saving) return;
    setError("");
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (trimmedName.length < 1 || trimmedName.length > 64) {
      setError(t("pwiz.nameErr"));
      return;
    }

    setSaving(true);
    let projectId = props.project?.id;
    if (props.project) {
      const err = await updateProject(props.project.id, {
        name: trimmedName,
        description: trimmedDesc,
      });
      if (err) {
        setSaving(false);
        setError(t("pwiz.updateErr", { err }));
        return;
      }
    } else {
      const { data, error: err } = await createProject({
        name: trimmedName,
        description: trimmedDesc,
      });
      if (err || !data) {
        setSaving(false);
        setError(t("pwiz.createErr", { err: err ?? t("common.unknown") }));
        return;
      }
      projectId = data.id;
    }

    if (!projectId) {
      setSaving(false);
      setError(t("pwiz.noIdErr"));
      return;
    }

    const selected = [...picked.values()];
    const m4aIds = m4aChanged
      ? allOptions.filter((item) => item.agent_kind === "m4a" && picked.has(`m4a:${item.agent_ref}`)).map((item) => item.agent_ref)
      : undefined;
    const syncErr = await syncProjectAgents(projectId, selected, m4aIds);
    setSaving(false);
    if (syncErr) {
      setError(t("pwiz.syncErr", { err: syncErr }));
      return;
    }

    toast(isEdit ? t("pwiz.updatedToast") : t("pwiz.createdToast"));
    props.onSaved(projectId, !isEdit);
    props.onClose();
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="pwiz-title">
      <h2 id="pwiz-title">
        {isEdit ? t("pwiz.editTitle", { name: props.project?.name ?? "" }) : t("pwiz.createTitle")}
      </h2>
      <p className="lead">{t("pwiz.lead")}</p>

      <label htmlFor="proj-name">{t("pwiz.nameLabel")}</label>
      <input
        id="proj-name"
        value={name}
        maxLength={64}
        placeholder={t("pwiz.namePlaceholder")}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />

      <label htmlFor="proj-desc">{t("pwiz.descLabel")}</label>
      <textarea
        id="proj-desc"
        rows={2}
        value={description}
        placeholder={t("pwiz.descPlaceholder")}
        onChange={(e) => setDescription(e.target.value)}
      />

      <div className="cinema-project-muses">
        <div className="cinema-muses-head">
          <span className="cinema-muses-title">{t("pwiz.agentsLabel", { count: picked.size })}</span>
        </div>
        <div className="cinema-muse-grid">
          {allOptions.map((item) => {
            const key = `${item.agent_kind}:${item.agent_ref}`;
            const checked = picked.has(key);
            return (
              <label key={key} className="cinema-muse-card">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggle(item)}
                />
                <span className="cinema-muse-check" aria-hidden="true">
                  <CheckIcon size={12} />
                </span>
                <span className="cinema-muse-info">
                  <strong>{item.agent_name}</strong>
                  <span className="cinema-muse-status">
                    {item.agent_kind === "openai" ? "OpenAI" : "Muse"} · {item.sub}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {allOptions.length === 0 && (
          <span className="hint">
            {t("pwiz.noAgentsPrefix")} <strong>{t("sidebar.agents")}</strong> {t("pwiz.noAgentsSuffix")}
          </span>
        )}
      </div>

      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn${saving ? " is-loading" : ""}`}
          disabled={saving}
          onClick={submit}
        >
          {saving ? t("common.saving") : isEdit ? t("common.saveChanges") : t("pwiz.createBtn")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}
