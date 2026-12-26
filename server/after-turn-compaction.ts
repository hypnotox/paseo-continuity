import { randomUUID } from "node:crypto";
import type { AgentToolResult, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { errorMessage } from "paseo-plugin-core";
import {
  compactionCanceled,
  continueAfterCompaction,
  type TurnActionCancellation,
} from "../shared/guidance.ts";
import type { AgentWork } from "./agent-work.ts";
import { CompactionCancellations } from "./cancellations.ts";
import { queueContinuation, resumeText } from "./continuation.ts";
import { type DeliveryAgent, findUserMessage } from "./delivery.ts";
import type { PaseoAgentHandle, PaseoApi } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, type PendingAction, pendingMetadata, readPending } from "./pending.ts";
import {
  type CompactInput,
  compactCommand,
  compactsAsAutonomousTurn,
  dropsCompactionInstructions,
} from "./providers.ts";
import {
  beginTurnAction,
  lookAfterTurn,
  quietOrCancellation,
  recordTurnAction,
  refusal,
  sendCancellation,
  settleTurnAction,
  type TurnActionAgent,
} from "./turn-action.ts";

/** The parts of Paseo's agent handle the after-turn compaction path uses. */
type AfterTurnCompactionAgent = TurnActionAgent &
  DeliveryAgent & { readonly queue: Pick<PaseoAgentHandle["queue"], "withdraw"> };
type Request = Extract<PendingAction, { kind: "compact-after-turn" }> & {
  afterCompactMessage: string;
};

/** Paseo operations around the agent; `paseoCompactionContext` binds them, tests substitute them. */
export interface AfterTurnCompactionContext {
  readonly provider: string;
  readonly agent: AfterTurnCompactionAgent;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

const compactId = () => `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`;
/** How long a Codex compaction turn may run before the continue message is sent anyway. */
const COMPACTION_TIMEOUT_MS = 15 * 60_000;
/** Paseo runs Codex's out-of-band work, such as compaction, as turns with this ID prefix. */
const isOutOfBandTurn = (turnId: string | null) => turnId?.startsWith("autonomous-") === true;

/**
 * Compaction for providers where Paseo runs `/compact` out of band even when
 * queued, aborting or cancelling a running turn (Codex and omp). The tool
 * records the request; when the requesting turn completes and the agent is
 * quiet, the plugin sends `/compact` and then continues:
 * - On Codex (`compactsAsAutonomousTurn`), it waits for the `autonomous-`
 *   compaction turn, recovers any user prompt canceled in the gap from the
 *   timeline, and sends the resume notes.
 * - On omp, `/compact <instructions>` honors custom instructions and runs
 *   under Paseo's foreground mutation lock with no turn events, so the
 *   continue message is sent immediately outside the agent's task chain and
 *   serializes behind compaction.
 */
export class AfterTurnCompactor {
  readonly #work: AgentWork;
  readonly cancellations = new CompactionCancellations();
  readonly #finishing = new Set<string>();
  readonly #report: (error: unknown) => void;

  constructor(work: AgentWork, report: (error: unknown) => void) {
    this.#work = work;
    this.#report = report;
  }

