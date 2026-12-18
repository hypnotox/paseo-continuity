import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { type ActivityCounts, countsFileName } from "../shared/activity.ts";
import { type HistorySource, historyFileName } from "../shared/history.ts";
import {
  type SessionStats,
  STATS_KEY,
  type StatsView,
  statsMetadata,
  statsOf,
  successorStats,
  viewOf,
  withInput,
  withInputTotals,
} from "../shared/session-stats.ts";
import type { CountsSource } from "./counts-store.ts";
import { readIssue } from "./notifications.ts";
import type { JsonValue, PaseoAgent, PaseoAgentUpdate, PaseoApi } from "./paseo-types.ts";
import { PREDECESSOR_KEY, readPending } from "./pending.ts";
import { findTimelineRows } from "./timeline.ts";
import { readTransfer } from "./transfer.ts";
import { inputTime } from "./turn-input.ts";

type ViewListener = (view: StatsView, source: HistorySource) => void;

interface Tracked {
  /** The counts file, unknown until Paseo reports an OpenCode agent's session. */
  fileName: string | undefined;
  /** Last successful read, also used during a transient read failure. */
  counts?: ActivityCounts;
  stats: SessionStats;
  source: HistorySource;
  activity: Pick<StatsView, "operation" | "problem" | "window">;
}

type AgentFacts = Pick<PaseoAgent, "id" | "provider" | "metadata"> & {
  readonly persistence?: PaseoAgent["persistence"];
  readonly lastUsage?: PaseoAgent["lastUsage"];
};

/**
 * OpenCode serves every agent from one server, so its counts are named by
 * the session; every other integration knows its Paseo agent ID.
 */
function countsFileOf(agent: AgentFacts): string | undefined {
  if (agent.provider !== "opencode") return countsFileName({ kind: "agent", agentId: agent.id });
  const sessionId = agent.persistence?.sessionId;
  return sessionId === undefined ? undefined : countsFileName({ kind: "opencode", sessionId });
}

/** A handoff snapshot can know OpenCode's session ID before the agent feed catches up. */
function updateFile(tracked: Tracked, agent: AgentFacts): boolean {
  const fileName = countsFileOf(agent);
  if (!fileName || fileName === tracked.fileName) return false;
  tracked.fileName = fileName;
  tracked.source = { ...tracked.source, current: historyFileName(fileName) };
  delete tracked.counts;
  return true;
}

function predecessorOf(metadata: Readonly<Record<string, JsonValue>> | null | undefined) {
  const value = metadata?.[PREDECESSOR_KEY];
  return typeof value === "string" ? value : undefined;
}

function activityOf(agent: AgentFacts): Tracked["activity"] {
  const { metadata, lastUsage } = agent;
  const transfer = readTransfer(metadata);
  const pending = readPending(metadata);
  const problem = readIssue(metadata)?.message;
  let operation: string | undefined;
  if (transfer)
    operation = transfer.phase === "starting" ? "Starting the successor" : "Handoff complete";
  else if (pending) {
    switch (pending.kind) {
      case "compact":
        operation = "Compaction requested";
        break;
      case "compact-after-turn":
        operation = "Compaction scheduled";
        break;
      case "compacting":
        operation = "Compacting session";
        break;
      case "resume":
        operation = "Checking resume delivery";
        break;
      case "handoff":
        operation = "Handoff scheduled";
        break;
    }
  }
  const usedTokens = lastUsage?.contextWindowUsedTokens;
  const maxTokens = lastUsage?.contextWindowMaxTokens;
  return {
    ...(operation ? { operation } : {}),
    ...(problem ? { problem } : {}),
    ...(usedTokens !== undefined && usedTokens >= 0
      ? { window: { usedTokens, maxTokens: maxTokens && maxTokens > 0 ? maxTokens : null } }
      : {}),
  };
}

