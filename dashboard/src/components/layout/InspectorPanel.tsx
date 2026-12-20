import { fmtTimeWithAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useEffect, useState } from "react";
import { fileName, resourceLabel } from "../../lib/resources";
import {
  fmtRelativeAge,
  fmtTime,
  initialsOf,
  memberDotColor,
  museConnectionInfo,
  type MuseFleetSummary,
} from "../../lib/format";
import { useLang, type I18nKey } from "../../lib/i18n";
import { findStudioTool, studioToolDescription } from "../../lib/studioTools";
import type {
  ActiveRoom,
  Conversation,
  ConversationMode,
  Muse,
  OpenAIAgent,
  Project,
  ProjectAgent,
} from "../../types";
import {
  BotIcon,
  CopyIcon,
  EditIcon,
  FolderIcon,
  KeyIcon,
  LayersIcon,
  MessageIcon,
  PlusIcon,
  ResourceKindIcon,
  SettingsIcon,
  TrashIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { Chip, copyText } from "../common/ui";
import { NavigationLink } from "../common/NavigationLink";
import {
  ConversationRenameInline,
  useConversationRename,
} from "../chat/ConversationRenameForm";

const STATUS_KEY: Record<string, I18nKey> = {
  processing: "chip.processing",
  pending: "chip.pending",
  error: "ov.kpiErrors",
  idle: "chip.idle",
};

const STATUS_CHIP: Record<string, string> = {
  processing: "processing",
  pending: "pending",
  error: "failed",
  idle: "idle",
};

const MODE_LABEL_KEY: Record<ConversationMode, I18nKey> = {
  muse_single: "insp.modeLabel.muse_single",
  muse_group: "insp.modeLabel.muse_group",
  openai: "insp.modeLabel.openai",
  mixed: "insp.modeLabel.mixed",
};

const MODE_DESC_KEY: Record<ConversationMode, I18nKey> = {
  muse_single: "insp.modeDesc.muse_single",
  muse_group: "insp.modeDesc.muse_group",
  openai: "insp.modeDesc.openai",
  mixed: "insp.modeDesc.mixed",
};

export function InspectorPanel(props: {
  desktopOpen: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  studioChatNode?: React.ReactNode;
  active: ActiveRoom;
  muse: Muse | null;
  museSummary: MuseFleetSummary | null;
  musesCount: number;
  openaiCount: number;
  project: Project | null;
  projectAgents: ProjectAgent[];
  projectConversationsCount: number;
  conversation: Conversation | null;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  threadPaths: string[];
  canManageMuses?: boolean;
  onMuseAction: (action: "edit" | "rotate" | "delete" | "clear") => void;
  onEditProject?: () => void;
  onNewConversation?: () => void;
  onConversationUpdated?: () => void;
}) {
  const {
    desktopOpen,
    mobileOpen,
    onCloseMobile,
    active,
    muse,
    museSummary,
    project,
    projectAgents,
    projectConversationsCount,
    conversation,
    muses,
    openaiAgents,
    threadPaths,
  } = props;
  const { t } = useLang();

  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseMobile();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [mobileOpen, onCloseMobile]);

  const panelClass = `inspector${desktopOpen ? " desktop-open" : " desktop-closed"}${mobileOpen ? " mobile-open" : ""}`;

  const title =
    active?.kind === "studio"
      ? props.studioChatNode
        ? t("insp.titleConv")
        : t("insp.titleStudio")
      : active?.kind === "agents"
        ? t("insp.titleAgents")
        : conversation
          ? t("insp.titleConv")
          : project && active?.kind === "project"
            ? t("insp.titleProj")
            : muse
              ? t("insp.titleMuse")
              : t("insp.titleOverview");

  return (
    <>
      {mobileOpen && (
        <div
          className="drawer-scrim inspector-scrim"
          aria-hidden="true"
          onClick={onCloseMobile}
        />
      )}
      <aside className={panelClass} aria-label={t("insp.aria")}>
        <div className="inspector-head">
          <span className="inspector-title">{title}</span>
          <button
            type="button"
            className="btn-quiet inspector-close"
            onClick={onCloseMobile}
            aria-label={t("insp.closeAria")}
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className="inspector-body">
          {active?.kind === "studio" ? (
            props.studioChatNode ?? <StudioInspector toolId={active.toolId} />
          ) : active?.kind === "agents" ? (
            <AgentsInspector musesCount={props.musesCount} openaiCount={props.openaiCount} />
          ) : conversation && project ? (
            <ConversationInspector
              project={project}
              conversation={conversation}
              muses={muses}
              openaiAgents={openaiAgents}
              paths={threadPaths}
              onConversationUpdated={props.onConversationUpdated}
            />
          ) : project && active?.kind === "project" ? (
            <ProjectInspector
              project={project}
              projectAgents={projectAgents}
              conversationsCount={projectConversationsCount}
              muses={muses}
              openaiAgents={openaiAgents}
              onEditProject={() => {
                onCloseMobile();
                props.onEditProject?.();
              }}
              onNewConversation={() => {
                onCloseMobile();
                props.onNewConversation?.();
              }}
            />
          ) : muse ? (
            <MuseInspector
              muse={muse}
              summary={museSummary}
              paths={threadPaths}
              canManage={props.canManageMuses}
              onAction={props.onMuseAction}
            />
          ) : (
            <OverviewInspector />
          )}
        </div>
      </aside>
    </>
  );
}

