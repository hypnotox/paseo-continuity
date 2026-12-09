import { randomUUID } from "node:crypto";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { COMPACT_TOOL_DESCRIPTION, continueAfterCompaction } from "../shared/guidance.ts";
import { type AfterTurnCompactor, paseoCompactionContext } from "./after-turn-compaction.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, pendingConflict, pendingMetadata, readPending } from "./pending.ts";
import { compactsOutOfBand, dropsCompactionInstructions } from "./providers.ts";
import { refusal } from "./turn-action.ts";

/** The parts of Paseo's agent handle that compaction uses; tests substitute it. */
export type CompactionAgent = Pick<
  PaseoAgentHandle,
  "metadata" | "activeTurn" | "refresh" | "setMetadata" | "send"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
};

async function withdraw(agent: CompactionAgent, messageIds: readonly string[]): Promise<void> {
  for (const messageId of messageIds) await agent.queue.withdraw(messageId);
}

/**
 * Queues `/compact <instructions>` and a continue message on the calling
 * agent. Paseo delivers both after the current turn ends, in order, each slash
 * command as its own turn, so no turn-end hook has to act.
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
  const messageIds = [
    `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`,
    `${OWN_MESSAGE_PREFIX}continue-${randomUUID()}`,
  ] as const;
  // Record first, so a turn canceled while the messages are being queued can withdraw them.
  await agent.setMetadata(pendingMetadata({ kind: "compact", messageIds }));
  const carried = dropsCompactionInstructions(provider) ? instructions : undefined;
  await agent.send(`/compact ${instructions}`, {
    activeTurnBehavior: "queue",
    messageId: messageIds[0],
  });
  await agent.send(continueAfterCompaction(carried), {
    activeTurnBehavior: "queue",
    messageId: messageIds[1],
  });
  // A stop during the sends may have settled the turn before these messages were queued.
  await agent.refresh();
  const recorded = readPending(agent.metadata);
  if (signal.aborted || recorded?.kind !== "compact" || recorded.messageIds[0] !== messageIds[0]) {
    await withdraw(agent, messageIds);
    return refusal("The turn was stopped, so compaction was not queued.");
  }
  return { text: "Compaction is queued and starts when this turn ends. End your turn now." };
}

/**
 * Settles a pending compaction when the turn that requested it ends; that is
 * the first turn to end after the tool call. After a stop Paseo holds the
 * queue and would run the messages after the user's next prompt, so they are
 * withdrawn. Any other cancellation, such as an interrupting message, releases
 * the queue first, and the compaction then runs.
 */
export async function settleCompaction(
  agent: CompactionAgent,
  outcome: PluginTurnOutcome,
): Promise<void> {
  await agent.refresh();
  const pending = readPending(agent.metadata);
  if (pending?.kind !== "compact") return;
  await agent.setMetadata(pendingMetadata(null));
  if (outcome.kind !== "canceled") return;
  const { held } = await agent.queue.list();
  if (held) await withdraw(agent, pending.messageIds);
}

/** `compact_session`: queued on most providers, after the turn on Codex and omp. */
export function compactTool(afterTurn: AfterTurnCompactor) {
  return defineAgentTool({
    name: "compact_session",
    title: "Compact session",
    description: COMPACT_TOOL_DESCRIPTION,
    input: z.object({
      instructions: z
        .string()
        .trim()
        .min(1)
        .describe("What the compaction summary must preserve, briefly and concretely"),
    }),
    execute: ({ instructions }, { agent, paseo, signal }) => {
      if (compactsOutOfBand(agent.provider)) {
        return afterTurn.request(paseoCompactionContext(paseo, agent), instructions, signal);
      }
      return requestCompaction(paseo.agents.ref(agent.id), agent.provider, instructions, signal);
    },
  });
}
