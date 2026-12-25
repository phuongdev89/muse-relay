export type ReconciledOpenAiReplyStatus = "pending" | "done" | "failed";

export interface ReconciledOpenAiReplyMessage {
  id: string;
  conversation_id: string;
  role: string;
  agent_ref?: string | null;
  agent_name?: string | null;
  content: string | null;
  status?: string | null;
  error?: string | null;
  created_at?: string;
}

export interface FetchOpenAIMessageResult {
  data?: ReconciledOpenAiReplyMessage;
  error: string | null;
  status?: number;
}

export type ReconcileOpenAiReplyResult =
  | { outcome: "done"; message: ReconciledOpenAiReplyMessage }
  | { outcome: "failed"; message: ReconciledOpenAiReplyMessage }
  | { outcome: "not_found" }
  | { outcome: "cancelled" }
  | { outcome: "timeout" };

export interface ReconcileLateOpenAiReplyOptions {
  messageId: string;
  fetchById: (messageId: string) => Promise<FetchOpenAIMessageResult>;
  isCancelled?: () => boolean;
  pollIntervalMs?: number;
  timeoutMs?: number;
  delayFn?: (ms: number) => Promise<void>;
  onResolved?: (result: {
    outcome: "done" | "failed";
    message: ReconciledOpenAiReplyMessage;
  }) => Promise<void> | void;
}

const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reconciles a late-arriving OpenAI reply by polling its exact message ID
 * until a terminal status ("done" or "failed") is reached, avoiding false
 * failures while the server is still processing or when the message is not
 * in the latest 20-message page.
 */
export async function reconcileLateOpenAiReply(
  options: ReconcileLateOpenAiReplyOptions,
): Promise<ReconcileOpenAiReplyResult> {
  const {
    messageId,
    fetchById,
    isCancelled = () => false,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    delayFn = defaultDelay,
    onResolved,
  } = options;

  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    if (isCancelled()) {
      return { outcome: "cancelled" };
    }

    const res = await fetchById(messageId);
    if (isCancelled()) {
      return { outcome: "cancelled" };
    }

    if (res.status === 404) {
      return { outcome: "not_found" };
    }

    const msg = res.data;
    if (msg && msg.id === messageId) {
      if (msg.status === "done") {
        await onResolved?.({ outcome: "done", message: msg });
        return { outcome: "done", message: msg };
      }
      if (msg.status === "failed") {
        await onResolved?.({ outcome: "failed", message: msg });
        return { outcome: "failed", message: msg };
      }
    }

    if (Date.now() >= deadline) {
      return { outcome: "timeout" };
    }

    await delayFn(pollIntervalMs);
  }
}
