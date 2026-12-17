import { randomUUID } from "node:crypto";
import {
  type AgentToolResult,
  defineAgentTool,
  type PluginHookAgent,
  type PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  HANDOFF_TOOL_DESCRIPTION,
  type HandoffCancellation,
  handoffArchiveFailed,
  handoffCanceled,
  successorKickoff,
} from "../shared/guidance.ts";
import type { AgentWork } from "./agent-work.ts";
import { type CreationSettings, readCreation } from "./creation.ts";
import type { JsonValue, PaseoAgent, PaseoAgentHandle, PaseoApi } from "./paseo-types.ts";
import { isOwnMessage, OWN_MESSAGE_PREFIX, PREDECESSOR_KEY } from "./pending.ts";
import {
  beginTurnAction,
  clearTurnAction,
  hasWaitingMessage,
  lookAfterTurn,
  quietOrCancellation,
  recordTurnAction,
  refusal,
  sendOwn,
  settleTurnAction,
  type TurnActionAgent,
} from "./turn-action.ts";

/** The parts of Paseo's agent handle a handoff uses on the old agent. */
export type HandoffAgent = TurnActionAgent &
  Pick<PaseoAgentHandle, "archive"> & {
    readonly queue: Pick<PaseoAgentHandle["queue"], "subscribe">;
  };

type Successor = Pick<PaseoAgentHandle, "id" | "send" | "archive">;

/** Everything the successor is created with: the old agent's configuration and placement. */
export interface SuccessorSpec {
  /** `provider/model`, or the provider alone when the model is unknown. */
  readonly provider: string;
  readonly modeId: string | undefined;
  readonly thinkingOptionId: string | undefined;
  readonly creation: CreationSettings;
  readonly predecessorAgentId: string;
  /** Metadata the successor carries on, such as the session's turn counter. */
  readonly carriedMetadata: Readonly<Record<string, JsonValue>>;
  readonly title: string | undefined;
  readonly background: boolean;
  readonly parentAgentId: string | undefined;
  readonly workspaceId: string | undefined;
  readonly cwd: string;
}

/** Paseo operations around the old agent; `paseoHandoffContext` binds them, tests substitute them. */
export interface HandoffContext {
  readonly agent: HandoffAgent;
  /** The old agent as the hook or tool call saw it: its placement for the successor. */
  readonly origin: PluginHookAgent;
  countLiveSubagents(): Promise<number>;
  /** Creates the successor without a prompt. */
  createSuccessor(spec: SuccessorSpec): Promise<Successor>;
  pause(ms: number): Promise<void>;
}

/** Paseo labels a subagent with its parent's ID. */
const PARENT_LABEL = "paseo.parent-agent-id";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a subagent keeps the parent from handing off. Archiving the parent
 * archives or detaches every child that is not archived, finished or not;
 * closed children no longer run.
 */
export function isLiveSubagent(child: Pick<PaseoAgent, "status" | "archivedAt">): boolean {
  return child.status !== "closed" && !child.archivedAt;
}

/** The successor keeps the old agent's configuration, workspace, parent, title, and visibility. */
export function successorSpec(
  origin: PluginHookAgent,
  snapshot: Pick<
    PaseoAgent,
    "provider" | "model" | "currentModeId" | "thinkingOptionId" | "metadata"
  >,
  carriedMetadata: Readonly<Record<string, JsonValue>>,
): SuccessorSpec {
  return {
    provider: snapshot.model ? `${snapshot.provider}/${snapshot.model}` : snapshot.provider,
    modeId: snapshot.currentModeId ?? undefined,
    thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
    creation: readCreation(snapshot.metadata),
    predecessorAgentId: origin.id,
    carriedMetadata,
    title: origin.title ?? undefined,
    background: origin.background,
    parentAgentId: origin.parentAgentId ?? undefined,
    workspaceId: origin.workspaceId ?? undefined,
    cwd: origin.cwd,
  };
}

/**
 * Schedules and runs handoffs. A handoff is recorded in the agent's metadata
 * and runs after the requesting turn completes, once the agent is idle with an
 * empty queue; any message that reaches the agent before then cancels it, and
 * the agent is told why. Work for one agent runs in order through `AgentWork`,
 * so a queue watcher and the turn end cannot both act.
 */
