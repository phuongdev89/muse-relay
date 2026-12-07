import { useLang } from "../../lib/i18n";
import type { OpenAIAgent } from "../../types";
import { WandIcon } from "../common/Icons";

/** Action button (and optional image-agent picker) shown in Canvas preview when viewing an unapproved image node. */
export function LlmImageGenerateAction(props: {
  nodeKey: string | null;
  imageAgents: OpenAIAgent[];
  selectedAgentId: string;
  onSelectAgentId: (agentId: string) => void;
  busy: boolean;
  disabled?: boolean;
  onGenerate: (nodeKey: string) => void;
}) {
  const {
    nodeKey,
    imageAgents,
    selectedAgentId,
    onSelectAgentId,
    busy,
    disabled = false,
    onGenerate,
  } = props;
  const { t } = useLang();

  if (!nodeKey) return null;

  return (
    <div className="cf-llm-image-group">
      {imageAgents.length > 1 && (
        <select
          className="cf-llm-image-select"
          aria-label={t("cf.callLlmImageSelectAgent")}
          value={selectedAgentId}
          disabled={busy || disabled}
          onChange={(e) => onSelectAgentId(e.target.value)}
        >
          {imageAgents.map((agent) => (
            <option key={agent.id} value={agent.id}>
              {agent.name} ({agent.model})
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="btn-ghost"
        disabled={busy || disabled}
        onClick={() => onGenerate(nodeKey)}
      >
        {busy ? (
          <span className="cf-spinner sm" aria-hidden="true" />
        ) : (
          <WandIcon size={14} />
        )}
        <span>{busy ? t("cf.callLlmImageBusy") : t("cf.callLlmImageBtn")}</span>
      </button>
    </div>
  );
}
