import type { PluginNotifications } from "@getpaseo/plugin/server";
import { z } from "zod";
import { deliver, deliverySchema, newDelivery } from "./delivery.ts";
import { type AlertRetry, alertUser, clearIssue, retryAlert } from "./notifications.ts";
import type { JsonValue, PaseoAgentHandle, PaseoApi } from "./paseo-types.ts";
import { pendingMetadata } from "./pending.ts";
import { countLiveSubagents } from "./subagents.ts";

const TRANSFER_KEY = "paseo-continuity.transfer";
// A person can give the predecessor new work. Earlier agents still route to the original chain.
const FORMER_SUCCESSOR = "paseo-continuity.formerSuccessor";
const boundary = z.object({
  successorId: z.string().min(1),
  cursor: z.object({ epoch: z.string(), seq: z.number() }).nullable(),
  userMessageAt: z.string().nullable(),
});
const transferSchema = z.discriminatedUnion("phase", [
  boundary.extend({ phase: z.literal("starting"), delivery: deliverySchema }),
  boundary.extend({
    phase: z.literal("retired"),
    archived: z.boolean(),
    attempts: z.number().int().min(0).max(2),
  }),
]);
type Transfer = z.infer<typeof transferSchema>;
type Starting = Extract<Transfer, { phase: "starting" }>;
type Retired = Extract<Transfer, { phase: "retired" }>;
type Cursor = Transfer["cursor"];

export function readTransfer(metadata: Readonly<Record<string, JsonValue>> | null | undefined) {
  const value = metadata?.[TRANSFER_KEY];
  return value == null ? undefined : transferSchema.safeParse(value).data;
}

export function transferMetadata(transfer: Transfer | null): Record<string, JsonValue> {
  return { [TRANSFER_KEY]: transfer };
}

type Owner = Pick<PaseoAgentHandle, "setMetadata" | "refresh" | "metadata">;
function sendKickoff(
  agent: Owner,
  successor: PaseoAgentHandle,
  transfer: Starting,
  signal?: AbortSignal,
) {
  return deliver(
    successor,
    transfer.delivery,
    (delivery) => agent.setMetadata(transferMetadata({ ...transfer, delivery })),
    Date.now(),
    () => !signal?.aborted,
  );
}

/** Record the target and the receipt on the predecessor before allowing either agent to proceed. */
export async function beginTransfer(
  agent: Owner,
  successor: PaseoAgentHandle,
  text: string,
  cursor: Cursor,
  userMessageAt: string | null,
) {
  const transfer: Starting = {
    phase: "starting",
    successorId: successor.id,
    delivery: newDelivery("kickoff", text),
    cursor,
    userMessageAt,
  };
  try {
    await agent.setMetadata({
      ...pendingMetadata(null),
      ...transferMetadata(transfer),
      ...clearIssue,
    });
  } catch {
    // Before sending, distinguish a missing transfer from a lost reply.
    await agent.refresh();
    const recorded = readTransfer(agent.metadata);
    if (
      recorded?.phase !== "starting" ||
      recorded.delivery.messageId !== transfer.delivery.messageId
    )
      return false;
  }
  await sendKickoff(agent, successor, transfer);
  return true;
}

/** The original recipient may itself have handed off. Never follow a cycle, an unconfirmed transfer or a closed end. */
async function currentOwner(paseo: PaseoApi, agentId: string, successorId: string) {
  const seen = new Set([agentId]);
  let id = successorId;
  while (!seen.has(id)) {
    seen.add(id);
    const target = paseo.agents.ref(id);
    await target.refresh();
    const previous = target.metadata?.[FORMER_SUCCESSOR];
    if (typeof previous === "string") {
      id = previous;
      continue;
    }
    const next = readTransfer(target.metadata);
    if (!next) return target.archivedAt || target.status === "closed" ? undefined : target;
    if (next.phase === "starting") return undefined;
    id = next.successorId;
  }
  return undefined;
}

interface Peer {
  cursor: NonNullable<Cursor>;
  id: string;
  sender: { id: string; serverId?: string | undefined };
  text: string;
}

