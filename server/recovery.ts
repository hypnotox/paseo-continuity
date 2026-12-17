import type { PluginNotifications } from "@getpaseo/plugin/server";

import type { AgentWork } from "./agent-work.ts";
import {
  checkContinuation,
  queueContinuation,
  rememberInterruption,
  resumeText,
} from "./continuation.ts";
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
  stopped: boolean;
  interruptions: Set<string>;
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
  readonly #checks = new Map<string, Check>();

  constructor(
    work: AgentWork,
    report: (error: unknown) => void,
    notifications: PluginNotifications,
    finishing: (agentId: string) => boolean,
  ) {
    this.#work = work;
    this.#report = report;
    this.#notifications = notifications;
    this.#finishing = finishing;
    work.stopped.addEventListener(
      "abort",
      () => {
        for (const check of this.#checks.values()) clearTimeout(check.timer);
        this.#checks.clear();
      },
      { once: true },
    );
  }

  /** A restarted plugin has no live Codex turn-end listener. Honor an observed Stop before inferring completion. */
  async turnCanceled(
    paseo: PaseoApi,
    agentId: string,
    turnId: string | null,
    reason: string | undefined,
  ) {
    if (this.#finishing(agentId)) return;
    this.watch(paseo, agentId);
    const check = this.#checks.get(agentId);
    if (!check) return;
    // Latch the event before queueing cleanup behind an in-flight metadata write.
    if (reason === "interrupted" && turnId && !turnId.startsWith("autonomous-"))
      check.interruptions.add(turnId);
    else check.stopped = true;
    await this.#work.run(agentId, async () => {
      const agent = paseo.agents.ref(agentId);
      await agent.refresh();
      await this.#applyCancellation(agent, check);
    });
  }

  async #applyCancellation(agent: PaseoAgentHandle, check: Check) {
    const pending = readPending(agent.metadata);
    if (check.stopped) {
      if (pending?.kind === "resume") {
        const { delivery } = pending;
        const queued = (await agent.queue.list()).items.some(
          (item) => item.id === delivery.messageId,
        );
        if (queued)
          await agent.setMetadata(
            pendingMetadata({ kind: "resume", delivery: { ...delivery, accepted: true } }),
          );
        else await agent.setMetadata(pendingMetadata(null));
      } else if (pending?.kind === "compacting") await agent.setMetadata(pendingMetadata(null));
      check.stopped = false;
    } else if (pending?.kind === "compacting") {
      for (const id of check.interruptions) {
        await rememberInterruption(agent, id);
        await agent.refresh();
      }
    }
    check.interruptions.clear();
  }

  watch(paseo: PaseoApi, agentId: string, delayMs = 1000): void {
    if (this.#work.stopped.aborted || this.#checks.has(agentId)) return;
    const check: Check = { errors: 0, stopped: false, interruptions: new Set() };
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
    if (check.stopped || check.interruptions.size) {
      await this.#applyCancellation(agent, check);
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
        pending.delivery,
        () => !this.#work.stopped.aborted && !check.stopped,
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
    if (!this.#work.stopped.aborted)
      await queueContinuation(
        agent,
        await resumeText(agent, pending),
        () => !this.#work.stopped.aborted && !check.stopped,
      );
    return 1500;
  }
}
