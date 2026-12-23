// Shared domain types for the dashboard. These mirror the SQLite gateway
// schema — relay_messages / relay_results keep a stable wire contract.

export type ActionMode = "chat" | "image" | "video";
export type RelayMessageAction = ActionMode | "command";
export type MessageStatus = "pending" | "processing" | "done" | "failed";

export interface Muse {
  recipient: string;
  name: string;
  email_owner?: string | null;
  /** direct-channel routing gates (UI-only; see relay_muses cap_* columns) */
  cap_chat: boolean;
  cap_image: boolean;
  cap_video: boolean;
  setup_done: boolean;
  first_connected_at: string | null;
  last_claim_at: string | null;
  last_result_at: string | null;
  token_rotated_at: string | null;
  relay_version?: string | null;
  patch_seq?: number | null;
  relay_features?: Record<string, unknown> | string[] | null;
  relay_code_sha256?: string | null;
  version_checked_at?: string | null;
  gen_image_count?: number;
  gen_video_count?: number;
  gen_counter_reset_at?: string | null;
  reported_status?: { status: string; at: string } | null;
  last_muse_id?: string | null;
  runner_progress?: {
    runner_id: string | null;
    stage: "booting" | "idle" | "processing" | "done" | "stuck" | "sleeping";
    message_id: string | null;
    message_ids: string[];
    note: string | null;
    at: string;
  } | null;
  created_at: string;
}

export interface ReplyToMeta {
  message_id?: string;
  sender: string;
  excerpt: string;
}

export interface MessageParams {
  prompt?: string;
  /** v9 control commands ride in params (e.g. "usage" → /usage quota check). */
  command?: string;
  thread_id?: string | null;
  aspect_ratio?: string;
  count?: number;
  duration_seconds?: number;
  resource_type?: string;
  output_format?: string;
  reference_file_paths?: string[];
  reply_to?: ReplyToMeta;
}

export interface RelayMessage {
  id: string;
  recipient?: string;
  action: RelayMessageAction;
  params: MessageParams;
  status: MessageStatus;
  attempts: number;
  created_at: string;
  expires_at: string | null;
  claim_expires_at: string | null;
  transport?: "muse4ai";
  transport_note?: string | null;
}

export interface ResultOutput {
  file_paths?: string[];
  notes?: string | null;
  text?: string | null;
}

export interface RelayResult {
  message_id: string;
  status: "done" | "failed";
  output: ResultOutput;
  error: string | null;
  muse_id?: string | null;
  worker_chat_id?: string | null;
  runner_id?: string | null;
  created_at: string;
}

export interface ProgressEntry {
  id: string;
  message_id: string;
  claim_id: string;
  seq: number;
  output: ResultOutput;
  need_extend_lease: boolean;
  muse_id?: string | null;
  worker_chat_id?: string | null;
  runner_id?: string | null;
  claim_expires_at?: string | null;
  created_at: string;
}

export interface MuseNotification {
  id: string;
  recipient: string;
  thread_id: string | null;
  kind: "notify" | "error_report" | "question";
  text: string;
  dedup_key: string;
  muse_id?: string | null;
  worker_chat_id?: string | null;
  runner_id?: string | null;
  created_at: string;
}

export interface WatcherReport {
  messages: {
    total: number;
    "0_exception": number;
    "1_pending": number;
    "2_processing": number;
    "3_responded": number;
    "4_failed": number;
    inbox_held: number;
  };
  runners: {
    total: number;
    booting: number;
    idle: number;
    processing: number;
    stuck: number;
    gone: number;
    done: number;
  };
  workers: {
    total: number;
    booting: number;
    idle: number;
    processing: number;
    stuck: number;
    gone: number;
    done: number;
  };
}

export interface WorkerProgressProbe {
  ok: boolean;
  timed_out: boolean;
  command_message_id?: string;
  target_message_id?: string;
  result_status?: string;
  progress?: {
    message_id: string;
    state: "processing" | "stuck" | "done" | "failed" | "not_found";
    progress_seq: number | null;
    last_progress_text: string | null;
    last_progress_at: string | null;
    claim_expires_at: string | null;
  } | null;
  raw_text?: string;
  error?: string | null;
  message?: string | null;
}

