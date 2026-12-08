import { randomUUID } from "node:crypto";
import type { PaseoAgent, PaseoAgentHandle, PaseoAgentQueueItem, PaseoApi } from "@getpaseo/client";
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
import { type CreationSettings, readCreation } from "./creation.ts";
import {
  isLive,
  isOwnMessage,
  OWN_MESSAGE_PREFIX,
  pendingConflict,
  pendingMetadata,
  readPending,
} from "./pending.ts";

/** The parts of Paseo's agent handle a handoff uses on the old agent. */
export type HandoffAgent = Pick<
  PaseoAgentHandle,
  | "id"
  | "metadata"
  | "status"
  | "activeTurn"
  | "current"
  | "refresh"
  | "setMetadata"
  | "send"
  | "archive"
> & {
  readonly queue: Pick<PaseoAgentHandle["queue"], "list" | "withdraw" | "subscribe">;
};

type Successor = Pick<PaseoAgentHandle, "id" | "send" | "archive">;

/** Everything the successor is created with: the old agent's configuration and placement. */
export interface SuccessorSpec {
  /** `provider/model`, or the provider alone when the model is unknown. */
  readonly provider: string;
  readonly modeId: string | undefined;
  readonly thinkingOptionId: string | undefined;
  readonly creation: CreationSettings;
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

/** "Idle" flickers at turn boundaries, so quiet must hold across two reads this far apart. */
const QUIET_POLL_MS = 250;
const QUIET_ATTEMPTS = 40;

/** What one look at the old agent after its turn shows. */
type AgentState = "quiet" | "busy" | "settling";

function refusal(text: string): AgentToolResult {
  return { text, isError: true };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isWaitingMessage(item: PaseoAgentQueueItem): boolean {
  return !isOwnMessage(item) && item.state === "queued";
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
): SuccessorSpec {
  return {
    provider: snapshot.model ? `${snapshot.provider}/${snapshot.model}` : snapshot.provider,
    modeId: snapshot.currentModeId ?? undefined,
    thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
    creation: readCreation(snapshot.metadata),
    title: origin.title ?? undefined,
    background: origin.background,
    parentAgentId: origin.parentAgentId ?? undefined,
    workspaceId: origin.workspaceId ?? undefined,
    cwd: origin.cwd,
  };
}

/**
 * Whether waiting messages can be withdrawn and sent again with the notice in
 * front without changing them: only plain user messages qualify. A resend
 * would mark another sender's message as the user's, drop a provider switch,
 * and turn a leading slash command into plain text.
 */
function canResend(waiting: readonly PaseoAgentQueueItem[]): boolean {
  if (waiting[0]?.text.startsWith("/")) return false;
  return waiting.every((item) => item.sender.kind === "user" && item.providerSwitch === undefined);
}

/**
 * Schedules and runs handoffs. A handoff is recorded in the agent's metadata
 * and runs after the requesting turn completes, once the agent is idle with an
 * empty queue; any message that reaches the agent before then cancels it, and
 * the agent is told why. Work for one agent runs in order, so a queue watcher
 * and the turn end cannot both act.
 */
export class HandoffCoordinator {
  readonly #report: (error: unknown) => void;
  readonly #watches = new Map<string, () => void>();
  readonly #chains = new Map<string, Promise<void>>();

  constructor(report: (error: unknown) => void) {
    this.#report = report;
  }

  async request(
    context: HandoffContext,
    kickoff: string,
    signal: AbortSignal,
  ): Promise<AgentToolResult> {
    const { agent } = context;
    await agent.refresh();
    const turnId = agent.activeTurn?.turnId;
    if (turnId === undefined) {
      return refusal("Paseo did not report the running turn, so the handoff cannot be scheduled.");
    }
    const conflict = await pendingConflict(agent);
    if (conflict !== undefined) return refusal(conflict);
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
    await agent.setMetadata(pendingMetadata({ kind: "handoff", turnId, kickoff, userMessageAt }));
    this.#watch(context);
    // A stop, or a parallel compact_session call, may have settled or replaced the entry meanwhile.
    await agent.refresh();
    const recorded = readPending(agent.metadata);
    const intact =
      recorded?.kind === "handoff" &&
      recorded.turnId === turnId &&
      agent.activeTurn?.turnId === turnId;
    if (signal.aborted || !intact) {
      await this.#serialize(agent.id, () => this.#clearPending(context));
      return refusal(
        "The turn ended or another action was recorded, so the handoff was not scheduled.",
      );
    }
    return { text: "The handoff is scheduled and starts when this turn ends. End your turn now." };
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
    return this.#serialize(agent.id, async () => {
      await agent.refresh();
      const pending = readPending(agent.metadata);
      if (pending?.kind !== "handoff") return;
      if (pending.turnId !== turnId) {
        if (await isLive(agent, pending)) return;
        await this.#clearPending(context);
        const error = "the plugin missed the end of the turn that requested it";
        return this.#notify(agent, { reason: "failed", error });
      }
      await this.#clearPending(context);
      if (outcome.kind === "canceled") return this.#notify(agent, { reason: "stopped" });
      if (outcome.kind === "failed") {
        return this.#notify(agent, { reason: "failed", error: outcome.error.message });
      }
      if ((agent.current()?.lastUserMessageAt ?? null) !== pending.userMessageAt) {
        return this.#notify(agent, { reason: "messages" });
      }
      await this.#handOff(context, turnId, pending.kickoff);
    });
  }

