import { randomUUID } from "node:crypto";
import type { AgentToolResult, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { TurnActionCancellation } from "../shared/guidance.ts";
import type { PaseoAgentHandle, PaseoAgentQueueItem } from "./paseo-types.ts";
import {
  isLive,
  isOwnMessage,
  OWN_MESSAGE_PREFIX,
  pendingConflict,
  pendingMetadata,
  readPending,
  type TurnAction,
} from "./pending.ts";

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

/**
 * The running turn an action can be recorded for, or why none can: Paseo did
 * not report a turn, or another action is live.
 */
export async function beginTurnAction(
  agent: TurnActionAgent,
  noun: string,
): Promise<{ readonly turnId: string } | { readonly refusal: string }> {
  await agent.refresh();
  const turnId = agent.activeTurn?.turnId;
  if (turnId === undefined) {
    return {
      refusal: `Paseo did not report the running turn, so the ${noun} cannot be scheduled.`,
    };
  }
  const conflict = await pendingConflict(agent);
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
    if (!confirmed) await clearTurnAction(agent, action.kind, action.turnId);
  }
}

/** Clears a pending action of the kind and returns it, or undefined when none was pending. */
export async function clearTurnAction<K extends TurnAction["kind"]>(
  agent: TurnActionAgent,
  kind: K,
  turnId: string,
): Promise<ActionOf<K> | undefined> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== kind || pending.turnId !== turnId) return undefined;
  await agent.setMetadata(pendingMetadata(null));
  return pending as ActionOf<K>;
}

type Claim<A> =
  | { readonly status: "none" }
  | { readonly status: "stale" }
  | { readonly status: "claimed"; readonly action: A };

/**
 * Claims a pending action when a turn ends. An action for another turn stays
 * while that turn runs; one left behind by a missed turn end is cleared as
 * stale. Claiming clears the entry, so no other trigger acts on it.
 */
async function claimTurnAction<K extends TurnAction["kind"]>(
  agent: TurnActionAgent,
  kind: K,
  endedTurnId: string | null,
): Promise<Claim<ActionOf<K>>> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== kind) return { status: "none" };
  if (pending.unconfirmed) {
    await agent.setMetadata(pendingMetadata(null));
    return { status: "none" };
  }
  const action = pending as ActionOf<K>;
  if (action.turnId !== endedTurnId) {
    if (isLive(agent, action)) return { status: "none" };
    await agent.setMetadata(pendingMetadata(null));
    return { status: "stale" };
  }
  await agent.setMetadata(pendingMetadata(null));
  return { status: "claimed", action };
}

/** A claimed action that may run, or why it must not. */
export type Settlement<A> =
  | { readonly stopped: true }
  | { readonly action: A }
  | { readonly cancellation: TurnActionCancellation };

/**
 * Claims the action of the kind when a turn ends and decides whether it may
 * run: a missed turn end, a stopped turn, or a failed turn cancels it.
 * Undefined when no such action waits for this turn.
 */
export async function settleTurnAction<K extends TurnAction["kind"]>(
  agent: TurnActionAgent,
  kind: K,
  endedTurnId: string | null,
  outcome: PluginTurnOutcome,
): Promise<Settlement<ActionOf<K>> | undefined> {
  const claim = await claimTurnAction(agent, kind, endedTurnId);
  if (claim.status === "none") return undefined;
  if (outcome.kind === "canceled") return { stopped: true };
  if (claim.status === "stale") {
    const error = "the plugin missed the end of the turn that requested it";
    return { cancellation: { reason: "failed", error } };
  }
  if (outcome.kind === "failed") {
    return { cancellation: { reason: "failed", error: outcome.error.message } };
  }
  return { action: claim.action };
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
    return { reason: "failed", error: error instanceof Error ? error.message : String(error) };
  }
  if (quiet === "quiet") return undefined;
  if (quiet === "busy") return { reason: "messages" };
  return { reason: "failed", error: "the agent did not become idle" };
}

/** Queues a message from the plugin, tagged so its own messages can be told apart. */
export function sendOwn(
  agent: Pick<TurnActionAgent, "send">,
  text: string,
  label: string,
): Promise<void> {
  return agent.send(text, {
    activeTurnBehavior: "queue",
    messageId: `${OWN_MESSAGE_PREFIX}${label}-${randomUUID()}`,
  });
}