/** One owner request + its muse response (if any) — the chat thread unit. */
export interface ThreadItem {
  message: RelayMessage;
  result: RelayResult | null;
  progress?: ProgressEntry[];
}

/** Fleet-wide activity entry used by Overview & Sidebar live statuses. */
export interface FleetActivityItem {
  recipient: string;
  /** params->>thread_id — group fan-out rows carry the group_id, conversation
   * sends carry the conversation id, plain direct-channel rows are null. */
  threadId: string | null;
  message: RelayMessage;
  result: RelayResult | null;
}

export interface GroupPost {
  message_id: string;
  group_id: string;
  /** "openai" = per-target post of a collaborator-speaker fan-out (v10). */
  from_kind: "owner" | "muse" | "openai";
  from_name: string;
  turn: number;
  batch_id: string;
  created_at: string;
}

export type BatchState = "pending" | "processing" | "done" | "failed";

/** One rendered group utterance (a whole fan-out batch), not one DB row. */
export interface GroupBubble {
  transport?: "muse4ai";
  batchId: string;
  originBatchId?: string;
  recipient?: string;
  kind: "owner" | "muse" | "openai";
  name: string;
  time: string;
  state: BatchState;
  /** owner utterance (prefix stripped) or muse reply text */
  text: string;
  paths: string[];
  /** Agent→Agent handoff bridge: gateway files delivered to the recipient agent
   * (fan-out row params.reference_file_paths), downloadable by the owner
   * via /api/resources/temp-link. Empty for owner utterances. */
  refPaths: string[];
  notes: string | null;
  museId?: string | null;
  workerChatId?: string | null;
  runnerId?: string | null;
  error: string | null;
  replyTo?: ReplyToMeta | null;
  progress?: ProgressEntry[];
  notifyKind?: "notify" | "error_report" | "question";
}

// ---- v7: OpenAI Compatible Agents, Projects & Conversations ----------------

export type AgentKind = "muse" | "openai";

export type OpenAIWireApi = "chat_completions" | "responses" | "anthropic";

export interface OpenAIAgent {
  id: string;
  owner_id?: string;
  name: string;
  base_url: string;
  model: string;
  api_key: string;
  wire_api?: OpenAIWireApi;
  modality?: "chat" | "image";
  image_config?: ImageAgentConfig | null;
  archived_at?: string | null;
  system_prompt: string;
  created_at: string;
}

export interface Project {
  id: string;
  owner_id?: string;
  name: string;
  description: string;
  created_at: string;
}

export type ProjectAgentKind = AgentKind | "m4a";

export interface ProjectAgent {
  id: string;
  project_id: string;
  owner_id?: string;
  agent_kind: ProjectAgentKind;
  agent_ref: string;
  agent_name: string;
  created_at: string;
}

export type ConversationMode = "muse_single" | "muse_group" | "openai" | "mixed";

export interface ConversationParticipant {
  kind: AgentKind;
  ref: string;
  name: string;
}

export interface Conversation {
  id: string;
  project_id: string;
  owner_id?: string;
  title: string;
  mode: ConversationMode;
  group_id: string | null;
  m4a_group?: boolean;
  participants: ConversationParticipant[];
  system_prompt?: string | null;
  image_membership_revision?: number;
  is_production?: boolean;
  production_project_id?: string | null;
  production_tool_id?: string | null;
  production_manager_enabled?: boolean;
  desk_production_group?: boolean;
  production_manager_status?: string | null;
  created_at: string;
}

export interface ImageAgentConfig {
  supports_generations: boolean;
  supports_edits: boolean;
  multipart_image_field: "image" | "image[]";
  response_format: "auto" | "b64_json" | "url";
  supported_options: Record<string, (string | number)[]>;
  defaults: Record<string, string | number>;
  max_input_images: number;
  max_input_bytes: number;
  max_output_images: number;
  max_output_bytes: number;
  max_pixels: number;
  timeout_ms: number;
  max_concurrency: number;
  output_url_allowlist: {hostname: string; allow_private: boolean}[];
}

