import { EventEmitter } from "node:events";

const MESSAGE_RESULT_PREFIX = "message_result:";
const MESSAGE_QUEUED_PREFIX = "message_queued:";
const PATCH_QUEUED_PREFIX = "patch_queued:";
const PATCH_SYNC_EVENT = "patch_sync_requested";
const TOOL_PROJECT_UPDATED_PREFIX = "tool_project_updated:";
const PRODUCTION_SLOT_RELEASED_PREFIX = "production_slot_released:";
const RELAY_SHUTDOWN_EVENT = "relay_shutdown";

export interface ToolProjectUpdateEvent {
  project_id: string;
  state_revision?: number;
  updated_at: string;
}

class RelayEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  private waitForEvent(
    eventName: string,
    timeoutMs: number,
    signal?: AbortSignal,
    wakeOnShutdown = false,
  ): Promise<boolean> {
    if (signal?.aborted || timeoutMs <= 0) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;

      const cleanup = () => {
        this.emitter.removeListener(eventName, onEvent);
        if (wakeOnShutdown) {
          this.emitter.removeListener(RELAY_SHUTDOWN_EVENT, onShutdown);
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onEvent = () => finish(true);
      const onShutdown = () => finish(false);
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);

      this.emitter.once(eventName, onEvent);
      if (wakeOnShutdown) {
        this.emitter.once(RELAY_SHUTDOWN_EVENT, onShutdown);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Notifies any waiter that a result has landed for `messageId`. */
  emitMessageResult(messageId: string): void {
    this.emitter.emit(`${MESSAGE_RESULT_PREFIX}${messageId}`);
  }

  /**
   * Resolves `true` as soon as `emitMessageResult(messageId)` fires, or `false`
   * if `timeoutMs` elapses or `signal` aborts.
   */
  waitForMessageResult(
    messageId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.waitForEvent(
      `${MESSAGE_RESULT_PREFIX}${messageId}`,
      timeoutMs,
      signal,
    );
  }

  /** Notifies listeners that a new pending message was queued for `recipient`. */
  emitMessageQueued(recipient: string, messageId: string): void {
    const key = recipient.trim().toLowerCase();
    if (key && messageId) {
      this.emitter.emit(`${MESSAGE_QUEUED_PREFIX}${key}`, messageId);
    }
  }

  /** Subscribes to new pending messages queued for `recipient`. */
  onMessageQueued(
    recipient: string,
    cb: (messageId: string) => void,
  ): () => void {
    const eventName = `${MESSAGE_QUEUED_PREFIX}${recipient.trim().toLowerCase()}`;
    this.emitter.on(eventName, cb);
    return () => {
      this.emitter.removeListener(eventName, cb);
    };
  }

  /**
   * Resolves `true` when `emitMessageQueued(recipient, messageId)` fires, or `false` on
   * timeout, abort, or relay shutdown.
   */
  waitForRecipientMessage(
    recipient: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.waitForEvent(
      `${MESSAGE_QUEUED_PREFIX}${recipient.trim().toLowerCase()}`,
      timeoutMs,
      signal,
      true,
    );
  }

  /** Notifies listeners that a new pending patch was queued for `recipient`. */
  emitPatchQueued(recipient: string, patchId: string): void {
    const key = recipient.trim().toLowerCase();
    if (key && patchId) {
      this.emitter.emit(`${PATCH_QUEUED_PREFIX}${key}`, patchId);
    }
  }

  /** Subscribes to new pending patches queued for `recipient`. */
  onPatchQueued(
    recipient: string,
    cb: (patchId: string) => void,
  ): () => void {
    const eventName = `${PATCH_QUEUED_PREFIX}${recipient.trim().toLowerCase()}`;
    this.emitter.on(eventName, cb);
    return () => {
      this.emitter.removeListener(eventName, cb);
    };
  }

  /**
   * Resolves `true` when `emitPatchQueued(recipient, patchId)` fires, or `false` on
   * timeout, abort, or relay shutdown.
   */
  waitForRecipientPatch(
    recipient: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.waitForEvent(
      `${PATCH_QUEUED_PREFIX}${recipient.trim().toLowerCase()}`,
      timeoutMs,
      signal,
      true,
    );
  }

  /** Signals the migration sync loop to wake up and dispatch pending patches. */
  emitPatchSyncRequested(ownerId?: string): void {
    this.emitter.emit(PATCH_SYNC_EVENT, ownerId);
  }

  /** Registers a listener for patch sync wakeup requests; returns an unsubscribe fn. */
  onPatchSyncRequested(cb: (ownerId?: string) => void): () => void {
    this.emitter.on(PATCH_SYNC_EVENT, cb);
    return () => {
      this.emitter.removeListener(PATCH_SYNC_EVENT, cb);
    };
  }

  emitMuse4aiRoomUpdated(ownerId: string, groupId: string): void {
    this.emitter.emit(`m4a_room_updated:${ownerId}:${groupId}`);
  }

  onMuse4aiRoomUpdated(ownerId: string, groupId: string, callback: () => void): () => void {
    const event = `m4a_room_updated:${ownerId}:${groupId}`;
    this.emitter.on(event, callback);
    return () => { this.emitter.off(event, callback); };
  }

  /** Notifies SSE listeners that a tool project state or manager status changed. */
  emitToolProjectUpdated(
    projectId: string,
    meta?: { state_revision?: number; updated_at?: string },
  ): void {
    const key = projectId.trim().toLowerCase();
    if (!key) return;
    this.emitter.emit(`${TOOL_PROJECT_UPDATED_PREFIX}${key}`, {
      project_id: projectId,
      ...(typeof meta?.state_revision === "number" && Number.isFinite(meta.state_revision)
        ? { state_revision: meta.state_revision }
        : {}),
      updated_at: meta?.updated_at || new Date().toISOString(),
    } satisfies ToolProjectUpdateEvent);
  }

  /** Subscribes to tool project update notifications; returns an unsubscribe fn. */
  onToolProjectUpdated(
    projectId: string,
    cb: (payload: ToolProjectUpdateEvent) => void,
  ): () => void {
    const eventName = `${TOOL_PROJECT_UPDATED_PREFIX}${projectId.trim().toLowerCase()}`;
    this.emitter.on(eventName, cb);
    return () => {
      this.emitter.removeListener(eventName, cb);
    };
  }

  /** Notifies waiting dispatch/failover tasks that an agent slot was freed for `ownerId`. */
  emitProductionSlotReleased(ownerId: string): void {
    const key = ownerId.trim().toLowerCase();
    if (key) {
      this.emitter.emit(`${PRODUCTION_SLOT_RELEASED_PREFIX}${key}`);
    }
  }

  /**
   * Waits until a production slot is released for `ownerId`, `timeoutMs` elapses,
   * `signal` aborts, or the relay shuts down.
   */
  waitForProductionSlot(
    ownerId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const key = ownerId.trim().toLowerCase();
    if (!key) return Promise.resolve(false);
    return this.waitForEvent(
      `${PRODUCTION_SLOT_RELEASED_PREFIX}${key}`,
      timeoutMs,
      signal,
      true,
    );
  }

  /** Wakes all long-polling waiters and WS listeners on relay shutdown. */
  emitRelayShutdown(): void {
    this.emitter.emit(RELAY_SHUTDOWN_EVENT);
  }

  /** Subscribes to relay shutdown notification; returns an unsubscribe fn. */
  onRelayShutdown(cb: () => void): () => void {
    this.emitter.on(RELAY_SHUTDOWN_EVENT, cb);
    return () => {
      this.emitter.removeListener(RELAY_SHUTDOWN_EVENT, cb);
    };
  }
}

export const relayEvents = new RelayEventBus();
