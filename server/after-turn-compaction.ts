import { randomUUID } from "node:crypto";
import type { AgentToolResult, PluginHookAgent, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  canceledByCompaction,
  compactionCanceled,
  continueAfterCompaction,
  type TurnActionCancellation,
} from "../shared/guidance.ts";
import type { AgentWork, TurnEnd } from "./agent-work.ts";
import type { PaseoAgentHandle, PaseoApi } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, pendingMetadata } from "./pending.ts";
import { compactsAsAutonomousTurn, dropsCompactionInstructions } from "./providers.ts";
import {
  beginTurnAction,
  clearTurnAction,
  confirmTurnAction,
  quietOrCancellation,
  refusal,
  sendOwn,
  settleTurnAction,
  type TurnActionAgent,
} from "./turn-action.ts";

/** The parts of Paseo's agent handle the after-turn compaction path uses. */
export type AfterTurnCompactionAgent = TurnActionAgent & {
  readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
};

/** Paseo operations around the agent; `paseoCompactionContext` binds them, tests substitute them. */
export interface AfterTurnCompactionContext {
  readonly provider: string;
  readonly agent: AfterTurnCompactionAgent;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

/** A user message that compaction canceled when it started. */
interface CanceledPrompt {
  readonly text: string;
  readonly hadImages: boolean;
}

/** How long a Codex compaction turn may run before the continue message is sent anyway. */
const COMPACTION_TIMEOUT_MS = 15 * 60_000;
/** Timeline turns read for a canceled turn's message; the canceled turn is among the last. */
const TIMELINE_TURNS = 10;

/** Paseo runs Codex's out-of-band work, such as compaction, as turns with this ID prefix. */
const isOutOfBandTurn = (turnId: string | null) => turnId?.startsWith("autonomous-") === true;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The message after compaction: the continue notice, then any user messages compaction canceled. */
function continueMessage(
  instructions: string | undefined,
  prompts: readonly CanceledPrompt[],
): string {
  const parts = [continueAfterCompaction(instructions)];
  if (prompts.length > 0) {
    parts.push(canceledByCompaction(prompts.some((prompt) => prompt.hadImages)));
    parts.push(...prompts.map((prompt) => prompt.text));
  }
  return parts.join("\n\n");
}

/**
 * Compaction for providers where Paseo runs `/compact` out of band even when
 * queued, aborting or cancelling a running turn (Codex and omp). The tool
 * records the request; when the requesting turn completes and the agent is
 * quiet, the plugin sends `/compact` and then continues:
 * - On Codex (`compactsAsAutonomousTurn`), it waits for the `autonomous-`
 *   compaction turn, recovers any user prompt canceled in the gap from the
 *   timeline, and repeats instructions in the continue message.
 * - On omp, `/compact <instructions>` honors custom instructions and runs
 *   under Paseo's foreground mutation lock with no turn events, so the
 *   continue message is sent immediately outside the agent's task chain and
 *   serializes behind compaction.
 */
export class AfterTurnCompactor {
  readonly #work: AgentWork;
  readonly #report: (error: unknown) => void;

  constructor(work: AgentWork, report: (error: unknown) => void) {
    this.#work = work;
    this.#report = report;
  }

