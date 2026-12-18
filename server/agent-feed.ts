import type { PaseoAgentUpdate, PaseoApi } from "./paseo-types.ts";

type Listener = (update: PaseoAgentUpdate) => void;

/**
 * One subscription to Paseo's agent updates, shared by everything that
 * follows agents. Only hooks and handlers receive the Paseo API, so the first
 * of them starts the feed. A live update supersedes the corresponding
 * initial snapshot, even when it arrives during the first page.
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
    if (this.#starting !== undefined) return this.#starting;
    if (this.#stopped || this.#release !== undefined) return Promise.resolve();
    const starting = this.#subscribe(paseo).finally(() => {
      if (this.#starting === starting) this.#starting = undefined;
    });
    this.#starting = starting;
    return starting;
  }

  async #subscribe(paseo: PaseoApi): Promise<void> {
    // The SDK can emit an update before list resolves, even for the first page.
    let seen: Set<string> | undefined = new Set();
    const unsubscribe = paseo.agents.subscribe((update) => {
      seen?.add(update.kind === "remove" ? update.agentId : update.agent.id);
      this.#emit(update);
    });
    this.#release = unsubscribe;
    try {
      const options = { includeBackground: true };
      const first = await paseo.agents.list({ ...options, subscribe: {} });
      const release = () => void first.subscription.release().catch(() => {});
      if (this.#stopped) return release();
      this.#release = () => {
        unsubscribe();
        release();
      };
      let { entries, pageInfo } = first;
      while (!this.#stopped) {
        for (const { agent } of entries) {
          // A live update or removal during paging supersedes a stale snapshot.
          if (seen.has(agent.id)) continue;
          seen.add(agent.id);
          this.#emit({ kind: "upsert", agent });
        }
        if (!pageInfo.hasMore || pageInfo.nextCursor === null) break;
        ({ entries, pageInfo } = await paseo.agents.list({
          ...options,
          page: { limit: 200, cursor: pageInfo.nextCursor },
        }));
      }
    } catch (error) {
      this.#release?.();
      this.#release = undefined;
      throw error;
    } finally {
      seen = undefined;
    }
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