export interface ImageJob {
  id: string; conversation_id: string | null; agent_id: string; agent_name: string; model: string;
  operation: "generate" | "edit"; prompt: string; options: Record<string, string | number>;
  reference_file_paths: string[]; output_file_paths: string[];
  outputs: {file_path: string; index: number; width?: number; height?: number; mime_type?: string}[];
  status: "queued" | "running" | "persisting" | "succeeded" | "failed" | "cancelled" | "unknown";
  stage: string; owner_message_id: string; result_message_id: string;
  error_code?: string | null; error_message?: string | null;
  created_at: string; started_at?: string | null; completed_at?: string | null; updated_at: string;
}

export interface OpenAIMessage {
  id: string;
  conversation_id: string;
  owner_id?: string;
  role: "owner" | "agent";
  agent_ref: string | null;
  execution_kind?: "chat" | "image";
  image_job_id?: string | null;
  agent_name: string;
  content: string;
  file_paths?: string[];
  reply_to?: ReplyToMeta | null;
  /** "pending" = v10 cross-tag dispatch request (a muse tagged this agent);
   * the dashboard must dispatch it and update the row to done/failed. */
  status: "done" | "failed" | "pending";
  error: string | null;
  /** v10: chain turn the agent will speak at (pending rows only; NULL =
   * owner-initiated). Feeds the GROUP_TURN_LIMIT anti-loop budget. */
  turn?: number | null;
  /** v10 dispatch-claim stamp (see claimPendingOpenAIMessage) — NULL until a
   * dashboard tab takes the row; reclaimed after 5 minutes of silence. */
  claimed_at?: string | null;
  created_at: string;
}

/** v10 cross-tag: identity of the OpenAI collaborator speaking through
 * submit_message so its reply can fan out to exactly one tagged muse. */
export interface SpeakerContext {
  kind: "openai";
  ref: string;
  name: string;
  /** Chain position the agent speaks at (1 = answering the owner's own
   * utterance). The edge enforces the GROUP_TURN_LIMIT budget on it.
   * Superseded by pending_message_id: when the dispatch comes from a pending
   * relay_openai_messages row, the edge reads the authoritative turn from
   * that row and the client MUST NOT supply one (turn provenance — a buggy
   * client can no longer reset the chain budget by sending turn:1). */
  turn?: number;
  /** Pending row this dispatch answers; the edge resolves the chain turn
   * from it (status='pending', owner-scoped, conversation-matched). */
  pending_message_id?: string;
  /** Stable idempotency key for a structured collaborator turn in group chat. */
  dispatch_key?: string;
}

/** Mission Control sub-tabs — one room per section, driven by the sidebar
 * submenu (no in-page tab bar). Dashboard lives in Overview; Request History
 * lives inside API Keys. */
export type ConsoleTab = "agents" | "proxies" | "kocs" | "migrations" | "keys" | "docs" | "users";

/** Sidebar submenu order (Agents | Proxies | KOCs | API Keys | Users).
 * Migrations lives under Agents header; API Docs & Request History live inside API Keys. */
export const MC_TABS: ConsoleTab[] = ["agents", "proxies", "kocs", "keys", "users"];

export interface KocImage {
  id: string;
  koc_id?: string;
  file_path?: string;
  thumb_url: string;
  file_url?: string;
  filename?: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
  created_at?: string;
}

export interface Koc {
  id: string;
  name: string;
  persona: string;
  avatar_image_id: string | null;
  images: KocImage[];
  created_at: string;
  updated_at: string;
}

export type ActiveRoom =
  | { kind: "overview" }
  | { kind: "office" }
  | { kind: "settings" }
  | { kind: "studio"; toolId: string; projectId?: string }
  | { kind: "agents"; tab: ConsoleTab }
  | { kind: "project"; projectId: string }
  | { kind: "conversation"; projectId: string; conversationId: string }
  | { kind: "muse"; recipient: string }
  | { kind: "m4a"; accountId: string }
  | null;

/** Valid Mission Control paths: "/agents" (agents), "/agents/proxies", "/agents/kocs",
 * "/agents/migrations", "/agents/keys", "/agents/docs", "/agents/users".
 * Legacy "/agents/logs" resolves to "keys". */
export function parseConsoleTab(raw: string | undefined): ConsoleTab {
  switch (raw) {
    case "proxies":
    case "kocs":
    case "migrations":
    case "keys":
    case "docs":
    case "users":
      return raw;
    case "logs":
      return "keys";
    default:
      return "agents";
  }
}

// ---- Tool Studio Projects & CinemaFlow -------------------------------------

