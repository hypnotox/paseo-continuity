import { randomUUID } from "node:crypto";
import type { AgentToolResult, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  compactionCanceled,
  continueAfterCompaction,
  type TurnActionCancellation,
} from "../shared/guidance.ts";
import type { AgentWork, TurnEnd } from "./agent-work.ts";
import { queueContinuation, rememberInterruption, resumeText } from "./continuation.ts";
import { type DeliveryAgent, findUserMessage } from "./delivery.ts";
import type { PaseoApi } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, type PendingAction, pendingMetadata, readPending } from "./pending.ts";
import { type CompactInput, compactCommand, compactsAsAutonomousTurn } from "./providers.ts";
import {
  beginTurnAction,
  lookAfterTurn,
  quietOrCancellation,
  recordTurnAction,
  refusal,
  sendOwn,
  settleTurnAction,
  type TurnActionAgent,
} from "./turn-action.ts";

/** The parts of Paseo's agent handle the after-turn compaction path uses. */
export type AfterTurnCompactionAgent = TurnActionAgent & DeliveryAgent;
type Request = Extract<PendingAction, { kind: "compact-after-turn" }>;

/** Paseo operations around the agent; `paseoCompactionContext` binds them, tests substitute them. */
export interface AfterTurnCompactionContext {
  readonly provider: string;
  readonly agent: AfterTurnCompactionAgent;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

/** How long a Codex compaction turn may run before the continue message is sent anyway. */
const COMPACTION_TIMEOUT_MS = 15 * 60_000;
/** Paseo runs Codex's out-of-band work, such as compaction, as turns with this ID prefix. */
const isOutOfBandTurn = (turnId: string | null) => turnId?.startsWith("autonomous-") === true;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
      finish = compactsAsAutonomousTurn(provider)
        ? await this.#startAutonomous(context, action)
        : await this.#startForeground(context, action);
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
  async #sendCompact(context: AfterTurnCompactionContext, action: Request): Promise<boolean> {
    const { agent, provider } = context;
    const messageId = `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`;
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
        await agent.setMetadata(pendingMetadata(null));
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
      await agent.setMetadata(pendingMetadata(null));
      await this.#notify(agent, { reason: "failed", error: describe(error) });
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
    const canceled: Promise<string>[] = [];
    let compactionEnded: (end: TurnEnd) => void = () => {};
    const ended = new Promise<TurnEnd>((resolve) => {
      compactionEnded = resolve;
    });
    let sent = false;
    let recovering = false;
    let canceledByUser = false;
    // Watch before the last quiet look, so a user turn that starts in the gap is seen ending.
    const unwatch = this.#work.watchTurnEnds(agent.id, (end) => {
      if (!sent) return;
      if (isOutOfBandTurn(end.turnId)) {
        compactionEnded(end);
      } else if (end.outcome.kind === "canceled") {
        // Once recovery starts, a new interruption cannot be caused by this compact.
        if (recovering || end.outcome.reason !== "interrupted") {
          canceledByUser = true;
          return;
        }
        canceled.push(
          this.#recordInterruption(agent, end.turnId).catch((error) => {
            this.#report(error);
            return "failed";
          }),
        );
      }
    });
    const notQuiet = await quietOrCancellation(
      agent,
      action.turnId,
      action.userMessageAt,
      context.pause,
    );
    // A plugin that stopped meanwhile could not send the continue message after compaction.
    if (notQuiet !== undefined || this.#work.stopped.aborted) {
      unwatch();
      if (notQuiet !== undefined) await this.#notify(agent, notQuiet);
      return undefined;
    }
    sent = true;
    if (!(await this.#sendCompact(context, action))) {
      unwatch();
      return undefined;
    }
    return async () => {
      const done = new AbortController();
      const { stopped } = this.#work;
      try {
        if (stopped.aborted) return;
        const timeout = context.pause(
          COMPACTION_TIMEOUT_MS,
          AbortSignal.any([stopped, done.signal]),
        );
        const end = await Promise.race([ended, timeout.then(() => undefined)]);
        // A stop of the compaction turn is the user's; the agent stays put.
        if (stopped.aborted) return;
        recovering = true;
        const interruptions = await Promise.all(canceled);
        await this.#work.run(agent.id, async () => {
          if (stopped.aborted) return;
          if (
            canceledByUser ||
            end?.outcome.kind === "canceled" ||
            interruptions.includes("held")
          ) {
            await agent.setMetadata(pendingMetadata(null));
            return;
          }
          if (interruptions.includes("failed"))
            throw new Error("Could not save an interrupted prompt for recovery");
          await agent.refresh();
          const pending = readPending(agent.metadata);
          if (pending?.kind !== "compacting") return;
          const text = await resumeText(agent, pending).catch(() =>
            canceledByUser ? undefined : resumeText(agent, pending),
          );
          if (stopped.aborted) return;
          if (text !== undefined && !canceledByUser && !(await agent.queue.list()).held) {
            await queueContinuation(agent, text, () => !stopped.aborted && !canceledByUser);
          } else canceledByUser = true;
          if (canceledByUser) await agent.setMetadata(pendingMetadata(null));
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
    const notQuiet = await quietOrCancellation(
      agent,
      action.turnId,
      action.userMessageAt,
      context.pause,
    );
    if (notQuiet !== undefined || this.#work.stopped.aborted) {
      if (notQuiet !== undefined) await this.#notify(agent, notQuiet);
      return undefined;
    }
    if (!(await this.#sendCompact(context, action))) return undefined;
    return async () => {
      if (this.#work.stopped.aborted) return;
      await queueContinuation(agent, continueAfterCompaction(action.afterCompactMessage));
    };
  }

  /** Capture the hold immediately, then keep the interrupted turn ID across restarts. */
  async #recordInterruption(agent: AfterTurnCompactionAgent, turnId: string | null) {
    // Do not lose the ID just because the queue RPC failed.
    const holding = agent.queue
      .list()
      .catch(() => agent.queue.list())
      .then(
        (result) => result.held,
        () => undefined,
      );
    if (turnId !== null)
      await this.#work.run(agent.id, async () => {
        await agent.refresh();
        await rememberInterruption(agent, turnId);
      });
    const held = await holding;
    if (held === undefined) throw new Error("Could not verify the queue at interruption");
    return held ? "held" : "recorded";
  }

  #notify(agent: TurnActionAgent, cancellation: TurnActionCancellation): Promise<void> {
    return sendOwn(agent, compactionCanceled(cancellation), "notice");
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