function trackedOf(agent: AgentFacts): { tracked: Tracked; unsaved: boolean } {
  const saved = agent.metadata?.[STATS_KEY];
  const stats = statsOf(agent.id, predecessorOf(agent.metadata), saved);
  // A successor adopting its predecessor's stats, or a fork dropping copied ones.
  const unsaved =
    saved !== undefined && JSON.stringify(statsMetadata(stats)) !== JSON.stringify(saved);
  const fileName = countsFileOf(agent);
  const source = {
    previous: stats.history ?? [],
    current: fileName ? historyFileName(fileName) : null,
  };
  return { tracked: { fileName, stats, source, activity: activityOf(agent) }, unsaved };
}

/**
 * Keeps each agent's turn counter: its session stats in agent metadata, its
 * counts from the sensing integrations' files, and the views subscribers
 * see. Work for one agent runs in order, so an input mark and a counts
 * change cannot interleave.
 */
export class SessionStatsTracker {
  readonly #counts: CountsSource;
  readonly #report: (error: unknown) => void;
  readonly #agents = new Map<string, Tracked>();
  /** Each agent's subscribers, with the view each was last sent as JSON. */
  readonly #listeners = new Map<string, Map<ViewListener, string | undefined>>();
  readonly #chains = new Map<string, Promise<void>>();
  #paseo: PaseoApi | undefined;
  #unwatch: (() => void) | undefined;

  constructor(counts: CountsSource, report: (error: unknown) => void) {
    this.#counts = counts;
    this.#report = report;
  }

  /** Starts watching the counts once the plugin holds the Paseo API; later calls do nothing. */
  start(paseo: PaseoApi): void {
    if (this.#paseo !== undefined) return;
    this.#paseo = paseo;
    this.#unwatch = this.#counts.watch((fileName) => this.#countsChanged(fileName), this.#report);
  }

  stop(): void {
    this.#unwatch?.();
    this.#unwatch = undefined;
    this.#listeners.clear();
  }

  /** Follows one agent update from the agent feed. */
  apply(update: PaseoAgentUpdate): void {
    if (update.kind === "remove") {
      this.#forget(update.agentId);
      return;
    }
    const { agent } = update;
    if (agent.archivedAt) {
      this.#forget(agent.id);
      return;
    }
    const known = this.#agents.get(agent.id);
    if (known !== undefined) {
      known.activity = activityOf(agent);
      if (updateFile(known, agent)) this.#refresh(agent.id);
      else if (this.#listeners.has(agent.id)) this.#publish(agent.id, known);
      return;
    }
    const { tracked, unsaved } = trackedOf(agent);
    this.#agents.set(agent.id, tracked);
    this.#enqueue(agent.id, async () => {
      if (unsaved) await this.#save(agent.id, tracked.stats);
      await this.#update(agent.id);
    });
  }