export class HandoffCoordinator {
  readonly #work: AgentWork;
  readonly #report: (error: unknown) => void;
  readonly #carry: (origin: PluginHookAgent) => Promise<Readonly<Record<string, JsonValue>>>;
  readonly #watches = new Map<string, () => void>();

  /** `carry` gives the metadata a successor continues the session with. */
  constructor(
    work: AgentWork,
    report: (error: unknown) => void,
    carry: (origin: PluginHookAgent) => Promise<Readonly<Record<string, JsonValue>>>,
  ) {
    this.#work = work;
    this.#report = report;
    this.#carry = carry;
  }

  request(context: HandoffContext, kickoff: string, signal: AbortSignal): Promise<AgentToolResult> {
    const { agent } = context;
    return this.#work.run(agent.id, async () => {
      const begun = await beginTurnAction(agent, "handoff");
      if ("refusal" in begun) return refusal(begun.refusal);
      const { turnId } = begun;
      if ((await context.countLiveSubagents()) > 0) {
        return refusal(
          "Handoff is unavailable while you have subagents that are not archived, because archiving this agent would archive or detach them. Archive finished subagents, let running ones finish, or use compact_session instead.",
        );
      }
      const { items } = await agent.queue.list();
      if (items.some((item) => !isOwnMessage(item))) {
        return refusal(
          "Messages are queued for you, so handoff is unavailable. End your turn to answer them; hand off afterwards if it is still right.",
        );
      }
      const userMessageAt = agent.current()?.lastUserMessageAt ?? null;
      this.#watch(context, turnId);
      let confirmed = false;
      try {
        confirmed = await recordTurnAction(
          agent,
          { kind: "handoff", turnId, kickoff, userMessageAt },
          signal,
        );
      } finally {
        if (!confirmed) this.#unwatch(agent.id);
      }
      if (!confirmed) {
        return refusal(
          "The turn ended or another action was recorded, so the handoff was not scheduled.",
        );
      }
      return {
        text: "The handoff is scheduled and starts when this turn ends. End your turn now.",
      };
    });
  }

  /**
   * Settles a pending handoff when a turn ends. An entry for another turn stays
   * while that turn runs; one left behind by a missed turn end is cleared and
   * the agent told. A stopped or failed turn cancels the handoff, and so does
   * user input that reached the turn, such as a steered message.
   */
  settle(
    context: HandoffContext,
    turnId: string | null,
    outcome: PluginTurnOutcome,
  ): Promise<void> {
    const { agent } = context;
    return this.#work.run(agent.id, async () => {
      const settled = await settleTurnAction(agent, "handoff", turnId, outcome);
      if (settled === undefined) return;
      this.#unwatch(agent.id);
      if ("stopped" in settled) return;
      if ("cancellation" in settled) return this.#notify(agent, settled.cancellation);
      const { action } = settled;
      if ((agent.current()?.lastUserMessageAt ?? null) !== action.userMessageAt) {
        return this.#notify(agent, { reason: "messages" });
      }
      await this.#handOff(context, action.turnId, action.kickoff, action.userMessageAt);
    });
  }

  /** Stops watching queues; pending entries stay recorded for the turn end. */
  stop(): void {
    for (const unwatch of this.#watches.values()) unwatch();
    this.#watches.clear();
  }

  async #handOff(
    context: HandoffContext,
    turnId: string,
    kickoff: string,
    userMessageAt: string | null,
  ): Promise<void> {
    const { agent } = context;
    const notQuiet = await quietOrCancellation(agent, turnId, userMessageAt, context.pause);
    if (notQuiet !== undefined) return this.#notify(agent, notQuiet);
    let successor: Successor;
    try {
      if ((await context.countLiveSubagents()) > 0) {
        return this.#notify(agent, { reason: "subagents" });
      }
      const snapshot = agent.current();
      if (snapshot === null) {
        return this.#notify(agent, { reason: "failed", error: "Paseo returned no agent snapshot" });
      }
      // A lost turn counter must not cost the handoff.
      const carried = await this.#carry(context.origin).catch((error: unknown) => {
        this.#report(error);
        return {};
      });
      successor = await context.createSuccessor(successorSpec(context.origin, snapshot, carried));
    } catch (error) {
      return this.#notify(agent, { reason: "failed", error: describe(error) });
    }
    // A user prompt may have reached the old agent while the successor was created.
    if (!(await this.#stillQuiet(agent, successor, turnId, userMessageAt))) return;
    try {
      // The plugin's own message: the session continues, so the turn counter is not reset.
      await successor.send(successorKickoff(agent.id, kickoff), {
        messageId: `${OWN_MESSAGE_PREFIX}kickoff-${randomUUID()}`,
      });
    } catch (error) {
      await successor.archive().catch(this.#report);
      return this.#notify(agent, { reason: "failed", error: describe(error) });
    }
    // A user prompt may also have reached the old agent while the kickoff was sent.
    if (!(await this.#stillQuiet(agent, successor, turnId, userMessageAt))) return;
    try {
      await agent.archive();
    } catch (error) {
      await sendOwn(agent, handoffArchiveFailed(successor.id, describe(error)), "notice");
    }
  }

  /** Confirms the old agent stayed quiet; otherwise archives the successor and notifies the old agent. */
  async #stillQuiet(
    agent: HandoffAgent,
    successor: Successor,
    turnId: string,
    userMessageAt: string | null,
  ): Promise<boolean> {
    let recheck: Awaited<ReturnType<typeof lookAfterTurn>>;
    try {
      recheck = await lookAfterTurn(agent, turnId, userMessageAt);
    } catch (error) {
      await successor.archive().catch(this.#report);
      await this.#notify(agent, { reason: "failed", error: describe(error) });
      return false;
    }
    if (recheck === "quiet") return true;
    await successor.archive().catch(this.#report);
    const cancellation: HandoffCancellation =
      recheck === "busy"
        ? { reason: "messages" }
        : { reason: "failed", error: "the agent did not stay idle" };
    await this.#notify(agent, cancellation);
    return false;
  }

  /** Watches the queue while a handoff is pending, so a queued message cancels it ahead of delivery. */
  #watch(context: HandoffContext, turnId: string): void {
    const { agent } = context;
    this.#unwatch(agent.id);
    const unwatch = agent.queue.subscribe(
      (state) => {
        if (!hasWaitingMessage(state.items)) return;
        this.#work
          .run(agent.id, async () => {
            if ((await clearTurnAction(agent, "handoff", turnId)) === undefined) return;
            this.#unwatch(agent.id);
            await this.#notify(agent, { reason: "messages" });
          })
          .catch(this.#report);
      },
      { onError: this.#report },
    );
    this.#watches.set(agent.id, unwatch);
  }

  #unwatch(agentId: string): void {
    this.#watches.get(agentId)?.();
    this.#watches.delete(agentId);
  }

  #notify(agent: HandoffAgent, cancellation: HandoffCancellation): Promise<void> {
    return sendOwn(agent, handoffCanceled(cancellation), "notice");
  }
}

/** Binds a handoff to Paseo for the agent a hook or tool call names. */
export function paseoHandoffContext(paseo: PaseoApi, origin: PluginHookAgent): HandoffContext {
  return {
    agent: paseo.agents.ref(origin.id),
    origin,
    async countLiveSubagents() {
      // The first 200-entry page far exceeds any real fan-out.
      const { entries } = await paseo.agents.list({
        filter: { labels: { [PARENT_LABEL]: origin.id }, includeBackground: true },
        includeBackground: true,
      });
      return entries.filter(({ agent }) => isLiveSubagent(agent)).length;
    },
    createSuccessor(spec) {
      const { provider, modeId, thinkingOptionId, creation } = spec;
      const options = {
        config: { provider, modeId, thinkingOptionId, ...creation },
        title: spec.title,
        background: spec.background,
        metadata: { ...spec.carriedMetadata, [PREDECESSOR_KEY]: spec.predecessorAgentId },
        ...(spec.parentAgentId === undefined ? {} : { parent: spec.parentAgentId }),
      };
      if (spec.workspaceId !== undefined) {
        return paseo.workspaces.ref(spec.workspaceId).agents.create(options);
      }
      return paseo.agents.create({ ...options, cwd: spec.cwd });
    },
    pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export function handoffTool(coordinator: HandoffCoordinator) {
  return defineAgentTool({
    name: "handoff_session",
    title: "Hand off session",
    description: HANDOFF_TOOL_DESCRIPTION,
    input: z.object({
      kickoff: z
        .string()
        .trim()
        .min(1)
        .describe("The successor's first prompt: everything it needs to continue the work"),
    }),
    execute: ({ kickoff }, { agent, paseo, signal }) =>
      coordinator.request(paseoHandoffContext(paseo, agent), kickoff, signal),
  });
}
