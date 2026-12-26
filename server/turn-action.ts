import { randomUUID } from "node:crypto";
import type { AgentToolResult, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import type { TurnActionCancellation } from "../shared/guidance.ts";
import type { CompactionCancellations } from "./cancellations.ts";
import { type DeliveryAgent, findDelivery } from "./delivery.ts";
import { clearIssue } from "./notifications.ts";
import type { PaseoAgentHandle, PaseoAgentQueueItem } from "./paseo-types.ts";
import {
  isLive,
  isOwnMessage,
  OWN_MESSAGE_PREFIX,
  type PendingAction,
  pendingMetadata,
  readPending,
  type TurnAction,
} from "./pending.ts";
import { readTransfer } from "./transfer.ts";

/** The parts of Paseo's agent handle that every turn action uses. */
export type TurnActionAgent = Pick<
  PaseoAgentHandle,
  "id" | "metadata" | "status" | "activeTurn" | "current" | "refresh" | "setMetadata" | "send"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list">;
  readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
};

type ActionOf<K extends TurnAction["kind"]> = Extract<TurnAction, { readonly kind: K }>;

/** "Idle" flickers at turn boundaries, so quiet must hold across two reads this far apart. */
const QUIET_POLL_MS = 250;
const QUIET_ATTEMPTS = 40;

/** What one look at an agent after its turn shows. */
type AgentState = "quiet" | "busy" | "settling";

/** A tool result that refuses the request. */
export function refusal(text: string): AgentToolResult {
  return { text, isError: true };
}

const NOUNS: Readonly<Record<PendingAction["kind"], string>> = {
  compact: "compaction",
  compacting: "compaction",
  resume: "continuation",
  "compact-after-turn": "compaction",
  handoff: "handoff",
};

/**
 * The refusal for a new request while another action is live, or undefined
 * when the agent may record one. Each agent has one pending action at a time.
 */
export async function pendingConflict(
  agent: Pick<DeliveryAgent, "id" | "queue" | "timeline" | "activeTurn"> &
    Pick<PaseoAgentHandle, "metadata" | "setMetadata">,
  cancellations: CompactionCancellations,
): Promise<string | undefined> {
  const transfer = readTransfer(agent.metadata);
  if (transfer)
    return `A handoff to agent ${transfer.successorId} is already recorded. Leave the prior task to the successor.`;
  const existing = readPending(agent.metadata);
  if (existing === undefined || !isLive(agent, existing)) return undefined;
  // omp can dispatch before its send returns. Do not release the slot until the final write.
  if (existing.kind === "resume" && existing.delivery.accepted) {
    const { messageId } = existing.delivery;
    const queue = await agent.queue.list();
    const queued = queue.items.find((item) => item.id === messageId);
    if (existing.retrySteer && (queue.held || queued?.held)) {
      await cancellations.saveReceipt(agent, { ...existing, retrySteer: false });
    }
    if (!queued && (await findDelivery(agent, existing.delivery))) {
      await agent.setMetadata({ ...pendingMetadata(null), ...clearIssue });
      return undefined;
    }
  }
  return `A ${NOUNS[existing.kind]} is already pending. End your turn to let it run.`;
}

/**
 * The running turn an action can be recorded for, or why none can: Paseo did
 * not report a turn, or another action is live.
 */
export async function beginTurnAction(
  agent: TurnActionAgent,
  noun: string,
  cancellations: CompactionCancellations,
): Promise<{ readonly turnId: string } | { readonly refusal: string }> {
  await agent.refresh();
  const turnId = agent.activeTurn?.turnId;
  if (turnId === undefined) {
    return {
      refusal: `Paseo did not report the running turn, so the ${noun} cannot be scheduled.`,
    };
  }
  const conflict = await pendingConflict(agent, cancellations);
  return conflict === undefined ? { turnId } : { refusal: conflict };
}

/**
 * An unconfirmed request must not execute later. Agents serialize requests and
 * turn ends through AgentWork. Only remove the action belonging to this turn.
 */
export async function recordTurnAction(
  agent: TurnActionAgent,
  action: TurnAction,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  let confirmed = false;
  try {
    // A daemon outage can prevent the cleanup read too. Until the last write, settlement must ignore the request.
    await agent.setMetadata(pendingMetadata({ ...action, unconfirmed: true }));
    await agent.refresh();
    const recorded = readPending(agent.metadata);
    const matches =
      !signal.aborted &&
      recorded?.kind === action.kind &&
      recorded.turnId === action.turnId &&
      agent.activeTurn?.turnId === action.turnId;
    if (!matches) return false;
    await agent.setMetadata(pendingMetadata(action));
    confirmed = !signal.aborted;
    return confirmed;
  } finally {
    if (!confirmed && (await matchesTurnAction(agent, action.kind, action.turnId)))
      await agent.setMetadata(pendingMetadata(null));
  }
}

/** Only touch a request made by this turn. A later turn may have replaced it. */
export async function matchesTurnAction(
  agent: TurnActionAgent,
  kind: TurnAction["kind"],
  turnId: string,
): Promise<boolean> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  return pending?.kind === kind && pending.turnId === turnId;
}

