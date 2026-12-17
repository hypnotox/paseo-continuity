import type { PluginNotifications } from "@getpaseo/plugin/server";
import type { AgentWork } from "./agent-work.ts";
import type { CompactionCancellations } from "./cancellations.ts";
import { checkContinuation, queueContinuation, resumeText } from "./continuation.ts";
import { findUserMessage } from "./delivery.ts";
import { alertUser, retryAlert } from "./notifications.ts";
import type { PaseoAgentHandle, PaseoApi } from "./paseo-types.ts";
import { pendingMetadata, readPending } from "./pending.ts";
import { checkTransfer, readTransfer } from "./transfer.ts";

const DELIVERY_PROBLEMS = {
  blocked:
    "Paseo held the queue before the resume message could start. Check the agent before continuing.",
  held: "Paseo held the queue for the resume message. Check the queue before continuing.",
  stalled: "The resume message is still queued. Check whether the current turn needs attention.",
  failed:
    "Paseo could not confirm the resume message after two attempts. Check the transcript before continuing.",
  unconfirmed:
    "The resume message left the queue but is missing from the transcript. Check the agent before continuing.",
  archived: "The agent was archived before its resume message arrived.",
};

interface Check {
  timer?: ReturnType<typeof setTimeout>;
  idleCommand?: string;
  errors: number;
}

/**
 * Reconcile a single outstanding action per agent. Metadata upserts start a check,
 * including the initial feed after restart. A check never holds AgentWork while
 * waiting for the next observation or for the provider's turn to finish.
 */
export class ActionRecovery {
  readonly #work: AgentWork;
  readonly #report: (error: unknown) => void;
  readonly #notifications: PluginNotifications;
  readonly #finishing: (agentId: string) => boolean;
  readonly #cancellations: CompactionCancellations;
  readonly #checks = new Map<string, Check>();

  constructor(
    work: AgentWork,
    report: (error: unknown) => void,
    notifications: PluginNotifications,
    finishing: (agentId: string) => boolean,
    cancellations: CompactionCancellations,
  ) {
    this.#work = work;
    this.#report = report;
    this.#notifications = notifications;
    this.#finishing = finishing;
    this.#cancellations = cancellations;
    work.stopped.addEventListener(
      "abort",
      () => {
        for (const check of this.#checks.values()) clearTimeout(check.timer);
        this.#checks.clear();
      },
      { once: true },
    );
  }

  /** A restarted plugin has no live Codex turn-end listener. Record before waiting for AgentWork. */
  async turnCanceled(
    paseo: PaseoApi,
    agentId: string,
    turnId: string | null,
    reason: string | undefined,
    pending = readPending(paseo.agents.ref(agentId).metadata),
  ) {
    if (this.#finishing(agentId) || !pending || "turnId" in pending) return;
    this.watch(paseo, agentId);
    if (this.#work.stopped.aborted) return;
    const agent = paseo.agents.ref(agentId);
    const id = pending.kind === "resume" ? pending.delivery.messageId : pending.messageId;
    this.#cancellations.record(agent, id, turnId, reason);
    await this.#work.run(agentId, () => this.#cancellations.apply(agent));
  }

  watch(paseo: PaseoApi, agentId: string, delayMs = 1000): void {
    if (this.#work.stopped.aborted || this.#checks.has(agentId)) return;
    const check: Check = { errors: 0 };
    this.#checks.set(agentId, check);
    const tick = async () => {
      if (this.#work.stopped.aborted) return;
      const agent = paseo.agents.ref(agentId);
      let delay: number | undefined;
      try {
        delay = await this.#work.run(agentId, () => this.#reconcile(paseo, agent, check));
        check.errors = 0;
      } catch (error) {
        this.#report(error);
        if (++check.errors < 3) delay = 3000;
        else
          delay = await alertUser(
            agent,
            this.#notifications,
            "check-failed",
            "Paseo could not verify the continuity action. Check the queue and transcript.",
          ).catch((error) => {
            this.#report(error);
            return undefined;
          });
      }
      if (delay === undefined || this.#work.stopped.aborted) this.#checks.delete(agentId);
      else check.timer = setTimeout(tick, delay);
    };
    check.timer = setTimeout(tick, delayMs);
  }

  async #reconcile(
    paseo: PaseoApi,
    agent: PaseoAgentHandle,
    check: Check,
  ): Promise<number | undefined> {
    await agent.refresh();
    if (this.#work.stopped.aborted || agent.archivedAt) return;
    if (this.#cancellations.has(agent.id)) {
      await this.#cancellations.apply(agent);
      return 1000;
    }
    if (readTransfer(agent.metadata))
      return checkTransfer(paseo, agent, this.#notifications, this.#work.stopped);
    const pending = readPending(agent.metadata);
    if (!pending) return retryAlert(agent, this.#notifications);
    if (this.#finishing(agent.id)) return 5000;
    if ("turnId" in pending) {
      // Only a successful turn-end event can authorize an interrupting command or a handoff.
      if (agent.activeTurn?.turnId === pending.turnId) return 10000;
      if (check.idleCommand !== pending.turnId) {
        check.idleCommand = pending.turnId;
        return 5000;
      }
      return alertUser(
        agent,
        this.#notifications,
        pending.turnId,
        "Paseo missed the end of the requesting turn. The action was canceled.",
        pendingMetadata(null),
      );
    }
    if (pending.kind === "resume") {
      const result = await checkContinuation(
        agent,
        pending,
        () => !this.#work.stopped.aborted && !this.#cancellations.has(agent.id),
      );
      if (result === "confirmed") return;
      if (result === "waiting") return agent.activeTurn && pending.delivery.accepted ? 5000 : 1500;
      const queued = result === "stalled" || result === "held";
      return alertUser(
        agent,
        this.#notifications,
        pending.delivery.messageId,
        DELIVERY_PROBLEMS[result],
        queued ? {} : pendingMetadata(null),
      );
    }

    const { messageId, startedAt } = pending;
    const { items, held } = await agent.queue.list();
    const queued = items.some((item) => item.id === messageId);
    if (held || queued) {
      if (!held && Date.now() - startedAt < (agent.activeTurn ? 15 * 60000 : 60000)) return 5000;
      return alertUser(
        agent,
        this.#notifications,
        messageId,
        "Compaction is waiting on the Paseo queue. Check the queue before continuing.",
        queued ? {} : pendingMetadata(null),
      );
    }
    const command = await findUserMessage(agent.timeline, messageId, startedAt);
    if (
      agent.activeTurn &&
      command &&
      (agent.activeTurn.turnId === command.turnId ||
        (pending.kind === "compacting" && agent.activeTurn.turnId.startsWith("autonomous-")))
    )
      return 5000;
    if (!command) {
      if (Date.now() - startedAt < 30000) return 3000;
      return alertUser(
        agent,
        this.#notifications,
        messageId,
        "The compaction command is missing from the queue and transcript. Check the agent before continuing.",
        pendingMetadata(null),
      );
    }
    // Let a delayed turn-end hook, particularly Stop, take precedence over inference.
    if (check.idleCommand !== messageId) {
      check.idleCommand = messageId;
      return 5000;
    }
    const text = await resumeText(agent, pending);
    if (!this.#work.stopped.aborted && !this.#cancellations.has(agent.id))
      await queueContinuation(
        agent,
        text,
        () => !this.#work.stopped.aborted && !this.#cancellations.has(agent.id),
      );
    return 1500;
  }
}