  /** Stops watching queues; pending entries stay recorded for the turn end. */
  stop(): void {
    for (const unwatch of this.#watches.values()) unwatch();
    this.#watches.clear();
  }

  async #handOff(context: HandoffContext, turnId: string, kickoff: string): Promise<void> {
    const { agent } = context;
    const settled = await this.#awaitQuiet(context, turnId);
    if (settled !== "quiet") {
      if (settled === "busy") return this.#notify(agent, { reason: "messages" });
      return this.#notify(agent, { reason: "failed", error: "the agent did not become idle" });
    }
    if ((await context.countLiveSubagents()) > 0) {
      return this.#notify(agent, { reason: "subagents" });
    }
    const snapshot = agent.current();
    if (snapshot === null) {
      return this.#notify(agent, { reason: "failed", error: "Paseo returned no agent snapshot" });
    }
    let successor: Successor;
    try {
      successor = await context.createSuccessor(successorSpec(context.origin, snapshot));
    } catch (error) {
      return this.#notify(agent, { reason: "failed", error: describe(error) });
    }
    // A user prompt may have reached the old agent while the successor was created.
    const recheck = await this.#look(agent, turnId);
    if (recheck !== "quiet") {
      await successor.archive().catch(this.#report);
      if (recheck === "busy") return this.#notify(agent, { reason: "messages" });
      return this.#notify(agent, { reason: "failed", error: "the agent did not stay idle" });
    }
    try {
      await successor.send(successorKickoff(agent.id, kickoff));
    } catch (error) {
      await successor.archive().catch(this.#report);
      return this.#notify(agent, { reason: "failed", error: describe(error) });
    }
    try {
      await agent.archive();
    } catch (error) {
      await agent.send(handoffArchiveFailed(successor.id, describe(error)), {
        activeTurnBehavior: "queue",
        messageId: `${OWN_MESSAGE_PREFIX}notice-${randomUUID()}`,
      });
    }
  }

  async #look(agent: HandoffAgent, endedTurnId: string): Promise<AgentState> {
    await agent.refresh();
    const { items } = await agent.queue.list();
    if (items.some((item) => !isOwnMessage(item))) return "busy";
    const activeTurnId = agent.activeTurn?.turnId;
    if (activeTurnId !== undefined && activeTurnId !== endedTurnId) return "busy";
    const quiet = agent.status === "idle" && activeTurnId === undefined && items.length === 0;
    return quiet ? "quiet" : "settling";
  }

  async #awaitQuiet(
    context: HandoffContext,
    endedTurnId: string,
  ): Promise<"quiet" | "busy" | "timeout"> {
    let quietLooks = 0;
    for (let attempt = 0; attempt < QUIET_ATTEMPTS; attempt += 1) {
      const state = await this.#look(context.agent, endedTurnId);
      if (state === "busy") return state;
      quietLooks = state === "quiet" ? quietLooks + 1 : 0;
      if (quietLooks === 2) return "quiet";
      await context.pause(QUIET_POLL_MS);
    }
    return "timeout";
  }

