import { randomUUID } from "node:crypto";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { COMPACT_TOOL_DESCRIPTION, continueAfterCompaction } from "../shared/guidance.ts";
import { type AfterTurnCompactor, paseoCompactionContext } from "./after-turn-compaction.ts";
import type { AgentWork } from "./agent-work.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, pendingConflict, pendingMetadata, readPending } from "./pending.ts";
import { compactsOutOfBand, dropsCompactionInstructions } from "./providers.ts";
import { nextTurnTaken, refusal, sendOwn } from "./turn-action.ts";

/** The parts of Paseo's agent handle that compaction uses; tests substitute it. */
export type CompactionAgent = Pick<
  PaseoAgentHandle,
  "metadata" | "activeTurn" | "refresh" | "setMetadata" | "send"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
  readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
};

/** Timeline turns read to find the compaction turn; it is among the last when it ends. */
const TIMELINE_TURNS = 10;

/**
 * Queues `/compact <instructions>` on the calling agent. Paseo delivers it
 * after the current turn ends, as its own turn; `settleCompaction` decides at
 * that turn's end whether the agent needs a continue message.
 */
export async function requestCompaction(
  agent: CompactionAgent,
  provider: string,
  instructions: string,
  signal: AbortSignal,
): Promise<AgentToolResult> {
  await agent.refresh();
  const conflict = await pendingConflict(agent);
  if (conflict !== undefined) return refusal(conflict);
  const messageId = `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`;
  const carriedInstructions = dropsCompactionInstructions(provider) ? instructions : null;
  // Record first, so a turn canceled while the message is being queued can withdraw it.
  await agent.setMetadata(pendingMetadata({ kind: "compact", messageId, carriedInstructions }));
  await agent.send(`/compact ${instructions}`, { activeTurnBehavior: "queue", messageId });
  // A stop during the send may have settled the turn before the message was queued.
  await agent.refresh();
  const recorded = readPending(agent.metadata);
  if (signal.aborted || recorded?.kind !== "compact" || recorded.messageId !== messageId) {
    await agent.queue.withdraw(messageId);
    return refusal("The turn was stopped, so compaction was not queued.");
  }
  return { text: "Compaction is queued and starts when this turn ends. End your turn now." };
}

/** Where the compaction turn stands when some turn ends. */
type CompactionTurn =
  | { readonly state: "pending" }
  | { readonly state: "missed" }
  | { readonly state: "ended"; readonly carriedOn: boolean };

const PENDING = { state: "pending" } as const;
const MISSED = { state: "missed" } as const;

/**
 * Finds the turn that ran the `/compact` message in the timeline and places
 * the turn that just ended relative to it:
 * - The compaction turn itself: `carriedOn` tells whether the model called
 *   tools after compacting, as Antigravity often does, or a message was
 *   steered into the turn.
 * - An earlier turn: Paseo starts the next queued message before it reports
 *   the end of the turn before it, so the compaction turn may already run or
 *   even have ended; its own end follows and decides.
 * - A later turn, or a compaction turn no longer in reach: its end went
 *   unseen, such as across a plugin restart, so it is missed.
 */
async function compactionTurn(
  agent: CompactionAgent,
  messageId: string,
  endedTurnId: string | null,
): Promise<CompactionTurn> {
  const { entries } = await agent.timeline.refetch({
    direction: "tail",
    limit: TIMELINE_TURNS,
    wholeTurns: true,
  });
  const start = entries.findIndex(
    ({ item }) => item.type === "user_message" && item.messageId === messageId,
  );
  const turnId = entries[start]?.turnId;
  // A compaction turn that just started may not be recorded yet.
  if (turnId === undefined) return agent.activeTurn?.turnId !== undefined ? PENDING : MISSED;
  if (turnId === endedTurnId) {
    const carriedOn = entries.slice(start + 1).some(({ turnId: entryTurnId, item }) => {
      if (entryTurnId !== turnId) return false;
      if (item.type === "tool_call") return true;
      return item.type === "user_message" && !item.messageId?.startsWith(OWN_MESSAGE_PREFIX);
    });
    return { state: "ended", carriedOn };
  }
  const endedAt =
    endedTurnId === null ? -1 : entries.findIndex((entry) => entry.turnId === endedTurnId);
  if (endedAt !== -1) return endedAt < start ? PENDING : MISSED;
  return agent.activeTurn?.turnId === turnId ? PENDING : MISSED;
}

/**
 * Settles a pending compaction when a turn ends.
 * - Before `/compact` runs: after a stop Paseo holds the queue and would run
 *   it after the user's next prompt, so it is withdrawn. Any other
 *   cancellation, such as an interrupting message, releases the queue first,
 *   and the compaction then runs.
 * - When the compaction turn ends: the continue message follows unless the
 *   model already carried on in that turn, the turn was canceled, or someone
 *   else's message has the next turn.
 */
export async function settleCompaction(
  agent: CompactionAgent,
  turnId: string | null,
  outcome: PluginTurnOutcome,
): Promise<void> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== "compact") return;
  const { held, items } = await agent.queue.list();
  if (items.some((item) => item.id === pending.messageId)) {
    if (outcome.kind !== "canceled" || !held) return;
    await agent.queue.withdraw(pending.messageId);
    await agent.setMetadata(pendingMetadata(null));
    return;
  }
  const turn = await compactionTurn(agent, pending.messageId, turnId);
  if (turn.state === "pending") return;
  await agent.setMetadata(pendingMetadata(null));
  if (turn.state === "missed" || turn.carriedOn || outcome.kind === "canceled") return;
  if (nextTurnTaken(agent, items, turnId)) return;
  const carried = pending.carriedInstructions ?? undefined;
  await sendOwn(agent, continueAfterCompaction(carried), "continue");
}

/** `compact_session`: queued on most providers, after the turn on Codex and omp. */
export function compactTool(afterTurn: AfterTurnCompactor, work: AgentWork) {
  return defineAgentTool({
    name: "compact_session",
    title: "Compact session",
    description: COMPACT_TOOL_DESCRIPTION,
    input: z.object({
      instructions: z
        .string()
        .trim()
        .min(1)
        .describe(
          "Resume notes on Codex and OpenCode. Elsewhere, what the summary should preserve.",
        ),
    }),
    execute: ({ instructions }, { agent, paseo, signal }) => {
      if (compactsOutOfBand(agent.provider)) {
        return afterTurn.request(paseoCompactionContext(paseo, agent), instructions, signal);
      }
      return work.run(agent.id, () =>
        requestCompaction(paseo.agents.ref(agent.id), agent.provider, instructions, signal),
      );
    },
  });
}
