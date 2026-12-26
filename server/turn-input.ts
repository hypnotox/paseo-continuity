import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX } from "./pending.ts";

type TimelineEntry = Awaited<
  ReturnType<PaseoAgentHandle["timeline"]["refetch"]>
>["entries"][number];
type TimelineItem = TimelineEntry["item"];

/**
 * Paseo delivers messages from agents, schedules, and change requests with a
 * marker and shows them as completed tool calls with these call ID prefixes
 * (established with Paseo 0.20.3); a person's text stays a user message.
 */
const DELIVERED_CALL_PREFIXES = ["paseo-agent-message:", "paseo-system:", "paseo-change-request:"];

/** Whether an item was delivered to the agent, as opposed to produced by its model. */
function isDelivered(item: TimelineItem): boolean {
  if (item.type === "user_message") return true;
  return (
    item.type === "tool_call" &&
    DELIVERED_CALL_PREFIXES.some((prefix) => item.callId.startsWith(prefix))
  );
}

/**
 * Whether a delivered item is input the counter answers to: a person's
 * message, which the plugin's own messages are not, or a prompt from the
 * agent's parent. Notifications, other agents' messages, schedules, and
 * change request updates are not.
 */
function isInput(item: TimelineItem, parentAgentId: string | null): boolean {
  if (item.type === "user_message") {
    const ids = [item.messageId, item.clientMessageId];
    return !ids.some((id) => id?.startsWith(OWN_MESSAGE_PREFIX));
  }
  if (item.type !== "tool_call" || item.name !== "agent_message") return false;
  return parentAgentId !== null && item.agentMessage?.sender.id === parentAgentId;
}

/**
 * When the input that started a turn arrived, or undefined when the turn did
 * not start with input. A turn starts with what was delivered before the
 * model's first output; messages steered in later arrive while the agent is
 * at work and do not start it.
 */
export function inputTime(
  entries: readonly TimelineEntry[],
  turnId: string,
  parentAgentId: string | null,
): number | undefined {
  for (const entry of entries) {
    if (entry.turnId !== turnId) continue;
    if (!isDelivered(entry.item)) return undefined;
    if (!isInput(entry.item, parentAgentId)) continue;
    const at = Date.parse(entry.timestamp);
    return Number.isNaN(at) ? undefined : at;
  }
  return undefined;
}

/** A replacement can interrupt work. Require a peer to have started the whole current turn,
 * and check for other input even after the first model output. */
export async function isPeerTurn(agent: Pick<PaseoAgentHandle, "id" | "timeline">, turnId: string) {
  const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  if (page.error || page.gap || page.reset || page.staleCursor || page.hasNewer) return false;
  // An untagged plugin row can split a whole-turn page just before a steered
  // peer message. Require a definite boundary before treating it as the start.
  if (page.hasOlder) {
    const cursor = page.startCursor;
    if (!cursor) return false;
    const prior = await agent.timeline.refetch({ direction: "before", cursor, limit: 1 });
    const previousTurn = prior.entries.at(-1)?.turnId;
    if (
      prior.error ||
      prior.gap ||
      prior.reset ||
      prior.staleCursor ||
      prior.endCursor?.epoch !== cursor.epoch ||
      prior.endCursor.seq >= cursor.seq ||
      !previousTurn ||
      previousTurn === turnId
    )
      return false;
  }
  return (
    page.entries.length > 0 &&
    page.entries.every((entry, index) => {
      if (entry.turnId !== turnId) return false;
      const { item } = entry;
      if (item.type === "tool_call" && item.name === "agent_message") {
        return (
          item.callId.startsWith("paseo-agent-message:") &&
          item.status === "completed" &&
          item.agentMessage?.event === "message" &&
          item.agentMessage.sender.id !== agent.id
        );
      }
      if (index === 0 || isDelivered(item)) return false;
      return (
        item.type === "assistant_message" ||
        item.type === "reasoning" ||
        item.type === "todo" ||
        item.type === "tool_call"
      );
    })
  );
}
