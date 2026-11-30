import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createTool,
  deleteTool,
  fetchToolRuns,
  getDropboxThumb,
  listTools,
  retryToolRun,
  runTool,
  toolBuilderChat,
  updateTool,
  uploadFileToMuseDropbox,
} from "../../lib/api";
import { fileName, resourceKind } from "../../lib/dropbox";
import { fmtRelativeAge, fmtTime } from "../../lib/format";
import { tNow, useLang, type I18nKey } from "../../lib/i18n";
import type {
  Muse,
  OpenAIAgent,
  ToolDefinition,
  ToolRecord,
  ToolRunRecord,
  ToolStep,
  ToolStepKind,
} from "../../types";
import { MarkdownBody } from "../chat/MarkdownBody";
import { ResourceGallery } from "../chat/MessageBubble";
import {
  CopyIcon,
  DownloadIcon,
  EraserIcon,
  ImageIcon,
  PanelRightIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  ResourceKindIcon,
  SendIcon,
  TrashIcon,
  UploadIcon,
  VideoIcon,
  WandIcon,
  XIcon,
} from "../common/Icons";
import { ErrorMsg, Modal, copyText, toast } from "../common/ui";
import "./StudioView.css";

const BUILDER_DRAFT_KEY = "mr_studio_builder_draft";
const RUN_POLL_MS = 2500;

interface BuilderChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  tool?: ToolDefinition | null;
}

interface BuilderDraft {
  agentId: string;
  messages: BuilderChatMessage[];
}

interface UploadedRefItem {
  path: string;
  name: string;
}

type StudioMode = "builder" | "run";

