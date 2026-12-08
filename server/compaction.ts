import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { COMPACT_TOOL_DESCRIPTION, continueAfterCompaction } from "../shared/guidance.ts";
import { pendingMetadata, readPending } from "./pending.ts";
import { dropsCompactionInstructions } from "./providers.ts";

function refusal(text: string): AgentToolResult {
  return { text, isError: true };
}

/**
 * `compact_session` queues `/compact <instructions>` and a continue message on
 * the calling agent. Paseo delivers both after the current turn ends, in order,
 * each slash command as its own turn, so no turn-end hook has to act.
 */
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
  async execute({ instructions }, { agent, paseo }) {
    const ref = paseo.agents.ref(agent.id);
    await ref.refresh();
    if (readPending(ref.metadata) !== undefined) {
      return refusal(
        "A compaction is already requested for this turn. End your turn to let it run.",
      );
    }
    const compactId = `paseo-continuity-compact-${randomUUID()}`;
    const continueId = `paseo-continuity-continue-${randomUUID()}`;
    // Record first, so a turn canceled while the messages are being queued can withdraw them.
    await ref.setMetadata(
      pendingMetadata({ kind: "compact", messageIds: [compactId, continueId] }),
    );
    const carried = dropsCompactionInstructions(agent.provider) ? instructions : undefined;
    await ref.send(`/compact ${instructions}`, {
      activeTurnBehavior: "queue",
      messageId: compactId,
    });
    await ref.send(continueAfterCompaction(carried), {
      activeTurnBehavior: "queue",
      messageId: continueId,
    });
    return { text: "Compaction is queued and starts when this turn ends. End your turn now." };
  },
});

/**
 * Settles a pending compaction when the turn that requested it ends. The
 * requesting turn is the first to end after the tool call. When it was
 * canceled, the queued messages are withdrawn, because Paseo would otherwise
 * hold them and run them after the user's next prompt.
 */
export async function settleCompaction(
  paseo: PaseoApi,
  agentId: string,
  outcome: PluginTurnOutcome,
): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  await ref.refresh();
  const pending = readPending(ref.metadata);
  if (pending === undefined) return;
  if (outcome.kind === "canceled") {
    for (const messageId of pending.messageIds) await ref.queue.withdraw(messageId);
  }
  await ref.setMetadata(pendingMetadata(null));
}
