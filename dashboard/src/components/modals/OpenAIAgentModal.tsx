import { defaultImageConfig, useImageText } from "../../lib/imageAgents";
import { ImageAgentConfigFields, validateImageConfig } from "../image/ImageAgentConfigFields";
import "../image/ImageAgents.css";
import { useState } from "react";
import { buildOpenAITargetUrl, createOpenAIAgent, deleteOpenAIAgent, updateOpenAIAgent } from "../../lib/api";
import { useLang } from "../../lib/i18n";
import type { OpenAIAgent, OpenAIWireApi } from "../../types";
import { EyeIcon, EyeOffIcon } from "../common/Icons";
import { ErrorMsg, Modal, toast } from "../common/ui";

const DEFAULT_BASE_URL_BY_PROTOCOL: Record<OpenAIWireApi, string> = {
  chat_completions: "https://api.openai.com/v1",
  responses: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
};

const BUILTIN_DEFAULT_URLS = new Set(Object.values(DEFAULT_BASE_URL_BY_PROTOCOL));

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function OpenAIAgentModal(props: {
  agent: OpenAIAgent | null;
  modality?: "chat" | "image";
  onClose: () => void;
  onSaved: (saved?: OpenAIAgent) => void;
}) {
  const { t } = useLang();
  const x = useImageText();
  const image = (props.agent?.modality ?? props.modality) === "image";
  const [imageConfig,setImageConfig] = useState(props.agent?.image_config ?? defaultImageConfig());
  const [configNotice,setConfigNotice] = useState("");
  const isEdit = Boolean(props.agent);
  const initialProtocol: OpenAIWireApi = props.agent?.wire_api ?? "chat_completions";
  const [name, setName] = useState(props.agent?.name ?? "");
  const [wireApi, setWireApi] = useState<OpenAIWireApi>(initialProtocol);
  const [baseUrl, setBaseUrl] = useState(
    props.agent?.base_url ?? DEFAULT_BASE_URL_BY_PROTOCOL[initialProtocol],
  );
  const [model, setModel] = useState(props.agent?.model ?? "");
  const [apiKey, setApiKey] = useState(props.agent?.api_key ?? "");
  const [systemPrompt, setSystemPrompt] = useState(props.agent?.system_prompt ?? "");
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function handleProtocolChange(next: OpenAIWireApi) {
    setWireApi(next);
    const trimmed = baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed || BUILTIN_DEFAULT_URLS.has(trimmed)) {
      setBaseUrl(DEFAULT_BASE_URL_BY_PROTOCOL[next]);
    }
  }

  async function submit() {
    if (saving) return;
    setError("");
    const trimmedName = name.trim();
    const trimmedUrl = baseUrl.trim().replace(/\/+$/, "");
    const trimmedModel = model.trim();
    const trimmedKey = apiKey.trim();
    const trimmedPrompt = systemPrompt.trim();

    if (trimmedName.length < 1 || trimmedName.length > 64) {
      setError(t("oai.nameErr"));
      return;
    }
    if (!trimmedUrl || trimmedUrl.length > 512 || !isValidHttpUrl(trimmedUrl)) {
      setError(t("oai.urlErr"));
      return;
    }
    if (trimmedModel.length < 1 || trimmedModel.length > 128) {
      setError(t("oai.modelErr"));
      return;
    }
    if (trimmedKey.length < 1 || trimmedKey.length > 512) {
      setError(t("oai.keyErr"));
      return;
    }

    if (image && /\/images\/(generations|edits)\/?$/i.test(trimmedUrl)) { setError(x("prefixError")); return; }
    if (image && !validateImageConfig(imageConfig)) { setError(x("invalidConfig")); return; }
    setSaving(true);
    if (props.agent) {
      const err = await updateOpenAIAgent(props.agent.id, {
        name: trimmedName,
        base_url: trimmedUrl,
        model: trimmedModel,
        api_key: trimmedKey,
        wire_api: wireApi,
        system_prompt: trimmedPrompt,
        ...(image ? { image_config: imageConfig } : {}),
      });
      setSaving(false);
      if (err) {
        setError(t("oai.updateErr", { err }));
        return;
      }
      toast(t("oai.updatedToast"));
      props.onSaved();
      props.onClose();
      return;
    }

    const { data, error: err } = await createOpenAIAgent({
      name: trimmedName,
      base_url: trimmedUrl,
      model: trimmedModel,
      api_key: trimmedKey,
      wire_api: wireApi,
      system_prompt: trimmedPrompt,
      modality: image ? "image" : "chat",
      ...(image ? { image_config: imageConfig } : {}),
    });
    setSaving(false);
    if (err || !data) {
      setError(t("oai.createErr", { err: err ?? t("common.unknown") }));
      return;
    }
    toast(t("oai.createdToast"));
    props.onSaved(data);
    props.onClose();
  }

  const endpointFallbackHint =
    wireApi === "responses"
      ? "…/responses"
      : wireApi === "anthropic"
        ? "…/v1/messages"
        : "…/chat/completions";

  return (
    <Modal open onClose={props.onClose} labelledBy="oai-modal-title">
      <h2 id="oai-modal-title">
        {isEdit ? t("oai.editTitle", { name: props.agent?.name ?? "" }) : image ? x("add") : t("oai.createTitle")}
      </h2>
      <p className="lead">{image ? x("imageHelp") : t("oai.lead")}</p>

      <label htmlFor="oai-name">{t("oai.nameLabel")}</label>
      <input
        id="oai-name"
        value={name}
        maxLength={64}
        placeholder={t("oai.namePlaceholder")}
        onChange={(e) => setName(e.target.value)}
      />

      {!image && <>
      <label htmlFor="oai-protocol">{t("oai.protocolLabel")}</label>
      <select
        id="oai-protocol"
        value={wireApi}
        onChange={(e) => handleProtocolChange(e.target.value as OpenAIWireApi)}
      >
        <option value="responses">{t("oai.protocolResponses")}</option>
        <option value="chat_completions">{t("oai.protocolChatCompletions")}</option>
        <option value="anthropic">{t("oai.protocolAnthropic")}</option>
      </select>

      </>}
      <label htmlFor="oai-url">{t("oai.urlLabel")}</label>
      <input
        id="oai-url"
        value={baseUrl}
        maxLength={512}
        placeholder={DEFAULT_BASE_URL_BY_PROTOCOL[wireApi]}
        onChange={(e) => setBaseUrl(e.target.value)}
      />
      <p className="hint" style={{ marginTop: "var(--space-3xs)" }}>
        {t("oai.urlHint")}{" "}
        <code>
          {image ? `${baseUrl.trim().replace(/\/+$/, "")}/images/generations` : baseUrl.trim() ? buildOpenAITargetUrl(baseUrl, wireApi) : endpointFallbackHint}
        </code>
        .
      </p>

      {image && <p className="hint image-endpoint"><code>{baseUrl.trim().replace(/\/+$/, "")}/images/edits</code></p>}
      <label htmlFor="oai-model">{t("oai.modelLabel")}</label>
      <input
        id="oai-model"
        value={model}
        maxLength={128}
        placeholder={t("oai.modelPlaceholder")}
        onChange={(e) => setModel(e.target.value)}
      />

      <label htmlFor="oai-key">{t("oai.keyLabel")}</label>
      <div className="input-secret-wrap">
        <input
          id="oai-key"
          type={showKey ? "text" : "password"}
          value={apiKey}
          maxLength={512}
          placeholder={wireApi === "anthropic" ? "sk-ant-..." : "sk-..."}
          autoComplete="off"
          onChange={(e) => setApiKey(e.target.value)}
        />
        <button
          type="button"
          className="btn-quiet input-secret-toggle"
          onClick={() => setShowKey((v) => !v)}
          aria-label={showKey ? t("oai.hideKey") : t("oai.showKey")}
          title={showKey ? t("oai.hideKey") : t("oai.showKey")}
        >
          {showKey ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
        </button>
      </div>

      <label htmlFor="oai-sys">{image ? x("style") : t("oai.sysLabel")}</label>
      <textarea
        id="oai-sys"
        rows={3}
        value={systemPrompt}
        placeholder={t("oai.sysPlaceholder")}
        onChange={(e) => setSystemPrompt(e.target.value)}
      />

      {image && <><ImageAgentConfigFields config={imageConfig} onChange={setImageConfig}/><button type="button" className="btn-ghost btn-sm" onClick={()=>{if(validateImageConfig(imageConfig)&&isValidHttpUrl(baseUrl)&&!/\/images\/(generations|edits)\/?$/i.test(baseUrl)) {setConfigNotice(x("configOk"));setError("");}else setError(x("invalidConfig"));}}>{x("validate")}</button>{configNotice&&<p className="hint" role="status">{configNotice}</p>}</>}
      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn${saving ? " is-loading" : ""}`}
          disabled={saving}
          onClick={submit}
        >
          {saving ? t("common.saving") : isEdit ? t("common.saveChanges") : t("oai.addBtn")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}

export function DeleteOpenAIDialog(props: {
  agent: OpenAIAgent;
  onClose: () => void;
  onDeleted: (id: string) => void;
}) {
  const { t } = useLang();
  const x = useImageText();
  const image = props.agent.modality === "image";
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    setError("");
    const err = await deleteOpenAIAgent(props.agent.id);
    setDeleting(false);
    if (err) {
      setError(t("oai.delErr", { err }));
      return;
    }
    toast(t("oai.delOk"));
    props.onDeleted(props.agent.id);
    props.onClose();
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="del-oai-title">
      <h2 id="del-oai-title">{image ? `${x("archive")} · ${props.agent.name}` : t("oai.delTitle", { name: props.agent.name })}</h2>
      <p className="lead">{image ? x("archiveLead") : t("oai.delLead")}</p>
      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn btn-danger${deleting ? " is-loading" : ""}`}
          disabled={deleting}
          onClick={remove}
        >
          {deleting ? t("common.deleting") : image ? x("archive") : t("oai.delBtn")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.keep")}
        </button>
      </div>
    </Modal>
  );
}
