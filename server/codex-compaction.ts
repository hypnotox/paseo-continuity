import { randomUUID } from "node:crypto";
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { AgentToolResult, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  canceledByCompaction,
  compactionCanceled,
  continueAfterCompaction,
  type TurnActionCancellation,
} from "../shared/guidance.ts";
import type { AgentWork, TurnEnd } from "./agent-work.ts";
import { OWN_MESSAGE_PREFIX, pendingMetadata } from "./pending.ts";
import {
  beginTurnAction,
  clearTurnAction,
  confirmTurnAction,
  deliverNotice,
  quietOrCancellation,
  refusal,
  sendOwn,
  settleTurnAction,
  type TurnActionAgent,
} from "./turn-action.ts";

/** The parts of Paseo's agent handle the Codex compaction path uses. */
export type CodexCompactionAgent = TurnActionAgent &
  Pick<PaseoAgentHandle, "current"> & {
    readonly timeline: Pick<PaseoAgentHandle["timeline"], "refetch">;
  };

/** Paseo operations around the agent; `paseoCompactionContext` binds them, tests substitute them. */
export interface CodexCompactionContext {
  readonly agent: CodexCompactionAgent;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  pause(ms: number, signal?: AbortSignal): Promise<void>;
}

/** A user message that compaction canceled when it started. */
interface CanceledPrompt {
  readonly text: string;
  readonly hadImages: boolean;
}

/** How long a compaction may run before the continue message is sent anyway. */
const COMPACTION_TIMEOUT_MS = 15 * 60_000;
/** Timeline turns read for a canceled turn's message; the canceled turn is among the last. */
const TIMELINE_TURNS = 10;

/** Paseo runs Codex's out-of-band work, such as compaction, as turns with this ID prefix. */
const isOutOfBandTurn = (turnId: string | null) => turnId?.startsWith("autonomous-") === true;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The message after compaction: the continue notice, then any user messages compaction canceled. */
function continueMessage(instructions: string, prompts: readonly CanceledPrompt[]): string {
  // Codex's compaction drops the instructions, so the continue message carries them.
  const parts = [continueAfterCompaction(instructions)];
  if (prompts.length > 0) {
    parts.push(canceledByCompaction(prompts.some((prompt) => prompt.hadImages)));
    parts.push(...prompts.map((prompt) => prompt.text));
  }
  return parts.join("\n\n");
}

/**
 * Compaction for Codex, which runs `/compact` at once even when queued and
 * cancels the running turn. The tool records the request; when the turn that
 * made it completes and the agent is quiet, the plugin sends `/compact`, waits
 * for the compaction turn, and sends the continue message. A user message
 * that started a turn in the gap is canceled by Codex and not rerun, so the
 * plugin reads it from the timeline and sends it again after the continue
 * notice. A message that arrives before the agent is quiet cancels the
 * compaction, and the agent is told why.
 */
export class CodexCompactor {
  readonly #work: AgentWork;
  readonly #report: (error: unknown) => void;

  constructor(work: AgentWork, report: (error: unknown) => void) {
    this.#work = work;
    this.#report = report;
  }

  async request(
    context: CodexCompactionContext,
    instructions: string,
    signal: AbortSignal,
  ): Promise<AgentToolResult> {
    const { agent } = context;
    const begun = await beginTurnAction(agent, "compaction");
    if ("refusal" in begun) return refusal(begun.refusal);
    const { turnId } = begun;
    const userMessageAt = agent.current()?.lastUserMessageAt ?? null;
    await agent.setMetadata(
      pendingMetadata({ kind: "compact-after-turn", turnId, instructions, userMessageAt }),
    );
    if (!(await confirmTurnAction(agent, "compact-after-turn", turnId, signal))) {
      await this.#work.run(agent.id, () => clearTurnAction(agent, "compact-after-turn"));
      return refusal(
        "The turn ended or another action was recorded, so compaction was not scheduled.",
      );
    }
    return { text: "Compaction is scheduled and starts when this turn ends. End your turn now." };
  }

