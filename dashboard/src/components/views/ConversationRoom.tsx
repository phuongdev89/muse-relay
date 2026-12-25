import { museDisplayName } from "../../lib/museDisplayName";
import { reconcileLateOpenAiReply } from "../studio/openaiChatReconcile";
import type { Muse4aiAccount } from "../../lib/muse4ai";
import { Muse4aiAvatar, resolveM4aAvatarUrl } from "../common/Muse4aiAvatar";
import { fmtRelativeAge } from "../../lib/format";
import { useDashboardClock } from "../../lib/useDashboardClock";
import { useHideMuseEmail } from "../../lib/useMuseEmailPreference";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  approveCinemaMessage,
  askMessageProgress,
  callOpenAIChatCompletion,
  cancelToolProjectJobSlot,
  controlCinemaManager,
  listImageJobs,
  fetchImageJob,
  deleteConversation,
  distributeGatewayFiles,
  fetchGroupThread,
  fetchMuseThread,
  fetchOpenAIMessageById,
  fetchOpenAIMessages,
  fetchMessageVerbose,
  fetchUsageReports,
  getToolProject,
  claimPendingOpenAIMessage,
  insertOpenAIMessage,
  resubmitToolProjectJobSlot,
  sendGroupMessage,
  sendM4aGroupMessage,
  setConversationM4aMembers,
  sendMessage,
  sendUsageRequest,
  sendVersionRequest,
  sendWatcherRequest,
  subscribeToolProjectEvents,
  subscribeM4aGroupEvents,
  updateConversationSystemPrompt,
  updateGroupRules,
  updateOpenAIMessage,
  uploadGatewayFile,
  type OpenAIChatHistoryTurn,
  type OpenAIStructuredMessageItem,
  type ThreadPageCursor,
  type UsageReport,
} from "../../lib/api";
import {
  compareConversationTimeline,
  mergeGroupBubbles,
  mergeMuseThreadItems,
  mergeOpenAIMessages,
  mergeOrderedByKey,
  useChatThreadPolling,
  useReverseScrollRestore,
  useReplyScroll,
} from "../../lib/threadPaging";
import { getConfig } from "../../lib/config";
import { newUuid } from "../../lib/uuid";
import {
  buildReplyToMeta,
  MAX_ATTACH_FILES,
  mergeAttachmentFiles,
  stripResourceInputNote,
  stripReplyPrefix,
} from "../../lib/resources";
import {
  fmtClock,
  fmtFullTime,
  fmtTime,
  formatMuseVerboseNotes,
  memberDotColor,
  museEmailOf,
  ownerState,
  paramsSummary,
} from "../../lib/format";
import { useLang, type I18nKey } from "../../lib/i18n";
import {
  buildDefaultGroupRulesTemplate,
  GROUP_TURN_LIMIT,
} from "../../lib/groupRules";
import { parseMentionSpans, splitAgentBadgeSegments } from "../../lib/mentions";
import {
  buildComposerMentionNames,
  resolveConvSendRoute,
  selectOpenAITargets,
  shouldRequireMention,
} from "../../lib/conversationRouting";
import type {
  Conversation,
  ConversationMode,
  ImageJob,
  GroupBubble,
  MessageParams,
  Muse,
  MuseNotification,
  OpenAIAgent,
  OpenAIMessage,
  ProgressEntry,
  Project,
  ProjectAgent,
  RelayMessageAction,
  ReplyToMeta,
  ThreadItem,
  ToolGenerationJob,
  ToolGenerationJobSlot,
  ToolGenerationSlotStatus,
} from "../../types";
import {
  buildProjectChatSlotEntries,
  formatSlotErrorReason,
  formatSlotStateDetail,
} from "../studio/canvasJobProgress";
import { Composer } from "../chat/Composer";
import {
  ConversationRenameInline,
  useConversationRename,
} from "../chat/ConversationRenameForm";
import {
  ArrowDownIcon,
  ChevronDownIcon,
  EditIcon,
  ImageIcon,
  LayersIcon,
  PanelRightIcon,
  PaperclipIcon,
  PlayIcon,
  RefreshIcon,
  StopIcon,
  TrashIcon,
} from "../common/Icons";
import { MarqueeText } from "../common/MarqueeText";
import { NavigationLink } from "../common/NavigationLink";
import { MarkdownBody } from "../chat/MarkdownBody";
import {
  extractGatewayPathsFromText,
  MessageBubble,
  ResourceCards,
  UrlPreviews,
} from "../chat/MessageBubble";
import { ThreadHistoryBanner } from "../chat/ThreadHistoryBanner";
import { UsageBar } from "../chat/UsageBar";
import {
  AskProgressControl,
  NotifyKindBadge,
  ProgressTimeline,
  type ProgressProbeUiState,
} from "../chat/ProgressBlock";
import { ErrorMsg, Modal, toast } from "../common/ui";

import { isImageAgent, useImageText } from "../../lib/imageAgents";
import { ImageComposer, type ImageDraftSeed } from "../image/ImageComposer";
import { ImageMembersDialog } from "../image/ImageMembersDialog";
import { ImageJobContent } from "../image/ImageJobContent";
import "../image/ImageAgents.css";


const MODE_KEY: Record<ConversationMode, I18nKey> = {
  muse_single: "convMode.muse_single",
  muse_group: "convMode.muse_group",
  openai: "convMode.openai",
  mixed: "convMode.mixedFull",
};

interface OptimisticConvSend {
  tempId: string;
  action: RelayMessageAction;
  params: MessageParams;
  prompt: string;
  finalPrompt?: string;
  files: File[];
  sentAt: number;
  status: "sending" | "pending" | "failed";
  uploadingCount?: number;
  error?: string;
  messageId?: string;
  priorSnapshot: UnifiedItem[];
}

interface InflightOpenAI {
  reqId: string;
  ref: string;
  name: string;
  startedAt: string;
  streamedText?: string;
}

interface UnifiedItem {
  imageJob?: ImageJob;
  isImageRequest?: boolean;
  id: string;
  sortMs: number;
  side: "owner" | "muse";
  who?: string;
  dotColor?: string;
  timeLabel: string;
  timeTitle?: string;
  timeIso?: string;
  state?: string;
  failed?: boolean;
  isTyping?: boolean;
  typingAria?: string;
  statusText?: string | null;
  footer?: string | null;
  copyValue?: string;
  text: string;
  isMarkdown: boolean;
  paths: string[];
  /** Muse→Muse bridge hand-off copies (group muse bubbles only). */
  refPaths?: string[];
  notes: string | null;
  errorText: string | null;
  replyTo?: ReplyToMeta | null;
  messageId?: string;
  extraLine?: string | null;
  retryTempId?: string;
  retryError?: string | null;
  attachedFileNames?: string[];
  isLlmAgent?: boolean;
  progress?: ProgressEntry[];
  notifyKind?: MuseNotification["kind"];
  canAskProgress?: boolean;
  projectSlot?: {
    projectId: string;
    job: ToolGenerationJob;
    slot: ToolGenerationJobSlot;
    status: ToolGenerationSlotStatus;
    state: string | null;
  };
}

