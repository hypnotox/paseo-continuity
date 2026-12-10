import type { PaseoAgentUpdate, PaseoApi } from "./paseo-types.ts";

type Listener = (update: PaseoAgentUpdate) => void;

/**
 * One subscription to Paseo's agent updates, shared by everything that
 * follows agents. Only hooks and handlers receive the Paseo API, so the first
 * of them starts the feed; listeners then see every known agent as an upsert,
 * followed by each update.
 */
export class AgentFeed {
  readonly #listeners: readonly Listener[];
  #release: (() => void) | undefined;
  #started = false;

  constructor(listeners: readonly Listener[]) {
    this.#listeners = listeners;
  }

  /** Subscribes once; later calls do nothing. */
  async start(paseo: PaseoApi): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    // Updates reach a client only while it holds an agent-list subscription.
    const { subscription, entries } = await paseo.agents.list({ subscribe: {} });
    const unsubscribe = paseo.agents.subscribe((update) => this.#emit(update));
    this.#release = () => {
      unsubscribe();
      void subscription.release();
    };
    for (const { agent } of entries) this.#emit({ kind: "upsert", agent });
  }

  stop(): void {
    this.#release?.();
    this.#release = undefined;
  }

  #emit(update: PaseoAgentUpdate): void {
    for (const listener of this.#listeners) listener(update);
  }
}
