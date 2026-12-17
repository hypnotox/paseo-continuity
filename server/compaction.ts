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
import { queueContinuation } from "./continuation.ts";
import { type DeliveryAgent, findUserMessage } from "./delivery.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, pendingConflict, pendingMetadata, readPending } from "./pending.ts";
import {
  type CompactInput,
  compactCommand,
  compactsOutOfBand,
  dropsCompactionInstructions,
} from "./providers.ts";
import { refusal } from "./turn-action.ts";

/** The parts of Paseo's agent handle that compaction uses; tests substitute it. */
export type CompactionAgent = DeliveryAgent &
  Pick<PaseoAgentHandle, "id" | "metadata" | "refresh" | "setMetadata"> & {
    readonly queue: Pick<PaseoAgentHandle["queue"], "withdraw">;
  };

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
  const stopped = () => refusal("The turn was stopped, so compaction was not queued.");
  if (signal.aborted) return stopped();
  const messageId = `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`;
  const { afterCompactMessage, instructions } = input;
  let confirmed = false;
  try {
    await agent.setMetadata(
      pendingMetadata({ kind: "compact", messageId, afterCompactMessage, startedAt: Date.now() }),
    );
    if (signal.aborted) return stopped();
    await agent.send(compactCommand(provider, instructions), {
      activeTurnBehavior: "queue",
      messageId,
    });
    await agent.refresh();
    const recorded = readPending(agent.metadata);
    confirmed = !signal.aborted && recorded?.kind === "compact" && recorded.messageId === messageId;
    if (!confirmed) return stopped();
    return { text: "Compaction is queued and starts when this turn ends. End your turn now." };
  } finally {
    if (!confirmed) {
      const result = await agent.queue.withdraw(messageId);
      // A dispatch in progress can no longer be withdrawn. Keep its notes until its turn ends.
      if (result.withdrawn || result.reason === "not_found") {
        await agent.refresh();
        const recorded = readPending(agent.metadata);
        if (recorded?.kind === "compact" && recorded.messageId === messageId)
          await agent.setMetadata(pendingMetadata(null));
      }
    }
  }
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
  if (outcome.kind === "canceled" && outcome.reason !== "interrupted") {
    // Honor an explicit Stop without depending on queue or timeline reads.
    await agent.setMetadata(pendingMetadata(null));
    await agent.queue.withdraw(pending.messageId);
    return;
  }
  const { held, items } = await agent.queue.list();
  if (items.some((item) => item.id === pending.messageId)) {
    if (outcome.kind !== "canceled" || !held) return;
    await agent.queue.withdraw(pending.messageId);
    await agent.setMetadata(pendingMetadata(null));
    return;
  }
  const command = await findUserMessage(agent.timeline, pending.messageId, pending.startedAt);
  if (!turnId || command?.turnId !== turnId) return;
  if (outcome.kind === "canceled") {
    await agent.setMetadata(pendingMetadata(null));
    return;
  }
  await queueContinuation(agent, continueAfterCompaction(pending.afterCompactMessage));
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