function makeLocalId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function readBuilderDraft(): BuilderDraft {
  try {
    const raw = localStorage.getItem(BUILDER_DRAFT_KEY);
    if (!raw) return { agentId: "", messages: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { agentId: "", messages: [] };
    const obj = parsed as { agentId?: unknown; messages?: unknown };
    const agentId = typeof obj.agentId === "string" ? obj.agentId : "";
    const messages: BuilderChatMessage[] = Array.isArray(obj.messages)
      ? obj.messages
          .filter(
            (m): m is Record<string, unknown> =>
              Boolean(m) &&
              typeof m === "object" &&
              (m as Record<string, unknown>).role !== undefined &&
              typeof (m as Record<string, unknown>).content === "string",
          )
          .map((m) => ({
            id: typeof m.id === "string" ? m.id : makeLocalId(),
            role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
            content: String(m.content),
            tool:
              m.tool && typeof m.tool === "object" && !Array.isArray(m.tool)
                ? (m.tool as ToolDefinition)
                : null,
          }))
      : [];
    return { agentId, messages };
  } catch {
    return { agentId: "", messages: [] };
  }
}

function writeBuilderDraft(draft: BuilderDraft): void {
  try {
    localStorage.setItem(BUILDER_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // ignore storage quota errors
  }
}

function slugifyToolName(name: string): string {
  const clean = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "tool";
}

function downloadToolJson(def: ToolDefinition): string {
  const filename = `${slugifyToolName(def.name)}.json`;
  const blob = new Blob([JSON.stringify(def, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return filename;
}

function maxRefsForStep(step: ToolStep): number {
  return step.kind === "video" ? 2 : 4;
}

function requiredCapsForTool(def: ToolDefinition): { image: boolean; video: boolean } {
  let image = false;
  let video = false;
  for (const s of def.steps) {
    if (s.kind === "image") image = true;
    if (s.kind === "video") video = true;
  }
  return { image, video };
}

function initialParamValues(def: ToolDefinition): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of def.params) {
    if (p.default !== undefined) {
      out[p.key] = p.default;
    } else if (p.type === "select" && p.options && p.options.length > 0) {
      out[p.key] = p.options[0];
    } else {
      out[p.key] = "";
    }
  }
  return out;
}

const RUN_STATUS_CLASS: Record<ToolRunRecord["status"], string> = {
  queued: "pending",
  running: "processing",
  done: "done",
  failed: "failed",
};

const RUN_STATUS_KEY: Record<ToolRunRecord["status"], I18nKey> = {
  queued: "studio.statusQueued",
  running: "studio.statusRunning",
  done: "studio.statusDone",
  failed: "studio.statusFailed",
};

function RunStatusChip({ status }: { status: ToolRunRecord["status"] }) {
  const { t } = useLang();
  return <span className={`chip ${RUN_STATUS_CLASS[status]}`}>{t(RUN_STATUS_KEY[status])}</span>;
}

function StepKindPill({ kind }: { kind: ToolStepKind }) {
  const { t } = useLang();
  return (
    <span className={`studio-kind-pill kind-${kind}`}>
      {kind === "video" ? <VideoIcon size={11} /> : <ImageIcon size={11} />}
      <span>{kind === "video" ? t("studio.kindVideo") : t("studio.kindImage")}</span>
    </span>
  );
}

/** Lazy-loaded Dropbox thumbnail tile for a tool run step output. */
function StudioStepThumb({
  path,
  onOpen,
}: {
  path: string;
  onOpen: () => void;
}) {
  const { t } = useLang();
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const name = fileName(path);
  const kind = resourceKind(path);

  useEffect(() => {
    let cancelled = false;
    setThumbUrl(null);
    void getDropboxThumb(path).then((url) => {
      if (!cancelled) setThumbUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [path]);

  return (
    <button
      type="button"
      className="studio-thumb-btn"
      onClick={onOpen}
      title={name}
      aria-label={t("studio.openGalleryAria", { name })}
    >
      {thumbUrl ? (
        <img src={thumbUrl} alt={name} loading="lazy" />
      ) : (
        <div className="studio-thumb-fallback">
          <ResourceKindIcon path={path} size={20} />
          <span>{name}</span>
        </div>
      )}
      {kind === "video" && (
        <span className="studio-thumb-play" aria-hidden="true">
          <PlayIcon size={10} />
        </span>
      )}
    </button>
  );
}

/** Small thumbnail preview for uploaded reference images in the Run form. */
function RefUploadChip({
  item,
  onRemove,
}: {
  item: UploadedRefItem;
  onRemove: () => void;
}) {
  const { t } = useLang();
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getDropboxThumb(item.path).then((url) => {
      if (!cancelled) setThumbUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [item.path]);

  return (
    <span className="studio-ref-chip" title={item.path}>
      {thumbUrl ? (
        <img className="studio-ref-chip-thumb" src={thumbUrl} alt="" />
      ) : (
        <ResourceKindIcon path={item.path} size={14} />
      )}
      <span className="studio-ref-chip-name">{item.name}</span>
      <button
        type="button"
        className="studio-ref-remove"
        onClick={onRemove}
        aria-label={t("studio.removeRefAria", { name: item.name })}
      >
        <XIcon size={12} />
      </button>
    </span>
  );
}

function SchemaPreviewCard({
  definition,
  selectedTool,
  saving,
  onSaveNew,
  onUpdateSelected,
}: {
  definition: ToolDefinition;
  selectedTool: ToolRecord | null;
  saving: boolean;
  onSaveNew: () => void;
  onUpdateSelected: () => void;
}) {
  const { t } = useLang();

  return (
    <div className="studio-schema-card">
      <div className="studio-schema-head">
        <div>
          <span className="studio-schema-kicker">{t("studio.schemaPreviewTitle")}</span>
          <h4>{definition.name}</h4>
          {definition.description && (
            <p className="studio-schema-desc">{definition.description}</p>
          )}
        </div>
        <button
          type="button"
          className="btn-ghost btn-sm"
          onClick={() =>
            void copyText(JSON.stringify(definition, null, 2), t("studio.copiedJson"))
          }
        >
          <CopyIcon size={13} />
          <span>{t("studio.copyJson")}</span>
        </button>
      </div>

      <div className="studio-schema-section">
        <span className="studio-schema-section-label">
          {t("studio.paramsHeading", { count: definition.params.length })}
        </span>
        {definition.params.length === 0 ? (
          <span className="studio-ref-hint">{t("studio.noParams")}</span>
        ) : (
          <div className="studio-param-chips">
            {definition.params.map((p) => (
              <span key={p.key} className="studio-param-chip">
                <code>{`{${p.key}}`}</code>
                <span>{p.label}</span>
                <span className="studio-mini-badge">
                  {p.type === "select"
                    ? t("studio.paramTypeSelect")
                    : t("studio.paramTypeText")}
                </span>
                {p.required && (
                  <span className="studio-mini-badge req">{t("studio.paramRequired")}</span>
                )}
                {p.default !== undefined && p.default !== "" && (
                  <span className="studio-ref-hint">
                    {t("studio.paramDefault", { val: p.default })}
                  </span>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="studio-schema-section">
        <span className="studio-schema-section-label">
          {t("studio.stepsHeading", { count: definition.steps.length })}
        </span>
        <div className="studio-schema-steps">
          {definition.steps.map((s) => (
            <div key={s.id} className="studio-schema-step">
              <div className="studio-schema-step-row">
                <span className="studio-step-id">{s.id}</span>
                <StepKindPill kind={s.kind} />
                <span className="studio-schema-step-title">{s.title}</span>
                <span className="studio-mini-badge">{s.aspect_ratio}</span>
                {s.kind === "image" && s.count != null && (
                  <span className="studio-mini-badge">
                    {t("studio.stepCount", { count: s.count })}
                  </span>
                )}
                {s.kind === "video" && s.duration_seconds != null && (
                  <span className="studio-mini-badge">
                    {t("studio.stepDuration", { sec: s.duration_seconds })}
                  </span>
                )}
                {s.reference !== "none" && (
                  <span
                    className={`studio-mini-badge${s.reference === "required" ? " req" : ""}`}
                  >
                    {s.reference === "required"
                      ? t("studio.stepRefRequired")
                      : t("studio.stepRefOptional")}
                  </span>
                )}
                {s.from_steps.length > 0 && (
                  <span className="studio-mini-badge">
                    {t("studio.stepFrom", { steps: s.from_steps.join(", ") })}
                  </span>
                )}
              </div>
              <pre className="studio-prompt-preview">{s.prompt_template}</pre>
            </div>
          ))}
        </div>
      </div>

      <div className="studio-schema-actions">
        <button type="button" className="btn btn-sm" disabled={saving} onClick={onSaveNew}>
          <PlusIcon size={14} />
          <span>{saving ? t("studio.savingTool") : t("studio.saveTool")}</span>
        </button>
        {selectedTool && (
          <button
            type="button"
            className="btn-ghost btn-sm"
            disabled={saving}
            onClick={onUpdateSelected}
          >
            <span>{t("studio.updateTool")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function StudioView(props: {
  muses: Muse[];
  openaiAgents: OpenAIAgent[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenAgentsTab: () => void;
}) {
  const { muses, openaiAgents } = props;
  const { lang, t } = useLang();

  // ---- Tool library state ----
  const [tools, setTools] = useState<ToolRecord[]>([]);
  const [toolsLoading, setToolsLoading] = useState(true);
  const [toolsError, setToolsError] = useState("");
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [mode, setMode] = useState<StudioMode>("builder");

  // ---- Builder chat state (persisted in localStorage) ----
  const initialDraft = useMemo(() => readBuilderDraft(), []);
  const [builderAgentId, setBuilderAgentId] = useState<string>(initialDraft.agentId);
  const [chatMessages, setChatMessages] = useState<BuilderChatMessage[]>(
    initialDraft.messages,
  );
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState("");
  const [savingSchema, setSavingSchema] = useState(false);
  const chatStreamRef = useRef<HTMLDivElement | null>(null);

  // ---- Import / Delete modals ----
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState("");
  const [importing, setImporting] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ToolRecord | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  // ---- Run panel + history state ----
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [selectedRecipient, setSelectedRecipient] = useState("");
  const [refsByStep, setRefsByStep] = useState<Record<string, UploadedRefItem[]>>({});
  const [uploadingSteps, setUploadingSteps] = useState<Record<string, boolean>>({});
  const [runError, setRunError] = useState("");
  const [runningSubmit, setRunningSubmit] = useState(false);
  const [runs, setRuns] = useState<ToolRunRecord[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState("");
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  const [galleryState, setGalleryState] = useState<{
    paths: string[];
    index: number;
  } | null>(null);

  const selectedTool = useMemo(
    () => tools.find((tool) => tool.id === selectedToolId) ?? null,
    [tools, selectedToolId],
  );

  // Ensure builderAgentId always points to a valid registered OpenAI agent when available.
  useEffect(() => {
    if (openaiAgents.length === 0) return;
    setBuilderAgentId((cur) =>
      openaiAgents.some((a) => a.id === cur) ? cur : openaiAgents[0].id,
    );
  }, [openaiAgents]);

  // Persist builder chat draft locally.
  useEffect(() => {
    writeBuilderDraft({ agentId: builderAgentId, messages: chatMessages });
  }, [builderAgentId, chatMessages]);

  // Auto-scroll builder chat when new messages arrive.
  useEffect(() => {
    if (mode !== "builder") return;
    const el = chatStreamRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatMessages, chatSending, mode]);

  const loadTools = useCallback(async () => {
    setToolsLoading(true);
    const { tools: loaded, error } = await listTools();
    setToolsLoading(false);
    if (error) {
      setToolsError(error);
      return;
    }
    setToolsError("");
    setTools(loaded);
  }, []);

  useEffect(() => {
    void loadTools();
  }, [loadTools]);

  // Reset run form whenever selectedTool changes.
  useEffect(() => {
    if (!selectedTool) {
      setParamValues({});
      setRefsByStep({});
      setUploadingSteps({});
      setRunError("");
      setRuns([]);
      return;
    }
    setParamValues(initialParamValues(selectedTool.definition));
    setRefsByStep({});
    setUploadingSteps({});
    setRunError("");
  }, [selectedTool?.id]);

  // Filter muses capable of running all steps of the selected tool.
  const requiredCaps = useMemo(
    () =>
      selectedTool
        ? requiredCapsForTool(selectedTool.definition)
        : { image: false, video: false },
    [selectedTool],
  );

  const capableMuses = useMemo(
    () =>
      muses.filter(
        (m) =>
          (!requiredCaps.image || m.cap_image) && (!requiredCaps.video || m.cap_video),
      ),
    [muses, requiredCaps.image, requiredCaps.video],
  );

  useEffect(() => {
    if (capableMuses.length === 0) {
      setSelectedRecipient("");
      return;
    }
    setSelectedRecipient((cur) =>
      capableMuses.some((m) => m.recipient === cur) ? cur : capableMuses[0].recipient,
    );
  }, [capableMuses]);

  const museNameMap = useMemo(
    () => new Map(muses.map((m) => [m.recipient, m.name])),
    [muses],
  );

  const loadRunsForSelected = useCallback(
    async (toolId: string, showSpinner: boolean) => {
      if (showSpinner) setRunsLoading(true);
      const { runs: fetched, error } = await fetchToolRuns(toolId);
      if (showSpinner) setRunsLoading(false);
      if (error) {
        setRunsError(error);
        return;
      }
      setRunsError("");
      const sorted = [...fetched].sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
      );
      setRuns(sorted);
    },
    [],
  );

  // Load runs when selecting a tool.
  useEffect(() => {
    if (!selectedToolId) return;
    let cancelled = false;
    setRunsLoading(true);
    void fetchToolRuns(selectedToolId).then(({ runs: fetched, error }) => {
      if (cancelled) return;
      setRunsLoading(false);
      if (error) {
        setRunsError(error);
        return;
      }
      setRunsError("");
      const sorted = [...fetched].sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at),
      );
      setRuns(sorted);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedToolId]);

  const hasActiveRun = useMemo(
    () => runs.some((r) => r.status === "queued" || r.status === "running"),
    [runs],
  );

  // Poll every 2.5s while any run in the selected tool's history is active.
  useEffect(() => {
    if (!selectedToolId || !hasActiveRun) return;
    const timer = window.setInterval(() => {
      void loadRunsForSelected(selectedToolId, false);
    }, RUN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [selectedToolId, hasActiveRun, loadRunsForSelected]);

  function selectTool(tool: ToolRecord) {
    setSelectedToolId(tool.id);
    setMode("run");
  }

  async function sendBuilderMessage(overrideText?: string) {
    const text = (overrideText ?? chatInput).trim();
    if (!text || chatSending || !builderAgentId) return;
    setChatError("");
    const userMsg: BuilderChatMessage = {
      id: makeLocalId(),
      role: "user",
      content: text,
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    if (!overrideText) setChatInput("");
    setChatSending(true);

    const res = await toolBuilderChat({
      agent_id: builderAgentId,
      messages: nextHistory.map((m) => ({ role: m.role, content: m.content })),
    });
    setChatSending(false);
    if (res.error) {
      setChatError(res.error);
      return;
    }

    const assistantMsg: BuilderChatMessage = {
      id: makeLocalId(),
      role: "assistant",
      content: res.content ?? "",
      tool: res.tool,
    };
    setChatMessages((cur) => [...cur, assistantMsg]);
  }

  async function handleSaveToolFromBuilder(
    def: ToolDefinition,
    targetId: string | null,
  ) {
    setSavingSchema(true);
    setChatError("");
    const res = targetId
      ? await updateTool(targetId, def)
      : await createTool(def);
    setSavingSchema(false);
    if (res.error || !res.tool) {
      setChatError(res.error || tNow("api.failed"));
      return;
    }
    const saved = res.tool;
    setTools((cur) => {
      const idx = cur.findIndex((item) => item.id === saved.id);
      if (idx >= 0) {
        const next = [...cur];
        next[idx] = saved;
        return next;
      }
      return [saved, ...cur];
    });
    toast(
      targetId
        ? t("studio.updatedToast", { name: saved.name })
        : t("studio.savedToast", { name: saved.name }),
    );
    setSelectedToolId(saved.id);
    setMode("run");
  }

  async function handleImportSubmit(e: React.FormEvent) {
    e.preventDefault();
    setImportError("");
    let parsed: unknown;
    try {
      parsed = JSON.parse(importText);
    } catch {
      setImportError(t("studio.importInvalidJson"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setImportError(t("studio.importNeedObject"));
      return;
    }
    const recordObj = parsed as { definition?: unknown };
    const candidate =
      recordObj.definition &&
      typeof recordObj.definition === "object" &&
      !Array.isArray(recordObj.definition)
        ? recordObj.definition
        : parsed;

    setImporting(true);
    const res = await createTool(candidate as ToolDefinition);
    setImporting(false);
    if (res.error || !res.tool) {
      setImportError(res.error || tNow("api.failed"));
      return;
    }
    const saved = res.tool;
    setTools((cur) => [saved, ...cur.filter((item) => item.id !== saved.id)]);
    toast(t("studio.importSuccessToast", { name: saved.name }));
    setImportOpen(false);
    setImportText("");
    setSelectedToolId(saved.id);
    setMode("run");
  }

  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError("");
    const res = await deleteTool(deleteTarget.id);
    setDeleting(false);
    if (res.error || !res.ok) {
      setDeleteError(res.error || tNow("api.failed"));
      return;
    }
    const removed = deleteTarget;
    setTools((cur) => cur.filter((item) => item.id !== removed.id));
    if (selectedToolId === removed.id) {
      setSelectedToolId(null);
      setMode("builder");
    }
    setDeleteTarget(null);
    toast(t("studio.deletedToast", { name: removed.name }));
  }

  async function handleUploadStepFiles(step: ToolStep, files: FileList | null) {
    if (!files || files.length === 0) return;
    const max = maxRefsForStep(step);
    const existing = refsByStep[step.id] ?? [];
    const remaining = max - existing.length;
    if (remaining <= 0) {
      setRunError(t("studio.refLimitErr", { step: step.id, max }));
      return;
    }

    const picked = Array.from(files).slice(0, remaining);
    if (files.length > remaining) {
      setRunError(t("studio.refLimitErr", { step: step.id, max }));
    } else {
      setRunError("");
    }

    setUploadingSteps((cur) => ({ ...cur, [step.id]: true }));
    const uploaded: UploadedRefItem[] = [];
    for (const file of picked) {
      const res = await uploadFileToMuseDropbox({
        recipient: "owner",
        threadId: "tool-studio",
        file,
      });
      if (res.error || !res.dropbox_path) {
        setRunError(res.error || tNow("api.failed"));
        continue;
      }
      uploaded.push({
        path: res.dropbox_path,
        name: res.name || file.name,
      });
    }
    setUploadingSteps((cur) => ({ ...cur, [step.id]: false }));
    if (uploaded.length > 0) {
      setRefsByStep((cur) => ({
        ...cur,
        [step.id]: [...(cur[step.id] ?? []), ...uploaded].slice(0, max),
      }));
    }
  }

  const anyUploading = Object.values(uploadingSteps).some(Boolean);

  async function handleRunSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedTool || runningSubmit || anyUploading) return;
    setRunError("");

    if (!selectedRecipient || !capableMuses.some((m) => m.recipient === selectedRecipient)) {
      setRunError(t("studio.validationNoMuse"));
      return;
    }

    for (const param of selectedTool.definition.params) {
      if (param.required && !(paramValues[param.key] ?? "").trim()) {
        setRunError(t("studio.validationMissingParam", { label: param.label }));
        return;
      }
    }

    const refSteps = selectedTool.definition.steps.filter(
      (s) => s.reference !== "none",
    );
    const referencesPayload: Record<string, string[]> = {};
    for (const step of refSteps) {
      const items = refsByStep[step.id] ?? [];
      if (step.reference === "required" && step.from_steps.length === 0 && items.length === 0) {
        setRunError(t("studio.validationMissingRef", { step: step.id }));
        return;
      }
      if (items.length > 0) {
        referencesPayload[step.id] = items.map((item) => item.path);
      }
    }

    setRunningSubmit(true);
    const res = await runTool(selectedTool.id, {
      values: paramValues,
      recipient: selectedRecipient,
      ...(Object.keys(referencesPayload).length > 0
        ? { references_by_step: referencesPayload }
        : {}),
    });
    setRunningSubmit(false);
    if (res.error || !res.run) {
      setRunError(res.error || tNow("api.failed"));
      return;
    }

    const createdRun = res.run;
    setRuns((cur) => [createdRun, ...cur.filter((r) => r.id !== createdRun.id)]);
    toast(t("studio.runStartedToast"));
  }

  async function handleRetryRun(run: ToolRunRecord) {
    if (!selectedTool || retryingRunId) return;
    setRetryingRunId(run.id);
    const res = await retryToolRun(selectedTool.id, run.id);
    setRetryingRunId(null);
    if (res.error || !res.run) {
      toast(res.error || tNow("api.failed"));
      return;
    }
    const updated = res.run;
    setRuns((cur) => cur.map((r) => (r.id === updated.id ? updated : r)));
    toast(t("studio.retriedToast"));
  }

  function openRunGallery(run: ToolRunRecord, clickedPath: string) {
    const allPaths: string[] = [];
    for (const st of run.steps) {
      for (const p of st.dropbox_paths) {
        if (p && !allPaths.includes(p)) allPaths.push(p);
      }
    }
    if (allPaths.length === 0) return;
    const idx = Math.max(0, allPaths.indexOf(clickedPath));
    setGalleryState({ paths: allPaths, index: idx });
  }

  const requiredCapLabels = useMemo(() => {
    const list: string[] = [];
    if (requiredCaps.image) list.push(t("studio.kindImage"));
    if (requiredCaps.video) list.push(t("studio.kindVideo"));
    return list.join(" + ");
  }, [requiredCaps.image, requiredCaps.video, t]);

  const refInputSteps = useMemo(
    () =>
      selectedTool
        ? selectedTool.definition.steps.filter((s) => s.reference !== "none")
        : [],
    [selectedTool],
  );

  return (
    <section className="studio-pane fade" aria-label={t("studio.aria")}>
      <div className="pane-head">
        <div className="pane-title-group">
          <h2>{t("studio.title")}</h2>
          <span className="sub">{t("studio.sub")}</span>
        </div>
        <span className="grow" />
        <div className="pane-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={() => void loadTools()}
            disabled={toolsLoading}
          >
            <RefreshIcon size={14} />
            <span>{t("common.refresh")}</span>
          </button>
          <button
            type="button"
            className={`btn-ghost btn-inspector-toggle${props.inspectorOpen ? " active" : ""}`}
            onClick={props.onToggleInspector}
            aria-pressed={props.inspectorOpen}
            title={t("common.toggleInspector")}
            aria-label={t("common.toggleInspector")}
          >
            <PanelRightIcon size={15} />
            <span className="hide-xs">{t("common.details")}</span>
          </button>
        </div>
      </div>

      <div className="studio-shell">
        {/* Left Column: Tool Library */}
        <aside className="studio-library" aria-label={t("studio.libraryTitle", { count: tools.length })}>
          <div className="studio-library-head">
            <div className="studio-library-title-row">
              <h3>{t("studio.libraryTitle", { count: tools.length })}</h3>
            </div>
            <div className="studio-library-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setMode("builder")}
              >
                <PlusIcon size={14} />
                <span>{t("studio.newTool")}</span>
              </button>
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => {
                  setImportError("");
                  setImportOpen(true);
                }}
              >
                <UploadIcon size={13} />
                <span>{t("studio.importJson")}</span>
              </button>
            </div>
          </div>

          <div className="studio-tool-list">
            {toolsError && <ErrorMsg text={t("studio.errLoadTools", { err: toolsError })} />}
            {toolsLoading && tools.length === 0 ? (
              <div className="studio-empty-box">{t("studio.loadingTools")}</div>
            ) : tools.length === 0 ? (
              <div className="studio-empty-box">{t("studio.emptyTools")}</div>
            ) : (
              tools.map((tool) => {
                const isSelected = selectedToolId === tool.id;
                const kinds = [...new Set(tool.definition.steps.map((s) => s.kind))];
                return (
                  <div
                    key={tool.id}
                    role="button"
                    tabIndex={0}
                    className={`studio-tool-card${isSelected ? " active" : ""}`}
                    onClick={() => selectTool(tool)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        selectTool(tool);
                      }
                    }}
                  >
                    <div className="studio-tool-card-top">
                      <span className="studio-tool-name">{tool.name}</span>
                      <span className="studio-step-badge">
                        {t("studio.stepsCount", {
                          count: tool.definition.steps.length,
                        })}
                      </span>
                    </div>
                    {tool.definition.description && (
                      <p className="studio-tool-desc">{tool.definition.description}</p>
                    )}
                    <div className="studio-tool-card-foot">
                      <div className="studio-kind-pills">
                        {kinds.map((k) => (
                          <StepKindPill key={k} kind={k} />
                        ))}
                      </div>
                      <div className="studio-tool-card-actions">
                        <button
                          type="button"
                          className="studio-icon-btn"
                          title={t("studio.exportJson")}
                          aria-label={`${t("studio.exportJson")} — ${tool.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            const fname = downloadToolJson(tool.definition);
                            toast(t("studio.exportedToast", { file: fname }));
                          }}
                        >
                          <DownloadIcon size={13} />
                        </button>
                        <button
                          type="button"
                          className="studio-icon-btn danger"
                          title={t("common.delete")}
                          aria-label={`${t("common.delete")} — ${tool.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteError("");
                            setDeleteTarget(tool);
                          }}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </aside>

        {/* Right Column: Workspace (Builder Chat OR Run Panel + History) */}
        <div className="studio-workspace">
          <div className="studio-workspace-tabs" role="tablist" aria-label={t("studio.aria")}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "builder"}
              className={`studio-mode-tab${mode === "builder" ? " active" : ""}`}
              onClick={() => setMode("builder")}
            >
              <WandIcon size={14} />
              <span>{t("studio.tabBuilder")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "run"}
              className={`studio-mode-tab${mode === "run" ? " active" : ""}`}
              disabled={!selectedTool}
              onClick={() => {
                if (selectedTool) setMode("run");
              }}
            >
              <PlayIcon size={12} />
              <span>
                {selectedTool
                  ? `${t("studio.tabRun")}: ${selectedTool.name}`
                  : t("studio.tabRun")}
              </span>
            </button>
            <span className="grow" />
            {selectedTool && mode === "run" && (
              <button
                type="button"
                className="btn-ghost btn-sm"
                onClick={() => setMode("builder")}
              >
                <WandIcon size={13} />
                <span>{t("studio.tabBuilder")}</span>
              </button>
            )}
          </div>

          {mode === "builder" || !selectedTool ? (
            <div className="studio-builder">
              <div className="studio-builder-toolbar">
                <div className="studio-agent-picker">
                  <label htmlFor="studio-builder-agent">
                    {t("studio.builderAgentLabel")}
                  </label>
                  <select
                    id="studio-builder-agent"
                    value={builderAgentId}
                    onChange={(e) => setBuilderAgentId(e.target.value)}
                    disabled={openaiAgents.length === 0 || chatSending}
                  >
                    {openaiAgents.length === 0 ? (
                      <option value="">—</option>
                    ) : (
                      openaiAgents.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.model})
                        </option>
                      ))
                    )}
                  </select>
                </div>
                <span className="studio-draft-note">{t("studio.draftSaved")}</span>
                {chatMessages.length > 0 && (
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={chatSending}
                    onClick={() => {
                      setChatMessages([]);
                      setChatError("");
                    }}
                  >
                    <EraserIcon size={13} />
                    <span>{t("studio.clearChat")}</span>
                  </button>
                )}
              </div>

              {openaiAgents.length === 0 && (
                <div className="studio-callout-warn" role="status">
                  <span>{t("studio.builderNoAgents")}</span>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={props.onOpenAgentsTab}
                  >
                    {t("studio.openAgentsTab")}
                  </button>
                </div>
              )}

              <div className="studio-chat-stream" ref={chatStreamRef}>
                {chatMessages.length === 0 ? (
                  <div className="studio-builder-empty">
                    <span className="studio-builder-empty-icon">
                      <WandIcon size={20} />
                    </span>
                    <h4>{t("studio.builderEmptyTitle")}</h4>
                    <p>{t("studio.builderEmptySub")}</p>
                    <div className="studio-starters">
                      <button
                        type="button"
                        className="studio-starter-btn"
                        disabled={!builderAgentId || chatSending}
                        onClick={() => void sendBuilderMessage(t("studio.starter1"))}
                      >
                        {t("studio.starter1")}
                      </button>
                      <button
                        type="button"
                        className="studio-starter-btn"
                        disabled={!builderAgentId || chatSending}
                        onClick={() => void sendBuilderMessage(t("studio.starter2"))}
                      >
                        {t("studio.starter2")}
                      </button>
                    </div>
                  </div>
                ) : (
                  chatMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className={`studio-chat-entry ${msg.role === "user" ? "is-user" : "is-assistant"}`}
                    >
                      <div className="studio-chat-bubble">
                        <div className="studio-chat-who">
                          {msg.role === "user"
                            ? t("studio.you")
                            : openaiAgents.find((a) => a.id === builderAgentId)?.name ??
                              t("studio.builderFallbackName")}
                        </div>
                        {msg.role === "user" ? (
                          <div style={{ whiteSpace: "pre-wrap" }}>{msg.content}</div>
                        ) : (
                          <MarkdownBody text={msg.content} />
                        )}
                      </div>

                      {msg.tool && (
                        <SchemaPreviewCard
                          definition={msg.tool}
                          selectedTool={selectedTool}
                          saving={savingSchema}
                          onSaveNew={() => void handleSaveToolFromBuilder(msg.tool!, null)}
                          onUpdateSelected={() => {
                            if (selectedTool) {
                              void handleSaveToolFromBuilder(msg.tool!, selectedTool.id);
                            }
                          }}
                        />
                      )}
                    </div>
                  ))
                )}

                {chatSending && (
                  <div className="studio-chat-entry is-assistant">
                    <div className="studio-chat-bubble">
                      <span className="studio-ref-hint">{t("studio.sending")}</span>
                    </div>
                  </div>
                )}
              </div>

              {chatError && (
                <div style={{ padding: "0 0.9rem 0.5rem" }}>
                  <ErrorMsg text={chatError} />
                </div>
              )}

              <form
                className="studio-chat-composer"
                onSubmit={(e) => {
                  e.preventDefault();
                  void sendBuilderMessage();
                }}
              >
                <textarea
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder={t("studio.chatPlaceholder")}
                  aria-label={t("studio.chatPlaceholder")}
                  disabled={!builderAgentId || chatSending}
                  rows={2}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      void sendBuilderMessage();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="btn"
                  disabled={!builderAgentId || chatSending || !chatInput.trim()}
                >
                  <SendIcon size={14} />
                  <span>{t("studio.send")}</span>
                </button>
              </form>
            </div>
          ) : (
            <div className="studio-run-scroll">
              {/* Tool Banner */}
              <div className="studio-tool-banner">
                <div className="studio-tool-banner-head">
                  <div>
                    <h3>{selectedTool.name}</h3>
                    {selectedTool.definition.description && (
                      <p>{selectedTool.definition.description}</p>
                    )}
                  </div>
                  <div className="studio-banner-actions">
                    <button
                      type="button"
                      className="btn-ghost btn-sm"
                      onClick={() => {
                        const fname = downloadToolJson(selectedTool.definition);
                        toast(t("studio.exportedToast", { file: fname }));
                      }}
                    >
                      <DownloadIcon size={13} />
                      <span>{t("studio.exportJson")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn-ghost btn-sm danger-text"
                      onClick={() => {
                        setDeleteError("");
                        setDeleteTarget(selectedTool);
                      }}
                    >
                      <TrashIcon size={13} />
                      <span>{t("common.delete")}</span>
                    </button>
                  </div>
                </div>

                <div className="studio-pipeline-flow">
                  {selectedTool.definition.steps.map((s, idx) => (
                    <span
                      key={s.id}
                      style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}
                    >
                      {idx > 0 && (
                        <span className="studio-pipeline-arrow" aria-hidden="true">
                          →
                        </span>
                      )}
                      <span className="studio-param-chip">
                        <span className="studio-step-id">{s.id}</span>
                        <StepKindPill kind={s.kind} />
                        <span>{s.title}</span>
                        <span className="studio-mini-badge">{s.aspect_ratio}</span>
                      </span>
                    </span>
                  ))}
                </div>
              </div>

              {/* Run Form */}
              <form className="studio-run-card-box" onSubmit={handleRunSubmit}>
                <div className="studio-section-head">
                  <h4>{t("studio.runFormTitle")}</h4>
                </div>

                {selectedTool.definition.params.length === 0 ? (
                  <p className="studio-ref-hint" style={{ margin: 0 }}>
                    {t("studio.noToolParams")}
                  </p>
                ) : (
                  <div className="studio-params-grid">
                    {selectedTool.definition.params.map((p) => {
                      const inputId = `studio-param-${selectedTool.id}-${p.key}`;
                      const val = paramValues[p.key] ?? "";
                      return (
                        <div key={p.key} className="studio-field">
                          <label htmlFor={inputId}>
                            {p.label}
                            {p.required && (
                              <span className="studio-req-star" aria-hidden="true">
                                *
                              </span>
                            )}
                          </label>
                          {p.type === "select" ? (
                            <select
                              id={inputId}
                              value={val}
                              required={p.required}
                              onChange={(e) =>
                                setParamValues((cur) => ({
                                  ...cur,
                                  [p.key]: e.target.value,
                                }))
                              }
                            >
                              {(p.options ?? []).map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              id={inputId}
                              type="text"
                              value={val}
                              required={p.required}
                              placeholder={p.placeholder ?? ""}
                              onChange={(e) =>
                                setParamValues((cur) => ({
                                  ...cur,
                                  [p.key]: e.target.value,
                                }))
                              }
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Muse Selector */}
                <div className="studio-muse-row">
                  <div className="studio-muse-head">
                    <label htmlFor="studio-run-muse">
                      {t("studio.museLabel")}
                      <span className="studio-req-star" aria-hidden="true">
                        *
                      </span>
                    </label>
                    {requiredCapLabels && (
                      <span className="studio-caps-note">
                        {t("studio.museNeedCaps", { caps: requiredCapLabels })}
                      </span>
                    )}
                  </div>
                  {capableMuses.length === 0 ? (
                    <div className="studio-callout-warn" style={{ margin: 0 }} role="alert">
                      <span>
                        {t("studio.noCapableMuse", { caps: requiredCapLabels || "—" })}
                      </span>
                      <button
                        type="button"
                        className="btn-ghost btn-sm"
                        onClick={props.onOpenAgentsTab}
                      >
                        {t("studio.openAgentsTab")}
                      </button>
                    </div>
                  ) : (
                    <select
                      id="studio-run-muse"
                      value={selectedRecipient}
                      onChange={(e) => setSelectedRecipient(e.target.value)}
                    >
                      {capableMuses.map((m) => (
                        <option key={m.recipient} value={m.recipient}>
                          {m.name} ({m.dropbox_root})
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {/* Reference Uploads */}
                {refInputSteps.length > 0 && (
                  <div className="studio-refs-list">
                    <span className="studio-schema-section-label">
                      {t("studio.refsHeading")}
                    </span>
                    {refInputSteps.map((step) => {
                      const max = maxRefsForStep(step);
                      const uploaded = refsByStep[step.id] ?? [];
                      const isUploading = Boolean(uploadingSteps[step.id]);
                      const inputId = `studio-ref-input-${selectedTool.id}-${step.id}`;
                      return (
                        <div key={step.id} className="studio-ref-zone">
                          <div className="studio-ref-zone-head">
                            <div className="studio-ref-zone-meta">
                              <span className="studio-step-id">{step.id}</span>
                              <strong>{step.title}</strong>
                              <span
                                className={`studio-mini-badge${step.reference === "required" ? " req" : ""}`}
                              >
                                {step.reference === "required"
                                  ? t("studio.refRequiredBadge")
                                  : t("studio.refOptionalBadge")}
                              </span>
                              <span className="studio-ref-hint">
                                {t("studio.refMaxNote", { max })}
                              </span>
                            </div>

                            <label
                              htmlFor={inputId}
                              className={`btn-ghost btn-sm${isUploading || uploaded.length >= max ? " is-disabled" : ""}`}
                              style={{
                                margin: 0,
                                cursor:
                                  isUploading || uploaded.length >= max
                                    ? "default"
                                    : "pointer",
                              }}
                            >
                              <UploadIcon size={13} />
                              <span>
                                {isUploading
                                  ? t("studio.uploadingRef")
                                  : t("studio.uploadRef")}
                              </span>
                              <input
                                id={inputId}
                                type="file"
                                accept="image/*"
                                multiple
                                disabled={isUploading || uploaded.length >= max}
                                style={{ display: "none" }}
                                onChange={(e) => {
                                  void handleUploadStepFiles(step, e.target.files);
                                  e.target.value = "";
                                }}
                              />
                            </label>
                          </div>

                          {step.from_steps.length > 0 && (
                            <span className="studio-ref-hint">
                              {t("studio.refChainNote", {
                                steps: step.from_steps.join(", "),
                                max,
                              })}
                            </span>
                          )}

                          {uploaded.length > 0 && (
                            <div className="studio-ref-chips">
                              {uploaded.map((item, idx) => (
                                <RefUploadChip
                                  key={`${item.path}-${idx}`}
                                  item={item}
                                  onRemove={() =>
                                    setRefsByStep((cur) => ({
                                      ...cur,
                                      [step.id]: (cur[step.id] ?? []).filter(
                                        (_, i) => i !== idx,
                                      ),
                                    }))
                                  }
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <ErrorMsg text={runError} />

                <div className="studio-run-submit-row">
                  <button
                    type="submit"
                    className="btn"
                    disabled={
                      runningSubmit ||
                      anyUploading ||
                      capableMuses.length === 0 ||
                      !selectedRecipient
                    }
                  >
                    <PlayIcon size={13} />
                    <span>
                      {runningSubmit ? t("studio.runningSubmit") : t("studio.runSubmit")}
                    </span>
                  </button>
                </div>
              </form>

              {/* Run History */}
              <div className="studio-history-section">
                <div className="studio-section-head">
                  <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                    <h4>{t("studio.historyTitle", { count: runs.length })}</h4>
                    {hasActiveRun && (
                      <span className="studio-poll-pill">{t("studio.historyPolling")}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    onClick={() => void loadRunsForSelected(selectedTool.id, true)}
                    disabled={runsLoading}
                  >
                    <RefreshIcon size={13} />
                    <span>{t("common.refresh")}</span>
                  </button>
                </div>

                {runsError && <ErrorMsg text={runsError} />}

                {runsLoading && runs.length === 0 ? (
                  <div className="studio-empty-box">{t("studio.historyLoading")}</div>
                ) : runs.length === 0 ? (
                  <div className="studio-empty-box">{t("studio.historyEmpty")}</div>
                ) : (
                  <div className="studio-run-list">
                    {runs.map((run) => {
                      const paramEntries = Object.entries(run.params ?? {});
                      const museLabel =
                        museNameMap.get(run.recipient) ?? run.recipient.slice(0, 8);
                      return (
                        <article key={run.id} className="studio-run-item">
                          <div className="studio-run-item-head">
                            <div className="studio-run-meta">
                              <RunStatusChip status={run.status} />
                              <span>{t("studio.runMuseTarget", { name: museLabel })}</span>
                              {run.created_at && (
                                <span title={fmtTime(run.created_at, lang)}>
                                  {fmtRelativeAge(run.created_at, lang)}
                                </span>
                              )}
                            </div>
                            {run.status === "failed" && (
                              <button
                                type="button"
                                className="btn-ghost btn-sm"
                                disabled={retryingRunId === run.id}
                                onClick={() => void handleRetryRun(run)}
                              >
                                <RefreshIcon size={13} />
                                <span>
                                  {retryingRunId === run.id
                                    ? t("studio.retryingRun")
                                    : t("studio.retryRun")}
                                </span>
                              </button>
                            )}
                          </div>

                          {paramEntries.length > 0 && (
                            <div className="studio-run-params">
                              {paramEntries.map(([k, v]) => (
                                <span key={k} className="studio-run-param-pill">
                                  <strong>{k}:</strong> {v}
                                </span>
                              ))}
                            </div>
                          )}

                          {run.error && <ErrorMsg text={run.error} />}

                          <div className="studio-step-timeline">
                            {run.steps.map((st) => (
                              <div key={st.step_id} className="studio-step-item">
                                <div className="studio-step-item-head">
                                  <div className="studio-step-item-left">
                                    <span className="studio-step-id">{st.step_id}</span>
                                    <StepKindPill kind={st.kind} />
                                    <span className="studio-schema-step-title">
                                      {st.title}
                                    </span>
                                  </div>
                                  <RunStatusChip status={st.status} />
                                </div>

                                {st.error && <ErrorMsg text={st.error} />}

                                {st.dropbox_paths.length > 0 && (
                                  <div className="studio-step-thumbs">
                                    {st.dropbox_paths.map((p) => (
                                      <StudioStepThumb
                                        key={p}
                                        path={p}
                                        onOpen={() => openRunGallery(run, p)}
                                      />
                                    ))}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Import JSON Modal */}
      <Modal
        open={importOpen}
        onClose={() => !importing && setImportOpen(false)}
        labelledBy="studio-import-title"
        wide
      >
        <h2 id="studio-import-title">{t("studio.importTitle")}</h2>
        <p className="lead">{t("studio.importLead")}</p>
        <form onSubmit={handleImportSubmit}>
          <label htmlFor="studio-import-json">{t("studio.importLabel")}</label>
          <textarea
            id="studio-import-json"
            className="studio-import-textarea"
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={t("studio.importPlaceholder")}
            required
          />
          <ErrorMsg text={importError} />
          <div className="actions">
            <button type="submit" className="btn" disabled={importing || !importText.trim()}>
              <UploadIcon size={14} />
              <span>{importing ? t("studio.savingTool") : t("studio.importSubmit")}</span>
            </button>
            <button
              type="button"
              className="btn-ghost"
              disabled={importing}
              onClick={() => setImportOpen(false)}
            >
              {t("common.cancel")}
            </button>
          </div>
        </form>
      </Modal>

      {/* Delete Confirm Modal */}
      <Modal
        open={deleteTarget !== null}
        onClose={() => !deleting && setDeleteTarget(null)}
        labelledBy="studio-delete-title"
      >
        <h2 id="studio-delete-title">
          {t("studio.deleteTitle", { name: deleteTarget?.name ?? "" })}
        </h2>
        <p className="lead">{t("studio.deleteLead")}</p>
        <ErrorMsg text={deleteError} />
        <div className="actions">
          <button
            type="button"
            className="btn btn-danger"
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

      {/* Media Gallery Lightbox (reuses MessageBubble's ResourceGallery) */}
      {galleryState && (
        <ResourceGallery
          paths={galleryState.paths}
          index={galleryState.index}
          onNavigate={(idx) => setGalleryState((cur) => (cur ? { ...cur, index: idx } : null))}
          onClose={() => setGalleryState(null)}
        />
      )}
    </section>
  );
}
