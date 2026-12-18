import { z } from "zod";
import {
  type DeliveryAgent,
  deliverySchema,
  findUserMessage,
  OWN_MESSAGE_PREFIX,
} from "./delivery.ts";
import { clearIssue } from "./notifications.ts";
import type { JsonValue, PaseoAgentHandle, PaseoAgentQueueItem } from "./paseo-types.ts";
import { readTransfer } from "./transfer.ts";

/** The metadata key under which the plugin records an agent's pending action. */
const PENDING_KEY = "paseo-continuity";

/** Public metadata key on a handoff successor naming its immediate predecessor's Paseo agent ID. */
export const PREDECESSOR_KEY = "paseo-continuity.predecessor";

export { OWN_MESSAGE_PREFIX };

/** A command stays live through the gap between leaving the queue and delivering its resume notes. */
const actionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("compact"),
    messageId: z.string(),
    afterCompactMessage: z.string(),
    startedAt: z.number(),
  }),
  z.object({
    kind: z.literal("compact-after-turn"),
    turnId: z.string(),
    unconfirmed: z.literal(true).optional(),
    instructions: z.string().nullable(),
    // A 0.2.x request only has instructions. Settlement knows how the provider used them.
    afterCompactMessage: z.string().optional(),
    userMessageAt: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("compacting"),
    interrupted: z.array(z.string()).optional(),
    messageId: z.string(),
    startedAt: z.number(),
    afterCompactMessage: z.string(),
  }),
  z.object({
    kind: z.literal("resume"),
    commandId: z.string().optional(),
    delivery: deliverySchema,
  }),
  z.object({
    kind: z.literal("handoff"),
    turnId: z.string(),
    unconfirmed: z.literal(true).optional(),
    kickoff: z.string(),
    userMessageAt: z.string().nullable(),
  }),
]);

export type PendingAction = z.infer<typeof actionSchema>;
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
  // Upgrade 0.2.x requests in flight. Releases that queued both messages up front
  // used messageIds and lack a command ID, so they cannot trigger a second resume.
  const parsed = actionSchema.safeParse({
    ...value,
    userMessageAt: value.userMessageAt ?? null,
    startedAt: value.startedAt ?? 0,
    ...(value.kind === "compact"
      ? { afterCompactMessage: value.afterCompactMessage ?? value.carriedInstructions ?? "" }
      : {}),
  });
  return parsed.data;
}

export function pendingMetadata(action: PendingAction | null): Record<string, JsonValue> {
  if (action === null) return { [PENDING_KEY]: null };
  const fields: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(action)) if (value !== undefined) fields[key] = value;
  return { [PENDING_KEY]: fields };
}

type PendingAgent = Pick<PaseoAgentHandle, "activeTurn">;

export function isLive(agent: PendingAgent, pending: PendingAction): boolean {
  return !("turnId" in pending) || agent.activeTurn?.turnId === pending.turnId;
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
  agent: Pick<DeliveryAgent, "queue" | "timeline" | "activeTurn"> &
    Pick<PaseoAgentHandle, "metadata" | "setMetadata">,
): Promise<string | undefined> {
  const transfer = readTransfer(agent.metadata);
  if (transfer)
    return `A handoff to agent ${transfer.successorId} is already recorded. Leave the prior task to the successor.`;
  const existing = readPending(agent.metadata);
  if (existing === undefined || !isLive(agent, existing)) return undefined;
  // omp can dispatch before its send returns. Do not release the slot until the final write.
  if (existing.kind === "resume" && existing.delivery.accepted) {
    const { messageId, startedAt } = existing.delivery;
    const queue = await agent.queue.list();
    if (
      !queue.items.some((item) => item.id === messageId) &&
      (await findUserMessage(agent.timeline, messageId, startedAt))
    ) {
      await agent.setMetadata({ ...pendingMetadata(null), ...clearIssue });
      return undefined;
    }
  }
  return `A ${NOUNS[existing.kind]} is already pending. End your turn to let it run.`;
}