export function ConversationRoom(props: {
  project: Project;
  conversation: Conversation;
  muses: Muse[];
  m4aAccounts?: Muse4aiAccount[];
  projectAgents?: ProjectAgent[];
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onPathsChange: (paths: string[]) => void;
  onConversationDeleted: (projectId: string, conversationId: string) => void;
  onConversationUpdated?: () => void;
  onMessageSent?: () => void;
  onThreadActivity?: () => void;
  embedded?: boolean;
  legacyTransportReadOnly?: boolean;
}) {
  const { project, conversation: initialConversation, muses, openaiAgents, onPathsChange, embedded = false } = props;
  const [nativeConversation, setNativeConversation] = useState<Conversation | null>(null);
  const [m4aMembersOpen, setM4aMembersOpen] = useState(false);
  const [imageMembership, setImageMembership] = useState<{id: string; participants: Conversation["participants"]; revision: number} | null>(null);
  const [renamedTitle, setRenamedTitle] = useState<{
    id: string;
    baseTitle: string;
    title: string;
  } | null>(null);
  const conversation = useMemo(() => {
    const base = nativeConversation?.id === initialConversation.id
      ? { ...initialConversation, ...nativeConversation }
      : initialConversation;
    const withMembers =
      imageMembership?.id === base.id &&
      imageMembership.revision > (base.image_membership_revision ?? 0)
        ? {
            ...base,
            participants: [...base.participants.filter(({ kind }) => kind === "muse"),
              ...imageMembership.participants.filter(({ kind }) => kind === "openai")],
            image_membership_revision: imageMembership.revision,
          }
        : base;
    return renamedTitle?.id === withMembers.id &&
      renamedTitle.baseTitle === withMembers.title
      ? { ...withMembers, title: renamedTitle.title }
      : withMembers;
  }, [initialConversation, nativeConversation, imageMembership, renamedTitle]);
  const rename = useConversationRename(
    conversation.id,
    conversation.title,
    (updated) => {
      setRenamedTitle({
        id: updated.id,
        baseTitle: initialConversation.title,
        title: updated.title,
      });
      props.onConversationUpdated?.();
    },
  );
  const x = useImageText();
  const [imageMembersOpen, setImageMembersOpen] = useState(false);
  const [imageMode, setImageMode] = useState(false);
  const [imageSeed, setImageSeed] = useState<ImageDraftSeed | null>(null);
  const [imageJobs, setImageJobs] = useState<ImageJob[]>([]);
  const [imageCursor, setImageCursor] = useState<string | null>(null);
  const [imageError, setImageError] = useState("");
  const [loadingImageOlder, setLoadingImageOlder] = useState(false);
  const { lang, t } = useLang();
  const now = useDashboardClock();
  const hideMuseEmail = useHideMuseEmail();
  const ownerDisplayName = getConfig().ownerDisplayName;
  const onThreadActivityRef = useRef(props.onThreadActivity);
  onThreadActivityRef.current = props.onThreadActivity;

  const [museItems, setMuseItems] = useState<ThreadItem[]>([]);
  const [museNotifications, setMuseNotifications] = useState<MuseNotification[]>([]);
  const [progressProbes, setProgressProbes] = useState<Record<string, ProgressProbeUiState>>({});
  const [groupBubbles, setGroupBubbles] = useState<GroupBubble[]>([]);
  const [groupRules, setGroupRules] = useState<string | null>(null);
  const [convSystemPrompt, setConvSystemPrompt] = useState<string | null>(
    conversation.system_prompt ?? null,
  );
  const [rulesOpen, setRulesOpen] = useState(false);
  const [editingSysPrompt, setEditingSysPrompt] = useState(false);
  const [sysPromptDraft, setSysPromptDraft] = useState("");
  const [savingSysPrompt, setSavingSysPrompt] = useState(false);
  const [sysPromptErr, setSysPromptErr] = useState("");
  const [activeProjectJobs, setActiveProjectJobs] = useState<ToolGenerationJob[]>([]);
  const [slotActionPending, setSlotActionPending] = useState<Record<string, "cancel" | "resubmit">>({});
  const [slotActionErrors, setSlotActionErrors] = useState<Record<string, string>>({});
  const activeProdIdRef = useRef<string | null>(conversation.production_project_id ?? null);
  activeProdIdRef.current = conversation.production_project_id ?? null;
  const [openaiMsgs, setOpenaiMsgs] = useState<OpenAIMessage[]>([]);
  const [optimisticSends, setOptimisticSends] = useState<OptimisticConvSend[]>([]);
  const [inflightOai, setInflightOai] = useState<InflightOpenAI[]>([]);
  const [pendingOpenAIText, setPendingOpenAIText] = useState<Record<string, string>>({});
  const [attachedFiles, setAttachedFiles] = useState<File[]>([]);
  const [replyTo, setReplyTo] = useState<ReplyToMeta | null>(null);
  const [replyFocusTick, setReplyFocusTick] = useState(0);
  const [groupSendError, setGroupSendError] = useState("");
  const [managerStatus, setManagerStatus] = useState<string | null>(
    conversation.production_manager_status ?? null,
  );
  const [managerBusy, setManagerBusy] = useState(false);
  const [approvingMsgIds, setApprovingMsgIds] = useState<Set<string>>(() => new Set());
  const [isDragging, setIsDragging] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [hasMoreMuse, setHasMoreMuse] = useState(false);
  const [hasMoreGroup, setHasMoreGroup] = useState(false);
  const [hasMoreOpenai, setHasMoreOpenai] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState("");
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);

  // v9 AI usage quota reports (keyed by lowercase recipient). Only fetched for
  // muse_single rooms; group/openai/mixed never request it.
  const [usageReports, setUsageReports] = useState<Map<string, UsageReport>>(new Map());

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [delError, setDelError] = useState("");

  const threadRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const forceScrollRef = useRef(true);
  const initialScrolledRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const roomEpochRef = useRef(0);
  const museCursorRef = useRef<ThreadPageCursor | null>(null);
  const groupCursorRef = useRef<ThreadPageCursor | null>(null);
  const openaiCursorRef = useRef<ThreadPageCursor | null>(null);
  const initializedSourcesRef = useRef({ muse: false, group: false, openai: false });
  const lastPathsKeyRef = useRef("");
  const dragDepthRef = useRef(0);
  const convIdRef = useRef(conversation.id);
  convIdRef.current = conversation.id;

  const museParticipants = useMemo(
    () => conversation.participants.filter((p) => p.kind === "muse"),
    [conversation.participants],
  );
  const openaiParticipants = useMemo(
    () => conversation.participants.filter((p) => p.kind === "openai" && !isImageAgent(openaiAgents.find(a => a.id === p.ref))),
    [conversation.participants, openaiAgents],
  );

  const nativeRoom = conversation.m4a_group === true;
  const projectM4aAccounts = useMemo(() => {
    if (!props.m4aAccounts) return undefined;
    if (!props.projectAgents) return props.m4aAccounts;
    const assigned = new Set(props.projectAgents.filter(({ agent_kind }) => agent_kind === "m4a").map(({ agent_ref }) => agent_ref));
    return props.m4aAccounts.filter(({ id }) => assigned.has(id));
  }, [props.m4aAccounts, props.projectAgents]);
  const m4aByRef = useMemo(() => new Map(projectM4aAccounts?.map((account) => [account.id, account])), [projectM4aAccounts]);
  const m4aAvatarBySender = useMemo(() => {
    const map = new Map<string, number>();
    for (const account of projectM4aAccounts ?? []) {
      if (typeof account.avatar === "number" && Number.isSafeInteger(account.avatar) && account.avatar >= 0) {
        map.set(account.id.toLowerCase(), account.avatar);
        map.set(account.alias.trim().toLowerCase(), account.avatar);
        map.set(museDisplayName(account.alias).trim().toLowerCase(), account.avatar);
      }
    }
    return map;
  }, [projectM4aAccounts]);
  const m4aAvatarFor = (who?: string | null): number | undefined => {
    if (!nativeRoom || !who) return undefined;
    return m4aAvatarBySender.get(who.trim().toLowerCase());
  };
  const museByRef = useMemo(() => new Map(muses.map((m) => [m.recipient, m])), [muses]);
  const oaiByRef = useMemo(() => new Map(openaiAgents.map((a) => [a.id, a])), [openaiAgents]);

  const imageAgents = useMemo(() => openaiAgents.filter(a => isImageAgent(a) && !a.archived_at && conversation.participants.some(p => p.kind === "openai" && p.ref === a.id)), [conversation.participants, openaiAgents]);
  const deskGroup = !nativeRoom && Boolean(conversation.group_id && conversation.desk_production_group);
  const onConversationUpdatedRef = useRef(props.onConversationUpdated);
  onConversationUpdatedRef.current = props.onConversationUpdated;
  useEffect(() => {
    const projectId = conversation.production_project_id;
    if (nativeRoom || !props.legacyTransportReadOnly || !projectId) return;
    let disposed = false;
    void getToolProject(projectId).then(({ project }) => {
      if (!disposed && project) onConversationUpdatedRef.current?.();
    });
    return () => { disposed = true; };
  }, [conversation.id, conversation.production_project_id, nativeRoom, props.legacyTransportReadOnly]);
  const transportReadOnly = Boolean(!nativeRoom && props.legacyTransportReadOnly && (deskGroup || museParticipants.length > 0));
  const hasChatParticipants = !transportReadOnly && (deskGroup || museParticipants.length + openaiParticipants.length > 0);
  useEffect(() => { setImageMode(!hasChatParticipants); setImageSeed(null); setImageMembersOpen(false); }, [conversation.id, deskGroup]);
  const showImageComposer = imageAgents.length > 0 && (imageMode || !hasChatParticipants);
  const m4aMembershipAllowed = !conversation.is_production && !conversation.desk_production_group;
  const autoM4aAttempt = useRef("");
  useEffect(() => {
    if (!m4aMembershipAllowed || !transportReadOnly || nativeRoom || museParticipants.length === 0 || !projectM4aAccounts?.length) return;
    const matches = museParticipants.map(({ ref, name }) => {
      const exact = projectM4aAccounts.find(({ id }) => id === ref);
      if (exact) return exact.id;
      const matchingAliases = projectM4aAccounts.filter(({ alias }) => alias.toLowerCase() === name.toLowerCase());
      return matchingAliases.length === 1 ? matchingAliases[0]?.id : undefined;
    });
    if (matches.some((id) => id === undefined) || new Set(matches).size !== matches.length) return;
    const key = JSON.stringify([conversation.id, matches]);
    if (autoM4aAttempt.current === key) return;
    autoM4aAttempt.current = key;
    const id = conversation.id;
    void setConversationM4aMembers(id, { auto: true }).then(({ data }) => {
      if (data && convIdRef.current === id) {
        setNativeConversation(data);
        props.onConversationUpdated?.();
      }
    });
  }, [conversation.id, m4aMembershipAllowed, nativeRoom, transportReadOnly, museParticipants, projectM4aAccounts, props.onConversationUpdated]);
  useEffect(() => { if (imageAgents.length === 0) setImageMode(false); }, [imageAgents.length]);
  const mergeImageJobs = useCallback((jobs: ImageJob[]) => setImageJobs(previous => {
    const map = new Map(previous.map(job => [job.id, job]));
    jobs.forEach(job => map.set(job.id, job));
    return [...map.values()];
  }), []);
  const refreshImageJobs = useCallback(async () => {
    const id = conversation.id;
    const result = await listImageJobs(id);
    if (convIdRef.current !== id) return;
    setImageError(result.error ?? "");
    if (!result.error) { mergeImageJobs(result.jobs); setImageCursor(current => current ?? result.nextCursor); }
  }, [conversation.id, mergeImageJobs]);
  useEffect(() => {
    let alive = true;
    setImageJobs([]); setImageCursor(null); setImageError(""); setLoadingImageOlder(false);
    void listImageJobs(conversation.id).then(result => { if (!alive) return; setImageError(result.error ?? ""); if (!result.error) { mergeImageJobs(result.jobs); setImageCursor(result.nextCursor); } });
    const timer = setInterval(() => { if (alive) void refreshImageJobs(); }, 2500);
    return () => { alive = false; clearInterval(timer); };
  }, [conversation.id, refreshImageJobs, mergeImageJobs]);
  const activeImageIds = imageJobs.filter(job => ["queued", "running", "persisting"].includes(job.status)).map(job => job.id).sort().join(",");
  useEffect(() => {
    if (!activeImageIds) return;
    let alive = true;
    const timer = setInterval(() => { for (const id of activeImageIds.split(",")) void fetchImageJob(id).then(result => {if (alive && result.job) mergeImageJobs([result.job]);}); }, 5000);
    return () => {alive = false; clearInterval(timer);};
  }, [activeImageIds, conversation.id, mergeImageJobs]);
  async function loadOlderImages() {
    if (!imageCursor || loadingImageOlder) return;
    const id = conversation.id;
    setLoadingImageOlder(true);
    const result = await listImageJobs(id, imageCursor);
    if (convIdRef.current !== id) return;
    setLoadingImageOlder(false); setImageError(result.error ?? "");
    if (!result.error) { mergeImageJobs(result.jobs); setImageCursor(result.nextCursor); }
  }
  function referenceImage(path: string, agentId: string, replace: boolean) {
    setImageMode(true);
    setImageSeed({version: Date.now(), agentId: imageAgents.some(a => a.id === agentId) ? agentId : imageAgents[0]?.id ?? "", paths: [path], replace});
  }

  const showMentions =
    museParticipants.length > 0 &&
    (conversation.mode === "muse_group" || conversation.mode === "mixed");
  const museMentionParticipants = useMemo(() => {
    if (!nativeRoom) return museParticipants;
    const counts = new Map<string, number>();
    for (const participant of museParticipants) {
      const key = museDisplayName(participant.name).toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return museParticipants.map(participant => {
      const name = museDisplayName(participant.name);
      return name.toLowerCase() !== "all" && counts.get(name.toLowerCase()) === 1
        ? { ...participant, name } : participant;
    });
  }, [museParticipants, nativeRoom]);
  const composerMentionNames = useMemo(
    () =>
      buildComposerMentionNames({
        mode: conversation.mode,
        museParticipants: museMentionParticipants,
        openaiParticipants,
      }),
    [conversation.mode, museMentionParticipants, openaiParticipants],
  );
  const bubbleMentionNames = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    const add = (raw: string | undefined | null) => {
      const trimmed = raw?.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      names.push(trimmed);
    };
    for (const p of museMentionParticipants) {
      add(p.name);
    }
    for (const p of conversation.participants) {
      const liveName =
        p.kind === "muse"
          ? (m4aByRef.get(p.ref)?.alias ?? museByRef.get(p.ref)?.name)
          : oaiByRef.get(p.ref)?.name;
      if (liveName) {
        add(liveName);
        if (nativeRoom) add(museDisplayName(liveName));
      }
      add(p.name);
      if (p.kind === "muse" && nativeRoom) {
        add(museDisplayName(p.name));
      }
    }
    return names.length > 0 ? names : undefined;
  }, [conversation.participants, m4aByRef, museByRef, museMentionParticipants, nativeRoom, oaiByRef]);
  const renderBubbleText = (text: string) => {
    const parts = text.split(/(\[\[ref:[^\]]+\]\])/g);
    const nodes: import("react").ReactNode[] = [];
    parts.forEach((part, partIdx) => {
      const refMatch = /^\[\[ref:([^\]]+)\]\]$/.exec(part);
      if (refMatch) {
        nodes.push(
          <span key={`ref-${partIdx}`} className="chat-ref-badge" title={refMatch[1]}>
            {refMatch[1]}
          </span>,
        );
        return;
      }
      if (!part) return;
      const segments = splitAgentBadgeSegments(part, bubbleMentionNames, {
        includeAll: showMentions,
      });
      segments.forEach((seg, i) => {
        nodes.push(
          seg.type === "mention" ? (
            <span key={`m-${partIdx}-${i}`} className={`mention-badge${seg.all ? " is-all" : ""}`}>
              {seg.text}
            </span>
          ) : (
            <span key={`t-${partIdx}-${i}`}>{seg.text}</span>
          ),
        );
      });
    });
    return nodes;
  };

  const participantColorMap = useMemo(() => {
    const map = new Map<string, string>();
    conversation.participants.forEach((p, idx) => {
      const color = memberDotColor(idx);
      map.set(`${p.kind}:${p.ref}`, color);
      map.set(p.name, color);
      const liveName =
        p.kind === "muse" ? museByRef.get(p.ref)?.name : oaiByRef.get(p.ref)?.name;
      if (liveName) map.set(liveName, color);
    });
    return map;
  }, [conversation.participants, museByRef, oaiByRef]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = threadRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
      isNearBottomRef.current = true;
      setIsNearBottom(true);
      initialScrolledRef.current = true;
    });
  }, []);

  const usesGroupMuse =
    Boolean(conversation.group_id) || conversation.mode === "muse_group";
  const usesSingleMuse =
    !conversation.group_id && museParticipants.length === 1;
  const usesOpenAI =
    conversation.mode === "openai" ||
    conversation.mode === "mixed" ||
    conversation.mode === "muse_group";

  const singleMuseRef = usesSingleMuse ? museParticipants[0]?.ref ?? "" : "";
  const singleMuseName =
    (singleMuseRef ? museByRef.get(singleMuseRef)?.name : undefined) ??
    museParticipants[0]?.name ??
    "Muse";
  const groupMusesLabel = useMemo(
    () =>
      museParticipants
        .map((p) => museByRef.get(p.ref)?.name ?? p.name)
        .filter(Boolean)
        .join(", ") || "Muse",
    [museParticipants, museByRef],
  );

  const load = useCallback(async () => {
    const targetConvId = conversation.id;
    const targetEpoch = roomEpochRef.current;
    const errs: string[] = [];
    const tasks: Promise<void>[] = [];

    if (usesSingleMuse && singleMuseRef) {
      tasks.push(
        fetchMuseThread(singleMuseRef, targetConvId).then(
          ({ items, notifications, hasMore, nextCursor, error }) => {
            if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
            if (error) errs.push(error);
            else {
              if (!initializedSourcesRef.current.muse) {
                initializedSourcesRef.current.muse = true;
                museCursorRef.current = nextCursor;
                setHasMoreMuse(hasMore && Boolean(nextCursor));
              }
              setMuseItems((prev) => mergeMuseThreadItems(prev, items));
              if (notifications.length > 0) {
                setMuseNotifications((prev) =>
                  mergeOrderedByKey(prev, notifications, (n) => n.id, (n) => n.created_at),
                );
              }
              if (conversation.mode === "muse_single" || conversation.mode === "mixed") {
                setOptimisticSends((cur) =>
                  cur.filter((o) => {
                    if (o.status === "failed" || o.status === "sending") return true;
                    const targetPrompt = o.finalPrompt ?? o.prompt;
                    const landed = items.some(
                      (it) =>
                        (o.messageId && it.message.id === o.messageId) ||
                        (stripReplyPrefix(stripResourceInputNote(it.message.params.prompt ?? "")) ===
                          targetPrompt &&
                          new Date(it.message.created_at).getTime() >= o.sentAt - 2000),
                    );
                    const stale = Date.now() - o.sentAt > 30000;
                    return !landed && !stale;
                  }),
                );
              }
            }
          },
        ),
      );
      // v9 usage quota rides the same load cycle (poll interval, explicit
      // refresh, and post-send reloads) — muse_single rooms only.
      if (conversation.mode === "muse_single") {
        tasks.push(
          fetchUsageReports().then(({ reports, error }) => {
            if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
            if (!error) setUsageReports(reports);
          }),
        );
      }
    }

    if (usesGroupMuse && conversation.group_id) {
      tasks.push(
        fetchGroupThread(conversation.group_id).then(
          ({ bubbles, rules, hasMore, nextCursor, error }) => {
            if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
            if (error) errs.push(error);
            else {
              if (!initializedSourcesRef.current.group) {
                initializedSourcesRef.current.group = true;
                groupCursorRef.current = nextCursor;
                setHasMoreGroup(hasMore && Boolean(nextCursor));
              }
              setGroupBubbles((prev) => mergeGroupBubbles(prev, bubbles));
              setGroupRules(rules);
              if (deskGroup || conversation.mode === "muse_group" || conversation.mode === "mixed") {
                setOptimisticSends((cur) =>
                  cur.filter((o) => {
                    if (o.status === "failed" || o.status === "sending") return true;
                    const landed = bubbles.some(
                      (b) =>
                        b.kind === "owner" &&
                        b.text.trim() === o.prompt.trim() &&
                        new Date(b.time).getTime() >= o.sentAt - 2000,
                    );
                    const stale = Date.now() - o.sentAt > 30000;
                    return !landed && !stale;
                  }),
                );
              }
            }
          },
        ),
      );
    }

    if (usesOpenAI) {
      tasks.push(
        fetchOpenAIMessages(targetConvId).then(({ data, hasMore, nextCursor, error }) => {
          if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
          if (error) errs.push(error);
          else {
            if (!initializedSourcesRef.current.openai) {
              initializedSourcesRef.current.openai = true;
              openaiCursorRef.current = nextCursor;
              setHasMoreOpenai(hasMore && Boolean(nextCursor));
            }
            setOpenaiMsgs((prev) => mergeOpenAIMessages(prev, data));
          }
        }),
      );
    }

    await Promise.all(tasks);
    if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
    setLoading(false);
    setLoadError(errs.join(" · "));
    setUpdatedAt(new Date());
    onThreadActivityRef.current?.();
  }, [
    conversation.id,
    conversation.group_id,
    activeProjectJobs,
    conversation.mode,
    conversation.production_project_id,
    deskGroup,
    singleMuseRef,
    usesGroupMuse,
    usesOpenAI,
    usesSingleMuse,
  ]);

  useEffect(() => {
    setConvSystemPrompt(conversation.system_prompt ?? null);
  }, [conversation.id, conversation.system_prompt]);

  useEffect(() => {
    setManagerStatus(conversation.production_manager_status ?? null);
  }, [conversation.id, conversation.production_manager_status]);

  const refreshProjectState = useCallback(async (prodId: string) => {
    const res = await getToolProject(prodId);
    if (!res.project || activeProdIdRef.current !== prodId) return;
    if (conversation.production_manager_enabled) {
      setManagerStatus(res.project.manager?.status ?? null);
    }
    setActiveProjectJobs(res.project.active_jobs ?? []);
  }, [conversation.production_manager_enabled]);

  useEffect(() => {
    const prodId = conversation.production_project_id;
    setSlotActionPending({});
    setSlotActionErrors({});
    if (!prodId) {
      setActiveProjectJobs([]);
      return;
    }
    let alive = true;
    const syncStatus = async () => {
      const res = await getToolProject(prodId);
      if (!alive || !res.project || activeProdIdRef.current !== prodId) return;
      if (conversation.production_manager_enabled) {
        setManagerStatus(res.project.manager?.status ?? null);
      }
      setActiveProjectJobs(res.project.active_jobs ?? []);
    };
    void syncStatus();
    const unsub = subscribeToolProjectEvents(prodId, {
      onUpdate: () => {
        void syncStatus();
      },
    });
    const onUpdated = () => {
      void syncStatus();
    };
    window.addEventListener("cinemaflow:conversation-updated", onUpdated);
    return () => {
      alive = false;
      unsub();
      window.removeEventListener("cinemaflow:conversation-updated", onUpdated);
    };
  }, [conversation.production_project_id, conversation.production_manager_enabled]);

  const handleProjectSlotResubmit = useCallback(
    async (projectId: string, jobId: string, index: number) => {
      const key = `${jobId}:${index}`;
      if (slotActionPending[key]) return;
      setSlotActionPending((prev) => ({ ...prev, [key]: "resubmit" }));
      setSlotActionErrors((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      const res = await resubmitToolProjectJobSlot(projectId, jobId, index);
      if (activeProdIdRef.current !== projectId) return;
      setSlotActionPending((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (!res.ok || res.error) {
        setSlotActionErrors((prev) => ({ ...prev, [key]: res.error || t("api.failed") }));
      }
      await refreshProjectState(projectId);
    },
    [refreshProjectState, slotActionPending, t],
  );

  const handleProjectSlotCancel = useCallback(
    async (projectId: string, jobId: string, index: number) => {
      const key = `${jobId}:${index}`;
      if (slotActionPending[key]) return;
      setSlotActionPending((prev) => ({ ...prev, [key]: "cancel" }));
      setSlotActionErrors((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      const res = await cancelToolProjectJobSlot(projectId, jobId, index);
      if (activeProdIdRef.current !== projectId) return;
      setSlotActionPending((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      if (!res.ok || res.error) {
        setSlotActionErrors((prev) => ({ ...prev, [key]: res.error || t("api.failed") }));
      }
      await refreshProjectState(projectId);
    },
    [refreshProjectState, slotActionPending, t],
  );

  useEffect(() => {
    roomEpochRef.current += 1;
    museCursorRef.current = null;
    groupCursorRef.current = null;
    openaiCursorRef.current = null;
    initializedSourcesRef.current = { muse: false, group: false, openai: false };
    loadingOlderRef.current = false;
    initialScrolledRef.current = false;
    setMuseItems([]);
    setMuseNotifications([]);
    setProgressProbes({});
    setGroupBubbles([]);
    setGroupRules(null);
    setRulesOpen(false);
    setEditingSysPrompt(false);
    setSysPromptDraft("");
    setSysPromptErr("");
    setOpenaiMsgs([]);
    setOptimisticSends([]);
    setInflightOai([]);
    setPendingOpenAIText({});
    setAttachedFiles([]);
    setReplyTo(null);
    setGroupSendError("");
    setApprovingMsgIds(new Set());
    setIsDragging(false);
    setUsageReports(new Map());
    dragDepthRef.current = 0;
    setUpdatedAt(null);
    setLoadError("");
    setHasMoreMuse(false);
    setHasMoreGroup(false);
    setHasMoreOpenai(false);
    setLoadingOlder(false);
    setOlderError("");
    setLoading(true);
    forceScrollRef.current = true;
    isNearBottomRef.current = true;
    setIsNearBottom(true);

    void load();
  }, [load]);

  useEffect(() => {
    if (!nativeRoom || !conversation.group_id) return;
    return subscribeM4aGroupEvents(conversation.group_id, () => { void load(); });
  }, [nativeRoom, conversation.group_id, load]);

  const waitingForAgent = optimisticSends.some((send) => send.status === "pending") ||
    museItems.some(({ message, result }) => {
      const state = ownerState(message.status, message.expires_at, message.claim_expires_at);
      return !result && (state === "pending" || state === "processing");
    }) ||
    groupBubbles.some((bubble) => bubble.state === "pending" || bubble.state === "processing") ||
    openaiMsgs.some((message) => message.status === "pending");
  useChatThreadPolling(
    load, usesSingleMuse || usesGroupMuse || embedded || waitingForAgent,
    waitingForAgent, embedded ? 3_000 : undefined,
  );

  const paginationMeta = useMemo(() => {
    const oldestMuseMs =
      usesSingleMuse && museItems.length > 0
        ? Math.min(...museItems.map((it) => new Date(it.message.created_at).getTime()))
        : null;
    const oldestGroupMs =
      usesGroupMuse && groupBubbles.length > 0
        ? Math.min(...groupBubbles.map((b) => new Date(b.time).getTime()))
        : null;
    const oldestOpenaiMs =
      usesOpenAI && openaiMsgs.length > 0
        ? Math.min(...openaiMsgs.map((m) => new Date(m.created_at).getTime()))
        : null;

    const activeMoreOldest: number[] = [];
    if (usesSingleMuse && hasMoreMuse && oldestMuseMs !== null) {
      activeMoreOldest.push(oldestMuseMs);
    }
    if (usesGroupMuse && hasMoreGroup && oldestGroupMs !== null) {
      activeMoreOldest.push(oldestGroupMs);
    }
    if (usesOpenAI && hasMoreOpenai && oldestOpenaiMs !== null) {
      activeMoreOldest.push(oldestOpenaiMs);
    }

    const watermarkMs = activeMoreOldest.length > 0 ? Math.max(...activeMoreOldest) : null;
    const hasMoreAny =
      (usesSingleMuse && hasMoreMuse) ||
      (usesGroupMuse && hasMoreGroup) ||
      (usesOpenAI && hasMoreOpenai);

    return {
      oldestMuseMs,
      oldestGroupMs,
      oldestOpenaiMs,
      watermarkMs,
      hasMoreAny,
    };
  }, [
    groupBubbles,
    hasMoreGroup,
    hasMoreMuse,
    hasMoreOpenai,
    museItems,
    openaiMsgs,
    usesGroupMuse,
    usesOpenAI,
    usesSingleMuse,
  ]);

  const replyMuseRecipient = (messageId: string | undefined) =>
    groupBubbles.find(bubble => bubble.batchId === messageId && bubble.kind === "muse")?.recipient;
  const replyingToMuse = replyMuseRecipient(replyTo?.message_id);

  // Build unified chronological items
  const transportItems = useMemo<UnifiedItem[]>(() => {
    const appendOptimistic = (list: UnifiedItem[]) => {
      for (const o of optimisticSends) {
        const summary = paramsSummary(o.action, o.params, lang);
        const optStatus =
          o.status === "sending"
            ? o.uploadingCount
              ? t("museRoom.uploadingFiles", { count: o.uploadingCount })
              : t("museRoom.sendingStatus")
            : o.status === "pending"
              ? conversation.mode === "muse_group"
                ? t("convRoom.waitingGroup")
                : t("museRoom.statusPending")
              : null;
        list.push({
          id: `opt-${o.tempId}`,
          sortMs: o.sentAt,
          side: "owner",
          who: conversation.mode === "mixed" || conversation.mode === "muse_group"
            ? ownerDisplayName
            : undefined,
          dotColor: "var(--color-accent)",
          timeLabel: fmtTime(new Date(o.sentAt).toISOString(), lang),
          timeTitle: fmtFullTime(new Date(o.sentAt).toISOString(), lang),
          timeIso: new Date(o.sentAt).toISOString(),
          state: o.status === "failed" ? "failed" : "pending",
          failed: o.status === "failed",
          statusText: optStatus,
          footer: summary || null,
          copyValue: o.prompt,
          text: o.prompt,
          isMarkdown: false,
          paths: [],
          notes: null,
          errorText: null,
          replyTo: o.params.reply_to ?? null,
          retryTempId: o.status === "failed" ? o.tempId : undefined,
          retryError: o.status === "failed" ? o.error ?? t("api.failed") : null,
          attachedFileNames: o.files.length > 0 ? o.files.map((f) => f.name) : undefined,
        });
      }
      const prodId = conversation.production_project_id;
      if (prodId && activeProjectJobs.length > 0) {
        const existingTypingByMsgId = new Map<string, number>();
        list.forEach((it, idx) => {
          if (it.isTyping && it.messageId) {
            existingTypingByMsgId.set(it.messageId, idx);
          }
        });
        for (const entry of buildProjectChatSlotEntries(activeProjectJobs)) {
          const statusLabel =
            entry.status === "needs_review"
              ? t("cf.jobStatusNeedsReview")
              : entry.status === "running"
                ? t("cf.jobStatusRunning")
                : t("cf.jobStatusQueued");
          const stateDetail = formatSlotStateDetail(entry.status, entry.state);
          const idTag = `${entry.job.node_type.toUpperCase()} S${entry.job.scene_index + 1} #${entry.slot.index + 1}${entry.slot.m4a_job_id ? ` · ${entry.slot.m4a_job_id.slice(0, 8)}` : ""}`;
          const statusText = `${statusLabel}${stateDetail ? ` (${stateDetail})` : ""} · ${idTag}`;
          const agentWho = entry.agentName || entry.slot.recipient || "Muse";
          const projectSlotMeta = {
            projectId: prodId,
            job: entry.job,
            slot: entry.slot,
            status: entry.status,
            state: entry.state,
          };
          const existingIdx = entry.slot.message_id
            ? existingTypingByMsgId.get(entry.slot.message_id)
            : undefined;
          if (existingIdx !== undefined) {
            const existing = list[existingIdx]!;
            list[existingIdx] = {
              ...existing,
              state: entry.status === "needs_review" ? "waiting" : "processing",
              isTyping: entry.isTyping,
              typingAria: entry.isTyping
                ? t("museRoom.typingAria", { name: museDisplayName(agentWho) })
                : undefined,
              statusText,
              errorText: entry.status === "needs_review"
                ? formatSlotErrorReason(entry.slot.error) || existing.errorText
                : existing.errorText,
              projectSlot: projectSlotMeta,
            };
            continue;
          }
          list.push({
            id: `proj-slot-${entry.key}`,
            sortMs: entry.sortMs,
            side: "muse",
            who: agentWho,
            dotColor: participantColorMap.get(agentWho) ?? "var(--color-busy)",
            timeLabel: "",
            state: entry.status === "needs_review" ? "waiting" : "processing",
            isTyping: entry.isTyping,
            typingAria: entry.isTyping
              ? t("museRoom.typingAria", { name: museDisplayName(agentWho) })
              : undefined,
            statusText,
            text: "",
            isMarkdown: false,
            paths: [],
            notes: null,
            errorText: entry.status === "needs_review"
              ? formatSlotErrorReason(entry.slot.error) || null
              : null,
            projectSlot: projectSlotMeta,
          });
        }
      }
      return list;
    };

    // Pure single Muse mode
    if (conversation.mode === "muse_single" && !deskGroup) {
      const list: UnifiedItem[] = [];
      for (const it of museItems) {
        const st = ownerState(
          it.message.status,
          it.message.expires_at,
          it.message.claim_expires_at,
        );
        const promptText = stripReplyPrefix(stripResourceInputNote(it.message.params.prompt ?? ""));
        const refPaths = it.message.params.reference_file_paths ?? [];
        const statusText =
          st === "pending"
            ? t("museRoom.statusPending")
            : st === "expired"
              ? t("museRoom.statusExpired")
              : null;
        const summary = paramsSummary(it.message.action, it.message.params, lang);
        const createdMs = new Date(it.message.created_at).getTime();

        list.push({
          id: `m-owner-${it.message.id}`,
          sortMs: createdMs,
          side: "owner",
          timeLabel: fmtTime(it.message.created_at, lang),
          timeTitle: fmtFullTime(it.message.created_at, lang),
          timeIso: it.message.created_at,
          state: st,
          failed: st === "failed",
          statusText: st === "failed" ? null : it.message.transport_note ?? statusText,
          footer: summary || null,
          copyValue: promptText,
          text: promptText,
          isMarkdown: false,
          paths: refPaths,
          notes: null,
          errorText: st === "failed" && it.result?.error ? it.result.error : null,
          replyTo: it.message.params.reply_to ?? null,
          messageId: it.message.id,
        });

        if (!it.result && st === "processing") {
          const latestProg =
            it.progress && it.progress.length > 0
              ? it.progress[it.progress.length - 1]
              : undefined;
          list.push({
            id: `m-typing-${it.message.id}`,
            sortMs: createdMs + 1,
            side: "muse",
            who: singleMuseName,
            dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
            timeLabel: "",
            state: "processing",
            isTyping: true,
            typingAria: t("museRoom.typingAria", { name: singleMuseName }),
            text: "",
            isMarkdown: false,
            paths: [],
            notes: latestProg
              ? formatMuseVerboseNotes(
                  latestProg.output?.notes,
                  latestProg.worker_chat_id,
                  latestProg.runner_id,
                  latestProg.muse_id,
                )
              : null,
            errorText: null,
            progress: it.progress,
            messageId: it.message.id,
            canAskProgress: it.message.transport !== "muse4ai",
          });
        }

        if (it.result) {
          if (it.result.status === "failed") {
            const errText = it.result.error || t("api.failed");
            list.push({
              id: `m-res-${it.message.id}`,
              sortMs: new Date(it.result.created_at).getTime(),
              side: "muse",
              who: singleMuseName,
              dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
              timeLabel: fmtTime(it.result.created_at, lang),
              timeTitle: fmtFullTime(it.result.created_at, lang),
              timeIso: it.result.created_at,
              state: "failed",
              failed: true,
              copyValue: errText,
              text: "",
              isMarkdown: false,
              paths: [],
              notes: formatMuseVerboseNotes(
                it.result.output?.notes,
                it.result.worker_chat_id,
                it.result.runner_id,
                it.result.muse_id,
              ),
              errorText: errText,
              messageId: it.message.id,
              progress: it.progress,
            });
          } else {
            const text = it.result.output?.text ?? "";
            const paths = it.result.output?.file_paths ?? [];
            list.push({
              id: `m-res-${it.message.id}`,
              sortMs: new Date(it.result.created_at).getTime(),
              side: "muse",
              who: singleMuseName,
              dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
              timeLabel: t("museRoom.replyAt", { time: fmtTime(it.result.created_at, lang) }),
              timeTitle: fmtFullTime(it.result.created_at, lang),
              timeIso: it.result.created_at,
              state: "done",
              copyValue: text || undefined,
              footer: paths.length > 0 ? t("museRoom.attachedFiles", { count: paths.length }) : null,
              text,
              isMarkdown: Boolean(text),
              paths,
              notes: formatMuseVerboseNotes(
                it.result.output?.notes,
                it.result.worker_chat_id,
                it.result.runner_id,
                it.result.muse_id,
              ),
              errorText: null,
              messageId: it.message.id,
              progress: it.progress,
              extraLine:
                it.message.attempts > 1
                  ? t("museRoom.attemptNum", { n: it.message.attempts })
                  : null,
            });
          }
        }
      }

      for (const n of museNotifications) {
        list.push({
          id: `m-notify-${n.id}`,
          sortMs: new Date(n.created_at).getTime(),
          side: "muse",
          who: singleMuseName,
          dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
          timeLabel: fmtTime(n.created_at, lang),
          timeTitle: fmtFullTime(n.created_at, lang),
          timeIso: n.created_at,
          state: "done",
          copyValue: n.text || undefined,
          text: n.text,
          isMarkdown: Boolean(n.text),
          paths: extractGatewayPathsFromText(n.text),
          notes: formatMuseVerboseNotes(null, n.worker_chat_id, n.runner_id, n.muse_id),
          errorText: null,
          messageId: n.id,
          notifyKind: n.kind,
        });
      }

      list.sort((a, b) => a.sortMs - b.sortMs || a.id.localeCompare(b.id));
      return appendOptimistic(list);
    }

    // Pure Muse group mode (when no relay_openai_messages production logs exist)
    if ((deskGroup || conversation.mode === "muse_group") && openaiMsgs.length === 0) {
      const list: UnifiedItem[] = [];
      const hasMuseProcessingBubble = groupBubbles.some(
        (b) => b.kind === "muse" && b.state === "processing",
      );
      groupBubbles.forEach((b) => {
        const isOwner = b.kind === "owner";
        const failed = b.state === "failed";
        const isMuseTyping = !isOwner && b.state === "processing";
        const stateText =
          isOwner && b.state === "pending" ? t("convRoom.waitingGroup") : null;
        const sortMs = new Date(b.time).getTime();

        const latestProg =
          b.progress && b.progress.length > 0 ? b.progress[b.progress.length - 1] : undefined;
        const groupMuseNotes =
          isOwner
            ? b.notes
            : formatMuseVerboseNotes(
                b.notes ?? latestProg?.output?.notes,
                b.workerChatId ?? latestProg?.worker_chat_id,
                b.runnerId ?? latestProg?.runner_id,
                b.museId ?? latestProg?.muse_id,
              );
        list.push({
          id: `grp-${b.batchId}`,
          sortMs,
          side: isOwner ? "owner" : "muse",
          who: b.name,
          dotColor: isOwner
            ? "var(--color-accent)"
            : participantColorMap.get(b.name) ?? "var(--color-busy)",
          timeLabel: isMuseTyping ? "" : fmtTime(b.time, lang),
          timeTitle: isMuseTyping ? undefined : fmtFullTime(b.time, lang),
          timeIso: isMuseTyping ? undefined : b.time,
          state: b.state,
          failed,
          isTyping: isMuseTyping,
          typingAria: isMuseTyping ? t("museRoom.typingAria", { name: b.name }) : undefined,
          statusText: failed ? (b.text ? b.error ?? t("api.failed") : null) : stateText,
          copyValue: b.text || undefined,
          text: b.text,
          isMarkdown: !isOwner && Boolean(b.text),
          paths: [...new Set([...b.paths, ...extractGatewayPathsFromText(b.text)])],
          refPaths: b.refPaths,
          notes: groupMuseNotes,
          errorText: failed && !b.text ? b.error ?? t("api.failed") : null,
          replyTo: b.replyTo ?? null,
          messageId: b.batchId,
          progress: b.progress,
          notifyKind: b.notifyKind,
          canAskProgress: b.transport !== "muse4ai" && !isOwner && b.kind === "muse" && isMuseTyping,
        });

        if (isOwner && b.state === "processing" && !hasMuseProcessingBubble) {
          list.push({
            id: `grp-typing-${b.batchId}`,
            sortMs: sortMs + 1,
            side: "muse",
            who: groupMusesLabel,
            dotColor: "var(--color-busy)",
            timeLabel: "",
            state: "processing",
            isTyping: true,
            typingAria: t("convRoom.museTypingAria"),
            text: "",
            isMarkdown: false,
            paths: [],
            notes: null,
            errorText: null,
          });
        }
      });
      return appendOptimistic(list);
    }

    // Pure OpenAI or Mixed mode: merge OpenAI messages + Muse stream chronologically
    const merged: UnifiedItem[] = [];
    const matchedMuseOwnerTimes = new Map<string, number>();
    const hasGroupMuseProcessingBubble = groupBubbles.some(
      (b) => b.kind === "muse" && b.state === "processing",
    );

    for (const m of openaiMsgs) {
      if (m.execution_kind === "image" || m.image_job_id) continue;
      const mMs = new Date(m.created_at).getTime();
      if (m.role === "owner") {
        let state: string | undefined;
        let failed = false;
        let statusText: string | null = null;
        let errorText: string | null = null;
        let ownerPaths: string[] = [
          ...new Set([...(m.file_paths ?? []), ...extractGatewayPathsFromText(m.content)]),
        ];
        let ownerReplyTo: ReplyToMeta | null = m.reply_to ?? null;
        const ownerDisplayText = stripReplyPrefix(stripResourceInputNote(m.content));
        let pendingTypingItem: UnifiedItem | null = null;

        if (conversation.mode === "mixed") {
          if (usesSingleMuse) {
            const match = museItems.find(
              (it) =>
                !matchedMuseOwnerTimes.has(it.message.id) &&
                stripReplyPrefix(stripResourceInputNote(it.message.params.prompt ?? "")).trim() ===
                  ownerDisplayText.trim() &&
                Math.abs(new Date(it.message.created_at).getTime() - mMs) <= 20000,
            );
            if (match) {
              matchedMuseOwnerTimes.set(match.message.id, mMs);
              const refPaths = match.message.params.reference_file_paths ?? [];
              if (refPaths.length > 0) {
                ownerPaths = [...new Set([...ownerPaths, ...refPaths])];
              }
              if (!ownerReplyTo && match.message.params.reply_to) {
                ownerReplyTo = match.message.params.reply_to;
              }
              const st = ownerState(
                match.message.status,
                match.message.expires_at,
                match.message.claim_expires_at,
              );
              state = st;
              failed = st === "failed";
              statusText =
                st === "pending"
                  ? t("convRoom.waitingNamedMuse", { name: singleMuseName })
                  : st === "expired"
                    ? t("convRoom.expiredNamedMuse", { name: singleMuseName })
                    : null;
              if (st === "failed" && match.result?.error) {
                errorText = match.result.error;
              }
              if (!match.result && st === "processing") {
                const latestProg =
                  match.progress && match.progress.length > 0
                    ? match.progress[match.progress.length - 1]
                    : undefined;
                pendingTypingItem = {
                  id: `mix-m-typing-${match.message.id}`,
                  sortMs: mMs + 1,
                  side: "muse",
                  who: singleMuseName,
                  dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
                  timeLabel: "",
                  state: "processing",
                  isTyping: true,
                  typingAria: t("museRoom.typingAria", { name: singleMuseName }),
                  text: "",
                  isMarkdown: false,
                  paths: [],
                  notes: latestProg
                    ? formatMuseVerboseNotes(
                        latestProg.output?.notes,
                        latestProg.worker_chat_id,
                        latestProg.runner_id,
                        latestProg.muse_id,
                      )
                    : null,
                  errorText: null,
                  progress: match.progress,
                  messageId: match.message.id,
                  canAskProgress: true,
                };
              }
            }
          } else if (usesGroupMuse) {
            const match = groupBubbles.find((b) => {
              if (b.kind !== "owner" || matchedMuseOwnerTimes.has(b.batchId)) return false;
              if (Math.abs(new Date(b.time).getTime() - mMs) > 20000) return false;
              const bt = b.text.trim();
              const ot = ownerDisplayText.trim();
              return (
                bt === ot ||
                (bt.endsWith("…") && bt.length > 1 && ot.startsWith(bt.slice(0, -1)))
              );
            });
            if (match) {
              matchedMuseOwnerTimes.set(match.batchId, mMs);
              if (match.paths.length > 0) {
                ownerPaths = [...new Set([...ownerPaths, ...match.paths])];
              }
              if (!ownerReplyTo && match.replyTo) {
                ownerReplyTo = match.replyTo;
              }
              state = match.state;
              failed = match.state === "failed";
              statusText =
                match.state === "pending"
                  ? t("convRoom.waitingGroup")
                  : match.state === "failed"
                    ? match.error ?? t("convRoom.museFailed")
                    : null;
              if (match.state === "processing" && !hasGroupMuseProcessingBubble) {
                pendingTypingItem = {
                  id: `mix-g-typing-${match.batchId}`,
                  sortMs: mMs + 1,
                  side: "muse",
                  who: groupMusesLabel,
                  dotColor: "var(--color-busy)",
                  timeLabel: "",
                  state: "processing",
                  isTyping: true,
                  typingAria: t("convRoom.museTypingAria"),
                  text: "",
                  isMarkdown: false,
                  paths: [],
                  notes: null,
                  errorText: null,
                };
              }
            }
          }
        }

        merged.push({
          id: `oai-owner-${m.id}`,
          sortMs: mMs,
          side: "owner",
          who:
            conversation.mode === "mixed" || conversation.mode === "muse_group"
              ? m.agent_name
              : undefined,
          dotColor: "var(--color-accent)",
          timeLabel: fmtTime(m.created_at, lang),
          timeTitle: fmtFullTime(m.created_at, lang),
          timeIso: m.created_at,
          state,
          failed,
          statusText,
          copyValue: ownerDisplayText,
          text: ownerDisplayText,
          isMarkdown: false,
          paths: ownerPaths,
          notes: null,
          errorText,
          replyTo: ownerReplyTo,
          messageId: m.id,
        });
        if (pendingTypingItem) merged.push(pendingTypingItem);
      } else {
        const liveName = (m.agent_ref ? oaiByRef.get(m.agent_ref)?.name : undefined) ?? m.agent_name;
        // v10 cross-tag: a pending row is a dispatch request (a muse tagged
        // this collaborator) — render the shared typing-dots style and NEVER
        // bubble text (its content holds the triggering utterance, not a reply).
        if (m.status === "pending") {
          merged.push({
            id: `oai-agent-${m.id}`,
            sortMs: mMs,
            side: "muse",
            who: liveName,
            dotColor:
              (m.agent_ref ? participantColorMap.get(`openai:${m.agent_ref}`) : undefined) ??
              participantColorMap.get(m.agent_name) ??
              "var(--color-busy)",
            timeLabel: "",
            state: "processing",
            isTyping: true,
            typingAria: t("convRoom.thinking", { name: liveName }),
            text: "",
            isMarkdown: false,
            paths: [],
            notes: null,
            errorText: null,
          });
          continue;
        }
        const failed = m.status === "failed";
        const errText = failed ? m.error || t("convRoom.modelError") : null;
        merged.push({
          id: `oai-agent-${m.id}`,
          sortMs: mMs,
          side: "muse",
          who: liveName,
          dotColor:
            (m.agent_ref ? participantColorMap.get(`openai:${m.agent_ref}`) : undefined) ??
            participantColorMap.get(m.agent_name) ??
            "var(--color-busy)",
          timeLabel: fmtTime(m.created_at, lang),
          timeTitle: fmtFullTime(m.created_at, lang),
          timeIso: m.created_at,
          state: failed ? "failed" : "done",
          failed,
          copyValue: failed ? errText ?? undefined : m.content,
          text: failed ? "" : m.content,
          isMarkdown: !failed && Boolean(m.content),
          paths: failed
            ? []
            : [...new Set([...(m.file_paths ?? []), ...extractGatewayPathsFromText(m.content)])],
          notes: null,
          errorText: errText,
          replyTo: m.reply_to ?? null,
          messageId: m.id,
          isLlmAgent: true,
        });
      }
    }

    if (deskGroup || conversation.mode === "mixed" || conversation.mode === "muse_group") {
      if (usesSingleMuse) {
        for (const it of museItems) {
          const createdMs = new Date(it.message.created_at).getTime();
          const st = ownerState(
            it.message.status,
            it.message.expires_at,
            it.message.claim_expires_at,
          );
          if (!matchedMuseOwnerTimes.has(it.message.id)) {
            const promptText = stripReplyPrefix(stripResourceInputNote(it.message.params.prompt ?? ""));
            const refPaths = it.message.params.reference_file_paths ?? [];
            merged.push({
              id: `mix-m-owner-${it.message.id}`,
              sortMs: createdMs,
              side: "owner",
              who: ownerDisplayName,
              dotColor: "var(--color-accent)",
              timeLabel: fmtTime(it.message.created_at, lang),
              timeTitle: fmtFullTime(it.message.created_at, lang),
              timeIso: it.message.created_at,
              state: st,
              failed: st === "failed",
              statusText:
                st === "pending"
                  ? t("convRoom.waitingNamedMuse", { name: singleMuseName })
                  : st === "expired"
                    ? t("convRoom.expiredNamedMuse", { name: singleMuseName })
                    : null,
              copyValue: promptText,
              text: promptText,
              isMarkdown: false,
              paths: refPaths,
              notes: null,
              errorText: st === "failed" && it.result?.error ? it.result.error : null,
              replyTo: it.message.params.reply_to ?? null,
              messageId: it.message.id,
            });
            if (!it.result && st === "processing") {
              const latestProg =
                it.progress && it.progress.length > 0
                  ? it.progress[it.progress.length - 1]
                  : undefined;
              merged.push({
                id: `mix-m-typing-${it.message.id}`,
                sortMs: createdMs + 1,
                side: "muse",
                who: singleMuseName,
                dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
                timeLabel: "",
                state: "processing",
                isTyping: true,
                typingAria: t("museRoom.typingAria", { name: singleMuseName }),
                text: "",
                isMarkdown: false,
                paths: [],
                notes: latestProg
                  ? formatMuseVerboseNotes(
                      latestProg.output?.notes,
                      latestProg.worker_chat_id,
                      latestProg.runner_id,
                      latestProg.muse_id,
                    )
                  : null,
                errorText: null,
                progress: it.progress,
                messageId: it.message.id,
                canAskProgress: true,
              });
            }
          }

          if (it.result) {
            const failed = it.result.status === "failed";
            const errText = failed ? it.result.error || t("api.failed") : null;
            const text = failed ? "" : it.result.output?.text ?? "";
            const paths = failed ? [] : it.result.output?.file_paths ?? [];
            merged.push({
              id: `mix-m-res-${it.message.id}`,
              sortMs: new Date(it.result.created_at).getTime(),
              side: "muse",
              who: singleMuseName,
              dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
              timeLabel: fmtTime(it.result.created_at, lang),
              timeTitle: fmtFullTime(it.result.created_at, lang),
              timeIso: it.result.created_at,
              state: failed ? "failed" : "done",
              failed,
              copyValue: failed ? errText ?? undefined : text || undefined,
              footer: paths.length > 0 ? t("museRoom.attachedFiles", { count: paths.length }) : null,
              text,
              isMarkdown: !failed && Boolean(text),
              paths,
              notes: formatMuseVerboseNotes(
                it.result.output?.notes,
                it.result.worker_chat_id,
                it.result.runner_id,
                it.result.muse_id,
              ),
              errorText: errText,
              messageId: it.message.id,
              progress: it.progress,
            });
          }
        }
        for (const n of museNotifications) {
          merged.push({
            id: `mix-m-notify-${n.id}`,
            sortMs: new Date(n.created_at).getTime(),
            side: "muse",
            who: singleMuseName,
            dotColor: participantColorMap.get(`muse:${singleMuseRef}`),
            timeLabel: fmtTime(n.created_at, lang),
            timeTitle: fmtFullTime(n.created_at, lang),
            timeIso: n.created_at,
            state: "done",
            copyValue: n.text || undefined,
            text: n.text,
            isMarkdown: Boolean(n.text),
            paths: extractGatewayPathsFromText(n.text),
            notes: formatMuseVerboseNotes(null, n.worker_chat_id, n.runner_id, n.muse_id),
            errorText: null,
            messageId: n.id,
            notifyKind: n.kind,
          });
        }
      } else if (usesGroupMuse) {
        for (const b of groupBubbles) {
          if (b.kind === "owner" && matchedMuseOwnerTimes.has(b.batchId)) continue;
          const isOwner = b.kind === "owner";
          const failed = b.state === "failed";
          const isMuseTyping = !isOwner && b.state === "processing";
          const timestamp = new Date(b.time).getTime();
          const matchingOwner = isMuseTyping && b.originBatchId ? matchedMuseOwnerTimes.get(b.originBatchId) : undefined;
          const sortMs = Math.max(timestamp, matchingOwner ?? timestamp);
          const latestProg =
            b.progress && b.progress.length > 0 ? b.progress[b.progress.length - 1] : undefined;
          const groupMuseNotes =
            isOwner
              ? b.notes
              : formatMuseVerboseNotes(
                  b.notes ?? latestProg?.output?.notes,
                  b.workerChatId ?? latestProg?.worker_chat_id,
                  b.runnerId ?? latestProg?.runner_id,
                  b.museId ?? latestProg?.muse_id,
                );
          merged.push({
            id: `mix-g-${b.batchId}`,
            sortMs,
            side: isOwner ? "owner" : "muse",
            who: b.name,
            dotColor: isOwner
              ? "var(--color-accent)"
              : participantColorMap.get(b.name) ?? "var(--color-busy)",
            timeLabel: isMuseTyping ? "" : fmtTime(b.time, lang),
            timeTitle: isMuseTyping ? undefined : fmtFullTime(b.time, lang),
            timeIso: isMuseTyping ? undefined : b.time,
            state: b.state,
            failed,
            isTyping: isMuseTyping,
            typingAria: isMuseTyping ? t("museRoom.typingAria", { name: b.name }) : undefined,
            statusText: failed && b.text ? b.error ?? t("api.failed") : null,
            copyValue: b.text || undefined,
            text: b.text,
            isMarkdown: !isOwner && Boolean(b.text),
            paths: [...new Set([...b.paths, ...extractGatewayPathsFromText(b.text)])],
            refPaths: b.refPaths,
            notes: groupMuseNotes,
            errorText: failed && !b.text ? b.error ?? t("api.failed") : null,
            replyTo: b.replyTo ?? null,
            messageId: b.batchId,
            progress: b.progress,
            notifyKind: b.notifyKind,
            canAskProgress: b.transport !== "muse4ai" && !isOwner && b.kind === "muse" && isMuseTyping,
          });
          if (isOwner && b.state === "processing" && !hasGroupMuseProcessingBubble) {
            merged.push({
              id: `mix-g-typing-${b.batchId}`,
              sortMs: sortMs + 1,
              side: "muse",
              who: groupMusesLabel,
              dotColor: "var(--color-busy)",
              timeLabel: "",
              state: "processing",
              isTyping: true,
              typingAria: t("convRoom.museTypingAria"),
              text: "",
              isMarkdown: false,
              paths: [],
              notes: null,
              errorText: null,
            });
          }
        }
      }
    }

    appendOptimistic(merged);

    merged.sort((a, b) => {
      if (a.sortMs !== b.sortMs) return a.sortMs - b.sortMs;
      if (a.side === b.side) return 0;
      return a.side === "owner" ? -1 : 1;
    });

    if (paginationMeta.watermarkMs !== null) {
      const wm = paginationMeta.watermarkMs;
      return merged.filter((it) => it.isTyping || it.id.startsWith("opt-") || it.sortMs >= wm);
    }

    return merged;
  }, [
    activeProjectJobs,
    conversation.mode,
    conversation.production_project_id,
    deskGroup,
    groupBubbles,
    groupMusesLabel,
    lang,
    museItems,
    museNotifications,
    oaiByRef,
    openaiMsgs,
    optimisticSends,
    ownerDisplayName,
    paginationMeta.watermarkMs,
    participantColorMap,
    singleMuseName,
    singleMuseRef,
    t,
    usesGroupMuse,
    usesSingleMuse,
  ]);

  const unifiedItems = useMemo<UnifiedItem[]>(() => {
    const merged = [...transportItems];
    for (const job of imageJobs) {
      const timestamp = new Date(job.created_at).getTime();
      const common = {sortMs: timestamp, timeLabel: fmtTime(job.created_at, lang), timeTitle: fmtFullTime(job.created_at, lang), timeIso: job.created_at, isMarkdown: false, notes: null, errorText: null};
      merged.push({...common, id: `image-owner-${job.id}`, side: "owner", who: ownerDisplayName, text: job.prompt, copyValue: job.prompt, paths: job.reference_file_paths ?? [], messageId: job.owner_message_id, isImageRequest: true});
      merged.push({...common, id: `image-result-${job.id}`, sortMs: timestamp + 1, side: "muse", who: job.agent_name, text: "", paths: job.output_file_paths ?? [], imageJob: job, messageId: job.result_message_id});
    }
    return merged.sort(compareConversationTimeline);
  }, [transportItems, imageJobs, lang, ownerDisplayName]);

  const { captureBeforePrepend, hasPendingRestore } = useReverseScrollRestore(
    threadRef,
    unifiedItems.length,
  );

  const loadOlder = useCallback(async () => {
    const targetConvId = conversation.id;
    const targetEpoch = roomEpochRef.current;
    if (loading || loadingOlderRef.current || !paginationMeta.hasMoreAny) return;

    const wm = paginationMeta.watermarkMs;
    const shouldFetch = (
      hasMore: boolean,
      cursor: ThreadPageCursor | null,
      oldestMs: number | null,
    ) => hasMore && cursor !== null && (wm === null || oldestMs === null || oldestMs >= wm - 5000);

    const fetchMuse =
      usesSingleMuse &&
      Boolean(singleMuseRef) &&
      shouldFetch(hasMoreMuse, museCursorRef.current, paginationMeta.oldestMuseMs);
    const fetchGroup =
      usesGroupMuse &&
      Boolean(conversation.group_id) &&
      shouldFetch(hasMoreGroup, groupCursorRef.current, paginationMeta.oldestGroupMs);
    const fetchOpenai =
      usesOpenAI &&
      shouldFetch(hasMoreOpenai, openaiCursorRef.current, paginationMeta.oldestOpenaiMs);

    if (!fetchMuse && !fetchGroup && !fetchOpenai) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setOlderError("");

    type OlderBatch =
      | {
          kind: "muse";
          items: ThreadItem[];
          notifications: MuseNotification[];
          hasMore: boolean;
          nextCursor: ThreadPageCursor | null;
          error: string | null;
        }
      | {
          kind: "group";
          bubbles: GroupBubble[];
          hasMore: boolean;
          nextCursor: ThreadPageCursor | null;
          error: string | null;
        }
      | {
          kind: "openai";
          data: OpenAIMessage[];
          hasMore: boolean;
          nextCursor: ThreadPageCursor | null;
          error: string | null;
        };

    const reqs: Promise<OlderBatch>[] = [];
    if (fetchMuse) {
      reqs.push(
        fetchMuseThread(singleMuseRef, targetConvId, { cursor: museCursorRef.current }).then(
          (r) => ({
            kind: "muse" as const,
            items: r.items,
            notifications: r.notifications,
            hasMore: r.hasMore,
            nextCursor: r.nextCursor,
            error: r.error,
          }),
        ),
      );
    }
    if (fetchGroup && conversation.group_id) {
      reqs.push(
        fetchGroupThread(conversation.group_id, { cursor: groupCursorRef.current }).then((r) => ({
          kind: "group" as const,
          bubbles: r.bubbles,
          hasMore: r.hasMore,
          nextCursor: r.nextCursor,
          error: r.error,
        })),
      );
    }
    if (fetchOpenai) {
      reqs.push(
        fetchOpenAIMessages(targetConvId, { cursor: openaiCursorRef.current }).then((r) => ({
          kind: "openai" as const,
          data: r.data,
          hasMore: r.hasMore,
          nextCursor: r.nextCursor,
          error: r.error,
        })),
      );
    }

    const results = await Promise.all(reqs);
    if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) {
      loadingOlderRef.current = false;
      return;
    }

    loadingOlderRef.current = false;
    setLoadingOlder(false);

    const errs: string[] = [];
    let shouldCapture = false;
    for (const r of results) {
      if (r.error) {
        errs.push(r.error);
        continue;
      }
      if (r.kind === "muse") {
        if (r.items.length > 0 || r.notifications.length > 0 || !r.hasMore) shouldCapture = true;
      } else if (r.kind === "group") {
        if (r.bubbles.length > 0 || !r.hasMore) shouldCapture = true;
      } else {
        if (r.data.length > 0 || !r.hasMore) shouldCapture = true;
      }
    }

    if (shouldCapture) captureBeforePrepend();

    for (const r of results) {
      if (r.error) continue;
      if (r.kind === "muse") {
        museCursorRef.current = r.nextCursor;
        setHasMoreMuse(r.hasMore && Boolean(r.nextCursor));
        if (r.items.length > 0) {
          setMuseItems((prev) => mergeMuseThreadItems(prev, r.items));
        }
        if (r.notifications.length > 0) {
          setMuseNotifications((prev) =>
            mergeOrderedByKey(prev, r.notifications, (n) => n.id, (n) => n.created_at),
          );
        }
      } else if (r.kind === "group") {
        groupCursorRef.current = r.nextCursor;
        setHasMoreGroup(r.hasMore && Boolean(r.nextCursor));
        if (r.bubbles.length > 0) {
          setGroupBubbles((prev) => mergeGroupBubbles(prev, r.bubbles));
        }
      } else {
        openaiCursorRef.current = r.nextCursor;
        setHasMoreOpenai(r.hasMore && Boolean(r.nextCursor));
        if (r.data.length > 0) {
          setOpenaiMsgs((prev) => mergeOpenAIMessages(prev, r.data));
        }
      }
    }

    if (errs.length > 0) {
      setOlderError(errs[0]);
    }
  }, [
    captureBeforePrepend,
    conversation.group_id,
    conversation.id,
    hasMoreGroup,
    hasMoreMuse,
    hasMoreOpenai,
    loading,
    paginationMeta.hasMoreAny,
    paginationMeta.oldestGroupMs,
    paginationMeta.oldestMuseMs,
    paginationMeta.oldestOpenaiMs,
    paginationMeta.watermarkMs,
    singleMuseRef,
    usesGroupMuse,
    usesOpenAI,
    usesSingleMuse,
  ]);

  // v10 cross-tag: mirror of the latest timeline for the pending-dispatch
  // poller (kept OUT of the poller's effect deps so the effect only fires on
  // openaiMsgs changes, while still reading fresh history at dispatch time).
  const unifiedRef = useRef<UnifiedItem[]>([]);
  unifiedRef.current = unifiedItems;
  // Dispatch-once guard per row per session: load() re-runs on each poll and
  // re-fetches the same pending rows — without this Set each poll would
  // re-dispatch them (and a row stays pending until its update lands).
  const pendingDispatchedRef = useRef<Set<string>>(new Set());

  // v10 cross-tag (Muse -> OpenAI): pending relay_openai_messages rows are
  // dispatch requests written by submit_result (muse reply tagged a
  // collaborator). Only mixed conversations with a bound group ever carry
  // them; each row is dispatched at most once per session here.
  useEffect(() => {
    if (transportReadOnly || !conversation.group_id || conversation.mode !== "mixed") return;
    for (const row of openaiMsgs) {
      if (row.role !== "agent" || row.status !== "pending" || row.execution_kind === "image" || row.image_job_id || isImageAgent(oaiByRef.get(row.agent_ref ?? ""))) continue;
      if (pendingDispatchedRef.current.has(row.id)) continue;
      pendingDispatchedRef.current.add(row.id);
      void claimAndDispatchPending(row);
    }
  }, [openaiMsgs, conversation.group_id, conversation.mode, transportReadOnly]);

  const latestReplyAt = unifiedItems.reduce((latest, item) => (
    item.side === "muse" && !item.isTyping ? Math.max(latest, item.sortMs || 0) : latest
  ), 0);
  const threadContentRef = useReplyScroll(
    conversation.id, latestReplyAt, loading, isNearBottomRef, hasPendingRestore, scrollToBottom,
  );

  // Smart auto-scroll
  useEffect(() => {
    if (loading) return;
    if (hasPendingRestore()) return;
    if (forceScrollRef.current || isNearBottomRef.current) {
      forceScrollRef.current = false;
      scrollToBottom(false);
    } else {
      initialScrolledRef.current = true;
    }
  }, [
    unifiedItems.length,
    inflightOai.length,
    loading,
    conversation.id,
    scrollToBottom,
    hasPendingRestore,
  ]);

  // Aggregate Gateway file paths for InspectorPanel
  const aggregatedPaths = useMemo(() => {
    const seen = new Set<string>();
    for (const item of unifiedItems) {
      for (const p of item.paths) {
        if (p) seen.add(p);
      }
      for (const p of item.refPaths ?? []) {
        if (p) seen.add(p);
      }
    }
    return [...seen];
  }, [unifiedItems]);

  useEffect(() => {
    const key = aggregatedPaths.join("\n");
    if (key !== lastPathsKeyRef.current) {
      lastPathsKeyRef.current = key;
      onPathsChange(aggregatedPaths);
    }
  }, [aggregatedPaths, onPathsChange]);

  function handleScroll() {
    const el = threadRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    isNearBottomRef.current = near;
    setIsNearBottom(near);
    if (
      initialScrolledRef.current &&
      !loading &&
      !loadingOlderRef.current &&
      !olderError &&
      paginationMeta.hasMoreAny &&
      el.scrollTop <= 140
    ) {
      void loadOlder();
    }
  }

  async function dispatchOpenAI(
    rawPrompt: string,
    priorHistory: UnifiedItem[],
    attachmentPaths?: string[],
    activeReplyTo?: ReplyToMeta,
    ownerMessageId?: string,
  ) {
    const allTargets = openaiParticipants.map((p) => ({
      reqId: newUuid(),
      ref: p.ref,
      name: oaiByRef.get(p.ref)?.name ?? p.name,
      agent: oaiByRef.get(p.ref) ?? null,
    }));
    const targets = selectOpenAITargets(allTargets, rawPrompt, parseMentionSpans);

    const nowIso = new Date().toISOString();
    setInflightOai((cur) => [
      ...cur,
      ...targets.map((tgt) => ({
        reqId: tgt.reqId,
        ref: tgt.ref,
        name: tgt.name,
        startedAt: nowIso,
      })),
    ]);

    const multiAgent = conversation.participants.length > 1;
    const historyTurns: OpenAIChatHistoryTurn[] = priorHistory
      .filter((u) => !u.imageJob && !u.isImageRequest && !u.failed && !u.isTyping && u.text.trim().length > 0)
      .slice(-16)
      .map((u) => ({
        role: u.side === "owner" ? "user" : "assistant",
        content:
          u.side === "muse" && multiAgent && u.who ? `[${u.who}]: ${u.text}` : u.text,
        status: "done",
      }));

    const formattedPrompt = activeReplyTo
      ? `[Replying to ${activeReplyTo.sender}: "${activeReplyTo.excerpt}"]\n\n${rawPrompt}`
      : rawPrompt;

    const isNonProdGroup = Boolean(conversation.group_id) && !conversation.is_production;

    await Promise.allSettled(
      targets.map(async (target) => {
        const dispatchKey = isNonProdGroup ? newUuid() : undefined;
        try {
          if (!target.agent) {
            await insertOpenAIMessage({
              conversation_id: conversation.id,
              role: "agent",
              agent_ref: target.ref,
              agent_name: target.name,
              content: "",
              status: "failed",
              error: t("convRoom.missingAgentErr", { name: target.name }),
            });
            return;
          }

          const pendingReply = await insertOpenAIMessage({
            conversation_id: conversation.id,
            role: "agent",
            agent_ref: target.agent.id,
            agent_name: target.agent.name,
            content: "",
            status: "pending",
          });
          const replyMessageId = pendingReply.data?.id;

          const res = await callOpenAIChatCompletion(
            target.agent,
            historyTurns,
            formattedPrompt,
            {
              conversationId: conversation.id,
              attachmentFilePaths: attachmentPaths,
              messageId: ownerMessageId,
              replyMessageId,
              onDelta: conversation.group_id ? (delta) => {
                setInflightOai((cur) => cur.map((item) => item.reqId === target.reqId
                  ? { ...item, streamedText: (item.streamedText ?? "") + delta }
                  : item));
              } : undefined,
            },
          );

          if (res.error || !res.content) {
            if (replyMessageId && res.isTransportError) {
              const reconciled = await reconcileLateOpenAiReply({
                messageId: replyMessageId,
                fetchById: fetchOpenAIMessageById,
                isCancelled: () => convIdRef.current !== conversation.id,
                onResolved: async ({ outcome, message }) => {
                  if (convIdRef.current !== conversation.id) return;
                  await refreshOpenaiMsgs();
                  if (outcome === "done" && message.content && message.content.trim() && target.agent) {
                    await fanoutOpenaiReplyToMuse(target.agent.id, target.agent.name, message.content);
                  }
                },
              });
              if (
                reconciled.outcome === "done" ||
                reconciled.outcome === "failed" ||
                reconciled.outcome === "cancelled"
              ) {
                return;
              }
            }
            if (replyMessageId) {
              await updateOpenAIMessage(replyMessageId, {
                status: "failed",
                error: res.error ?? t("convRoom.noResponse"),
                verbose_exchange_id: res.verboseExchangeId,
              });
            } else {
              await insertOpenAIMessage({
                conversation_id: conversation.id,
                role: "agent",
                agent_ref: target.agent.id,
                agent_name: target.agent.name,
                content: "",
                status: "failed",
                error: res.error ?? t("convRoom.noResponse"),
                verbose_exchange_id: res.verboseExchangeId,
              });
            }
          } else if (isNonProdGroup && res.messages && res.messages.length > 0) {
            let savedAny = false;
            let saveError = false;
            for (let idx = 0; idx < res.messages.length; idx++) {
              const msg = res.messages[idx];
              if (idx === 0 && replyMessageId) {
                const err = await updateOpenAIMessage(replyMessageId, {
                  status: "done",
                  content: msg.content,
                  error: null,
                  verbose_exchange_id: res.verboseExchangeId,
                });
                if (err) saveError = true;
                else savedAny = true;
              } else {
                const saved = await insertOpenAIMessage({
                  conversation_id: conversation.id,
                  role: "agent",
                  agent_ref: target.agent.id,
                  agent_name: target.agent.name,
                  content: msg.content,
                  status: "done",
                  error: null,
                  verbose_exchange_id: idx === 0 ? res.verboseExchangeId : undefined,
                });
                if (saved.error || !saved.data) saveError = true;
                else savedAny = true;
              }
            }
            if (savedAny && !saveError) {
              await dispatchStructuredGroupReply({
                agentRef: target.agent.id,
                agentName: target.agent.name,
                chatType: res.chatType,
                messages: res.messages,
                fullContent: res.content,
                dispatchKey,
              });
            }
          } else {
            let savedOk = false;
            if (replyMessageId) {
              const err = await updateOpenAIMessage(replyMessageId, {
                status: "done",
                content: res.content,
                error: null,
                verbose_exchange_id: res.verboseExchangeId,
              });
              savedOk = !err;
            } else {
              const saved = await insertOpenAIMessage({
                conversation_id: conversation.id,
                role: "agent",
                agent_ref: target.agent.id,
                agent_name: target.agent.name,
                content: res.content,
                status: "done",
                error: null,
                verbose_exchange_id: res.verboseExchangeId,
              });
              savedOk = Boolean(saved.data && !saved.error);
            }
            // v10 cross-tag: the collaborator's reply may hand work to exactly
            // ONE tagged live muse. The edge re-validates the speaker identity
            // and re-parses mentions authoritatively — this is the transport.
            if (savedOk) {
              await fanoutOpenaiReplyToMuse(target.agent.id, target.agent.name, res.content);
            }
          }
        } finally {
          setInflightOai((cur) => cur.filter((x) => x.reqId !== target.reqId));
          void refreshOpenaiMsgs();
        }
      }),
    );
  }

  /** Re-fetches this conversation's relay_openai_messages (guarded against a
   * conversation switch racing the fetch). */
  async function refreshOpenaiMsgs() {
    const targetConvId = conversation.id;
    const targetEpoch = roomEpochRef.current;
    const { data, hasMore, nextCursor, error: fetchErr } =
      await fetchOpenAIMessages(targetConvId);
    if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) return;
    if (!fetchErr) {
      if (!initializedSourcesRef.current.openai) {
        initializedSourcesRef.current.openai = true;
        openaiCursorRef.current = nextCursor;
        setHasMoreOpenai(hasMore && Boolean(nextCursor));
      }
      setOpenaiMsgs((prev) => mergeOpenAIMessages(prev, data));
    }
  }

  const fanoutSentIdsRef = useRef<Set<string>>(new Set());

  // v10 cross-tag (OpenAI -> Muse): scan a collaborator reply for exactly one
  // tagged LIVE muse and carry the chain on through submit_message with the
  // speaker identity. 0 or >= 2 tags -> chain stop, mirroring the edge's
  // parseMentionTargets discipline (1 tag max, @all is owner-only). Best-
  // effort: a fan-out failure never loses the already-recorded reply.
  async function fanoutOpenaiReplyToMuse(
    agentRef: string,
    agentName: string,
    reply: string,
    pendingMessageId?: string,
  ) {
    const groupId = conversation.group_id;
    if (!groupId || nativeRoom) return;
    if (pendingMessageId && fanoutSentIdsRef.current.has(pendingMessageId)) return;
    const liveMuses = museParticipants.filter((p) => museByRef.has(p.ref));
    const spans = parseMentionSpans(reply, liveMuses.map((p) => p.name));
    const taggedNames = new Set(
      spans.filter((s) => !s.all).map((s) => s.name.toLowerCase()),
    );
    if (taggedNames.size !== 1) return;
    const tagName = [...taggedNames][0];
    const target = liveMuses.find((p) => p.name.toLowerCase() === tagName);
    if (!target) return;
    if (pendingMessageId) {
      fanoutSentIdsRef.current.add(pendingMessageId);
    }
    // Mirror the edge's truncateUtterance(3800): submit_message enforces the
    // 1-6000 prompt constraint and would reject the whole fan-out otherwise.
    const truncated = reply.length > 3800 ? `${reply.slice(0, 3800)}…` : reply;
    const { error } = await sendGroupMessage({
      groupId,
      prompt: truncated,
      ownerName: agentName,
      speaker: pendingMessageId
        ? // Pending-row dispatch: turn lives on the row, edge reads it there.
          { kind: "openai", ref: agentRef, name: agentName, pending_message_id: pendingMessageId }
        : // Owner-utterance reply: fresh chain budget, turn 1.
          { kind: "openai", ref: agentRef, name: agentName, turn: 1 },
    });
    if (error) {
      console.error("openai cross-tag fanout failed:", error);
    }
  }

  /** Dispatches structured JSON split messages (non-Project-Canvas group chat)
   * with stable retry idempotency (`dispatch_key` or `pending_message_id`). */
  async function dispatchStructuredGroupReply(params: {
    agentRef: string;
    agentName: string;
    chatType?: "single" | "multiple";
    messages: OpenAIStructuredMessageItem[];
    fullContent: string;
    dispatchKey?: string;
    pendingMessageId?: string;
  }) {
    const groupId = conversation.group_id;
    if (!groupId || nativeRoom) return;
    if (params.pendingMessageId && fanoutSentIdsRef.current.has(params.pendingMessageId)) return;
    if (params.pendingMessageId) {
      fanoutSentIdsRef.current.add(params.pendingMessageId);
    }
    const fallbackText =
      params.fullContent || params.messages.map((m) => m.content).join("\n\n");
    const truncated = fallbackText.length > 3800 ? `${fallbackText.slice(0, 3800)}…` : fallbackText;
    const { error } = await sendGroupMessage({
      groupId,
      prompt: truncated,
      ownerName: params.agentName,
      speaker: params.pendingMessageId
        ? {
            kind: "openai",
            ref: params.agentRef,
            name: params.agentName,
            pending_message_id: params.pendingMessageId,
          }
        : {
            kind: "openai",
            ref: params.agentRef,
            name: params.agentName,
            turn: 1,
            dispatch_key: params.dispatchKey,
          },
      structuredMessages: {
        chat_type: params.chatType ?? "single",
        messages: params.messages.map((m) => ({
          recipient: m.recipient,
          content: m.content,
        })),
      },
    });
    if (error) {
      console.error("openai structured group dispatch failed:", error);
    }
  }

  // v10 cross-tag (Muse -> OpenAI): pending relay_openai_messages rows are
  // dispatch requests created by submit_result when a muse reply tagged a
  // collaborator. `content` holds the triggering utterance (it becomes the
  // prompt) and `turn` holds the chain position — both enforce the shared
  // GROUP_TURN_LIMIT budget so the Muse <-> OpenAI loop stays bounded.
  // claimAndDispatchPending: atomic DB claim FIRST (update where
  // status='pending' and not freshly claimed — exactly one racing tab wins),
  // so two windows on the same conversation can never dispatch one row twice.
  async function claimAndDispatchPending(row: OpenAIMessage) {
    if (row.execution_kind === "image" || row.image_job_id || isImageAgent(oaiByRef.get(row.agent_ref ?? ""))) return;
    const claimed = await claimPendingOpenAIMessage(row.id);
    if (convIdRef.current !== conversation.id) return;
    if (!claimed) return; // another tab/reload owns this dispatch
    await dispatchPendingOpenAI(row);
  }

  async function dispatchPendingOpenAI(row: OpenAIMessage) {
    const liveAgent = row.agent_ref ? oaiByRef.get(row.agent_ref) : undefined;
    if (row.execution_kind === "image" || row.image_job_id || isImageAgent(liveAgent)) return;
    if (!liveAgent) {
      await updateOpenAIMessage(row.id, {
        status: "failed",
        error: t("convRoom.missingAgentErr", { name: row.agent_name }),
      });
      void refreshOpenaiMsgs();
      return;
    }
    const turn = typeof row.turn === "number" && row.turn >= 1 ? row.turn : 1;
    // Chain budget spent: flip to failed so the row stops rendering as a
    // typing bubble (the edge would chain-stop the fan-out anyway).
    if (turn >= GROUP_TURN_LIMIT) {
      await updateOpenAIMessage(row.id, { status: "failed", error: t("xtag.chainLimit") });
      void refreshOpenaiMsgs();
      return;
    }

    // History = timeline strictly BEFORE the triggering utterance — the
    // pending row's content IS that utterance and rides as the prompt instead.
    const cutoffMs = new Date(row.created_at).getTime() - 1500;
    const multiAgent = conversation.participants.length > 1;
    const historyTurns: OpenAIChatHistoryTurn[] = unifiedRef.current
      .filter((u) => u.sortMs < cutoffMs && !u.imageJob && !u.isImageRequest && !u.failed && !u.isTyping && u.text.trim().length > 0)
      .slice(-16)
      .map((u) => ({
        role: u.side === "owner" ? "user" : "assistant",
        content:
          u.side === "muse" && multiAgent && u.who ? `[${u.who}]: ${u.text}` : u.text,
        status: "done",
      }));

    const res = await callOpenAIChatCompletion(liveAgent, historyTurns, row.content, {
      conversationId: conversation.id,
      messageId: row.id,
      replyMessageId: row.id,
      attachmentFilePaths: row.file_paths,
      onDelta: (delta) => {
        if (convIdRef.current !== conversation.id) return;
        const key = `oai-agent-${row.id}`;
        setPendingOpenAIText((cur) => ({ ...cur, [key]: (cur[key] ?? "") + delta }));
      },
    });

    const isNonProdGroup = Boolean(conversation.group_id) && !conversation.is_production;
    if (res.error || !res.content) {
      let reconciledHandled = false;
      if (res.isTransportError) {
        // Upstream may still be running or already persisted the late reply on the server.
        // Reconcile by exact message ID until terminal status instead of overwriting with a fake failed status.
        const reconciled = await reconcileLateOpenAiReply({
          messageId: row.id,
          fetchById: fetchOpenAIMessageById,
          isCancelled: () => convIdRef.current !== conversation.id,
          onResolved: async ({ outcome, message }) => {
            if (convIdRef.current !== conversation.id) return;
            await refreshOpenaiMsgs();
            if (outcome === "done" && message.content && message.content.trim()) {
              await fanoutOpenaiReplyToMuse(liveAgent.id, liveAgent.name, message.content, row.id);
            }
          },
        });
        reconciledHandled =
          reconciled.outcome === "done" ||
          reconciled.outcome === "failed" ||
          reconciled.outcome === "cancelled";
      }
      if (!reconciledHandled) {
        await updateOpenAIMessage(row.id, {
          status: "failed",
          error: res.error ?? t("convRoom.noResponse"),
          verbose_exchange_id: res.verboseExchangeId,
        });
      }
    } else if (isNonProdGroup && res.messages && res.messages.length > 0) {
      const saveError = await updateOpenAIMessage(row.id, {
        status: "done",
        content: res.messages[0].content,
        error: null,
        verbose_exchange_id: res.verboseExchangeId,
      });
      if (!saveError) {
        let extraInsertFailed = false;
        for (const extraMsg of res.messages.slice(1)) {
          const extraSaved = await insertOpenAIMessage({
            conversation_id: conversation.id,
            role: "agent",
            agent_ref: liveAgent.id,
            agent_name: liveAgent.name,
            content: extraMsg.content,
            status: "done",
            error: null,
          });
          if (extraSaved.error || !extraSaved.data) {
            extraInsertFailed = true;
            console.error("insert extra structured group message failed:", extraSaved.error);
          }
        }
        if (!extraInsertFailed) {
          await dispatchStructuredGroupReply({
            agentRef: liveAgent.id,
            agentName: liveAgent.name,
            chatType: res.chatType,
            messages: res.messages,
            fullContent: res.content,
            pendingMessageId: row.id,
          });
        }
      }
    } else {
      const saveError = await updateOpenAIMessage(row.id, {
        status: "done",
        content: res.content,
        error: null,
        verbose_exchange_id: res.verboseExchangeId,
      });
      // Turn provenance: the edge resolves the chain turn from the pending
      // row itself (owner-scoped, status-checked) — the client never supplies
      // a mutable number here, so the GROUP_TURN_LIMIT budget can't be reset
      // by a buggy dashboard state.
      if (!saveError) await fanoutOpenaiReplyToMuse(liveAgent.id, liveAgent.name, res.content, row.id);
    }
    await refreshOpenaiMsgs();
    setPendingOpenAIText((cur) => {
      const next = { ...cur };
      delete next[`oai-agent-${row.id}`];
      return next;
    });
  }

  const singleMuseAlive = Boolean(singleMuseRef && museByRef.has(singleMuseRef));
  const activeGroupMuseCount = nativeRoom
    ? museParticipants.length
    : museParticipants.filter((p) => museByRef.has(p.ref)).length;
  const anyMixedAlive =
    activeGroupMuseCount > 0 || openaiParticipants.some((p) => oaiByRef.has(p.ref));
  const canAttach = deskGroup || (
    conversation.mode === "muse_single"
      ? singleMuseAlive
      : conversation.mode === "muse_group"
        ? activeGroupMuseCount > 0
        : conversation.mode === "openai"
          ? true
          : anyMixedAlive
  );
  const uploadThreadId = conversation.group_id ?? conversation.id;

  function markOptimisticFailed(tempId: string, convId: string, error: string) {
    if (convIdRef.current !== convId) return;
    setOptimisticSends((cur) =>
      cur.map((item) =>
        item.tempId === tempId
          ? { ...item, status: "failed", uploadingCount: undefined, error }
          : item,
      ),
    );
  }

  async function uploadAttachedFiles(
    tempId: string,
    convId: string,
    targetRecipient: string,
    files: File[],
  ): Promise<string[] | null> {
    const uploadedPaths: string[] = [];
    for (const file of files) {
      const res = await uploadGatewayFile({
        recipient: targetRecipient,
        threadId: uploadThreadId,
        file,
      });
      if (res.error || !res.file_path) {
        markOptimisticFailed(
          tempId,
          convId,
          t("res.uploadErr", {
            name: file.name,
            err: res.error ?? t("api.failed"),
          }),
        );
        return null;
      }
      uploadedPaths.push(res.file_path);
    }
    return uploadedPaths;
  }

  async function uploadAndDistributeForTaggedMuses(
    tempId: string,
    convId: string,
    taggedMuses: { ref: string }[],
    files: File[],
  ): Promise<Record<string, string[]> | null> {
    const firstRecipient = taggedMuses[0]?.ref;
    if (!firstRecipient) return {};
    const firstPaths = await uploadAttachedFiles(tempId, convId, firstRecipient, files);
    if (!firstPaths) return null;

    const byRecipient: Record<string, string[]> = {
      [firstRecipient]: firstPaths,
    };
    const otherRecipients = taggedMuses.slice(1).map((m) => m.ref);
    if (otherRecipients.length > 0 && firstPaths.length > 0) {
      const dist = await distributeGatewayFiles({
        threadId: uploadThreadId,
        sourcePaths: firstPaths,
        targetRecipients: otherRecipients,
      });
      if (dist.error) {
        markOptimisticFailed(
          tempId,
          convId,
          t("res.uploadErr", {
            name: files[0]?.name ?? "files",
            err: dist.error,
          }),
        );
        return null;
      }
      for (const [rec, paths] of Object.entries(dist.paths_by_recipient)) {
        byRecipient[rec] = paths;
      }
    }
    return byRecipient;
  }

  async function dispatchConvSend(
    tempId: string,
    convId: string,
    action: RelayMessageAction,
    params: MessageParams,
    files: File[],
    priorSnapshot: UnifiedItem[],
  ) {
    const rawPrompt = params.prompt ?? "";
    const activeReplyTo = params.reply_to;
    const mentionRoster = [...museParticipants, ...museMentionParticipants].map((p) => p.name);
    const spans = parseMentionSpans(rawPrompt, mentionRoster);
    const activeMuses = nativeRoom ? museParticipants : museParticipants.filter((p) => museByRef.has(p.ref));
    const hasAll = spans.some((s) => s.all);
    const replyRecipient = replyMuseRecipient(activeReplyTo?.message_id)?.toLowerCase();
    const taggedMuses = hasAll
      ? activeMuses
      : activeMuses.filter((p) =>
          p.ref.toLowerCase() === replyRecipient || spans.some((s) => !s.all && (
            s.name.toLowerCase() === p.name.toLowerCase() ||
            museMentionParticipants.some(target => target.ref === p.ref && target.name.toLowerCase() === s.name.toLowerCase())
          )),
        );
    const hasMuseTag = taggedMuses.length > 0;

    const route = resolveConvSendRoute({
      mode: conversation.mode,
      deskGroup,
      hasMuseTag,
      openaiParticipantCount: openaiParticipants.length,
    });

    if (nativeRoom && conversation.group_id && (openaiParticipants.length === 0 || hasMuseTag)) {
      const paths = await uploadAttachedFiles(tempId, convId, "owner", files);
      if (!paths) return;
      const { error } = await sendM4aGroupMessage({
        groupId: conversation.group_id,
        prompt: rawPrompt,
        paths,
        replyTo: activeReplyTo,
        requestId: tempId,
      });
      if (convIdRef.current !== convId) return;
      if (error) {
        markOptimisticFailed(tempId, convId, error);
        return;
      }
      setOptimisticSends((cur) => cur.map((item) =>
        item.tempId === tempId ? { ...item, status: "pending", uploadingCount: undefined } : item,
      ));
      await load();
      props.onMessageSent?.();
      return;
    }

    // 1. Pure single Muse mode (supports Chat, Image, Video + thread_id = conversation.id)
    if (route === "muse_single") {
      if (!singleMuseRef) {
        markOptimisticFailed(tempId, convId, t("convRoom.noMuseErr"));
        return;
      }
      if (!singleMuseAlive) {
        markOptimisticFailed(
          tempId,
          convId,
          t("convRoom.museDeletedErr", { name: singleMuseName }),
        );
        return;
      }

      let finalParams: MessageParams = { ...params, thread_id: convId };
      if (files.length > 0) {
        const uploadedPaths = await uploadAttachedFiles(tempId, convId, singleMuseRef, files);
        if (!uploadedPaths) return;
        finalParams = {
          ...finalParams,
          reference_file_paths: [
            ...(finalParams.reference_file_paths ?? []),
            ...uploadedPaths,
          ],
        };
      }

      const { data, error } = await sendMessage({
        recipient: singleMuseRef,
        action,
        params: finalParams,
        clientRequestId: tempId,
      });
      if (convIdRef.current !== convId) return;
      if (error) {
        markOptimisticFailed(tempId, convId, error);
        return;
      }

      setOptimisticSends((cur) =>
        cur.map((item) =>
          item.tempId === tempId
            ? {
                ...item,
                status: "pending",
                uploadingCount: undefined,
                error: undefined,
                finalPrompt: finalParams.prompt,
                messageId: data?.message_id,
              }
            : item,
        ),
      );
      await load();
      props.onMessageSent?.();
      return;
    }

    // Desk group messages go directly to the project group, including untagged text.
    if (route === "group") {
      if (!conversation.group_id) {
        markOptimisticFailed(tempId, convId, t("convRoom.noGroupErr"));
        return;
      }
      if (!deskGroup && activeGroupMuseCount === 0) {
        markOptimisticFailed(tempId, convId, t("convRoom.allGroupMusesDeletedErr"));
        return;
      }

      let ownerPaths: string[] = [];
      let byRecipient: Record<string, string[]> | undefined;
      if (files.length > 0) {
        if (hasMuseTag) {
          const distMap = await uploadAndDistributeForTaggedMuses(
            tempId,
            convId,
            taggedMuses,
            files,
          );
          if (!distMap) return;
          byRecipient = distMap;
        } else {
          const uploaded = await uploadAttachedFiles(tempId, convId, "owner", files);
          if (!uploaded) return;
          ownerPaths = uploaded;
        }
      }

      const { error } = await sendGroupMessage({
        groupId: conversation.group_id,
        prompt: rawPrompt,
        ownerName: ownerDisplayName,
        referenceFilePaths: !hasMuseTag && ownerPaths.length > 0 ? ownerPaths : undefined,
        referenceFilePathsByRecipient: hasMuseTag ? byRecipient : undefined,
        replyTo: activeReplyTo,
      });
      if (convIdRef.current !== convId) return;
      if (error) {
        markOptimisticFailed(tempId, convId, error);
        return;
      }
      setOptimisticSends((cur) =>
        cur.map((item) =>
          item.tempId === tempId
            ? { ...item, status: "pending", uploadingCount: undefined, error: undefined }
            : item,
        ),
      );
      await load();
      props.onMessageSent?.();
      return;
    }

    // 3. Mixed mode when Muse(s) are explicitly @tagged: send ONLY to tagged Muse(s)
    if (route === "mixed_muse") {
      if (conversation.group_id) {
        let byRecipient: Record<string, string[]> | undefined;
        if (files.length > 0) {
          const distMap = await uploadAndDistributeForTaggedMuses(
            tempId,
            convId,
            taggedMuses,
            files,
          );
          if (!distMap) return;
          byRecipient = distMap;
        }
        const { error: gErr } = await sendGroupMessage({
          groupId: conversation.group_id,
          prompt: rawPrompt,
          ownerName: ownerDisplayName,
          referenceFilePathsByRecipient: byRecipient,
          replyTo: activeReplyTo,
        });
        if (convIdRef.current !== convId) return;
        if (gErr) {
          markOptimisticFailed(tempId, convId, gErr);
          return;
        }
        setOptimisticSends((cur) =>
          cur.map((item) =>
            item.tempId === tempId
              ? { ...item, status: "pending", uploadingCount: undefined, error: undefined }
              : item,
          ),
        );
        await load();
        props.onMessageSent?.();
        return;
      }

      // Legacy mixed without group_id (1 Muse)
      if (!singleMuseRef || !singleMuseAlive) {
        markOptimisticFailed(
          tempId,
          convId,
          t("convRoom.museDeletedErr", { name: singleMuseName }),
        );
        return;
      }
      let uploadedRefs: string[] = [];
      if (files.length > 0) {
        const uploaded = await uploadAttachedFiles(tempId, convId, singleMuseRef, files);
        if (!uploaded) return;
        uploadedRefs = uploaded;
      }
      const { data, error: mErr } = await sendMessage({
        recipient: singleMuseRef,
        action: "chat",
        params: {
          prompt: rawPrompt,
          thread_id: convId,
          resource_type: "auto",
          output_format: "auto",
          ...(uploadedRefs.length > 0 ? { reference_file_paths: uploadedRefs } : {}),
          ...(activeReplyTo ? { reply_to: activeReplyTo } : {}),
        },
      });
      if (convIdRef.current !== convId) return;
      if (mErr) {
        markOptimisticFailed(tempId, convId, mErr);
        return;
      }
      setOptimisticSends((cur) =>
        cur.map((item) =>
          item.tempId === tempId
            ? {
                ...item,
                status: "pending",
                uploadingCount: undefined,
                error: undefined,
                finalPrompt: rawPrompt,
                messageId: data?.message_id,
              }
            : item,
        ),
      );
      await load();
      props.onMessageSent?.();
      return;
    }

    // 4. OpenAI mode OR Mixed mode without @Muse tag: upload to owner folder,
    // persist owner message, optionally record to group timeline, then dispatch OpenAI.
    let ownerPaths: string[] = [];
    if (files.length > 0) {
      const uploaded = await uploadAttachedFiles(tempId, convId, "owner", files);
      if (!uploaded) return;
      ownerPaths = uploaded;
    }

    const { data: savedOwner, error: ownerErr } = await insertOpenAIMessage({
      conversation_id: convId,
      role: "owner",
      agent_ref: null,
      agent_name: ownerDisplayName,
      content: rawPrompt,
      file_paths: ownerPaths,
      reply_to: activeReplyTo ?? null,
      status: "done",
    });
    if (convIdRef.current !== convId) return;
    if (ownerErr) {
      markOptimisticFailed(tempId, convId, ownerErr);
      return;
    }

    setOptimisticSends((cur) => cur.filter((item) => item.tempId !== tempId));
    if (savedOwner) {
      setOpenaiMsgs((cur) => [...cur, savedOwner]);
    }
    forceScrollRef.current = true;

    // Record-only group post so Muses see the owner message & attachments in group.history
    if (
      (conversation.mode === "mixed" ||
        (conversation.mode === "muse_group" && openaiParticipants.length > 0)) &&
      conversation.group_id
    ) {
      if (activeGroupMuseCount === 0) {
        toast(t("convRoom.skipDeletedGroup"));
      } else {
        const { error: gErr } = nativeRoom
          ? await sendM4aGroupMessage({
              groupId: conversation.group_id, prompt: rawPrompt, paths: ownerPaths,
              replyTo: activeReplyTo, recordOnly: true, requestId: tempId,
            })
          : await sendGroupMessage({
              groupId: conversation.group_id, prompt: rawPrompt, ownerName: ownerDisplayName,
              referenceFilePaths: ownerPaths.length > 0 ? ownerPaths : undefined, replyTo: activeReplyTo,
            });
        if (gErr) toast(t("convRoom.sendGroupErr", { err: gErr }));
      }
      props.onMessageSent?.();
      void load();
    }

    // Dispatch OpenAI side in background
    void dispatchOpenAI(rawPrompt, priorSnapshot, ownerPaths, activeReplyTo, savedOwner?.id);
  }

  function startReply(
    sender: string,
    rawText: string,
    messageId?: string,
    fileCount = 0,
  ) {
    const fallbackText =
      fileCount > 0 ? t("res.attachedFiles", { count: fileCount }) : undefined;
    setReplyTo(buildReplyToMeta(sender, rawText, { messageId, fallbackText }));
    setReplyFocusTick((n) => n + 1);
  }

  async function handleToggleProductionManager() {
    const prodId = conversation.production_project_id;
    if (!prodId || managerBusy) return;
    const isRunning = managerStatus === "running";
    const action = isRunning ? "stop" : "start";
    setManagerBusy(true);
    try {
      const res = await controlCinemaManager(prodId, action);
      if (res.error) {
        toast(res.error);
        return;
      }
      setManagerStatus(res.manager?.status ?? (isRunning ? "paused" : "running"));
      toast(
        action === "start"
          ? t("studio.managerStartedToast", { name: conversation.title })
          : t("studio.managerStoppedToast", { name: conversation.title }),
      );
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
      props.onConversationUpdated?.();
    } finally {
      setManagerBusy(false);
    }
  }

  async function handleApproveQaMessage(messageId: string) {
    const prodId = conversation.production_project_id;
    if (!prodId || approvingMsgIds.has(messageId)) return;
    setApprovingMsgIds((cur) => new Set(cur).add(messageId));
    try {
      const res = await approveCinemaMessage(prodId, messageId);
      if (res.error || !res.ok) {
        toast(t("common.errorPrefix", { err: res.error ?? t("api.failed") }));
        return;
      }
      toast(t("convRoom.approvedToast"));
      window.dispatchEvent(new Event("cinemaflow:conversation-updated"));
      void load();
      props.onMessageSent?.();
    } finally {
      setApprovingMsgIds((cur) => {
        const next = new Set(cur);
        next.delete(messageId);
        return next;
      });
    }
  }

  const handleAskProgress = useCallback(
    async (messageId: string) => {
      if (progressProbes[messageId]?.loading) return;
      const targetConvId = conversation.id;
      const targetEpoch = roomEpochRef.current;
      setProgressProbes((cur) => ({ ...cur, [messageId]: { loading: true } }));
      const result = await askMessageProgress(messageId);
      if (convIdRef.current !== targetConvId || roomEpochRef.current !== targetEpoch) {
        return;
      }
      setProgressProbes((cur) => ({
        ...cur,
        [messageId]: { loading: false, result },
      }));
    },
    [conversation.id, progressProbes],
  );

  function handleSend(action: RelayMessageAction, params: MessageParams, files: File[]) {
    if (transportReadOnly) return;
    if (conversation.group_id && /cinemaflow/i.test(params.prompt ?? "")) {
      const errMsg = t("convRoom.cinemaFlowBannedErr");
      setGroupSendError(errMsg);
      toast(errMsg);
      return;
    }
    if (groupSendError) setGroupSendError("");
    const trimmedPrompt = (params.prompt ?? "").trim();
    if (
      conversation.mode === "muse_single" &&
      singleMuseRef &&
      (action === "chat" || action === "command") &&
      files.length === 0 &&
      (trimmedPrompt === "/usage" || trimmedPrompt === "/version" || trimmedPrompt === "/watcher")
    ) {
      const cmd = trimmedPrompt.slice(1) as "usage" | "version" | "watcher";
      const targetConvId = conversation.id;
      const targetMuseRef = singleMuseRef;
      void (async () => {
        const { error } =
          cmd === "version"
            ? await sendVersionRequest(targetMuseRef)
            : cmd === "watcher"
              ? await sendWatcherRequest(targetMuseRef)
              : await sendUsageRequest(targetMuseRef);
        if (convIdRef.current !== targetConvId) return;
        if (error) {
          toast(t("common.errorPrefix", { err: error }));
          return;
        }
        toast(
          t(
            cmd === "version"
              ? "version.sent"
              : cmd === "watcher"
                ? "watcher.sent"
                : "usage.sent",
          ),
        );
        window.setTimeout(() => {
          if (convIdRef.current === targetConvId) void load();
        }, 12_000);
      })();
      return;
    }

    const tempId = newUuid();
    const sentAt = Date.now();
    const prompt = params.prompt ?? "";
    const priorSnapshot = [...unifiedItems];
    forceScrollRef.current = true;
    setOptimisticSends((cur) => [
      ...cur,
      {
        tempId,
        action,
        params,
        prompt,
        files,
        sentAt,
        status: "sending",
        uploadingCount: files.length > 0 ? files.length : undefined,
        priorSnapshot,
      },
    ]);
    void dispatchConvSend(tempId, conversation.id, action, params, files, priorSnapshot);
  }

  function retrySend(tempId: string) {
    const target = optimisticSends.find((o) => o.tempId === tempId);
    if (!target || target.status !== "failed") return;
    const retriedAt = Date.now();
    setOptimisticSends((cur) =>
      cur.map((item) =>
        item.tempId === tempId
          ? {
              ...item,
              sentAt: retriedAt,
              status: "sending",
              error: undefined,
              uploadingCount: item.files.length > 0 ? item.files.length : undefined,
            }
          : item,
      ),
    );
    void dispatchConvSend(
      tempId,
      conversation.id,
      target.action,
      target.params,
      target.files,
      target.priorSnapshot,
    );
  }

  async function handleConfirmDelete() {
    if (deleting) return;
    setDeleting(true);
    setDelError("");
    const err = await deleteConversation(conversation.id, conversation.group_id);
    setDeleting(false);
    if (err) {
      setDelError(t("convRoom.delErr", { err }));
      return;
    }
    toast(t("convRoom.delToast"));
    setConfirmDelete(false);
    props.onConversationDeleted(project.id, conversation.id);
  }

  function hasFilePayload(e: DragEvent<HTMLElement>): boolean {
    return Array.from(e.dataTransfer?.types ?? []).includes("Files");
  }

  function handleDragEnter(e: DragEvent<HTMLElement>) {
    if (!canAttach || !hasFilePayload(e)) return;
    e.preventDefault();
    dragDepthRef.current++;
    setIsDragging(true);
  }

  function handleDragOver(e: DragEvent<HTMLElement>) {
    if (!canAttach || !hasFilePayload(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }

  function handleDragLeave(e: DragEvent<HTMLElement>) {
    if (!canAttach) return;
    if (dragDepthRef.current > 0) dragDepthRef.current--;
    if (dragDepthRef.current === 0 || !e.currentTarget.contains(e.relatedTarget as Node | null)) {
      dragDepthRef.current = 0;
      setIsDragging(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLElement>) {
    if (!canAttach || !hasFilePayload(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const dropped = Array.from(e.dataTransfer.files ?? []);
    if (dropped.length === 0) return;
    const { files, rejectedLarge, overflowCount } = mergeAttachmentFiles(
      attachedFiles,
      dropped,
      MAX_ATTACH_FILES,
    );
    setAttachedFiles(files);
    if (rejectedLarge.length > 0) {
      toast(t("composer.fileSizeErr", { name: rejectedLarge[0].name }));
    } else if (overflowCount > 0) {
      toast(t("composer.maxFilesErr", { max: MAX_ATTACH_FILES }));
    }
  }

  const showSkeleton =
    loading && unifiedItems.length === 0 && inflightOai.length === 0 && !loadError;
  const hasContent = unifiedItems.length > 0 || inflightOai.length > 0;
  const hasStarted =
    unifiedItems.length > 0 || inflightOai.length > 0 || optimisticSends.length > 0;
  const showSysPromptPanel =
    conversation.group_id !== null ||
    conversation.mode === "openai" ||
    conversation.mode === "mixed";
  const effectiveSysPrompt = conversation.group_id ? groupRules : convSystemPrompt;
  const canEditSysPrompt = showSysPromptPanel && !hasStarted && !loading;

  useEffect(() => {
    if (hasStarted && editingSysPrompt) {
      setEditingSysPrompt(false);
    }
  }, [hasStarted, editingSysPrompt]);

  function openSysPromptEditor() {
    if (!canEditSysPrompt) return;
    setSysPromptDraft(effectiveSysPrompt ?? "");
    setSysPromptErr("");
    setRulesOpen(true);
    setEditingSysPrompt(true);
  }

  function handleResetDefaultSysPrompt() {
    if (conversation.group_id) {
      const museNames = museParticipants.map((p) => museByRef.get(p.ref)?.name ?? p.name);
      const externalNames = openaiParticipants.map((p) => oaiByRef.get(p.ref)?.name ?? p.name);
      setSysPromptDraft(
        buildDefaultGroupRulesTemplate(
          conversation.title.slice(0, 64),
          museNames,
          externalNames,
        ),
      );
    } else {
      setSysPromptDraft("");
    }
    setSysPromptErr("");
  }

  async function handleSaveSysPrompt() {
    if (savingSysPrompt || !canEditSysPrompt) return;
    setSavingSysPrompt(true);
    setSysPromptErr("");
    const trimmed = sysPromptDraft.trim();
    const nextValue = trimmed.length > 0 ? trimmed : null;
    const err = conversation.group_id
      ? await updateGroupRules(conversation.group_id, nextValue)
      : await updateConversationSystemPrompt(conversation.id, nextValue);
    setSavingSysPrompt(false);
    if (err) {
      setSysPromptErr(t("group.systemPromptSaveErr", { err }));
      return;
    }
    if (conversation.group_id) {
      setGroupRules(nextValue);
    } else {
      setConvSystemPrompt(nextValue);
      props.onConversationUpdated?.();
    }
    setEditingSysPrompt(false);
    toast(t("group.systemPromptSaved"));
  }

  return (
    <section
      className={`room-pane fade${embedded ? " is-embedded" : ""}`}
      aria-label={t("convRoom.aria", { title: conversation.title })}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragging && canAttach && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <PaperclipIcon size={24} />
            <strong>{t("res.dropTitle")}</strong>
            <span>{t("res.dropSub")}</span>
          </div>
        </div>
      )}

      <div className="pane-head conv-pane-head">
        {/* Single slim row — owner's goal is a LOW header: title + member
            roster share one line (chips scroll horizontally on overflow),
            the project/mode/updated subtitle lives in the title tooltip, and
            the action cluster stays pinned right. */}
        {rename.editing ? (
          <ConversationRenameInline
            draft={rename.draft}
            saving={rename.saving}
            error={rename.error}
            onDraftChange={rename.updateDraft}
            onSave={() => void rename.save()}
            onCancel={rename.cancel}
          />
        ) : (
          <div className="conv-title-wrap">
            <h2
              title={`${conversation.title} — ${project.name} · ${t(MODE_KEY[conversation.mode])} · ${
                loadError
                  ? t("museRoom.loadErr", { err: loadError })
                  : updatedAt
                    ? t("ov.updated", { time: `${fmtClock(updatedAt, lang)} · ${fmtRelativeAge(updatedAt.toISOString(), lang, now)}` })
                    : t("ov.loading")
              }`}
            >
              <MarqueeText text={conversation.title} />
            </h2>
            {!embedded && (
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
        <div
          className="members-chips members-chips-inline"
          role="list"
          aria-label={t("insp.participants", { count: conversation.participants.length })}
        >
          {conversation.participants.map((p, idx) => {
            const liveMuse = p.kind === "muse" ? museByRef.get(p.ref) : undefined;
            const liveOai = p.kind === "openai" ? oaiByRef.get(p.ref) : undefined;
            const m4aMember = nativeRoom && p.kind === "muse";
            const m4aAccount = m4aMember ? m4aByRef.get(p.ref) : undefined;
            const liveName = p.kind === "muse" && m4aMember ? p.name : liveMuse?.name ?? liveOai?.name ?? p.name;
            const deleted = m4aMember
              ? Boolean(projectM4aAccounts?.length && !m4aAccount)
              : !liveMuse && !liveOai;
            const subtitle =
              p.kind === "muse"
                ? museEmailOf(liveMuse, hideMuseEmail)
                : liveOai?.model?.trim() || null;
            return (
              <span
                key={`${p.kind}:${p.ref}`}
                role="listitem"
                className={`member-chip${deleted ? " deleted" : ""}`}
                title={deleted ? t("convRoom.deletedFromAdmin") : subtitle ?? undefined}
              >
                {m4aMember && resolveM4aAvatarUrl(m4aAccount?.avatar) ? (
                  <Muse4aiAvatar alias={liveName} avatar={m4aAccount?.avatar} size={18} />
                ) : (
                  <i style={{ background: memberDotColor(idx) }} />
                )}
                <span className="member-chip-main">
                  <span className="member-chip-top">
                    <span className="member-chip-name">{liveName}</span>
                    <span className={`agent-kind-tag ${p.kind}`}>
                      {m4aMember ? "Muse4AI" : p.kind === "muse" ? "Muse" : isImageAgent(liveOai) ? x("image") : "OpenAI"}
                    </span>
                    {deleted && <span className="deleted-note">{t("convRoom.deletedTag")}</span>}
                  </span>
                </span>
              </span>
            );
          })}
        </div>
        <span className="grow" />
        {/* v9 compact usage quota bar — direct muse channel only. */}
        {conversation.mode === "muse_single" && (
          <UsageBar
            compact
            report={usageReports.get(singleMuseRef.toLowerCase()) ?? null}
          />
        )}
        <div className="pane-actions">
          {conversation.production_project_id && conversation.production_manager_enabled && (
            <button
              type="button"
              className={`btn-sm conv-manager-btn ${managerStatus === "running" ? "btn-danger" : "btn"}`}
              disabled={managerBusy}
              onClick={() => void handleToggleProductionManager()}
              title={managerStatus === "running" ? t("cf.managerStopBtn") : t("cf.managerStartBtn")}
              aria-label={managerStatus === "running" ? t("cf.managerStopBtn") : t("cf.managerStartBtn")}
            >
              {managerStatus === "running" ? <StopIcon size={13} /> : <PlayIcon size={13} />}
              <span>{managerStatus === "running" ? t("cf.managerStopBtn") : t("cf.managerStartBtn")}</span>
            </button>
          )}
          {conversation.production_project_id && (
            <NavigationLink
              room={{
                kind: "studio",
                toolId: conversation.production_tool_id || "cinemaflow",
                projectId: conversation.production_project_id,
              }}
              className="btn-ghost btn-sm conv-open-canvas-btn"
              title={t("convRoom.openCanvasTitle")}
            >
              <LayersIcon size={14} />
              <span className="conv-open-canvas-label">{t("convRoom.openCanvas")}</span>
            </NavigationLink>
          )}
          {m4aMembershipAllowed && projectM4aAccounts && (museParticipants.length > 0 || projectM4aAccounts.length > 0) && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => setM4aMembersOpen(true)}>
              {lang === "vi" ? "Thành viên M4A" : "M4A members"}
            </button>
          )}
          <button type="button" className="btn-ghost btn-icon-only" title={x("manage")} aria-label={x("manage")} onClick={() => setImageMembersOpen(true)}><ImageIcon size={14} /></button>
          {!embedded && (
            <button
              type="button"
              className="btn-ghost btn-icon-only danger-text"
              onClick={() => {
                setDelError("");
                setConfirmDelete(true);
              }}
              title={t("convRoom.deleteTitle")}
              aria-label={t("convRoom.deleteTitle")}
            >
              <TrashIcon size={14} />
            </button>
          )}
          <button
            type="button"
            className="btn-ghost btn-icon-only"
            onClick={load}
            title={t("common.refresh")}
            aria-label={t("common.refresh")}
          >
            <RefreshIcon size={14} />
          </button>
          {!embedded && (
            <button
              type="button"
              className={`btn-ghost btn-icon-only btn-inspector-toggle${props.inspectorOpen ? " active" : ""}`}
              onClick={props.onToggleInspector}
              aria-pressed={props.inspectorOpen}
              title={t("convRoom.toggleDetailsTitle")}
              aria-label={t("convRoom.toggleDetailsTitle")}
            >
              <PanelRightIcon size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="thread-wrap">
        <div
          className="thread"
          ref={threadRef}
          onScroll={handleScroll}
          aria-live="polite"
        >
          <div className="thread-content" ref={threadContentRef}>
          {showSkeleton && (
            <div className="thread-skeleton" aria-label={t("museRoom.loadingAria")}>
              <div className="skel-bubble owner" />
              <div className="skel-bubble muse" />
              <div className="skel-bubble owner short" />
            </div>
          )}

          {!loading && !hasContent && !loadError && (
            <div className="thread-empty">{t("convRoom.empty")}</div>
          )}

          {showSysPromptPanel && (!hasStarted || Boolean(effectiveSysPrompt)) && (
            <div className="group-sysprompt">
              <div className="group-sysprompt-head">
                <button
                  type="button"
                  className="group-sysprompt-toggle"
                  aria-expanded={rulesOpen}
                  aria-label={t("group.systemPromptAria")}
                  onClick={() => setRulesOpen((v) => !v)}
                >
                  <span className="group-sysprompt-label">{t("group.systemPromptLabel")}</span>
                  <span className="group-sysprompt-hint">
                    {effectiveSysPrompt
                      ? t("group.systemPromptHint")
                      : t("group.systemPromptEmptyHint")}
                  </span>
                  <ChevronDownIcon
                    size={13}
                    className={`opt-chevron${rulesOpen ? " open" : ""}`}
                  />
                </button>
                {canEditSysPrompt && !editingSysPrompt && (
                  <div className="group-sysprompt-head-actions">
                    <button
                      type="button"
                      className="btn-quiet btn-sm group-sysprompt-edit-btn"
                      onClick={openSysPromptEditor}
                    >
                      <EditIcon size={12} />
                      <span>{t("group.systemPromptEdit")}</span>
                    </button>
                  </div>
                )}
              </div>
              {rulesOpen && (
                editingSysPrompt && canEditSysPrompt ? (
                  <div className="group-sysprompt-editor">
                    <textarea
                      rows={5}
                      value={sysPromptDraft}
                      disabled={savingSysPrompt}
                      placeholder={t("group.systemPromptPlaceholder")}
                      aria-label={t("group.systemPromptLabel")}
                      onChange={(e) => setSysPromptDraft(e.target.value)}
                    />
                    <ErrorMsg text={sysPromptErr} />
                    <div className="group-sysprompt-editor-actions">
                      <button
                        type="button"
                        className={`btn btn-sm${savingSysPrompt ? " is-loading" : ""}`}
                        disabled={savingSysPrompt}
                        onClick={() => void handleSaveSysPrompt()}
                      >
                        {savingSysPrompt ? t("common.saving") : t("common.save")}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={savingSysPrompt}
                        onClick={handleResetDefaultSysPrompt}
                      >
                        {t("group.systemPromptResetDefault")}
                      </button>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        disabled={savingSysPrompt}
                        onClick={() => {
                          setEditingSysPrompt(false);
                          setSysPromptErr("");
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  </div>
                ) : effectiveSysPrompt ? (
                  <div className="group-sysprompt-body">{effectiveSysPrompt}</div>
                ) : (
                  <div className="group-sysprompt-body is-empty">
                    {t("group.systemPromptEmptyHint")}
                  </div>
                )
              )}
            </div>
          )}

          <ThreadHistoryBanner
            visible={unifiedItems.length > 0}
            loadingOlder={loadingOlder}
            olderError={olderError}
            hasMore={paginationMeta.hasMoreAny}
            onLoadOlder={() => void loadOlder()}
          />

          {imageCursor && <button type="button" className="btn-ghost btn-sm" disabled={loadingImageOlder} onClick={() => void loadOlderImages()}>{loadingImageOlder ? x("loading") : x("more")}</button>}
          <ErrorMsg text={imageError}/>
          {unifiedItems.map((it) => (
            <MessageBubble
              key={it.id}
              side={it.side}
              who={it.side === "muse" && it.who ? museDisplayName(it.who) : it.who}
              avatar={it.side === "muse" ? m4aAvatarFor(it.who) : undefined}
              headerBadge={it.notifyKind ? <NotifyKindBadge kind={it.notifyKind} /> : undefined}
              dotColor={it.dotColor}
              state={it.state}
              failed={it.failed}
              timeLabel={it.timeLabel || undefined}
              timeTitle={it.timeTitle}
              timeIso={it.timeIso}
              copyValue={it.copyValue}
              notes={it.notes}
              loadVerbose={conversation.group_id && it.messageId && !it.isTyping
                ? () => fetchMessageVerbose(conversation.id, it.messageId!)
                : undefined}
              replyTo={it.replyTo}
              onReply={
                !it.imageJob && !it.isTyping && !it.id.startsWith("opt-") && !it.retryTempId
                  ? () =>
                      startReply(
                        it.who && it.side === "muse" ? museDisplayName(it.who) : it.who ?? ownerDisplayName,
                        it.text || it.errorText || "",
                        it.messageId,
                        it.paths.length,
                      )
                  : undefined
              }
              onOwnerApprove={
                Boolean(conversation.group_id && conversation.is_production && conversation.production_project_id) &&
                it.isLlmAgent &&
                it.text.startsWith("QA ") && it.paths.length > 0 &&
                Boolean(it.messageId) &&
                !it.isTyping &&
                !it.failed &&
                !it.id.startsWith("opt-") &&
                !it.retryTempId
                  ? () => void handleApproveQaMessage(it.messageId!)
                  : undefined
              }
              onRetry={!transportReadOnly && it.retryTempId ? () => retrySend(it.retryTempId!) : undefined}
              footer={it.footer}
              statusText={it.statusText}
            >
              {it.imageJob && <ImageJobContent job={it.imageJob} onReference={referenceImage} onRefresh={() => void refreshImageJobs()} onRegenerate={job => {setImageMode(true); setImageSeed({version: Date.now(), agentId: imageAgents.some(a => a.id === job.agent_id) ? job.agent_id : "", paths: job.reference_file_paths ?? [], prompt: job.prompt, options: job.options, replace: true});}}/>}
              {!it.imageJob && (
                <ProgressTimeline
                  progress={it.progress}
                  mentionNames={bubbleMentionNames}
                  includeAll={showMentions}
                />
              )}
              {!it.imageJob && it.paths.length > 0 && <ResourceCards paths={it.paths} />}
              {it.refPaths && it.refPaths.length > 0 && (
                <>
                  <div className="statusline">{t("convRoom.handoffAssets")}</div>
                  <ResourceCards paths={it.refPaths} />
                </>
              )}
              {it.isTyping && pendingOpenAIText[it.id] ? (
                <div className="body" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {pendingOpenAIText[it.id]}
                </div>
              ) : it.isTyping ? (
                <>
                  <div
                    className="body typing-dots"
                    role="status"
                    aria-label={it.typingAria ?? t("convRoom.museTypingAria")}
                  >
                    <span />
                    <span />
                    <span />
                  </div>
                  {!transportReadOnly && it.canAskProgress && it.messageId && (
                    <AskProgressControl
                      messageId={it.messageId}
                      probeState={progressProbes[it.messageId]}
                      onAsk={(id) => void handleAskProgress(id)}
                    />
                  )}
                </>
              ) : it.errorText ? (
                <div className="body err">{it.errorText}</div>
              ) : it.text ? (
                it.isMarkdown ? (
                  <>
                    <MarkdownBody
                      text={it.text}
                      mentionNames={bubbleMentionNames}
                      includeAll={showMentions}
                    />
                    <UrlPreviews text={it.text} />
                  </>
                ) : (
                  <div className="body">{renderBubbleText(it.text)}</div>
                )
              ) : null}
              {it.attachedFileNames && it.attachedFileNames.length > 0 && (
                <div className="statusline">
                  {t("res.attachedFiles", { count: it.attachedFileNames.length })}:{" "}
                  {it.attachedFileNames.join(", ")}
                </div>
              )}
              {it.retryError && <div className="statusline err">{it.retryError}</div>}
              {it.extraLine && <div className="statusline">{it.extraLine}</div>}
              {it.projectSlot && (() => {
                const ps = it.projectSlot;
                const actionKey = `${ps.job.id}:${ps.slot.index}`;
                const busy = Boolean(slotActionPending[actionKey]);
                const actionErr = slotActionErrors[actionKey];
                return (
                  <div className="conv-project-slot-controls" data-slot-status={ps.status} data-slot-state={ps.state ?? ""}>
                    <div className="conv-project-slot-actions" style={{ display: "flex", gap: "6px", marginTop: "6px" }}>
                      {ps.status === "needs_review" && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busy}
                          onClick={() => void handleProjectSlotResubmit(ps.projectId, ps.job.id, ps.slot.index)}
                        >
                          {t("cf.jobSlotResubmit")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-ghost btn-sm danger-text"
                        disabled={busy}
                        onClick={() => void handleProjectSlotCancel(ps.projectId, ps.job.id, ps.slot.index)}
                      >
                        {t("cf.jobSlotCancelRemote")}
                      </button>
                    </div>
                    {actionErr && <div className="statusline err">{actionErr}</div>}
                  </div>
                );
              })()}
            </MessageBubble>
          ))}

          {inflightOai.map((inf) => (
            <MessageBubble
              key={`inflight-${inf.reqId}`}
              side="muse"
              who={inf.name}
              dotColor={participantColorMap.get(`openai:${inf.ref}`) ?? "var(--color-busy)"}
              state="processing"
              timeLabel={fmtTime(inf.startedAt, lang)}
              timeTitle={fmtFullTime(inf.startedAt, lang)}
              timeIso={inf.startedAt}
              statusText={t("convRoom.thinking", { name: inf.name })}
            >
              {inf.streamedText ? (
                <div className="body" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {inf.streamedText}
                </div>
              ) : (
                <div className="body typing-dots" role="status" aria-label={t("convRoom.generatingAria")}>
                  <span />
                  <span />
                  <span />
                </div>
              )}
            </MessageBubble>
          ))}
          </div>
        </div>

        {!isNearBottom && hasContent && (
          <button
            type="button"
            className="scroll-bottom-btn"
            onClick={() => scrollToBottom(true)}
            aria-label={t("museRoom.scrollBottomAria")}
          >
            <ArrowDownIcon size={14} />
            <span>{t("museRoom.scrollBottom")}</span>
          </button>
        )}
      </div>

      {hasChatParticipants && imageAgents.length > 0 && <div className="image-compose-modes" role="group" aria-label={x("operation")}>
        {hasChatParticipants && <button type="button" className={`btn-ghost btn-sm${!showImageComposer ? " is-active" : ""}`} aria-pressed={!showImageComposer} onClick={() => setImageMode(false)}>{x("chat")}</button>}
        <button type="button" className={`btn-ghost btn-sm${showImageComposer ? " is-active" : ""}`} aria-pressed={showImageComposer} onClick={() => setImageMode(true)}>{x("generate")}</button>
      </div>}
      {imageAgents.length > 0 && <div className="image-composer-slot" hidden={!showImageComposer}><ImageComposer key={conversation.id} conversation={conversation} agents={imageAgents} seed={imageSeed} onSubmitted={job => {mergeImageJobs([job]); props.onMessageSent?.(); props.onThreadActivity?.(); forceScrollRef.current = true;}}/></div>}
      {groupSendError && <ErrorMsg text={groupSendError} />}
      {transportReadOnly && <p className="muted m4a-history-note">
        {lang === "vi" ? "Chỉ đọc lịch sử kênh này. Mở kênh trực tiếp để chat qua Muse4AI."
          : "This channel shows chat history. Use a direct channel to chat through Muse4AI."}
      </p>}
      <Composer
        hidden={showImageComposer || !hasChatParticipants}
        compact={embedded}
        slashCommands={conversation.mode === "muse_single" && !deskGroup}
        placeholder={lang === "vi" ? "Nhắn tin…" : "Message…"}
        onSend={handleSend}
        mediaModes={conversation.mode === "muse_single" && !deskGroup}
        hideThreadInput={conversation.mode === "muse_single" && !deskGroup}
        allowAttachments={canAttach}
        files={attachedFiles}
        onFilesChange={setAttachedFiles}
        mentionNames={composerMentionNames}
        // A reply already supplies its Muse target. Some native rooms also
        // route unaddressed messages without requiring a tag.
        requireMention={!replyingToMuse && !(nativeRoom && (museParticipants.length === 1 || conversation.production_project_id || conversation.desk_production_group)) && shouldRequireMention({
          mode: conversation.mode,
          deskGroup,
          openaiParticipantCount: openaiParticipants.length,
        })}
        replyTo={replyTo}
        onCancelReply={() => {
          setReplyTo(null);
        }}
        focusSignal={replyFocusTick}
      />
      {m4aMembersOpen && projectM4aAccounts && (
        <M4aRoomMembersDialog
          conversation={conversation}
          accounts={projectM4aAccounts}
          onClose={() => setM4aMembersOpen(false)}
          onSaved={(updated) => {
            setNativeConversation(updated);
            setM4aMembersOpen(false);
            props.onConversationUpdated?.();
          }}
        />
      )}
      {imageMembersOpen && <ImageMembersDialog conversation={conversation} agents={openaiAgents} onClose={() => setImageMembersOpen(false)} onSaved={(participants, revision) => {setImageMembership({id: conversation.id, participants, revision}); props.onConversationUpdated?.(); void refreshImageJobs();}}/>}

      {confirmDelete && (
        <Modal
          open
          onClose={() => setConfirmDelete(false)}
          labelledBy="room-del-conv-title"
        >
          <h2 id="room-del-conv-title">
            {t("convRoom.delModalTitle", { title: conversation.title })}
          </h2>
          <p className="lead">
            {t("convRoom.delModalBody")} <strong>{project.name}</strong>.
          </p>
          <ErrorMsg text={delError} />
          <div className="actions">
            <button
              type="button"
              className={`btn btn-danger${deleting ? " is-loading" : ""}`}
              disabled={deleting}
              onClick={handleConfirmDelete}
            >
              {deleting ? t("common.deleting") : t("convRoom.delConfirm")}
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setConfirmDelete(false)}
            >
              {t("common.keep")}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}


function M4aRoomMembersDialog(props: {
  conversation: Conversation;
  accounts: Muse4aiAccount[];
  onClose: () => void;
  onSaved: (conversation: Conversation) => void;
}) {
  const { lang, t } = useLang();
  const { conversation, accounts, onClose, onSaved } = props;
  const [selected, setSelected] = useState(() => new Set(
    conversation.m4a_group ? conversation.participants.filter(({ kind }) => kind === "muse").map(({ ref }) => ref) : [],
  ));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const accountIds = accounts.filter(({ id }) => selected.has(id)).map(({ id }) => id);

  return (
    <Modal open onClose={onClose} labelledBy="m4a-members-title">
      <h2 id="m4a-members-title">{lang === "vi" ? "Thành viên M4A" : "M4A members"}</h2>
      {!accounts.length && (
        <p className="hint">{lang === "vi" ? "Dự án chưa có tài khoản M4A khả dụng." : "This project has no available M4A accounts."}</p>
      )}
      <form onSubmit={async (event) => {
        event.preventDefault();
        if (saving || accountIds.length === 0) return;
        setSaving(true);
        setError("");
        const { data, error } = await setConversationM4aMembers(conversation.id, { account_ids: accountIds });
        setSaving(false);
        if (data) onSaved(data);
        else setError(error ?? t("api.failed"));
      }}>
        <div className="cinema-muse-grid">
          {accounts.map((account) => (
            <label key={account.id} className="cinema-muse-card">
              <input type="checkbox" checked={selected.has(account.id)} onChange={(event) => {
                const next = new Set(selected);
                if (event.target.checked) next.add(account.id);
                else next.delete(account.id);
                setSelected(next);
              }} />
              <span className="cinema-muse-info"><strong>{account.alias}</strong></span>
            </label>
          ))}
        </div>
        <ErrorMsg text={error} />
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={onClose}>{t("common.cancel")}</button>
          <button type="submit" className="btn" disabled={saving || accountIds.length === 0}>{t("common.save")}</button>
        </div>
      </form>
    </Modal>
  );
}
