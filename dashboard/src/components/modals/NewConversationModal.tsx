import type { Muse4aiAccount } from "../../lib/muse4ai";
import { isImageAgent,useImageText } from "../../lib/imageAgents";
import { useMemo, useState } from "react";
import { createConversation, createGroup, deleteGroup } from "../../lib/api";
import { buildDefaultGroupRulesTemplate } from "../../lib/groupRules";
import { useLang, type I18nKey } from "../../lib/i18n";
import { CheckIcon } from "../common/Icons";
import "./ToolProjectModal.css";
import type {
  Conversation,
  ConversationMode,
  ConversationParticipant,
  Muse,
  OpenAIAgent,
  Project,
  ProjectAgent,
} from "../../types";
import { ErrorMsg, Modal, toast } from "../common/ui";

const MODE_HINT_KEY: Record<ConversationMode, I18nKey> = {
  muse_single: "modeHint.muse_single",
  muse_group: "modeHint.muse_group",
  openai: "modeHint.openai",
  mixed: "modeHint.mixed",
};

function resolveConversationMode(
  allParticipants: ConversationParticipant[],
  agents: OpenAIAgent[],
): ConversationMode | null {
  if (allParticipants.length === 0) return null;
  const participants=allParticipants.filter(p=>p.kind!=="openai"||!isImageAgent(agents.find(a=>a.id===p.ref)));
  if(participants.length===0)return "openai";
  const museCount = participants.filter((p) => p.kind === "muse").length;
  const openaiCount = participants.filter((p) => p.kind === "openai").length;
  if (museCount === 1 && openaiCount === 0) return "muse_single";
  if (museCount >= 2 && openaiCount === 0) return "muse_group";
  if (museCount === 0 && openaiCount >= 1) return "openai";
  return "mixed";
}