export type CinemaFlowSceneRole = "hook" | "setup" | "body" | "reward";

export type CinemaFlowAssetKind = "product" | "prop" | "background" | "character" | "setting" | "other";

export interface CinemaFlowAssetPlan {
  uid?: string;
  id: string;
  nameVi: string;
  kind: CinemaFlowAssetKind;
  prompt: string;
  usesCharacterRef?: boolean;
}

export interface CinemaFlowAssetState {
  uid?: string;
  id: string;
  nameVi: string;
  kind: CinemaFlowAssetKind;
  prompt: string;
  usesCharacterRef?: boolean;
  candidates: CinemaFlowMediaRef[];
  selected: CinemaFlowMediaRef | null;
  isGenerating?: boolean;
  error?: string | null;
}

export interface CinemaFlowScenePlan {
  id: string;
  nameVi: string;
  role: CinemaFlowSceneRole;
  durationSeconds: number;
  editorialTrimNotes: string;
  startPrompt: string;
  endPrompt: string;
  videoPrompt: string;
  reusesStartFromSceneEnd?: string;
  isMasterStart?: boolean;
  scaleAnchorDesc: string;
  stateChange: string;
}

export interface CinemaFlowStoryboard {
  topic: string;
  category: string;
  totalDurationSeconds: number;
  assets?: CinemaFlowAssetPlan[];
  scenes: CinemaFlowScenePlan[];
  imageEdges?: CinemaFlowEdge[];
  referenceOrder?: Record<string, string[]>;
  dependencyExplanation: string;
}

export interface CinemaFlowMediaRef {
  id: string;
  file_path: string;
  muse_recipient?: string;
  muse_name?: string;
  created_at?: string;
}

export interface CinemaFlowFrameState {
  prompt: string;
  candidates: CinemaFlowMediaRef[];
  selected: CinemaFlowMediaRef | null;
  selectedImages?: CinemaFlowMediaRef[];
  isGenerating?: boolean;
  isUploading?: boolean;
  locked?: boolean;
  error?: string | null;
  isExactVisualReuse?: boolean;
}

export interface CinemaFlowVideoState {
  file_path: string | null;
  candidates?: CinemaFlowMediaRef[];
  muse_recipient?: string;
  muse_name?: string;
  isRendering?: boolean;
  locked?: boolean;
  error?: string | null;
  lastRenderDuration?: number;
  customVideoPrompt?: string;
}

export interface CinemaFlowSceneState {
  plan: CinemaFlowScenePlan;
  startFrame: CinemaFlowFrameState;
  endFrame: CinemaFlowFrameState;
  video: CinemaFlowVideoState;
}

export interface CinemaFlowNodePosition {
  x: number;
  y: number;
}

export interface CinemaFlowEdge {
  id: string;
  from: string;
  to: string;
}

export interface CinemaFlowReleaseState {
  createdAt?: number;
}

export interface CinemaFlowTimelinePreviewState {
  createdAt?: number;
  width?: number;
}

export interface CinemaFlowCharacterState {
  id: string;
  nameVi: string;
  prompt: string;
  images: CinemaFlowMediaRef[];
}

export interface CinemaFlowProjectState {
  version?: string;
  topicInput: string;
  sceneCount: number;
  aspectRatio: string;
  genCountPerNode: number;
  videoAspectRatio?: string;
  videoGenCountPerNode?: number;
  defaultVideoDuration: number;
  autoSequential: boolean;
  autoReuseImages: boolean;
  managerTimeoutSeconds?: number;
  qaPassScore?: number;
  deskQualityTier?: "fast" | "balanced" | "strict" | null;
  deskQaMode?: "none" | "careful" | "strict";
  imageAgentId?: string | null;
  characterPrompt?: string;
  characterImages: CinemaFlowMediaRef[];
  characters?: CinemaFlowCharacterState[];
  characterEdges?: CinemaFlowEdge[];
  assets?: CinemaFlowAssetState[];
  storyboard: CinemaFlowStoryboard | null;
  scenes: CinemaFlowSceneState[];
  nodePositions: Record<string, CinemaFlowNodePosition>;
  imageEdges?: CinemaFlowEdge[];
  referenceOrder?: Record<string, string[]>;
  videoEdges?: CinemaFlowEdge[];
  release?: CinemaFlowReleaseState | null;
  timelinePreview?: CinemaFlowTimelinePreviewState | null;
}

