import { randomUUID } from "node:crypto";
import type { PaseoAgentHandle } from "@getpaseo/client";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { COMPACT_TOOL_DESCRIPTION, continueAfterCompaction } from "../shared/guidance.ts";
import { type PendingAction, pendingMetadata, readPending } from "./pending.ts";
import { dropsCompactionInstructions } from "./providers.ts";

/** The parts of Paseo's agent handle that compaction uses; tests substitute it. */
export type CompactionAgent = Pick<
  PaseoAgentHandle,
  "metadata" | "refresh" | "setMetadata" | "send"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
};

function refusal(text: string): AgentToolResult {
  return { text, isError: true };
}

async function isStillQueued(agent: CompactionAgent, pending: PendingAction): Promise<boolean> {
  const { items } = await agent.queue.list();
  return items.some((item) => pending.messageIds.includes(item.id));
}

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
  const existing = readPending(agent.metadata);
  // An entry whose messages left the queue is stale: a plugin restart missed its turn end.
  if (existing !== undefined && (await isStillQueued(agent, existing))) {
    return refusal("A compaction is already queued. End your turn to let it run.");
  }
  const messageIds = [
    `paseo-continuity-compact-${randomUUID()}`,
    `paseo-continuity-continue-${randomUUID()}`,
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
  if (signal.aborted || recorded?.messageIds[0] !== messageIds[0]) {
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
  if (pending === undefined) return;
  await agent.setMetadata(pendingMetadata(null));
  if (outcome.kind !== "canceled") return;
  const { held } = await agent.queue.list();
  if (held) await withdraw(agent, pending.messageIds);
}

export const compactSession = defineAgentTool({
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
  execute: ({ instructions }, { agent, paseo, signal }) =>
    requestCompaction(paseo.agents.ref(agent.id), agent.provider, instructions, signal),
});
