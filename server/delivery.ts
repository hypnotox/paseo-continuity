import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { findTimelineRows } from "./timeline.ts";

/** The plugin marks every message it queues so it cannot reset the input counter. */
export const OWN_MESSAGE_PREFIX = "paseo-continuity-";

export type DeliveryAgent = Pick<PaseoAgentHandle, "id" | "send" | "activeTurn" | "archivedAt"> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list">;
  readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
};

export const deliverySchema = z.object({
  // Sender and behavior are part of Paseo's receipt fingerprint. Older sends used queue.
  route: z.enum(["queue", "self"]).default("queue"),
  messageId: z.string(),
  text: z.string(),
  startedAt: z.number(),
  attemptedAt: z.number(),
  attempts: z.number().int().min(0).max(2),
  accepted: z.boolean(),
});
export type Delivery = z.infer<typeof deliverySchema>;

export function newDelivery(
  label: string,
  text: string,
  route: Delivery["route"] = "queue",
): Delivery {
  return {
    route,
    messageId: `${OWN_MESSAGE_PREFIX}${label}-${randomUUID()}`,
    text,
    startedAt: Date.now(),
    attemptedAt: 0,
    attempts: 0,
    accepted: false,
  };
}

type Timeline = DeliveryAgent["timeline"];

export async function findUserMessage(timeline: Timeline, messageId: string, since: number) {
  const rows = await findTimelineRows(
    timeline,
    { since },
    ({ item }) =>
      item.type === "user_message" &&
      (item.messageId === messageId || item.clientMessageId === messageId),
  );
  return rows[0];
}

/** A self-sent prompt is projected as an agent message, including when batched. */
export async function findDelivery(
  agent: Pick<DeliveryAgent, "id" | "timeline">,
  { route, messageId, startedAt }: Delivery,
) {
  if (route !== "self") return findUserMessage(agent.timeline, messageId, startedAt);
  const rows = await findTimelineRows(
    agent.timeline,
    { since: startedAt },
    ({ item }) =>
      item.type === "tool_call" &&
      item.callId === `paseo-agent-message:${messageId}` &&
      item.name === "agent_message" &&
      item.status === "completed" &&
      item.agentMessage?.event === "message" &&
      item.agentMessage.sender.id === agent.id &&
      item.agentMessage.sender.serverId === undefined,
  );
  return rows[0];
}

export type DeliveryResult =
  "waiting" | "confirmed" | "blocked" | "held" | "stalled" | "failed" | "unconfirmed" | "archived";

/**
 * One observation and at most one send. Persist the attempt before calling Paseo.
 * A lost reply can be retried once with the same receipt key and identical payload.
 * Never re-create an accepted item the user could have withdrawn.
 */
export async function deliver(
  agent: DeliveryAgent,
  message: Delivery,
  save: (next: Delivery, held?: boolean) => Promise<void>,
  now = Date.now(),
  canSend: () => boolean = () => true,
): Promise<DeliveryResult> {
  const { messageId, attemptedAt, attempts, accepted } = message;
  const { held, items } = await agent.queue.list();
  const queued = items.find((item) => item.id === messageId);
  if (queued) {
    const onHold = held || queued.held;
    if (!accepted) await save({ ...message, accepted: true }, onHold);
    if (onHold) return "held";
    const timeout = agent.activeTurn ? 15 * 60_000 : 60_000;
    return now - attemptedAt >= timeout ? "stalled" : "waiting";
  }
  if (attempts && (await findDelivery(agent, message))) return "confirmed";
  if (agent.archivedAt) return "archived";
  if (held) return "blocked";
  if (accepted) return now - attemptedAt >= 30_000 ? "unconfirmed" : "waiting";
  if (attempts && now - attemptedAt < 3000) return "waiting";
  if (attempts >= 2) return "failed";
  const sending = { ...message, attempts: attempts + 1, attemptedAt: now };
  await save(sending);
  if (!canSend()) return "waiting";
  try {
    await agent.send(
      message.text,
      message.route === "self"
        ? { activeTurnBehavior: "steer", sourceAgentId: agent.id, messageId }
        : { activeTurnBehavior: "queue", messageId },
    );
  } catch {
    // A rejection can also be a lost reply. Look in the queue and timeline before retrying.
    return "waiting";
  }
  await save({ ...sending, accepted: true });
  return "waiting";
}