function StudioInspector({ toolId }: { toolId: string }) {
  const { lang, t } = useLang();
  const tool = findStudioTool(toolId);
  return (
    <>
      <div className="insp-card insp-identity">
        <span className="avatar-monogram lg group">
          <WandIcon size={18} />
        </span>
        <div className="insp-identity-info">
          <strong className="insp-name">
            {t("insp.studioHeaderTitle", { name: tool.name })}
          </strong>
          <span className="insp-sub">
            {t("insp.studioHeaderSub", { version: tool.versionBadge })}
          </span>
        </div>
      </div>

      <div className="insp-section">
        <div className="insp-note-box">{studioToolDescription(tool, lang)}</div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.ovGuideTitle")}</span>
        <ol className="insp-guide-list">
          <li>
            <strong>{t("insp.studioStep1Title")}</strong> {t("insp.studioStep1Body")}
          </li>
          <li>
            <strong>{t("insp.studioStep2Title")}</strong> {t("insp.studioStep2Body")}
          </li>
          <li>
            <strong>{t("insp.studioStep3Title")}</strong> {t("insp.studioStep3Body")}
          </li>
        </ol>
      </div>
    </>
  );
}

function AgentsInspector({
  musesCount,
  openaiCount,
}: {
  musesCount: number;
  openaiCount: number;
}) {
  const { t } = useLang();
  return (
    <>
      <div className="insp-card insp-identity">
        <span className="avatar-monogram lg group">
          <BotIcon size={18} />
        </span>
        <div className="insp-identity-info">
          <strong className="insp-name">{t("insp.registryTitle")}</strong>
          <span className="insp-sub">
            {t("agents.sub", { muses: musesCount, openai: openaiCount })}
          </span>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.museAsyncLabel")}</span>
        <div className="insp-note-box">
          {t("insp.museAsyncBody1")} <code>recipient</code> {t("insp.museAsyncBody2")}{" "}
          <code>RELAY_TOKEN</code> {t("insp.museAsyncBody3")}
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.oaiDirectLabel")}</span>
        <div className="insp-note-box">
          {t("insp.oaiDirectBody1")} <code>{"{base_url}/chat/completions"}</code>{" "}
          {t("insp.oaiDirectBody2")}
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.deleteNoteLabel")}</span>
        <div className="insp-note-box">
          {t("insp.deleteNoteBody1")} <strong>Project</strong> {t("insp.deleteNoteBody2")}
        </div>
      </div>
    </>
  );
}

