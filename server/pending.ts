import type { PaseoAgentHandle, PaseoAgentQueueItem } from "@getpaseo/client";
import type { JsonValue } from "@getpaseo/protocol/agent-types";

/** The metadata key under which the plugin records an agent's pending action. */
const PENDING_KEY = "paseo-continuity";

/** Every message the plugin queues carries an ID with this prefix. */
export const OWN_MESSAGE_PREFIX = "paseo-continuity-";

/** A compaction whose queued messages wait for the originating turn to end. */
interface PendingCompaction {
  readonly kind: "compact";
  readonly messageIds: readonly string[];
}

/**
 * A compaction that runs once the turn that requested it ends and the agent
 * is quiet, for Codex, which runs `/compact` at once even when queued.
 */
interface PendingCompactionAfterTurn {
  readonly kind: "compact-after-turn";
  readonly turnId: string;
  readonly instructions: string;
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
  if (value.kind === "compact" && Array.isArray(value.messageIds)) {
    const messageIds = value.messageIds.filter((id): id is string => typeof id === "string");
    return { kind: "compact", messageIds };
  }
  const { turnId, kickoff, userMessageAt, instructions } = value;
  if (
    value.kind === "compact-after-turn" &&
    typeof turnId === "string" &&
    typeof instructions === "string"
  ) {
    return {
      kind: "compact-after-turn",
      turnId,
      instructions,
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
    return { [PENDING_KEY]: { kind: action.kind, messageIds: [...action.messageIds] } };
  }
  if (action.kind === "compact-after-turn") {
    const { kind, turnId, instructions, userMessageAt } = action;
    return { [PENDING_KEY]: { kind, turnId, instructions, userMessageAt } };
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
 * its messages left the queue, a turn action once its turn is no longer running.
 */
export async function isLive(agent: PendingAgent, pending: PendingAction): Promise<boolean> {
  if (pending.kind !== "compact") return agent.activeTurn?.turnId === pending.turnId;
  const { items } = await agent.queue.list();
  return items.some((item) => pending.messageIds.includes(item.id));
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