export type ToolGenerationSlotStatus =
  | "queued"
  | "running"
  | "needs_review"
  | "succeeded"
  | "failed"
  | "cancelled";

export type ToolGenerationSlotState =
  | "queued"
  | "held"
  | "retry_wait"
  | "preparing"
  | "submitting"
  | "submitted"
  | "generating"
  | "checking_history"
  | "downloading"
  | "download_retry"
  | "needs_review"
  | "completed"
  | "failed"
  | "cancelled";

export interface ToolGenerationSlotError {
  code: string;
  message: string;
}

export interface ToolGenerationJobSlot {
  index: number;
  recipient: string;
  muse_name: string;
  message_id?: string;
  m4a_job_id?: string;
  status?: ToolGenerationSlotStatus;
  state?: ToolGenerationSlotState | string | null;
  error?: ToolGenerationSlotError | null;
  local_cancelled?: boolean;
}

export interface ToolGenerationJob {
  id: string;
  project_id: string;
  scene_index: number;
  node_type: "start" | "end" | "video";
  kind: "image" | "video";
  status: "running" | "done" | "failed" | "cancelled";
  expected_count: number;
  jobs: ToolGenerationJobSlot[];
  results: {
    index: number;
    recipient: string;
    muse_name: string;
    file_paths: string[];
    error: string | null;
  }[];
  error: string | null;
  last_state_revision?: number;
  created_at: string;
  updated_at: string;
}

export type ToolProjectStatus = "active" | "done";
export type ToolProjectOrchestrator = "desk" | "cinema_manager";

export interface ToolProjectDeskOperator {
  credential_id: string | null;
  credential_name: string | null;
  agent_name: string | null;
  model: string | null;
}

export type DeskProductionStatus =
  | "idle"
  | "active"
  | "paused"
  | "disconnected"
  | "resume_pending"
  | "stop_pending"
  | "stopped";

export type DeskProductionAction = "pause" | "resume" | "stop";

export interface DeskProduction {
  status: DeskProductionStatus;
  connected: boolean;
  expires_at: string | null;
  command_sequence: number;
  group_id: string | null;
  session_id: string | null;
  conversation_id: string | null;
  chat_project_id: string | null;
}

export interface ToolProject {
  orchestrator?: ToolProjectOrchestrator;
  desk_operator?: ToolProjectDeskOperator | null;
  desk_production?: DeskProduction;
  manager?: {
    enabled: number;
    status: string;
    conversation_id: string;
    group_id: string;
    chat_project_id: string;
    controller_recipient?: string | null;
    secondary_openai_agent_id?: string | null;
    secondary_controller_recipient?: string | null;
    active_controller_slot?: 1 | 2;
    secondary_turns_remaining?: number;
    active_targets?: string[];
  };
  id: string;
  tool_id: string;
  name: string;
  description: string;
  openai_agent_id: string;
  muse_recipients: string[];
  m4a_account_ids?: string[] | null;
  production_dispatch_available?: boolean;
  status?: ToolProjectStatus;
  state: CinemaFlowProjectState | Record<string, unknown> | null;
  topic?: string;
  scene_count?: number;
  thumbnail_path?: string | null;
  state_revision?: number;
  active_jobs?: ToolGenerationJob[];
  created_at: string;
  updated_at: string;
}

// ---- Fleet Migrations (relay_patches) --------------------------------------

export type PatchDirection = "upgrade" | "downgrade" | "rollback";

export interface RelayMigration {
  id: string;
  claim_ttl_minutes?: number | null;
  seq: number;
  semver: string;
  direction: PatchDirection;
  target_migration_seq: number | null;
  target_semver: string | null;
  prompt: string;
  notes: string | null;
  created_at: string;
}

export interface MigrationMuseStatus {
  recipient: string;
  name: string;
  setup_done?: boolean;
  relay_version: string | null;
  patch_seq: number | null;
  has_patch_token: boolean;
  version_checked_at: string | null;
  last_claim_at: string | null;
}