const PEER_CALL = "paseo-agent-message:";

/** Inspect every row since the last retirement, including input steered after turn start. */
async function arrivals(agent: PaseoAgentHandle, boundary: Cursor) {
  const peers: Peer[] = [];
  const turns = new Set<string>();
  let cursor = boundary;
  for (;;) {
    const page = await agent.timeline.refetch(
      cursor ? { direction: "after", cursor, limit: 64 } : { direction: "tail", limit: 64 },
    );
    if (page.error) throw new Error(page.error);
    if (page.gap || page.staleCursor || page.reset || (!cursor && page.hasOlder))
      return { kind: "unknown" } as const;
    for (const { item, turnId, seqStart } of page.entries) {
      if (item.type === "user_message") return { kind: "human" } as const;
      if (item.type !== "tool_call") continue;
      if (
        item.name === "agent_message" &&
        item.agentMessage?.event === "message" &&
        item.callId.startsWith(PEER_CALL)
      ) {
        const id = item.callId.slice(PEER_CALL.length);
        if (!id || !turnId || !item.agentMessage.text.trim()) return { kind: "unknown" } as const;
        const epoch = page.endCursor?.epoch;
        if (!epoch || !Number.isSafeInteger(seqStart) || (cursor && seqStart <= cursor.seq))
          return { kind: "unknown" } as const;
        peers.push({
          cursor: { epoch, seq: seqStart },
          id,
          sender: item.agentMessage.sender,
          text: item.agentMessage.text,
        });
        turns.add(turnId);
      } else if (
        item.name === "agent_message" ||
        item.callId.startsWith(PEER_CALL) ||
        item.callId.startsWith("paseo-system:") ||
        item.callId.startsWith("paseo-change-request:")
      )
        return { kind: "unknown" } as const;
    }
    const end = page.endCursor;
    if (!page.hasNewer) return { kind: "known", peers, turns, cursor: end ?? cursor } as const;
    if (!end || !cursor || end.epoch !== cursor.epoch || end.seq <= cursor.seq)
      return { kind: "unknown" } as const;
    cursor = end;
  }
}

/** Preserve native peer provenance. The original ID makes repeated observations idempotent on this recipient. */
async function forward(
  paseo: PaseoApi,
  agent: PaseoAgentHandle,
  marker: Retired,
  peers: Peer[],
  signal: AbortSignal,
) {
  const target = await currentOwner(paseo, agent.id, marker.successorId);
  if (!target) return false;
  const queue = await target.queue.list();
  if (queue.held) return false;
  const userMessageAt = agent.current()?.lastUserMessageAt ?? null;
  for (const { cursor, id, sender, text } of peers) {
    if (signal.aborted) break;
    if (sender.id !== target.id && !queue.items.some((item) => item.id === id)) {
      await target.send(text, {
        messageId: id,
        sourceAgentId: sender.id,
        ...(sender.serverId ? { sourceAgentServerId: sender.serverId } : {}),
        activeTurnBehavior: "queue",
      });
    }
    // A retry can route to a newer agent, where this recipient's receipts do not apply.
    await agent.setMetadata(
      transferMetadata({
        ...marker,
        cursor,
        userMessageAt,
        archived: false,
        attempts: 0,
      }),
    );
  }
  return true;
}