  /** Watches the queue while a handoff is pending, so a queued message cancels it ahead of delivery. */
  #watch(context: HandoffContext): void {
    const { agent } = context;
    this.#unwatch(agent.id);
    const unwatch = agent.queue.subscribe(
      (state) => {
        if (!state.items.some(isWaitingMessage)) return;
        this.#serialize(agent.id, async () => {
          if ((await this.#clearPending(context)) === undefined) return;
          await this.#notify(agent, { reason: "messages" });
        }).catch(this.#report);
      },
      { onError: this.#report },
    );
    this.#watches.set(agent.id, unwatch);
  }

  #unwatch(agentId: string): void {
    this.#watches.get(agentId)?.();
    this.#watches.delete(agentId);
  }

  /** Clears a pending handoff and returns it, or undefined when none was pending. */
  async #clearPending(context: HandoffContext) {
    const { agent } = context;
    this.#unwatch(agent.id);
    await agent.refresh();
    const pending = readPending(agent.metadata);
    if (pending?.kind !== "handoff") return undefined;
    await agent.setMetadata(pendingMetadata(null));
    return pending;
  }

  /**
   * Tells the agent its handoff was canceled. When the waiting messages are
   * plain user messages, they are withdrawn and sent again, the first with the
   * notice in front, so the agent reads why before it answers; otherwise the
   * notice is queued after them and they stay untouched.
   */
  async #notify(agent: HandoffAgent, cancellation: HandoffCancellation): Promise<void> {
    const notice = handoffCanceled(cancellation);
    const { items } = await agent.queue.list();
    const waiting = items.filter(isWaitingMessage).sort((a, b) => a.seq - b.seq);
    const withdrawn: PaseoAgentQueueItem[] = [];
    if (canResend(waiting)) {
      for (const item of waiting) {
        const result = await agent.queue.withdraw(item.id);
        if (result.withdrawn) withdrawn.push(result.item);
      }
    }
    const [first, ...rest] = withdrawn;
    if (first === undefined) {
      await agent.send(notice, {
        activeTurnBehavior: "queue",
        messageId: `${OWN_MESSAGE_PREFIX}notice-${randomUUID()}`,
      });
      return;
    }
    const resend = [{ ...first, text: `${notice}\n\n${first.text}` }, ...rest];
    for (const [index, item] of resend.entries()) {
      try {
        await agent.send(item.text, { activeTurnBehavior: "queue", attachments: item.attachments });
      } catch (error) {
        const lost = withdrawn.slice(index).map((message) => message.text);
        const message = `could not resend withdrawn messages ${JSON.stringify(lost)}`;
        this.#report(new Error(message, { cause: error }));
        return;
      }
    }
  }

  #serialize(agentId: string, task: () => Promise<unknown>): Promise<void> {
    const previous = this.#chains.get(agentId) ?? Promise.resolve();
    const next = previous.then(task).then(() => undefined);
    const settled = next.catch(() => undefined);
    this.#chains.set(agentId, settled);
    void settled.then(() => {
      if (this.#chains.get(agentId) === settled) this.#chains.delete(agentId);
    });
    return next;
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
