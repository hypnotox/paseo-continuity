import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { CompactionCancellations } from "./cancellations.ts";

/** One turn end as the `agent.turn.after` hook reports it. */
export interface TurnEnd {
  readonly turnId: string | null;
  readonly outcome: PluginTurnOutcome;
}

/**
 * Per-agent work shared by the actions that run after a turn: it runs each
 * agent's tasks in order, so two triggers cannot act on one pending entry at
 * once, and passes turn ends to the tasks waiting for them.
 *
 * Turn ends are delivered synchronously and never through the task chain: a
 * task that waits for a turn end holds the chain, so a delivery queued behind
 * it would never arrive.
 */
export class AgentWork {
  readonly #chains = new Map<string, Promise<void>>();
  readonly #listeners = new Map<string, Set<(end: TurnEnd) => void>>();
  readonly #stop = new AbortController();
  /** Tool requests, turn hooks and recovery must all remember the same observed holds. */
  readonly cancellations = new CompactionCancellations(this.stopped);

  /** Aborts when the plugin stops, so waiting tasks end without acting. */
  get stopped(): AbortSignal {
    return this.#stop.signal;
  }

  /** Runs a task after the agent's earlier tasks; the returned promise carries its result or failure. */
  run<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(agentId) ?? Promise.resolve();
    const next = previous.then(task);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#chains.set(agentId, settled);
    void settled.then(() => {
      if (this.#chains.get(agentId) === settled) this.#chains.delete(agentId);
    });
    return next;
  }

  /** Passes a turn end to the agent's listeners. */
  turnEnded(agentId: string, end: TurnEnd): void {
    for (const listener of this.#listeners.get(agentId) ?? []) listener(end);
  }

  /** Calls `listener` for each of the agent's turn ends until the returned function is called. */
  watchTurnEnds(agentId: string, listener: (end: TurnEnd) => void): () => void {
    const listeners = this.#listeners.get(agentId) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(agentId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.#listeners.get(agentId) === listeners) {
        this.#listeners.delete(agentId);
      }
    };
  }

  stop(): void {
    this.#listeners.clear();
    this.#stop.abort();
  }
}
