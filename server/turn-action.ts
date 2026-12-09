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
  "id" | "metadata" | "status" | "activeTurn" | "refresh" | "setMetadata" | "send"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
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
 * Whether a just-recorded action is still in place for its running turn. A
 * stop, or a parallel request, may have settled or replaced it meanwhile.
 */
export async function confirmTurnAction(
  agent: TurnActionAgent,
  kind: TurnAction["kind"],
  turnId: string,
  signal: AbortSignal,
): Promise<boolean> {
  await agent.refresh();
  const recorded = readPending(agent.metadata);
  return (
    !signal.aborted &&
    recorded?.kind === kind &&
    recorded.turnId === turnId &&
    agent.activeTurn?.turnId === turnId
  );
}

/** Clears a pending action of the kind and returns it, or undefined when none was pending. */
export async function clearTurnAction<K extends TurnAction["kind"]>(
  agent: TurnActionAgent,
  kind: K,
): Promise<ActionOf<K> | undefined> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== kind) return undefined;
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
  const action = pending as ActionOf<K>;
  if (action.turnId !== endedTurnId) {
    if (await isLive(agent, action)) return { status: "none" };
    await agent.setMetadata(pendingMetadata(null));
    return { status: "stale" };
  }
  await agent.setMetadata(pendingMetadata(null));
  return { status: "claimed", action };
}

/** A claimed action that may run, or why it must not. */
export type Settlement<A> =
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
  if (claim.status === "stale") {
    const error = "the plugin missed the end of the turn that requested it";
    return { cancellation: { reason: "failed", error } };
  }
  if (outcome.kind === "canceled") return { cancellation: { reason: "stopped" } };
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
export function nextTurnTaken(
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
 * else's message waits or another turn runs, quiet when idle with an empty
 * queue, otherwise still settling.
 */
export async function lookAfterTurn(
  agent: TurnActionAgent,
  endedTurnId: string,
): Promise<AgentState> {
  await agent.refresh();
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
  pause: (ms: number) => Promise<void>,
): Promise<"quiet" | "busy" | "timeout"> {
  let quietLooks = 0;
  for (let attempt = 0; attempt < QUIET_ATTEMPTS; attempt += 1) {
    const state = await lookAfterTurn(agent, endedTurnId);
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
  pause: (ms: number) => Promise<void>,
): Promise<TurnActionCancellation | undefined> {
  const quiet = await awaitQuiet(agent, endedTurnId, pause);
  if (quiet === "quiet") return undefined;
  if (quiet === "busy") return { reason: "messages" };
  return { reason: "failed", error: "the agent did not become idle" };
}

/**
 * Whether waiting messages can be withdrawn and sent again with the notice in
 * front without changing them: only plain user messages qualify. A resend
 * would mark another sender's message as the user's, drop a provider switch,
 * and turn a leading slash command into plain text.
 */
function canResend(waiting: readonly PaseoAgentQueueItem[]): boolean {
  if (waiting[0]?.text.startsWith("/")) return false;
  return waiting.every((item) => item.sender.kind === "user" && item.providerSwitch === undefined);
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

/**
 * Tells the agent why an action did not run. When the waiting messages are
 * plain user messages, they are withdrawn and sent again, the first with the
 * notice in front, so the agent reads why before it answers; otherwise the
 * notice is queued after them and they stay untouched.
 */
export async function deliverNotice(
  agent: TurnActionAgent,
  notice: string,
  report: (error: unknown) => void,
): Promise<void> {
  const { items } = await agent.queue.list();
  const waiting = items.filter(isWaitingMessage).sort((a, b) => a.seq - b.seq);
  const withdrawn: PaseoAgentQueueItem[] = [];
  if (canResend(waiting)) {
    for (const item of waiting) {
      const result = await agent.queue.withdraw(item.id);
      if (result.withdrawn) withdrawn.push(result.item);
    }
  }
  const [first, ...rest] = withdrawn;
  if (first === undefined) return sendOwn(agent, notice, "notice");
  const resend = [{ ...first, text: `${notice}\n\n${first.text}` }, ...rest];
  for (const [index, item] of resend.entries()) {
    try {
      await agent.send(item.text, { activeTurnBehavior: "queue", attachments: item.attachments });
    } catch (error) {
      const lost = withdrawn.slice(index).map((message) => message.text);
      const message = `could not resend withdrawn messages ${JSON.stringify(lost)}`;
      report(new Error(message, { cause: error }));
      return;
    }
  }
}
