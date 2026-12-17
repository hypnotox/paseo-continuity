import type { JsonValue, PaseoAgentHandle, PaseoAgentQueueItem } from "./paseo-types.ts";

/** The metadata key under which the plugin records an agent's pending action. */
const PENDING_KEY = "paseo-continuity";

/** Public metadata key on a handoff successor naming its immediate predecessor's Paseo agent ID. */
export const PREDECESSOR_KEY = "paseo-continuity.predecessor";

/** Every message the plugin queues carries an ID with this prefix. */
export const OWN_MESSAGE_PREFIX = "paseo-continuity-";

/**
 * A queued `/compact`, from the tool call until the turn that runs it ends;
 * that turn's end decides whether a continue message follows.
 */
interface PendingCompaction {
  readonly kind: "compact";
  /** The ID of the queued `/compact` message. */
  readonly messageId: string;
  readonly afterCompactMessage: string;
}

/**
 * A compaction that runs once the turn that requested it ends and the agent
 * is quiet, for providers where Paseo runs `/compact` out of band (Codex and omp).
 */
interface PendingCompactionAfterTurn {
  readonly kind: "compact-after-turn";
  readonly turnId: string;
  readonly instructions: string | null;
  readonly afterCompactMessage: string;
  /** The agent's last user message time at the request; a later one means input arrived. */
  readonly userMessageAt: string | null;
}

/** A handoff that runs once the turn that requested it ends. */
interface PendingHandoff {
  readonly kind: "handoff";
  readonly turnId: string;
  readonly kickoff: string;
  /** The agent's last user message time at the request; a later one means input arrived. */
  readonly userMessageAt: string | null;
}

export type PendingAction = PendingCompaction | PendingCompactionAfterTurn | PendingHandoff;

/** An action that runs when the turn that requested it ends. */
export type TurnAction = Extract<PendingAction, { readonly turnId: string }>;

/** Paseo records the plugin's own sends as user messages too, so only the ID tells them apart. */
export function isOwnMessage(item: Pick<PaseoAgentQueueItem, "id">): boolean {
  return item.id.startsWith(OWN_MESSAGE_PREFIX);
}

export function readPending(
  metadata: Readonly<Record<string, JsonValue>> | null | undefined,
): PendingAction | undefined {
  const value = metadata?.[PENDING_KEY];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const {
    turnId,
    kickoff,
    userMessageAt,
    instructions,
    messageId,
    carriedInstructions,
    afterCompactMessage,
  } = value;
  // Entries from 0.1.0 listed `messageIds` and queued their continue message up front; they are ignored.
  if (value.kind === "compact" && typeof messageId === "string") {
    return {
      kind: "compact",
      messageId,
      afterCompactMessage:
        typeof afterCompactMessage === "string"
          ? afterCompactMessage
          : typeof carriedInstructions === "string"
            ? carriedInstructions
            : "",
    };
  }
  if (
    value.kind === "compact-after-turn" &&
    typeof turnId === "string" &&
    (typeof instructions === "string" ||
      (instructions === null && typeof afterCompactMessage === "string"))
  ) {
    return {
      kind: "compact-after-turn",
      turnId,
      instructions,
      afterCompactMessage:
        typeof afterCompactMessage === "string" ? afterCompactMessage : (instructions ?? ""),
      userMessageAt: typeof userMessageAt === "string" ? userMessageAt : null,
    };
  }
  if (value.kind === "handoff" && typeof turnId === "string" && typeof kickoff === "string") {
    return {
      kind: "handoff",
      turnId,
      kickoff,
      userMessageAt: typeof userMessageAt === "string" ? userMessageAt : null,
    };
  }
  return undefined;
}

export function pendingMetadata(action: PendingAction | null): Record<string, JsonValue> {
  if (action === null) return { [PENDING_KEY]: null };
  if (action.kind === "compact") {
    const { kind, messageId, afterCompactMessage } = action;
    return { [PENDING_KEY]: { kind, messageId, afterCompactMessage } };
  }
  if (action.kind === "compact-after-turn") {
    const { kind, turnId, instructions, afterCompactMessage, userMessageAt } = action;
    return { [PENDING_KEY]: { kind, turnId, instructions, afterCompactMessage, userMessageAt } };
  }
  const { kind, turnId, kickoff, userMessageAt } = action;
  return { [PENDING_KEY]: { kind, turnId, kickoff, userMessageAt } };
}

/** The parts of Paseo's agent handle that tell whether a pending action is still live. */
export type PendingAgent = Pick<PaseoAgentHandle, "activeTurn"> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list">;
};

/**
 * Whether a recorded action still waits to run. A restarted plugin can miss
 * the turn end that would have cleared it: a queued compaction is stale once
 * its `/compact` left the queue, a turn action once its turn is no longer
 * running. A compaction whose `/compact` already ran may be replaced, because
 * only the compaction turn or a later one can request again.
 */
export async function isLive(agent: PendingAgent, pending: PendingAction): Promise<boolean> {
  if (pending.kind !== "compact") return agent.activeTurn?.turnId === pending.turnId;
  const { items } = await agent.queue.list();
  return items.some((item) => item.id === pending.messageId);
}

const NOUNS: Readonly<Record<PendingAction["kind"], string>> = {
  compact: "compaction",
  "compact-after-turn": "compaction",
  handoff: "handoff",
};

/**
 * The refusal for a new request while another action is live, or undefined
 * when the agent may record one. Each agent has one pending action at a time.
 */
export async function pendingConflict(
  agent: PendingAgent & Pick<PaseoAgentHandle, "metadata">,
): Promise<string | undefined> {
  const existing = readPending(agent.metadata);
  if (existing === undefined || !(await isLive(agent, existing))) return undefined;
  return `A ${NOUNS[existing.kind]} is already pending. End your turn to let it run.`;
}