  request(
    context: AfterTurnCompactionContext,
    instructions: string,
    signal: AbortSignal,
  ): Promise<AgentToolResult> {
    const { agent } = context;
    return this.#work.run(agent.id, async () => {
      const begun = await beginTurnAction(agent, "compaction");
      if ("refusal" in begun) return refusal(begun.refusal);
      const { turnId } = begun;
      const userMessageAt = agent.current()?.lastUserMessageAt ?? null;
      await agent.setMetadata(
        pendingMetadata({ kind: "compact-after-turn", turnId, instructions, userMessageAt }),
      );
      if (!(await confirmTurnAction(agent, "compact-after-turn", turnId, signal))) {
        await clearTurnAction(agent, "compact-after-turn");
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
      if (settled === undefined) return;
      if ("cancellation" in settled) return this.#notify(agent, settled.cancellation);
      const { action } = settled;
      if ((agent.current()?.lastUserMessageAt ?? null) !== action.userMessageAt) {
        return this.#notify(agent, { reason: "messages" });
      }
      finish = compactsAsAutonomousTurn(provider)
        ? await this.#startAutonomous(
            context,
            action.turnId,
            action.instructions,
            action.userMessageAt,
          )
        : await this.#startForeground(
            context,
            action.turnId,
            action.instructions,
            action.userMessageAt,
          );
    });
    await finish?.();
  }

  /** Sends `/compact` (with instructions when the provider honors them) and notifies on failure. */
  async #sendCompact(
    agent: TurnActionAgent,
    provider: string,
    instructions: string,
  ): Promise<boolean> {
    const command = dropsCompactionInstructions(provider) ? "/compact" : `/compact ${instructions}`;
    try {
      await agent.send(command, {
        activeTurnBehavior: "interrupt",
        messageId: `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`,
      });
      return true;
    } catch (error) {
      await this.#notify(agent, { reason: "failed", error: describe(error) });
      return false;
    }
  }

  /**
   * Codex path: sends `/compact` once quiet, watches for the `autonomous-`
   * compaction turn (and any user turn canceled in the gap), then sends the
   * continue message with instructions and recovered prompts.
   */
  async #startAutonomous(
    context: AfterTurnCompactionContext,
    endedTurnId: string,
    instructions: string,
    userMessageAt: string | null,
  ): Promise<(() => Promise<void>) | undefined> {
    const { agent, provider } = context;
    const carried = dropsCompactionInstructions(provider) ? instructions : undefined;
    const canceled: Promise<CanceledPrompt[] | undefined>[] = [];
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
        // Read at once: the canceled turn soon leaves the timeline's tail.
        canceled.push(this.#promptsOf(agent, end.turnId));
      }
    });
    const notQuiet = await quietOrCancellation(agent, endedTurnId, userMessageAt, context.pause);
    // A plugin that stopped meanwhile could not send the continue message after compaction.
    if (notQuiet !== undefined || this.#work.stopped.aborted) {
      unwatch();
      if (notQuiet !== undefined) await this.#notify(agent, notQuiet);
      return undefined;
    }
    sent = true;
    if (!(await this.#sendCompact(agent, provider, instructions))) {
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
        if (stopped.aborted || canceledByUser || end?.outcome.kind === "canceled") return;
        recovering = true;
        const recovered = await Promise.all(canceled);
        if (!recovered.every((prompts) => prompts !== undefined)) return;
        // A Stop can also be reported as "interrupted". Never reopen a held queue.
        if ((await agent.queue.list()).held || stopped.aborted || canceledByUser) return;
        await sendOwn(agent, continueMessage(carried, recovered.flat()), "continue");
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
    endedTurnId: string,
    instructions: string,
    userMessageAt: string | null,
  ): Promise<(() => Promise<void>) | undefined> {
    const { agent, provider } = context;
    const carried = dropsCompactionInstructions(provider) ? instructions : undefined;
    const notQuiet = await quietOrCancellation(agent, endedTurnId, userMessageAt, context.pause);
    if (notQuiet !== undefined || this.#work.stopped.aborted) {
      if (notQuiet !== undefined) await this.#notify(agent, notQuiet);
      return undefined;
    }
    if (!(await this.#sendCompact(agent, provider, instructions))) return undefined;
    return async () => {
      if (this.#work.stopped.aborted) return;
      await sendOwn(agent, continueAfterCompaction(carried), "continue");
    };
  }

  /** Read interrupted user messages immediately. A hold can disappear on the next prompt. */
  async #promptsOf(
    agent: AfterTurnCompactionAgent,
    turnId: string | null,
  ): Promise<CanceledPrompt[] | undefined> {
    try {
      if ((await agent.queue.list()).held) return undefined;
      if (turnId === null) return [];
      const page = await agent.timeline.refetch({
        direction: "tail",
        limit: TIMELINE_TURNS,
        wholeTurns: true,
      });
      return page.entries.flatMap(({ turnId: entryTurnId, item }) => {
        if (entryTurnId !== turnId || item.type !== "user_message") return [];
        if (item.messageId?.startsWith(OWN_MESSAGE_PREFIX)) return [];
        return [{ text: item.text, hadImages: (item.images?.length ?? 0) > 0 }];
      });
    } catch (error) {
      this.#report(
        new Error(`could not read the message of canceled turn ${turnId}`, { cause: error }),
      );
      return undefined;
    }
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
