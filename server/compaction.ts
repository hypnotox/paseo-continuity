import { randomUUID } from "node:crypto";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { compactToolDescription, continueAfterCompaction } from "../shared/guidance.ts";
import { type AfterTurnCompactor, paseoCompactionContext } from "./after-turn-compaction.ts";
import type { AgentWork } from "./agent-work.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, pendingConflict, pendingMetadata, readPending } from "./pending.ts";
import {
  type CompactInput,
  compactCommand,
  compactsOutOfBand,
  dropsCompactionInstructions,
} from "./providers.ts";
import { refusal, sendOwn } from "./turn-action.ts";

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
 * Queue the native command as its own turn. When it ends, `settleCompaction`
 * queues the resume notes.
 */
export async function requestCompaction(
  agent: CompactionAgent,
  provider: string,
  input: CompactInput,
  signal: AbortSignal,
): Promise<AgentToolResult> {
  await agent.refresh();
  const conflict = await pendingConflict(agent);
  if (conflict !== undefined) return refusal(conflict);
  const messageId = `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`;
  const { afterCompactMessage, instructions } = input;
  // Record first, so a turn canceled while the message is being queued can withdraw it.
  await agent.setMetadata(pendingMetadata({ kind: "compact", messageId, afterCompactMessage }));
  await agent.send(compactCommand(provider, instructions), {
    activeTurnBehavior: "queue",
    messageId,
  });
  // A stop during the send may have settled the turn before the message was queued.
  await agent.refresh();
  const recorded = readPending(agent.metadata);
  if (signal.aborted || recorded?.kind !== "compact" || recorded.messageId !== messageId) {
    await agent.queue.withdraw(messageId);
    return refusal("The turn was stopped, so compaction was not queued.");
  }
  return { text: "Compaction is queued and starts when this turn ends. End your turn now." };
}

/** Locate the command by ID, even when Paseo started a later turn before this hook. */
async function compactionTurn(
  agent: CompactionAgent,
  messageId: string,
  endedTurnId: string | null,
): Promise<"pending" | "missed" | "ended"> {
  const { entries } = await agent.timeline.refetch({
    direction: "tail",
    limit: TIMELINE_TURNS,
    wholeTurns: true,
  });
  const start = entries.findIndex(
    ({ item }) =>
      item.type === "user_message" &&
      (item.messageId === messageId || item.clientMessageId === messageId),
  );
  const turnId = entries[start]?.turnId;
  if (turnId === undefined) return agent.activeTurn?.turnId !== undefined ? "pending" : "missed";
  if (turnId === endedTurnId) return "ended";
  const endedAt =
    endedTurnId === null ? -1 : entries.findIndex((entry) => entry.turnId === endedTurnId);
  if (endedAt !== -1) return endedAt < start ? "pending" : "missed";
  return agent.activeTurn?.turnId === turnId ? "pending" : "missed";
}

/**
 * Settles a pending compaction when a turn ends.
 * - Before `/compact` runs: after a stop Paseo holds the queue and would run
 *   it after the user's next prompt, so it is withdrawn. Any other
 *   cancellation, such as an interrupting message, releases the queue first,
 *   and the compaction then runs.
 * - At the end of compaction, queue resume notes even when other work is underway.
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
  if (turn === "pending") return;
  await agent.setMetadata(pendingMetadata(null));
  if (turn === "missed" || outcome.kind === "canceled") return;
  await sendOwn(agent, continueAfterCompaction(pending.afterCompactMessage), "continue");
}

/** `compact_session`: queued on most providers, after the turn on Codex and omp. */
export function compactTool(provider: string, afterTurn: AfterTurnCompactor, work: AgentWork) {
  const guided = !dropsCompactionInstructions(provider);
  const afterCompactMessage = z
    .string()
    .trim()
    .min(1)
    .describe("Resume notes sent after compaction, including the next step.");
  const instructions = z
    .string()
    .trim()
    .min(1)
    .describe("What the native summary should preserve.")
    .optional();
  return defineAgentTool({
    name: "compact_session",
    title: "Compact session",
    description: compactToolDescription(guided),
    input: guided
      ? z.strictObject({ instructions, afterCompactMessage })
      : z.strictObject({ afterCompactMessage }),
    execute: (input, { agent, paseo, signal }) => {
      if (compactsOutOfBand(agent.provider)) {
        return afterTurn.request(paseoCompactionContext(paseo, agent), input, signal);
      }
      return work.run(agent.id, () =>
        requestCompaction(paseo.agents.ref(agent.id), agent.provider, input, signal),
      );
    },
  });
}