  /**
   * Marks the input that started a turn, if any: a person's message or the
   * parent's prompt. What came before it no longer counts since the input.
   */
  async turnStarted(agent: PluginHookAgent, turnId: string | null, paseo: PaseoApi): Promise<void> {
    if (turnId === null) return;
    // A following turn may have already filled the tail while this hook was waiting.
    const entries = await findTimelineRows(
      paseo.agents.ref(agent.id).timeline,
      { recentTurns: 2 },
      (entry) => entry.turnId === turnId,
    );
    const at = inputTime(entries, turnId, agent.parentAgentId);
    if (at === undefined) return;
    await this.#run(agent.id, async () => {
      const tracked = this.#track(agent);
      const stats = withInput(tracked.stats, at);
      if (stats === tracked.stats) return;
      await this.#save(agent.id, stats);
      await this.#update(agent.id);
    });
  }

  /** The metadata a handoff successor is created with, so its session continues this one. */
  successorMetadata(agent: AgentFacts): Promise<Record<string, JsonValue>> {
    let metadata: Record<string, JsonValue> = {};
    return this.#run(agent.id, async () => {
      const tracked = this.#track(agent);
      updateFile(tracked, agent);
      // Saving the input mark on the old agent can fail independently of the handoff.
      await this.#read(agent.id, tracked).catch(this.#report);
      const view = viewOf(tracked.stats, tracked.counts);
      const history = [
        ...tracked.source.previous,
        { fileName: tracked.source.current, until: Date.now() },
      ];
      metadata = {
        [STATS_KEY]: statsMetadata({ ...successorStats(agent.id, view), history }) as JsonValue,
      };
    }).then(() => metadata);
  }

  /** Sends the first available view and each change until the returned cleanup runs. */
  subscribe(agentId: string, listener: ViewListener): () => void {
    const listeners = this.#listeners.get(agentId) ?? new Map();
    listeners.set(listener, undefined);
    this.#listeners.set(agentId, listeners);
    this.#refresh(agentId);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.#listeners.delete(agentId);
    };
  }

  /** The tracked entry, made from the hook's payload when the feed has not reported the agent yet. */
  #track(agent: AgentFacts): Tracked {
    const known = this.#agents.get(agent.id);
    if (known !== undefined) return known;
    const { tracked } = trackedOf(agent);
    this.#agents.set(agent.id, tracked);
    return tracked;
  }

  #countsChanged(fileName: string): void {
    for (const [agentId, tracked] of this.#agents) {
      if (tracked.fileName === fileName) this.#refresh(agentId);
    }
  }

  #refresh(agentId: string): void {
    this.#enqueue(agentId, async () => {
      await this.#update(agentId);
    });
  }

  /**
   * Brings the agent's stats up to date with its counts and sends the view to
   * each subscriber that has not seen it yet. The input mark's totals are
   * filled in while the counts can still place it, whether or not anyone
   * watches, so the counter stays exact once they no longer can.
   */
  async #update(agentId: string): Promise<void> {
    const tracked = this.#agents.get(agentId);
    if (tracked === undefined) return;
    await this.#read(agentId, tracked);
    this.#publish(agentId, tracked);
  }

  /** A change of action or usage does not require rereading the counts file. */
  #publish(agentId: string, tracked: Tracked): void {
    const listeners = this.#listeners.get(agentId);
    if (!listeners) return;
    const unavailable = !tracked.counts && !tracked.stats.carriedSession.handoffs;
    const { window, ...activity } = tracked.activity;
    if (
      unavailable &&
      !window &&
      !activity.operation &&
      !activity.problem &&
      !Array.from(listeners.values()).some(Boolean)
    )
      return;
    const view: StatsView = {
      ...viewOf(tracked.stats, tracked.counts),
      ...activity,
      ...(unavailable ? { countsUnavailable: true, ...(window ? { window } : {}) } : {}),
    };
    const shown = JSON.stringify([view, tracked.fileName]);
    for (const [listener, seen] of listeners) {
      if (seen === shown) continue;
      listeners.set(listener, shown);
      listener(view, tracked.source);
    }
  }

  async #read(agentId: string, tracked: Tracked): Promise<void> {
    const { fileName } = tracked;
    if (fileName === undefined) return;
    const counts = await this.#counts.read(fileName);
    if (counts === undefined || fileName !== tracked.fileName) return;
    tracked.counts = counts;
    const stats = withInputTotals(tracked.stats, counts);
    if (stats !== tracked.stats) await this.#save(agentId, stats);
  }

  async #save(agentId: string, stats: SessionStats): Promise<void> {
    const tracked = this.#agents.get(agentId);
    if (tracked !== undefined) tracked.stats = stats;
    const metadata = { [STATS_KEY]: statsMetadata(stats) as JsonValue };
    await this.#paseo?.agents.ref(agentId).setMetadata(metadata);
  }

  /** Drops an archived or removed agent and its counts: nothing reads them again. */
  #forget(agentId: string): void {
    const tracked = this.#agents.get(agentId);
    this.#agents.delete(agentId);
    const fileName = tracked?.fileName;
    if (fileName !== undefined) this.#enqueue(agentId, () => this.#counts.remove(fileName));
  }

  #run(agentId: string, task: () => Promise<void>): Promise<void> {
    const previous = this.#chains.get(agentId) ?? Promise.resolve();
    const next = previous.then(task);
    const settled = next.catch(() => {});
    this.#chains.set(agentId, settled);
    void settled.then(() => {
      if (this.#chains.get(agentId) === settled) this.#chains.delete(agentId);
    });
    return next;
  }

  #enqueue(agentId: string, task: () => Promise<void>): void {
    this.#run(agentId, task).catch(this.#report);
  }
}
