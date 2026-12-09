import type { PaseoAgentUpdate, PaseoApi } from "@getpaseo/client";
import type { AgentStatus } from "../shared/status.ts";

/** Where statuses go; `StatusStore` writes files, tests record calls. */
export interface StatusSink {
  write(status: AgentStatus): Promise<void>;
  remove(agentId: string): Promise<void>;
  clear(): Promise<void>;
}

type AgentSnapshot = Extract<PaseoAgentUpdate, { kind: "upsert" }>["agent"];

/**
 * Mirrors the context usage of agents that have the continuity tools into the
 * status sink, so sensing hooks inside the harness can read it mid-turn. A
 * status exists only for an agent whose session was opened with the tools,
 * because its presence tells a hook that the tools exist.
 */
export class StatusPublisher {
  readonly #sink: StatusSink;
  readonly #report: (error: unknown) => void;
  readonly #equipped = new Set<string>();
  readonly #published = new Map<string, string>();
  readonly #chains = new Map<string, Promise<void>>();
  #release: (() => void) | undefined;
  #started = false;
  #stopped = false;

  constructor(sink: StatusSink, report: (error: unknown) => void) {
    this.#sink = sink;
    this.#report = report;
  }

  /**
   * Records whether an agent's latest interactive session got the tools, and
   * publishes that at once: a hook can run before Paseo reports any usage.
   */
  equip(agentId: string, hasTools: boolean): void {
    if (hasTools) {
      this.#equipped.add(agentId);
      if (this.#published.has(agentId)) return;
      this.#published.set(agentId, "equipped");
      this.#enqueue(agentId, () => this.#sink.write({ agentId, usage: undefined }));
      return;
    }
    this.#equipped.delete(agentId);
    this.#forget(agentId);
  }

  /** Subscribes to agent updates once; later calls do nothing. */
  async start(paseo: PaseoApi): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    // Updates reach a client only while it holds an agent-list subscription.
    const { subscription, entries } = await paseo.agents.list({ subscribe: {} });
    const unsubscribe = paseo.agents.subscribe((update) => this.#apply(update));
    this.#release = () => {
      unsubscribe();
      void subscription.release();
    };
    for (const { agent } of entries) this.#apply({ kind: "upsert", agent });
  }

  /** Stops publishing and removes every status once pending writes have settled. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#release?.();
    await Promise.allSettled(this.#chains.values());
    await this.#sink.clear();
  }

  #apply(update: PaseoAgentUpdate): void {
    if (update.kind === "remove") {
      this.#forget(update.agentId);
      return;
    }
    const agent = update.agent;
    if (agent.archivedAt || agent.status === "closed") {
      this.#forget(agent.id);
      return;
    }
    if (!this.#equipped.has(agent.id)) return;
    const status = this.#statusOf(agent);
    if (status === undefined) return;
    // Stamp only changed usage, so the time approximates when usage was reported;
    // the snapshot's own time also moves for unrelated activity.
    const key = `${status.usage?.usedTokens}/${status.usage?.windowTokens}`;
    if (this.#published.get(agent.id) === key) return;
    this.#published.set(agent.id, key);
    this.#enqueue(agent.id, () => this.#sink.write(status));
  }

  #statusOf(agent: AgentSnapshot): AgentStatus | undefined {
    const usage = agent.lastUsage;
    if (usage?.contextWindowUsedTokens === undefined) return undefined;
    return {
      agentId: agent.id,
      usage: {
        usedTokens: usage.contextWindowUsedTokens,
        windowTokens: usage.contextWindowMaxTokens,
        updatedAt: Date.now(),
      },
    };
  }

  #forget(agentId: string): void {
    if (!this.#published.delete(agentId)) return;
    this.#enqueue(agentId, () => this.#sink.remove(agentId));
  }

  /** Runs one agent's writes and removals in order, so a late write cannot revive a removed status. */
  #enqueue(agentId: string, operation: () => Promise<void>): void {
    if (this.#stopped) return;
    const previous = this.#chains.get(agentId) ?? Promise.resolve();
    const next = previous.then(operation).catch(this.#report);
    this.#chains.set(agentId, next);
    void next.then(() => {
      if (this.#chains.get(agentId) === next) this.#chains.delete(agentId);
    });
  }
}
