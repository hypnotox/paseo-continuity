import { rememberInterruption } from "./continuation.ts";
import { type DeliveryAgent, findUserMessage } from "./delivery.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { pendingMetadata, readPending } from "./pending.ts";

type Agent = Pick<PaseoAgentHandle, "id" | "metadata" | "refresh" | "setMetadata"> &
  Pick<DeliveryAgent, "timeline"> & {
    readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw">;
  };

interface Cancellation {
  readonly messageId: string;
  readonly turnId: string | null;
  readonly stopped: Promise<boolean | undefined>;
}

/** Sample at the hook, before waiting for the agent. A later prompt can release a Stop hold. */
function interruptionHeld(agent: Agent) {
  return agent.queue
    .list()
    .catch(() => agent.queue.list())
    .then(
      ({ held }) => held,
      () => undefined,
    );
}

/**
 * A cancellation belongs to one command, even if its follow-up is being saved.
 * The live waiter and the restart monitor share this inbox. Remove an event only
 * after its effects have been saved or the matching action is already gone.
 */
export class CompactionCancellations {
  readonly #events = new Map<string, Cancellation[]>();

  record(agent: Agent, messageId: string, turnId: string | null, reason: string | undefined) {
    const interrupted = reason === "interrupted" && turnId && !turnId.startsWith("autonomous-");
    const events = this.#events.get(agent.id) ?? [];
    events.push({
      messageId,
      turnId,
      stopped: interrupted ? interruptionHeld(agent) : Promise.resolve(true),
    });
    this.#events.set(agent.id, events);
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

  async #applyOne(agent: Agent, { messageId, turnId, stopped }: Cancellation) {
    const pending = readPending(agent.metadata);
    if (!pending || "turnId" in pending) return;
    if (pending.kind === "resume") {
      const { delivery, commandId } = pending;
      if (messageId !== delivery.messageId && messageId !== commandId) return;
      if ((await stopped) === false) return;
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
    const stop = (await stopped) ?? (await agent.queue.list()).held;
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