/** An action that may proceed or a cancellation to handle under the same lock. */
export type Settlement<A> =
  | { readonly stopped: true }
  | { readonly action: A }
  | { readonly cancellation: TurnActionCancellation };

/**
 * Call under AgentWork. Keep the request visible during preparation so a
 * restarted plugin can warn instead of silently abandoning it. Success
 * replaces it with the command or transfer. Cancellation clears it.
 */
export async function settleTurnAction<K extends TurnAction["kind"]>(
  agent: TurnActionAgent,
  kind: K,
  endedTurnId: string | null,
  outcome: PluginTurnOutcome,
): Promise<Settlement<ActionOf<K>> | undefined> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== kind) return;
  if (pending.unconfirmed) {
    await agent.setMetadata(pendingMetadata(null));
    return;
  }
  const action = pending as ActionOf<K>;
  const stale = action.turnId !== endedTurnId;
  if (stale && isLive(agent, action)) return;
  if (outcome.kind === "canceled") {
    await agent.setMetadata(pendingMetadata(null));
    return { stopped: true };
  }
  if (stale) {
    const error = "the plugin missed the end of the turn that requested it";
    return { cancellation: { reason: "failed", error } };
  }
  if (outcome.kind === "failed") {
    return { cancellation: { reason: "failed", error: outcome.error.message } };
  }
  return { action };
}

function isWaitingMessage(item: PaseoAgentQueueItem): boolean {
  return !isOwnMessage(item) && item.state === "queued";
}

/** Whether someone else's message waits in the agent's queue. */
export function hasWaitingMessage(items: readonly PaseoAgentQueueItem[]): boolean {
  return items.some(isWaitingMessage);
}

/**
 * Whether someone else has the agent's next turn after `endedTurnId`: their
 * message is queued, or another turn already runs, because Paseo starts the
 * next queued message before it reports the end of the turn before it.
 */
function nextTurnTaken(
  agent: Pick<TurnActionAgent, "activeTurn">,
  items: readonly PaseoAgentQueueItem[],
  endedTurnId: string | null,
): boolean {
  if (items.some((item) => !isOwnMessage(item))) return true;
  const activeTurnId = agent.activeTurn?.turnId;
  return activeTurnId !== undefined && activeTurnId !== endedTurnId;
}

/**
 * One look at the agent after the turn `endedTurnId`: busy when someone
 * else's message waits, another turn runs, or user input arrived since
 * `userMessageAt`; quiet when idle with an empty queue; otherwise still settling.
 */
export async function lookAfterTurn(
  agent: TurnActionAgent,
  endedTurnId: string,
  userMessageAt: string | null,
): Promise<AgentState> {
  await agent.refresh();
  const snapshot = agent.current();
  if (snapshot !== null && (snapshot.lastUserMessageAt ?? null) !== userMessageAt) return "busy";
  const { items } = await agent.queue.list();
  if (nextTurnTaken(agent, items, endedTurnId)) return "busy";
  const quiet =
    agent.status === "idle" && agent.activeTurn?.turnId === undefined && items.length === 0;
  return quiet ? "quiet" : "settling";
}

/**
 * Waits until the agent is idle with an empty queue on two looks in a row,
 * or reports that another turn or a message arrived, or that it timed out.
 */
async function awaitQuiet(
  agent: TurnActionAgent,
  endedTurnId: string,
  userMessageAt: string | null,
  pause: (ms: number) => Promise<void>,
): Promise<"quiet" | "busy" | "timeout"> {
  let quietLooks = 0;
  for (let attempt = 0; attempt < QUIET_ATTEMPTS; attempt += 1) {
    const state = await lookAfterTurn(agent, endedTurnId, userMessageAt);
    if (state === "busy") return state;
    quietLooks = state === "quiet" ? quietLooks + 1 : 0;
    if (quietLooks === 2) return "quiet";
    await pause(QUIET_POLL_MS);
  }
  return "timeout";
}

/**
 * Waits for the agent to be quiet after its turn, or returns why the action
 * must not run: another turn or a message arrived, or the agent stayed busy.
 */
export async function quietOrCancellation(
  agent: TurnActionAgent,
  endedTurnId: string,
  userMessageAt: string | null,
  pause: (ms: number) => Promise<void>,
): Promise<TurnActionCancellation | undefined> {
  let quiet: Awaited<ReturnType<typeof awaitQuiet>>;
  try {
    quiet = await awaitQuiet(agent, endedTurnId, userMessageAt, pause);
  } catch (error) {
    return { reason: "failed", error: errorMessage(error) };
  }
  if (quiet === "quiet") return undefined;
  if (quiet === "busy") return { reason: "messages" };
  return { reason: "failed", error: "the agent did not become idle" };
}

/** Clear the request before queueing its notice. Never withdraw another sender's message. */
export async function sendCancellation(
  agent: Pick<TurnActionAgent, "setMetadata" | "send">,
  text: string,
): Promise<void> {
  await agent.setMetadata(pendingMetadata(null));
  await agent.send(text, {
    activeTurnBehavior: "queue",
    messageId: `${OWN_MESSAGE_PREFIX}notice-${randomUUID()}`,
  });
}
