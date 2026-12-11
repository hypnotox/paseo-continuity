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
  #starting: Promise<void> | undefined;
  #stopped = false;

  constructor(listeners: readonly Listener[]) {
    this.#listeners = listeners;
  }

  /** Subscribes once; concurrent callers share the in-flight start, and a failed start retries. */
  start(paseo: PaseoApi): Promise<void> {
    if (this.#stopped || this.#release !== undefined) return Promise.resolve();
    if (this.#starting !== undefined) return this.#starting;
    const starting = this.#subscribe(paseo).finally(() => {
      if (this.#starting === starting) this.#starting = undefined;
    });
    this.#starting = starting;
    return starting;
  }

  async #subscribe(paseo: PaseoApi): Promise<void> {
    // Updates reach a client only while it holds an agent-list subscription.
    const { subscription, entries } = await paseo.agents.list({ subscribe: {} });
    if (this.#stopped) {
      void subscription.release().catch(() => {});
      return;
    }
    const unsubscribe = paseo.agents.subscribe((update) => this.#emit(update));
    this.#release = () => {
      unsubscribe();
      void subscription.release().catch(() => {});
    };
    for (const { agent } of entries) this.#emit({ kind: "upsert", agent });
  }

  stop(): void {
    this.#stopped = true;
    this.#release?.();
    this.#release = undefined;
  }

  #emit(update: PaseoAgentUpdate): void {
    for (const listener of this.#listeners) listener(update);
  }
}
