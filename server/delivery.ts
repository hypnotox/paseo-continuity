import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PaseoAgentHandle } from "./paseo-types.ts";

/** The plugin marks every message it queues so it cannot reset the input counter. */
export const OWN_MESSAGE_PREFIX = "paseo-continuity-";

export type DeliveryAgent = Pick<PaseoAgentHandle, "send" | "activeTurn" | "archivedAt"> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list">;
  readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
};

export const deliverySchema = z.object({
  messageId: z.string(),
  text: z.string(),
  startedAt: z.number(),
  attemptedAt: z.number(),
  attempts: z.number().int().min(0).max(2),
  accepted: z.boolean(),
});
export type Delivery = z.infer<typeof deliverySchema>;

export function newDelivery(label: string, text: string): Delivery {
  return {
    messageId: `${OWN_MESSAGE_PREFIX}${label}-${randomUUID()}`,
    text,
    startedAt: Date.now(),
    attemptedAt: 0,
    attempts: 0,
    accepted: false,
  };
}

type Timeline = DeliveryAgent["timeline"];
type Page = Awaited<ReturnType<Timeline["refetch"]>>;

type Entry = Page["entries"][number];

/** Page back to the attempt, even if a single long turn already filled the tail. */
export async function findTimelineRows(
  timeline: Timeline,
  since: number,
  matches: (entry: Entry) => boolean,
  wholeTurns = false,
): Promise<Entry[]> {
  let page: Page = await timeline.refetch({ direction: "tail", limit: 64, wholeTurns });
  for (;;) {
    if (page.error) throw new Error(page.error);
    const rows = page.entries.filter(matches);
    if (rows.length) return rows;
    const cursor = page.startCursor;
    if (!page.hasOlder || !cursor || page.reset || page.staleCursor) return [];
    const first = page.entries[0];
    if (first && Date.parse(first.timestamp) < since - 5000) return [];
    page = await timeline.refetch({ direction: "before", cursor, limit: 64, wholeTurns });
    if (
      page.startCursor &&
      (page.startCursor.epoch !== cursor.epoch || page.startCursor.seq >= cursor.seq)
    )
      return [];
  }
}

export async function findUserMessage(timeline: Timeline, messageId: string, since: number) {
  const rows = await findTimelineRows(
    timeline,
    since,
    ({ item }) =>
      item.type === "user_message" &&
      (item.messageId === messageId || item.clientMessageId === messageId),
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
  save: (next: Delivery) => Promise<void>,
  now = Date.now(),
  canSend: () => boolean = () => true,
): Promise<DeliveryResult> {
  const { messageId, attemptedAt, attempts, accepted } = message;
  const { held, items } = await agent.queue.list();
  const queued = items.some((item) => item.id === messageId);
  if (queued) {
    if (!accepted) await save({ ...message, accepted: true });
    if (held) return "held";
    const timeout = agent.activeTurn ? 15 * 60_000 : 60_000;
    return now - attemptedAt >= timeout ? "stalled" : "waiting";
  }
  if (attempts && (await findUserMessage(agent.timeline, messageId, message.startedAt)))
    return "confirmed";
  if (agent.archivedAt) return "archived";
  if (held) return "blocked";
  if (accepted) return now - attemptedAt >= 30_000 ? "unconfirmed" : "waiting";
  if (attempts && now - attemptedAt < 3000) return "waiting";
  if (attempts >= 2) return "failed";
  const sending = { ...message, attempts: attempts + 1, attemptedAt: now };
  await save(sending);
  if (!canSend()) return "waiting";
  try {
    await agent.send(message.text, { activeTurnBehavior: "queue", messageId });
  } catch {
    // A rejection can also be a lost reply. Look in the queue and timeline before retrying.
    return "waiting";
  }
  await save({ ...sending, accepted: true });
  return "waiting";
}