/** Never roll back a delivered kickoff. Retire only a quiet agent or a verified peer-only wake. */
async function retire(
  paseo: PaseoApi,
  agent: PaseoAgentHandle,
  notifications: PluginNotifications,
  marker: Retired,
  signal: AbortSignal,
): Promise<number | AlertRetry | undefined> {
  const warn = (message: string) => alertUser(agent, notifications, marker.successorId, message);
  const reopened = () =>
    alertUser(
      agent,
      notifications,
      marker.successorId,
      "The successor has taken over. New human input stayed with the original agent, which remains open.",
      {
        ...transferMetadata(null),
        [FORMER_SUCCESSOR]: agent.metadata?.[FORMER_SUCCESSOR] ?? marker.successorId,
      },
    );
  const arrived = await arrivals(agent, marker.cursor);
  const queue = await agent.queue.list();
  if (arrived.kind === "human" || queue.items.some((item) => item.sender.kind === "user"))
    return reopened();
  if (arrived.kind === "unknown" || queue.held)
    return warn(
      "The successor has taken over. Check the original agent for additional input before archiving.",
    );
  if (queue.items.length) {
    // At turn start the peer item can still be marked dispatching. Recheck
    // promptly so the old agent has little time to act on it.
    return queue.items.some((item) => item.state === "dispatching") ? 100 : 1500;
  }
  if (marker.archived && !arrived.peers.length) return agent.activeTurn ? 1500 : undefined;
  if (marker.attempts >= 2 && !arrived.peers.length) return retryAlert(agent, notifications);
  if (agent.activeTurn && !arrived.turns.has(agent.activeTurn.turnId)) return 1500;
  if (
    !arrived.peers.length &&
    (agent.current()?.lastUserMessageAt ?? null) !== marker.userMessageAt
  )
    return warn(
      "The original agent received input that could not be identified. Check both agents.",
    );
  if (arrived.peers.length && !(await forward(paseo, agent, marker, arrived.peers, signal)))
    return warn("A peer message could not be forwarded. The original agent remains open.");
  if (signal.aborted) return;
  // No atomic archive-if-quiet exists. Recheck both the queue and timeline after forwarding.
  if (await countLiveSubagents(paseo, agent.id))
    return warn("The original agent now has an unarchived subagent. Check it before archiving.");
  await agent.refresh();
  if (agent.archivedAt) return;
  const last = await arrivals(agent, arrived.cursor);
  if (last.kind === "human") return reopened();
  if (last.kind === "unknown") return warn("Check the original agent for input before archiving.");
  const freshQueue = await agent.queue.list();
  if (freshQueue.items.some((item) => item.sender.kind === "user")) return reopened();
  if (last.peers.length || freshQueue.items.length || freshQueue.held) return 1000;
  if (agent.activeTurn && !arrived.turns.has(agent.activeTurn.turnId)) return 1500;
  if (signal.aborted) return;
  const saved = {
    ...marker,
    cursor: last.cursor,
    userMessageAt: agent.current()?.lastUserMessageAt ?? null,
  };
  try {
    await agent.archive();
  } catch {
    const attempts = arrived.peers.length ? 1 : marker.attempts + 1;
    await agent.setMetadata(transferMetadata({ ...saved, attempts, archived: false }));
    if (attempts === 1) return 2000;
    return warn(
      "The successor started, but Paseo could not archive the original agent. Please check it.",
    );
  }
  await agent.setMetadata({
    ...transferMetadata({ ...saved, attempts: 0, archived: true }),
    ...clearIssue,
  });
  return undefined;
}

/** One serialized pass, shared by live events and restart recovery. */
export async function checkTransfer(
  paseo: PaseoApi,
  agent: PaseoAgentHandle,
  notifications: PluginNotifications,
  signal: AbortSignal,
): Promise<number | AlertRetry | undefined> {
  const transfer = readTransfer(agent.metadata);
  if (!transfer || signal.aborted || agent.archivedAt) return;
  if (transfer.phase === "retired") return retire(paseo, agent, notifications, transfer, signal);
  const { successorId, delivery, cursor, userMessageAt } = transfer;
  const successor = paseo.agents.ref(successorId);
  await successor.refresh();
  const result = await sendKickoff(agent, successor, transfer, signal);
  if (result === "waiting") return 1500;
  if (result !== "confirmed") {
    const delay = await alertUser(
      agent,
      notifications,
      delivery.messageId,
      "The handoff kickoff could not be confirmed. Check the successor and its queue before continuing.",
    );
    // The successor can leave a hold without any updates on this predecessor.
    return result === "held" || result === "stalled" ? 15000 : delay;
  }
  const retired: Retired = {
    phase: "retired",
    successorId,
    cursor,
    userMessageAt,
    attempts: 0,
    archived: false,
  };
  await agent.setMetadata({ ...transferMetadata(retired), ...clearIssue });
  await agent.refresh();
  return retire(paseo, agent, notifications, retired, signal);
}