export function NewConversationModal(props: {
  project: Project;
  projectAgents: ProjectAgent[];
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  openaiAgents: OpenAIAgent[];
  onClose: () => void;
  onEditProjectAgents?: () => void;
  onCreated: (conversation: Conversation) => void;
}) {
  const { t } = useLang();
  const x=useImageText();
  const [title, setTitle] = useState("");
  const [rulesCustomized, setRulesCustomized] = useState(false);
  const [customRules, setCustomRules] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const availableAgents = useMemo(() => {
    const museMap = new Map(props.muses.map((m) => [m.recipient, m]));
    const oaiMap = new Map(props.openaiAgents.map((a) => [a.id, a]));
    const m4aById = new Map(props.m4aAccounts?.map((account) => [account.id, account]));
    return props.projectAgents.flatMap<ConversationParticipant & { sub: string; native: boolean }>((pa) => {
      if (pa.agent_kind === "m4a") {
        const account = m4aById.get(pa.agent_ref);
        return account ? [{
          kind: "muse" as const, ref: account.id, name: account.alias, sub: "Muse4AI", native: true,
        }] : [];
      }
      if (pa.agent_kind === "muse") {
        if (props.m4aAccounts) return [];
        const m = museMap.get(pa.agent_ref);
        return [{
          kind: "muse" as const,
          ref: pa.agent_ref,
          name: m?.name ?? pa.agent_name,
          sub: m?.relay_version ? `Muse Relay · v${m.relay_version}` : "Muse Relay",
          native: false,
        }];
      }
      const a = oaiMap.get(pa.agent_ref);
      return a?.archived_at ? [] : [{
        kind: "openai" as const,
        ref: pa.agent_ref,
        name: a?.name ?? pa.agent_name,
        sub: `${isImageAgent(a) ? x("image")+" · " : ""}${a?.model ?? "OpenAI Compatible"}`,
        native: false,
      }];
    });
  }, [props.projectAgents, props.muses, props.openaiAgents, props.m4aAccounts, x]);

  const [picked, setPicked] = useState<Map<string, ConversationParticipant>>(() => {
    const init = new Map<string, ConversationParticipant>();
    if (availableAgents.length === 1) {
      const only = availableAgents[0];
      init.set(`${only.kind}:${only.ref}`, {
        kind: only.kind,
        ref: only.ref,
        name: only.name,
      });
    }
    return init;
  });

  function toggle(item: { kind: "muse" | "openai"; ref: string; name: string }) {
    const key = `${item.kind}:${item.ref}`;
    setPicked((cur) => {
      const next = new Map(cur);
      if (next.has(key)) next.delete(key);
      else next.set(key, { kind: item.kind, ref: item.ref, name: item.name });
      return next;
    });
  }

  const participants = availableAgents.filter(({ kind, ref }) => picked.has(`${kind}:${ref}`))
    .map(({ kind, ref, name }) => ({ kind, ref, name }));
  const nativeIds = availableAgents.filter(({ kind, ref, native }) => native && picked.has(`${kind}:${ref}`))
    .map(({ ref }) => ref);
  const mode = resolveConversationMode(participants, props.openaiAgents);
  const resolvedMode = nativeIds.length > 0 && mode === "muse_single" ? "muse_group" : mode;
  const museParticipants = useMemo(
    () => participants.filter((p) => p.kind === "muse"),
    [participants],
  );
  const openaiParticipants = useMemo(
    () => participants.filter((p) => p.kind === "openai" && !isImageAgent(props.openaiAgents.find(a=>a.id===p.ref))),
    [participants],
  );
  const defaultRules = useMemo(
    () =>
      buildDefaultGroupRulesTemplate(
        title.trim().slice(0, 64),
        museParticipants.map((p) => p.name),
        openaiParticipants.map((p) => p.name),
      ),
    [title, museParticipants, openaiParticipants],
  );
  const effectiveRules = rulesCustomized ? customRules : defaultRules;

  /** group conversations (muse_group / mixed with muses) create a relay group */
  const willCreateGroup =
    nativeIds.length > 0 || museParticipants.length >= 2 ||
    (resolvedMode === "mixed" && museParticipants.length >= 1);

  async function submit() {
    if (saving) return;
    setError("");
    const trimmed = title.trim();
    if (trimmed.length < 1 || trimmed.length > 80) {
      setError(t("newConv.titleErr"));
      return;
    }
    if (!resolvedMode) {
      setError(t("newConv.pickErr"));
      return;
    }

    setSaving(true);
    let groupId: string | null = null;

    if (willCreateGroup && nativeIds.length === 0) {
      const groupName = trimmed.slice(0, 64);
      const { id, error: gErr } = await createGroup(
        groupName,
        museParticipants.map((m) => ({
          muse_recipient: m.ref,
          name: m.name.slice(0, 64),
        })),
        effectiveRules,
      );
      if (gErr || !id) {
        setSaving(false);
        setError(t("newConv.groupErr", { err: gErr ?? t("common.unknown") }));
        return;
      }
      groupId = id;
    }

    const { data, error: cErr } = await createConversation({
      project_id: props.project.id,
      title: trimmed,
      mode: resolvedMode,
      group_id: groupId,
      participants,
      ...(nativeIds.length ? { m4a_account_ids: nativeIds } : {}),
    });
    setSaving(false);

    if (cErr || !data) {
      if (groupId) {
        await deleteGroup(groupId);
      }
      setError(t("newConv.createErr", { err: cErr ?? t("common.unknown") }));
      return;
    }

    toast(t("newConv.createdToast"));
    props.onCreated(data);
    props.onClose();
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="new-conv-title">
      <h2 id="new-conv-title">{t("newConv.title", { name: props.project.name })}</h2>
      <p className="lead">{t("newConv.lead")}</p>

      <label htmlFor="conv-title">{t("newConv.titleLabel")}</label>
      <input
        id="conv-title"
        value={title}
        maxLength={80}
        placeholder={t("newConv.titlePlaceholder")}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") void submit();
        }}
      />

      <div className="cinema-project-muses">
        <div className="cinema-muses-head">
          <span className="cinema-muses-title">{t("newConv.agentsLabel", { count: participants.length })}</span>
        </div>
        <div className="cinema-muse-grid">
          {availableAgents.map((item) => {
            const key = `${item.kind}:${item.ref}`;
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
                  <strong>{item.name}</strong>
                  <span className="cinema-muse-status">
                    {item.native ? item.sub : `${item.kind === "muse" ? "Muse" : "OpenAI"} · ${item.sub}`}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        {availableAgents.length === 0 && (
          <div className="empty-inline-box">
            <span className="hint">{t("newConv.emptyAgents")}</span>
            {props.onEditProjectAgents && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  props.onClose();
                  props.onEditProjectAgents?.();
                }}
              >
                {t("newConv.assignBtn")}
              </button>
            )}
          </div>
        )}
      </div>

      {resolvedMode && (
        <div className="mode-preview-box">
          <strong>{t("newConv.modeDetected")}</strong> {t(MODE_HINT_KEY[resolvedMode])}
        </div>
      )}

      {/* Group rules (system prompt) — only for conversations that create a
       * linked relay group; hidden for muse_single / openai modes. */}
      {willCreateGroup && nativeIds.length === 0 && (
        <div className="new-conv-rules">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "0.5rem",
            }}
          >
            <label htmlFor="conv-group-rules" style={{ margin: 0 }}>
              {t("newConv.rulesLabel")}
            </label>
            {rulesCustomized && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  setRulesCustomized(false);
                  setCustomRules("");
                }}
              >
                {t("group.systemPromptResetDefault")}
              </button>
            )}
          </div>
          <textarea
            id="conv-group-rules"
            rows={7}
            value={effectiveRules}
            placeholder={t("group.systemPromptPlaceholder")}
            onChange={(e) => {
              setRulesCustomized(true);
              setCustomRules(e.target.value);
            }}
          />
          <span className="hint">{t("newConv.rulesHint")}</span>
        </div>
      )}

      <ErrorMsg text={error} />
      <div className="actions">
        <button
          type="button"
          className={`btn${saving ? " is-loading" : ""}`}
          disabled={saving || availableAgents.length === 0}
          onClick={submit}
        >
          {saving ? t("newConv.creating") : t("newConv.startBtn")}
        </button>
        <button type="button" className="btn-ghost" onClick={props.onClose}>
          {t("common.cancel")}
        </button>
      </div>
    </Modal>
  );
}