function ProjectInspector(props: {
  project: Project;
  projectAgents: ProjectAgent[];
  conversationsCount: number;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  onEditProject: () => void;
  onNewConversation: () => void;
}) {
  const { project, projectAgents, conversationsCount, muses, openaiAgents } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const museMap = new Map(muses.map((m) => [m.recipient, m]));
  const oaiMap = new Map(openaiAgents.map((a) => [a.id, a]));

  return (
    <>
      <div className="insp-card insp-identity">
        <span className="avatar-monogram lg group">
          <LayersIcon size={18} />
        </span>
        <div className="insp-identity-info">
          <strong className="insp-name">{project.name}</strong>
          <span className="insp-sub">
            {t("insp.projMeta", { agents: projectAgents.length, convs: conversationsCount })}
          </span>
        </div>
      </div>

      {project.description && (
        <div className="insp-section">
          <span className="insp-label">{t("insp.projDesc")}</span>
          <div className="insp-note-box">{project.description}</div>
        </div>
      )}

      <div className="insp-section">
        <span className="insp-label">{t("insp.info")}</span>
        <div className="insp-kv">
          <span className="insp-k">{t("insp.projId")}</span>
          <div className="insp-copy-row">
            <code className="insp-code">{project.id}</code>
            <button
              type="button"
              className="btn-quiet btn-icon-copy"
              title={t("insp.projId")}
              aria-label={t("insp.projId")}
              onClick={() => copyText(project.id, t("insp.copyProjId"))}
            >
              <CopyIcon size={13} />
            </button>
          </div>
        </div>
        <div className="insp-kv">
          <span className="insp-k">{t("insp.createdDate")}</span>
          <span className="insp-v">{fmtTimeWithAge(project.created_at, lang, now)}</span>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">
          {t("insp.assignedAgents", { count: projectAgents.length })}
        </span>
        {projectAgents.length === 0 ? (
          <p className="insp-empty">{t("insp.noAssignedAgents")}</p>
        ) : (
          <div className="insp-member-list">
            {projectAgents.map((pa, i) => {
              const liveName =
                pa.agent_kind === "muse"
                  ? museMap.get(pa.agent_ref)?.name ?? pa.agent_name
                  : oaiMap.get(pa.agent_ref)?.name ?? pa.agent_name;
              return (
                <div key={pa.id} className="insp-member-row">
                  <span className="insp-member-dot" style={{ background: memberDotColor(i) }} />
                  <div className="insp-member-meta">
                    <span className="insp-member-name">{liveName}</span>
                    <code className="insp-member-id">
                      {pa.agent_kind === "m4a" ? "M4A" : pa.agent_kind === "muse" ? "Muse Relay" : "OpenAI"} · {pa.agent_ref}
                    </code>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.quickActions")}</span>
        <div className="insp-actions">
          <button type="button" className="btn-ghost insp-action-btn" onClick={props.onNewConversation}>
            <PlusIcon size={14} />
            <span>{t("sidebar.newConv")}</span>
          </button>
          <button type="button" className="btn-ghost insp-action-btn" onClick={props.onEditProject}>
            <SettingsIcon size={14} />
            <span>{t("sidebar.projSettings")}</span>
          </button>
        </div>
      </div>
    </>
  );
}

function ConversationInspector(props: {
  project: Project;
  conversation: Conversation;
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  paths: string[];
  onConversationUpdated?: () => void;
}) {
  const { project, conversation, muses, openaiAgents, paths, onConversationUpdated } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const museMap = new Map(muses.map((m) => [m.recipient, m]));
  const oaiMap = new Map(openaiAgents.map((a) => [a.id, a]));

  const [renamedTitle, setRenamedTitle] = useState<{
    id: string;
    baseTitle: string;
    title: string;
  } | null>(null);
  const displayTitle =
    renamedTitle?.id === conversation.id && renamedTitle.baseTitle === conversation.title
      ? renamedTitle.title
      : conversation.title;
  const rename = useConversationRename(conversation.id, displayTitle, (updated) => {
    setRenamedTitle({
      id: updated.id,
      baseTitle: conversation.title,
      title: updated.title,
    });
    onConversationUpdated?.();
  });

  return (
    <>
      <div className="insp-card insp-identity">
        <span className="avatar-monogram lg group">
          <MessageIcon size={18} />
        </span>
        <div className="insp-identity-info">
          {rename.editing ? (
            <ConversationRenameInline
              className="is-inspector"
              draft={rename.draft}
              saving={rename.saving}
              error={rename.error}
              onDraftChange={rename.updateDraft}
              onSave={() => void rename.save()}
              onCancel={rename.cancel}
            />
          ) : (
            <div className="insp-title-row">
              <strong className="insp-name">{displayTitle}</strong>
              {onConversationUpdated && (
                <button
                  type="button"
                  className="btn-ghost btn-icon-only conv-rename-btn"
                  onClick={rename.start}
                  title={t("convRoom.renameTitle")}
                  aria-label={t("convRoom.renameTitle")}
                >
                  <EditIcon size={13} />
                </button>
              )}
            </div>
          )}
          <span className="insp-sub">
            {project.name} · {fmtTimeWithAge(conversation.created_at, lang, now)}
          </span>
        </div>
      </div>

      {conversation.production_project_id && (
        <div className="insp-section">
          <span className="insp-label">{t("insp.quickActions")}</span>
          <div className="insp-actions">
            <NavigationLink
              room={{
                kind: "studio",
                toolId: conversation.production_tool_id || "cinemaflow",
                projectId: conversation.production_project_id,
              }}
              className="btn-ghost insp-action-btn"
              title={t("convRoom.openCanvasTitle")}
            >
              <LayersIcon size={14} />
              <span>{t("convRoom.openCanvas")}</span>
            </NavigationLink>
          </div>
        </div>
      )}

      <div className="insp-section">
        <span className="insp-label">{t("insp.opMode")}</span>
        <div className="insp-note-box">
          <strong>{t(MODE_LABEL_KEY[conversation.mode])}</strong>
          <p>{t(MODE_DESC_KEY[conversation.mode])}</p>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">
          {t("insp.participants", { count: conversation.participants.length })}
        </span>
        <div className="insp-member-list">
          {conversation.participants.map((p, i) => {
            const liveMuse = p.kind === "muse" ? museMap.get(p.ref) : undefined;
            const liveOai = p.kind === "openai" ? oaiMap.get(p.ref) : undefined;
            const displayName = liveMuse?.name ?? liveOai?.name ?? p.name;
            const deleted = !liveMuse && !liveOai;
            return (
              <div key={`${p.kind}:${p.ref}`} className="insp-member-row">
                <span className="insp-member-dot" style={{ background: memberDotColor(i) }} />
                <div className="insp-member-meta">
                  <span className="insp-member-name">
                    {displayName}
                    {deleted && (
                      <span className="deleted-note"> ({t("convRoom.deletedTag")})</span>
                    )}
                  </span>
                  <code className="insp-member-id">
                    {p.kind === "muse"
                      ? `Muse · ${p.ref}`
                      : `OpenAI · ${liveOai?.model || p.ref}`}
                  </code>
                </div>
                <button
                  type="button"
                  className="btn-quiet btn-icon-copy"
                  title={t("insp.copyIdAria", { name: displayName })}
                  aria-label={t("insp.copyIdAria", { name: displayName })}
                  onClick={() => copyText(p.ref, t("insp.copyIdToast", { name: displayName }))}
                >
                  <CopyIcon size={13} />
                </button>
              </div>
            );
          })}
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.threadFiles", { count: paths.length })}</span>
        <InspectorFileList paths={paths} emptyText={t("insp.noFilesConv")} />
      </div>
    </>
  );
}

function MuseInspector(props: {
  canManage?: boolean;
  muse: Muse;
  summary: MuseFleetSummary | null;
  paths: string[];
  onAction: (action: "edit" | "rotate" | "delete" | "clear") => void;
}) {
  const { muse, summary, paths } = props;
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const status = summary?.status ?? "idle";
  const conn = museConnectionInfo(muse, lang, now);

  return (
    <>
      <div className="insp-card insp-identity">
        <span className={`avatar-monogram lg status-${status}`}>
          {initialsOf(muse.name)}
        </span>
        <div className="insp-identity-info">
          <strong className="insp-name">{muse.name}</strong>
          <div className="insp-chip-row">
            <Chip state={conn.chipClass} label={conn.label} />
            <Chip state={STATUS_CHIP[status]} label={t(STATUS_KEY[status])} />
          </div>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.telemetry")}</span>
        <div className="insp-telemetry-list">
          <div className="insp-kv">
            <span className="insp-k">{t("insp.setupState")}</span>
            <span className="insp-v">
              {conn.setupDone ? t("insp.setupDone") : t("insp.setupPending")}
            </span>
          </div>
          <div className="insp-kv">
            <span className="insp-k">{t("insp.firstConnected")}</span>
            <span className="insp-v">
              {muse.first_connected_at
                ? `${fmtTime(muse.first_connected_at, lang)} · ${fmtRelativeAge(muse.first_connected_at, lang, now)}`
                : t("insp.notConnected")}
            </span>
          </div>
          <div className="insp-kv">
            <span className="insp-k">{t("insp.lastPoll")}</span>
            <span className="insp-v">
              {muse.last_claim_at
                ? `${fmtTime(muse.last_claim_at, lang)} · ${fmtRelativeAge(muse.last_claim_at, lang, now)}`
                : t("common.none")}
            </span>
          </div>
          <div className="insp-kv">
            <span className="insp-k">{t("insp.lastResult")}</span>
            <span className="insp-v">
              {muse.last_result_at
                ? `${fmtTime(muse.last_result_at, lang)} · ${fmtRelativeAge(muse.last_result_at, lang, now)}`
                : t("common.none")}
            </span>
          </div>
          <div className="insp-kv">
            <span className="insp-k">{t("insp.lastRotated")}</span>
            <span className="insp-v">
              {muse.token_rotated_at
                ? `${fmtTime(muse.token_rotated_at, lang)} · ${fmtRelativeAge(muse.token_rotated_at, lang, now)}`
                : t("insp.neverRotated")}
            </span>
          </div>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.identityFolder")}</span>
        <div className="insp-kv">
          <span className="insp-k">{t("insp.recipientUuid")}</span>
          <div className="insp-copy-row">
            <code className="insp-code">{muse.recipient}</code>
            <button
              type="button"
              className="btn-quiet btn-icon-copy"
              title={t("insp.recipientUuid")}
              aria-label={t("insp.recipientUuid")}
              onClick={() => copyText(muse.recipient, t("agents.copyUuidToast"))}
            >
              <CopyIcon size={13} />
            </button>
          </div>
        </div>

        <div className="insp-kv">
          <span className="insp-k">{t("insp.relayVersion")}</span>
          <span className="insp-v">
            {muse.relay_version
              ? `v${muse.relay_version}${muse.patch_seq != null ? ` (seq ${muse.patch_seq})` : ""}`
              : t("version.unknown")}
          </span>
        </div>

        {muse.version_checked_at && (
          <div className="insp-kv">
            <span className="insp-k">{t("insp.versionChecked")}</span>
            <span className="insp-v">
              {fmtTimeWithAge(muse.version_checked_at, lang, now)} · {fmtRelativeAge(muse.version_checked_at, lang, now)}
            </span>
          </div>
        )}

        {muse.relay_code_sha256 && (
          <div className="insp-kv">
            <span className="insp-k">{t("insp.codeSha256")}</span>
            <code className="insp-code" title={muse.relay_code_sha256}>
              {muse.relay_code_sha256.slice(0, 16)}…
            </code>
          </div>
        )}

        <div className="insp-kv">
          <span className="insp-k">{t("insp.createdDate")}</span>
          <span className="insp-v">{fmtTimeWithAge(muse.created_at, lang, now)}</span>
        </div>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.threadFiles", { count: paths.length })}</span>
        <InspectorFileList paths={paths} emptyText={t("insp.noFilesThread")} />
      </div>

      {props.canManage && <div className="insp-section">
        <span className="insp-label">{t("insp.quickActions")}</span>
        <div className="insp-actions">
          <button type="button" className="btn-ghost insp-action-btn" onClick={() => props.onAction("edit")}>
            <EditIcon size={14} />
            <span>{t("insp.editMuse")}</span>
          </button>
          <button type="button" className="btn-ghost insp-action-btn" onClick={() => props.onAction("rotate")}>
            <KeyIcon size={14} />
            <span>{t("insp.rotateToken")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost insp-action-btn danger"
            onClick={() => props.onAction("clear")}
          >
            <TrashIcon size={14} />
            <span>{t("insp.clearChannel")}</span>
          </button>
          <button
            type="button"
            className="btn-ghost insp-action-btn danger"
            onClick={() => props.onAction("delete")}
          >
            <TrashIcon size={14} />
            <span>{t("insp.deleteMuse")}</span>
          </button>
        </div>
      </div>}
    </>
  );
}

function OverviewInspector() {
  const { t } = useLang();
  return (
    <>
      <div className="insp-section">
        <span className="insp-label">{t("insp.ovGuideTitle")}</span>
        <ol className="insp-guide-list">
          <li>
            <strong>{t("insp.ovStep1Title")}</strong> {t("insp.ovStep1Body")}
          </li>
          <li>
            <strong>{t("insp.ovStep2Title")}</strong> {t("insp.ovStep2Body")}
          </li>
          <li>
            <strong>{t("insp.ovStep3Title")}</strong> {t("insp.ovStep3Body")}
          </li>
        </ol>
      </div>

      <div className="insp-section">
        <span className="insp-label">{t("insp.ovStorageTitle")}</span>
        <div className="insp-note-box">
          <div className="insp-note-line">
            <FolderIcon size={14} />
            <span>
              {t("insp.ovStorageLine")} <code>gw://</code>.
            </span>
          </div>
          <p>{t("insp.ovStorageNote")}</p>
        </div>
      </div>
    </>
  );
}

function InspectorFileList({ paths, emptyText }: { paths: string[]; emptyText: string }) {
  const { lang, t } = useLang();
  if (paths.length === 0) {
    return <p className="insp-empty">{emptyText}</p>;
  }
  return (
    <div className="insp-files">
      {paths.map((p) => (
        <div key={p} className="insp-file-item">
          <span className="insp-file-icon">
            <ResourceKindIcon path={p} size={15} />
          </span>
          <div className="insp-file-info">
            <span className="insp-file-name" title={fileName(p)}>{fileName(p)}</span>
            <span className="insp-file-kind">{resourceLabel(p, lang)}</span>
            <code className="insp-file-path">{p}</code>
          </div>
          <button
            type="button"
            className="btn-quiet btn-icon-copy"
            title={t("res.copyPathTitle")}
            aria-label={t("res.copyPathAria", { name: fileName(p) })}
            onClick={() => copyText(p, t("res.copyPathToast"))}
          >
            <CopyIcon size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}