export interface MigrationPatchRun {
  patch_id: string;
  recipient: string;
  migration_id: string;
  migration_seq: number;
  version_seq: number;
  semver: string;
  direction: PatchDirection;
  status: "pending" | "processing" | "applied" | "skipped" | "failed";
  error: string | null;
  expires_at: string;
  claimed_at: string | null;
  completed_at: string | null;
  attempts: number;
  created_at: string;
}

export interface MigrationOverview {
  migrations: RelayMigration[];
  muses: MigrationMuseStatus[];
  runs: MigrationPatchRun[];
  signingReady: boolean;
  publicKeyBase64: string | null;
}

export interface MigrationSyncSummary {
  queued: number;
  skippedNoToken: string[];
  skippedNotSetup?: string[];
  skippedAtVersion?: string[];
  failedBlocked: string[];
  errors: string[];
}


// ---- Agent Office 3D -------------------------------------------------------

export interface OfficeZone {
  id: string;
  label: string;
  color: string;
}

export interface OfficeRoom {
  project_id: string;
  room_title: string;
  conversation_id: string | null;
  briefing_active: boolean;
  sound_enabled: boolean;
  approved_docs_count: number;
  zones: OfficeZone[];
  updated_at: string;
}

export interface OfficeMember {
  id: string;
  project_id: string;
  member_kind: "muse" | "openai" | "human";
  member_ref: string;
  display_name: string;
  login_handle: string;
  role_label: string;
  zone_id: string;
  avatar_color: string;
  desk_slot: number;
  bunk_slot: number;
  mood_state: "neutral" | "happy" | "sad";
  mood_until: string | null;
  is_active: boolean;
  created_at: string;
  // Computed live state from backend
  live_status?:
    | "sleeping"
    | "idle_awake"
    | "receiving"
    | "working"
    | "presenting"
    | "briefing"
    | "assigning"
    | "thinking"
    | "speaking"
    | "error";
  activity_state?: "working" | "receiving" | "presenting" | "offline" | "idle";
  bubble_text?: string | null;
  bubble_kind?: "assign" | "receive" | "work" | "present" | "error" | "chat" | null;
  event_id?: string | null;
  muse_online?: boolean;
  setup_done?: boolean;
  last_claim_at?: string | null;
  active_jobs_count?: number;
  active_action?: string | null;
}

export type OfficeTaskStatus =
  | "working"
  | "waiting"
  | "blocked"
  | "needs_approval"
  | "approved"
  | "rejected"
  | "done";

export interface OfficeTask {
  id: string;
  project_id: string;
  title: string;
  task_type: string;
  urgent: boolean;
  assigner_name: string;
  assignee_member_id: string | null;
  total_count: number;
  done_count: number;
  source_ref: string;
  dest_ref: string;
  deadline_at: string | null;
  completion_rule: string;
  status: OfficeTaskStatus;
  review_note: string;
  linked_message_id: string | null;
  linked_result?: {
    status: string;
    output?: {
      text?: string | null;
      notes?: string | null;
      files?: Array<{ url?: string; name?: string; mime?: string }>;
    } | null;
    error?: string | null;
  } | null;
  last_reminded_at: string | null;
  read_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OfficeFleetProject {
  id: string;
  name: string;
}

export interface OfficeFleetGuest {
  id: string;
  name: string;
  project_id?: string | null;
}

export interface OfficeApprovalEvent {
  event_id: string;
  project_id: string;
  project_name: string;
  kind: "asset" | "startFrame" | "endFrame" | "video" | "task";
  label: string;
  created_at: string;
}

export interface OfficeRoomSnapshot {
  room: OfficeRoom;
  control_mode?: "manual" | "llm";
  boss_name?: string | null;
  secretary_name?: string | null;
  director: OfficeMember | null;
  members: OfficeMember[];
  tasks: OfficeTask[];
  pendingApprovals: OfficeTask[];
  approvedDocsCount: number;
  projects?: OfficeFleetProject[];
  guests?: OfficeFleetGuest[];
  recentApprovals?: OfficeApprovalEvent[];
  conversation?: Conversation | null;
  chatProject?: Project | null;
}

export interface RuntimeSettingMeta {
  key: string;
  labelVi: string;
  labelEn: string;
  category: string;
  type: "number" | string;
  min: number;
  max: number;
  defaultValue: number;
  value: number;
  descriptionVi: string;
  descriptionEn: string;
}

