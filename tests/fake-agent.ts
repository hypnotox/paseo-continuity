import type { PaseoAgentQueueItem, PaseoAgentQueueState } from "@getpaseo/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

export interface Queued {
  readonly id: string;
  readonly text: string;
  readonly attachments?: PaseoAgentQueueItem["attachments"];
  readonly sender?: PaseoAgentQueueItem["sender"];
  readonly behavior?: string | undefined;
}

/** A user message or a projected agent message in a turn. */
interface TimelineMessage {
  readonly turnId: string | undefined;
  readonly text: string;
  readonly messageId?: string;
  readonly senderId?: string;
  readonly images?: readonly unknown[];
}

export const TURN = "turn-1";

/**
 * An agent handle that keeps its metadata, status, queue, and timeline in
 * memory; everything the plugin sends lands in the queue.
 */
export function fakeAgent(id = "old-agent") {
  let nextId = 0;
  const state = {
    metadata: {} as Record<string, JsonValue>,
    status: "running" as string,
    activeTurn: { turnId: TURN, startedAt: null } as { turnId: string; startedAt: null } | null,
    lastUserMessageAt: "t0" as string | null,
    queue: [] as Queued[],
    timeline: [] as TimelineMessage[],
    archived: false,
    failArchive: false,
  };
  const listeners = new Set<(queue: PaseoAgentQueueState) => void>();
  const queueState = (): PaseoAgentQueueState => ({
    held: false,
    items: state.queue.map((item, index) => ({
      id: item.id,
      seq: index + 1,
      enqueuedAt: "",
      text: item.text,
      attachments: item.attachments,
      sender: item.sender ?? { kind: "user" },
      held: false,
      state: "queued",
    })),
  });
  const notify = () => {
    for (const listener of listeners) listener(queueState());
  };
  const agent = {
    id,
    get metadata() {
      return state.metadata;
    },
    get status() {
      return state.status;
    },
    get activeTurn() {
      return state.activeTurn;
    },
    current: () => ({
      id,
      provider: "claude",
      model: "opus",
      currentModeId: "default",
      thinkingOptionId: "high",
      metadata: state.metadata,
      lastUserMessageAt: state.lastUserMessageAt,
    }),
    refresh: async () => null,
    setMetadata: async (patch: Record<string, JsonValue>) => {
      const next = { ...state.metadata };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      state.metadata = next;
    },
    send: async (
      text: string,
      options?: {
        messageId?: string;
        attachments?: Queued["attachments"];
        activeTurnBehavior?: string;
        sourceAgentId?: string;
      },
    ) => {
      nextId += 1;
      state.queue.push({
        id: options?.messageId ?? `sent-${nextId}`,
        text,
        attachments: options?.attachments,
        behavior: options?.activeTurnBehavior,
        ...(options?.sourceAgentId
          ? { sender: { kind: "agent_message" as const, agentId: options.sourceAgentId } }
          : {}),
      });
      notify();
    },
    archive: async () => {
      if (state.failArchive) throw new Error("archive refused");
      state.archived = true;
      return { archivedAt: "now" };
    },
    queue: {
      list: async () => queueState(),
      withdraw: async (messageId: string) => {
        const item = queueState().items.find((candidate) => candidate.id === messageId);
        if (item === undefined) return { withdrawn: false as const, reason: "not_found" as const };
        state.queue = state.queue.filter((queued) => queued.id !== messageId);
        return { withdrawn: true as const, item };
      },
      subscribe: (listener: (queue: PaseoAgentQueueState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    timeline: {
      refetch: async () => ({
        entries: state.timeline.map((message) => ({
          turnId: message.turnId,
          item: message.senderId
            ? {
                type: "tool_call" as const,
                callId: `paseo-agent-message:${message.messageId}`,
                name: "agent_message",
                status: "completed" as const,
                agentMessage: {
                  event: "message" as const,
                  sender: { id: message.senderId },
                  text: message.text,
                },
              }
            : {
                type: "user_message" as const,
                text: message.text,
                messageId: message.messageId,
                images: message.images,
              },
        })),
      }),
    },
  };
  /**
   * The requesting turn ends and the agent goes idle, or, when `deliver` is
   * set, Paseo starts the next turn with the queue's first message, as it
   * does before the turn-end hook runs.
   */
  const endTurn = (options: { deliver?: boolean } = {}) => {
    const [next, ...rest] = state.queue;
    if (options.deliver && next !== undefined) {
      state.queue = rest;
      state.activeTurn = { turnId: `turn-for-${next.id}`, startedAt: null };
      notify();
      return;
    }
    state.status = "idle";
    state.activeTurn = null;
  };
  /** Someone queues a message while the turn runs; the user unless a sender is given. */
  const queues = (text: string, extra: Partial<Queued> = {}) => {
    nextId += 1;
    state.queue.push({ id: `queued-${nextId}`, text, ...extra });
    notify();
  };
  return { state, agent, endTurn, queues };
}

/** Lets queued serialized work run. */
export const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

export const report = (error: unknown) => {
  throw error;
};