  /**
   * Settles a pending compaction when a turn ends: a stopped or failed turn
   * cancels it, and so do a missed turn end and user input steered into the
   * turn. Claiming, the quiet check, and `/compact` run in the agent's task
   * chain; the wait for the compaction turn runs after it, so later tasks for
   * the agent need not wait for compaction.
   */
  async settle(
    context: CodexCompactionContext,
    turnId: string | null,
    outcome: PluginTurnOutcome,
  ): Promise<void> {
    const { agent } = context;
    let finish: (() => Promise<void>) | undefined;
    await this.#work.run(agent.id, async () => {
      const settled = await settleTurnAction(agent, "compact-after-turn", turnId, outcome);
      if (settled === undefined) return;
      if ("cancellation" in settled) return this.#notify(agent, settled.cancellation);
      const { action } = settled;
      if ((agent.current()?.lastUserMessageAt ?? null) !== action.userMessageAt) {
        return this.#notify(agent, { reason: "messages" });
      }
      finish = await this.#start(context, action.turnId, action.instructions);
    });
    await finish?.();
  }

  /**
   * Sends `/compact` once the agent is quiet and returns the rest of the
   * compaction: waiting for its turn and sending the continue message.
   */
  async #start(
    context: CodexCompactionContext,
    endedTurnId: string,
    instructions: string,
  ): Promise<(() => Promise<void>) | undefined> {
    const { agent } = context;
    const canceled: Promise<CanceledPrompt[]>[] = [];
    let compactionEnded: (end: TurnEnd) => void = () => {};
    const ended = new Promise<TurnEnd>((resolve) => {
      compactionEnded = resolve;
    });
    let sent = false;
    // Watch before the last quiet look, so a user turn that starts in the gap is seen ending.
    const unwatch = this.#work.watchTurnEnds(agent.id, (end) => {
      if (!sent) return;
      if (isOutOfBandTurn(end.turnId)) {
        compactionEnded(end);
      } else if (end.outcome.kind === "canceled") {
        // Read at once: the canceled turn soon leaves the timeline's tail.
        canceled.push(this.#promptsOf(agent, end.turnId));
      }
    });
    const notQuiet = await quietOrCancellation(agent, endedTurnId, context.pause);
    // A plugin that stopped meanwhile could not send the continue message after compaction.
    if (notQuiet !== undefined || this.#work.stopped.aborted) {
      unwatch();
      if (notQuiet !== undefined) await this.#notify(agent, notQuiet);
      return undefined;
    }
    sent = true;
    try {
      await agent.send("/compact", {
        activeTurnBehavior: "interrupt",
        messageId: `${OWN_MESSAGE_PREFIX}compact-${randomUUID()}`,
      });
    } catch (error) {
      unwatch();
      await this.#notify(agent, { reason: "failed", error: describe(error) });
      return undefined;
    }
    return async () => {
      const done = new AbortController();
      const { stopped } = this.#work;
      try {
        const timeout = context.pause(
          COMPACTION_TIMEOUT_MS,
          AbortSignal.any([stopped, done.signal]),
        );
        const end = await Promise.race([ended, timeout.then(() => undefined)]);
        // A stop of the compaction turn is the user's; the agent stays put.
        if (stopped.aborted || end?.outcome.kind === "canceled") return;
        const prompts = (await Promise.all(canceled)).flat();
        await sendOwn(agent, continueMessage(instructions, prompts), "continue");
      } finally {
        done.abort();
        unwatch();
      }
    };
  }

  /** The user's messages in a turn, read from the timeline; the plugin's own sends are left out. */
  async #promptsOf(agent: CodexCompactionAgent, turnId: string | null): Promise<CanceledPrompt[]> {
    if (turnId === null) return [];
    try {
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
      return [];
    }
  }

  #notify(agent: TurnActionAgent, cancellation: TurnActionCancellation): Promise<void> {
    return deliverNotice(agent, compactionCanceled(cancellation), this.#report);
  }
}

/** Binds a Codex compaction to Paseo for the agent a hook or tool call names. */
export function paseoCompactionContext(paseo: PaseoApi, agentId: string): CodexCompactionContext {
  return {
    agent: paseo.agents.ref(agentId),
    pause: (ms, signal) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      }),
  };
}