  request(
    context: AfterTurnCompactionContext,
    input: CompactInput,
    signal: AbortSignal,
  ): Promise<AgentToolResult> {
    const { agent } = context;
    return this.#work.run(agent.id, async () => {
      const begun = await beginTurnAction(agent, "compaction");
      if ("refusal" in begun) return refusal(begun.refusal);
      const { turnId } = begun;
      const userMessageAt = agent.current()?.lastUserMessageAt ?? null;
      if (
        !(await recordTurnAction(
          agent,
          {
            kind: "compact-after-turn",
            turnId,
            instructions: input.instructions ?? null,
            afterCompactMessage: input.afterCompactMessage,
            userMessageAt,
          },
          signal,
        ))
      ) {
        return refusal(
          "The turn ended or another action was recorded, so compaction was not scheduled.",
        );
      }
      return {
        text: "Compaction is scheduled and starts when this turn ends. End your turn now.",
      };
    });
  }

  /**
   * Settles a pending compaction when a turn ends: a stopped or failed turn
   * cancels it, and so do a missed turn end and user input steered into the
   * turn. Claiming, the quiet check, and `/compact` run in the agent's task
   * chain; waiting or sending the continue message runs after it, so later
   * tasks for the agent do not block behind compaction.
   */
  async settle(
    context: AfterTurnCompactionContext,
    turnId: string | null,
    outcome: PluginTurnOutcome,
  ): Promise<void> {
    const { agent, provider } = context;
    let finish: (() => Promise<void>) | undefined;
    await this.#work.run(agent.id, async () => {
      const settled = await settleTurnAction(agent, "compact-after-turn", turnId, outcome);
      if (settled === undefined || "stopped" in settled) return;
      if ("cancellation" in settled) return this.#notify(agent, settled.cancellation);
      const { action } = settled;
      if ((agent.current()?.lastUserMessageAt ?? null) !== action.userMessageAt) {
        return this.#notify(agent, { reason: "messages" });
      }
      const notQuiet = await quietOrCancellation(
        agent,
        action.turnId,
        action.userMessageAt,
        context.pause,
      );
      if (this.#work.stopped.aborted) return;
      if (notQuiet) return this.#notify(agent, notQuiet);
      // Before separate resume notes, only Codex carried its unused instructions forward.
      const request = {
        ...action,
        afterCompactMessage:
          action.afterCompactMessage ??
          (dropsCompactionInstructions(provider) ? action.instructions : null) ??
          "",
      };
      finish = compactsAsAutonomousTurn(provider)
        ? await this.#startAutonomous(context, request)
        : await this.#startForeground(context, request);
      if (finish) this.#finishing.add(agent.id);
    });
    if (finish) {
      try {
        await finish();
      } finally {
        this.#finishing.delete(agent.id);
      }
    }
  }

  /** Recovery must not race a live wait for the provider. */
  isFinishing(agentId: string): boolean {
    return this.#finishing.has(agentId);
  }

  /** Record the resume notes before sending a command that must never be replayed. */
  async #sendCompact(
    context: AfterTurnCompactionContext,
    action: Request,
    messageId: string,
  ): Promise<boolean> {
    const { agent, provider } = context;
    try {
      await agent.setMetadata(
        pendingMetadata({
          kind: "compacting",
          messageId,
          afterCompactMessage: action.afterCompactMessage,
          startedAt: Date.now(),
        }),
      );
      // A prompt could have arrived while saving the operation.
      if (
        (await lookAfterTurn(agent, action.turnId, action.userMessageAt)) !== "quiet" ||
        this.#work.stopped.aborted
      ) {
        if (!this.#work.stopped.aborted) await this.#notify(agent, { reason: "messages" });
        return false;
      }
      await agent.send(compactCommand(provider, action.instructions), {
        activeTurnBehavior: "interrupt",
        messageId,
      });
      return true;
    } catch (error) {
      // A lost reply need not mean the command failed.
      if (await findUserMessage(agent.timeline, messageId, Date.now())) return true;
      await this.#notify(agent, { reason: "failed", error: errorMessage(error) });
      return false;
    }
  }

  /**
   * Codex path: sends `/compact` once quiet, watches for the `autonomous-`
   * compaction turn (and any user turn canceled in the gap), then sends the
   * continue message with resume notes and recovered prompts.
   */
  async #startAutonomous(
    context: AfterTurnCompactionContext,
    action: Request,
  ): Promise<(() => Promise<void>) | undefined> {
    const { agent } = context;
    const messageId = compactId();
    let compactionEnded = () => {};
    const ended = new Promise<void>((resolve) => {
      compactionEnded = resolve;
    });
    let recovering = false;
    // Observe the hold before an intervening user prompt can release the queue.
    const unwatch = this.#work.watchTurnEnds(agent.id, (end) => {
      if (end.outcome.kind === "canceled") {
        this.cancellations.record(
          agent,
          messageId,
          end.turnId,
          recovering ? "stop" : end.outcome.reason,
        );
        if (!recovering) {
          this.#work.run(agent.id, () => this.cancellations.apply(agent)).catch(this.#report);
        }
      }
      if (isOutOfBandTurn(end.turnId)) compactionEnded();
    });
    let started = false;
    try {
      started = await this.#sendCompact(context, action, messageId);
    } finally {
      if (!started) unwatch();
    }
    if (!started) return undefined;
    return async () => {
      const done = new AbortController();
      const { stopped } = this.#work;
      try {
        if (stopped.aborted) return;
        const timeout = context.pause(
          COMPACTION_TIMEOUT_MS,
          AbortSignal.any([stopped, done.signal]),
        );
        await Promise.race([ended, timeout]);
        if (stopped.aborted) return;
        recovering = true;
        await this.#work.run(agent.id, async () => {
          await this.cancellations.apply(agent);
          if (stopped.aborted) return;
          await agent.refresh();
          const pending = readPending(agent.metadata);
          if (pending?.kind !== "compacting" || pending.messageId !== messageId) return;
          const canSend = () => !stopped.aborted && !this.cancellations.has(agent.id);
          const text = await resumeText(agent, pending).catch(() =>
            canSend() ? resumeText(agent, pending) : undefined,
          );
          if (stopped.aborted) return;
          if (text !== undefined && canSend()) {
            if ((await agent.queue.list()).held) {
              this.cancellations.record(agent, messageId, null, "stop");
            } else if (canSend()) {
              await queueContinuation(agent, text, canSend);
            }
          }
          await this.cancellations.apply(agent);
        });
      } finally {
        done.abort();
        unwatch();
      }
    };
  }

  /**
   * omp path: sends `/compact <instructions>` once quiet, then queues the
   * continue message outside the agent's task chain so Paseo's foreground
   * mutation lock runs it right after compaction finishes.
   */
  async #startForeground(
    context: AfterTurnCompactionContext,
    action: Request,
  ): Promise<(() => Promise<void>) | undefined> {
    const { agent } = context;
    const messageId = compactId();
    if (!(await this.#sendCompact(context, action, messageId))) return undefined;
    // The foreground send can outlive a Stop. Defer applying it until after
    // the send's acceptance write, while recovery still yields to this waiter.
    const unwatch = this.#work.watchTurnEnds(agent.id, ({ turnId, outcome }) => {
      if (outcome.kind === "canceled")
        this.cancellations.record(agent, messageId, turnId, outcome.reason);
    });
    return async () => {
      const canSend = () => !this.#work.stopped.aborted && !this.cancellations.has(agent.id);
      try {
        if (!this.#work.stopped.aborted)
          await queueContinuation(
            agent,
            continueAfterCompaction(action.afterCompactMessage),
            canSend,
          );
      } finally {
        unwatch();
        if (this.cancellations.has(agent.id))
          await this.#work.run(agent.id, () => this.cancellations.apply(agent));
      }
    };
  }

  #notify(agent: TurnActionAgent, cancellation: TurnActionCancellation): Promise<void> {
    return sendCancellation(agent, compactionCanceled(cancellation));
  }
}

/** Binds an after-turn compaction to Paseo for the agent a hook or tool call names. */
export function paseoCompactionContext(
  paseo: PaseoApi,
  agent: Pick<PluginHookAgent, "id" | "provider">,
): AfterTurnCompactionContext {
  return {
    provider: agent.provider,
    agent: paseo.agents.ref(agent.id),
    pause: (ms, signal) => {
      if (signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    },
  };
}
