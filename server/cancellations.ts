import { rememberInterruption } from "./continuation.ts";
import { type DeliveryAgent, findUserMessage } from "./delivery.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { type PendingAction, pendingMetadata, readPending } from "./pending.ts";

type Agent = Pick<PaseoAgentHandle, "id" | "metadata" | "refresh" | "setMetadata"> &
  Pick<DeliveryAgent, "timeline"> & {
    readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
  };

interface Cancellation {
  readonly messageId: string;
  readonly turnId: string | null;
  readonly hold: Promise<{ queue: boolean; items: readonly string[] } | undefined>;
}

type Resume = Extract<PendingAction, { kind: "resume" }>;
interface UnsavedReceipt {
  readonly messageId: string;
  readonly accepted: boolean;
  readonly disableRetry: boolean;
}

/** Sample at the hook, before waiting for the agent. A later prompt can release a Stop hold. */
function interruptionHeld(agent: Agent): Cancellation["hold"] {
  // A command may have become a resume by the time the hook is applied.
  return agent.queue
    .list()
    .catch(() => agent.queue.list())
    .then(
      ({ held, items }) => ({
        queue: held,
        items: items.filter((item) => item.held).map((item) => item.id),
      }),
      () => undefined,
    );
}

/**
 * A cancellation belongs to one command, even if its follow-up is being saved.
 * The live waiter and the restart monitor share this inbox. Remove an event only
 * after its effects have been saved or the matching action is already gone.
 */
export class CompactionCancellations {
  readonly #events = new Map<string, (Cancellation | UnsavedReceipt)[]>();
  readonly #stopped: AbortSignal;

  constructor(stopped: AbortSignal) {
    this.#stopped = stopped;
  }

  canSend(agentId: string) {
    return !this.#stopped.aborted && !this.has(agentId);
  }

  /** A withdrawn message can vanish from the queue while the receipt write is failing. */
  async saveReceipt(agent: Pick<Agent, "id" | "setMetadata">, message: Resume) {
    try {
      await agent.setMetadata(pendingMetadata(message));
    } catch (error) {
      const { messageId, accepted } = message.delivery;
      this.#enqueue(agent.id, { messageId, accepted, disableRetry: message.retrySteer === false });
      throw error;
    }
  }

  #enqueue(agentId: string, event: Cancellation | UnsavedReceipt) {
    const events = this.#events.get(agentId) ?? [];
    events.push(event);
    this.#events.set(agentId, events);
  }

  record(agent: Agent, messageId: string, turnId: string | null, reason: string | undefined) {
    const interrupted = reason === "interrupted" && turnId && !turnId.startsWith("autonomous-");
    this.#enqueue(agent.id, {
      messageId,
      turnId,
      hold: interrupted ? interruptionHeld(agent) : Promise.resolve({ queue: true, items: [] }),
    });
  }

  has(agentId: string) {
    return this.#events.has(agentId);
  }

  /** Run inside AgentWork. A rejected operation stays at the head for the next check. */
  async apply(agent: Agent) {
    const events = this.#events.get(agent.id);
    if (!events) return;
    while (events[0]) {
      await agent.refresh();
      await this.#applyOne(agent, events[0]);
      events.shift();
    }
    this.#events.delete(agent.id);
  }

  async #applyOne(agent: Agent, event: Cancellation | UnsavedReceipt) {
    const pending = readPending(agent.metadata);
    if (!pending || "turnId" in pending) return;
    if ("accepted" in event) {
      if (pending.kind !== "resume" || pending.delivery.messageId !== event.messageId) return;
      const delivery = {
        ...pending.delivery,
        accepted: event.accepted || pending.delivery.accepted,
      };
      // Merge only forward. A later hold may already have disabled promotion.
      const retrySteer = event.disableRetry ? false : pending.retrySteer;
      await agent.setMetadata(pendingMetadata({ ...pending, delivery, retrySteer }));
      return;
    }
    const { messageId, turnId } = event;
    if (pending.kind === "resume") {
      const { delivery, commandId } = pending;
      if (messageId !== delivery.messageId && messageId !== commandId) return;
      const hold = await event.hold;
      if (hold && !hold.queue && !hold.items.includes(delivery.messageId)) return;
      const queued = (await agent.queue.list()).items.some(
        (item) => item.id === delivery.messageId,
      );
      await agent.setMetadata(
        pendingMetadata(
          queued
            ? { ...pending, retrySteer: false, delivery: { ...delivery, accepted: true } }
            : null,
        ),
      );
      return;
    }
    if (pending.messageId !== messageId) return;
    const stop = (await event.hold)?.queue ?? (await agent.queue.list()).held;
    if (pending.kind === "compact") {
      if (!stop) {
        // An interrupting message can release a waiting command. Only the
        // command's own canceled turn may suppress the follow-up in that case.
        if ((await agent.queue.list()).items.some((item) => item.id === messageId)) return;
        const row = await findUserMessage(agent.timeline, messageId, pending.startedAt);
        if (!row || row.turnId !== turnId) return;
      }
      await agent.queue.withdraw(messageId);
    } else if (!stop && turnId) {
      return rememberInterruption(agent, turnId);
    }
    await agent.setMetadata(pendingMetadata(null));
  }
}
