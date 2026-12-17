import { type ActivityCounts, countAfter, type Tally } from "./activity.ts";
import { type HistorySegment, MAX_HISTORY_TIME } from "./history.ts";

/** Model steps, compactions, and handoffs over some stretch of a session. */
export interface Counts {
  readonly steps: number;
  readonly compactions: number;
  readonly handoffs: number;
}

/** What the turn counter shows: since the last input, and since the session started. */
export interface StatsView {
  readonly sinceInput: Counts;
  readonly session: Counts;
  readonly operation?: string | undefined;
  readonly problem?: string | undefined;
  readonly countsUnavailable?: true | undefined;
  readonly window?: { usedTokens: number; maxTokens: number | null } | undefined;
}

export const NO_COUNTS: Counts = { steps: 0, compactions: 0, handoffs: 0 };

/**
 * The last input to an agent: a person's message, or its parent's prompt,
 * that started a turn. `steps` and `compactions` are the tallies' totals at
 * that moment, kept for when the tallies no longer hold the times that
 * place it.
 */
interface InputMark {
  readonly at: number;
  readonly steps: number | undefined;
  readonly compactions: number | undefined;
}

/**
 * An agent's session statistics beyond its own counts files. A session
 * continues across handoffs, so a successor starts with what its
 * predecessors counted; everything else starts a new session.
 */
export interface SessionStats {
  /** The agent the stats belong to; a successor's stats name its predecessor until it adopts them. */
  readonly owner: string;
  readonly carriedSession: Counts;
  readonly carriedSinceInput: Counts;
  readonly input: InputMark | undefined;
  readonly history?: readonly HistorySegment[];
}

/** The metadata key under which the plugin keeps an agent's session statistics. */
export const STATS_KEY = "paseo-continuity.stats";

export function freshStats(owner: string): SessionStats {
  return { owner, carriedSession: NO_COUNTS, carriedSinceInput: NO_COUNTS, input: undefined };
}

/**
 * Stats after an input at `at`: what came before it no longer counts since
 * the input. An input no later than the current mark changes nothing, since
 * turn hooks can finish out of order.
 */
export function withInput(stats: SessionStats, at: number): SessionStats {
  if (stats.input !== undefined && at <= stats.input.at) return stats;
  return {
    ...stats,
    carriedSinceInput: NO_COUNTS,
    input: { at, steps: undefined, compactions: undefined },
  };
}

/**
 * Occurrences since the input: placed by time while the tally keeps the
 * times, else by the total remembered at the input, else at least the
 * occurrences the tally still keeps.
 */
function sinceInput(tally: Tally, at: number, totalAtInput: number | undefined): number {
  const after = countAfter(tally, at);
  if (after !== undefined) return after;
  if (totalAtInput !== undefined) return tally.total - totalAtInput;
  return tally.recent.length;
}

/**
 * The stats with the input mark's totals filled in from the counts, or the
 * same object when nothing changed. Saving them lets the counter stay exact
 * after the tallies have dropped the times around the input.
 */
export function withInputTotals(stats: SessionStats, counts: ActivityCounts): SessionStats {
  const { input } = stats;
  if (input === undefined) return stats;
  const steps = totalAt(counts.steps, input.at) ?? input.steps;
  const compactions = totalAt(counts.compactions, input.at) ?? input.compactions;
  if (steps === input.steps && compactions === input.compactions) return stats;
  return { ...stats, input: { ...input, steps, compactions } };
}

function totalAt(tally: Tally, at: number): number | undefined {
  const after = countAfter(tally, at);
  return after === undefined ? undefined : tally.total - after;
}

function add(a: Counts, b: Counts): Counts {
  return {
    steps: a.steps + b.steps,
    compactions: a.compactions + b.compactions,
    handoffs: a.handoffs + b.handoffs,
  };
}

export function viewOf(stats: SessionStats, counts: ActivityCounts | undefined): StatsView {
  // A handoff before the first successful read can still carry everything
  // counted by predecessors and this agent's totals at the last input.
  if (counts === undefined) {
    return {
      sinceInput: stats.carriedSinceInput,
      session: add(stats.carriedSession, {
        steps: stats.input?.steps ?? 0,
        compactions: stats.input?.compactions ?? 0,
        handoffs: 0,
      }),
    };
  }
  const own: Counts = {
    steps: counts.steps.total,
    compactions: counts.compactions.total,
    handoffs: 0,
  };
  const { input } = stats;
  const ownSinceInput: Counts =
    input === undefined
      ? own
      : {
          steps: sinceInput(counts.steps, input.at, input.steps),
          compactions: sinceInput(counts.compactions, input.at, input.compactions),
          handoffs: 0,
        };
  return {
    sinceInput: add(stats.carriedSinceInput, ownSinceInput),
    session: add(stats.carriedSession, own),
  };
}

/**
 * The stats a handoff successor starts with: everything its predecessor
 * counted, plus the handoff. They name the predecessor as owner, so only the
 * successor that names the same predecessor adopts them.
 */
export function successorStats(predecessorId: string, view: StatsView): SessionStats {
  const handoff: Counts = { ...NO_COUNTS, handoffs: 1 };
  return {
    owner: predecessorId,
    carriedSession: add(view.session, handoff),
    carriedSinceInput: add(view.sinceInput, handoff),
    input: undefined,
  };
}

/**
 * The stats an agent's metadata holds for it: its own, or a successor's
 * from the predecessor it names, adopted under its own ID. Anything else,
 * such as metadata copied into a fork, starts a new session.
 */
export function statsOf(
  agentId: string,
  predecessorId: string | undefined,
  value: unknown,
): SessionStats {
  const stats = parseStats(value);
  if (stats === undefined) return freshStats(agentId);
  if (stats.owner === agentId) return stats;
  if (predecessorId !== undefined && stats.owner === predecessorId) {
    return { ...stats, owner: agentId };
  }
  return freshStats(agentId);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCounts(value: unknown): Counts | undefined {
  if (!isObject(value)) return undefined;
  const { steps, compactions, handoffs } = value;
  if (!isCount(steps) || !isCount(compactions) || !isCount(handoffs)) return undefined;
  return { steps, compactions, handoffs };
}

function parseInput(value: unknown): InputMark | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!isObject(value) || !isCount(value.at)) return null;
  const optional = (field: unknown) => (isCount(field) ? field : undefined);
  return { at: value.at, steps: optional(value.steps), compactions: optional(value.compactions) };
}

function parseHistory(value: unknown): HistorySegment[] {
  if (!Array.isArray(value)) return [];
  const segments: HistorySegment[] = [];
  for (const entry of value) {
    if (!isObject(entry) || !isCount(entry.until) || entry.until > MAX_HISTORY_TIME) continue;
    const { fileName, until } = entry;
    if (
      fileName !== null &&
      (typeof fileName !== "string" || !/^[A-Za-z0-9_-]{1,137}\.jsonl$/.test(fileName))
    )
      continue;
    segments.push({ fileName, until });
  }
  return segments;
}

function parseStats(value: unknown): SessionStats | undefined {
  if (!isObject(value) || typeof value.owner !== "string") return undefined;
  const carriedSession = parseCounts(value.carriedSession);
  const carriedSinceInput = parseCounts(value.carriedSinceInput);
  const input = parseInput(value.input);
  if (carriedSession === undefined || carriedSinceInput === undefined || input === null) {
    return undefined;
  }
  const history = parseHistory(value.history);
  return {
    owner: value.owner,
    carriedSession,
    carriedSinceInput,
    input,
    ...(history.length ? { history } : {}),
  };
}

/** The stats as metadata JSON; absent input totals are left out. */
export function statsMetadata(stats: SessionStats): Record<string, unknown> {
  const { input } = stats;
  return {
    owner: stats.owner,
    ...(stats.history?.length ? { history: stats.history } : {}),
    carriedSession: stats.carriedSession,
    carriedSinceInput: stats.carriedSinceInput,
    input:
      input === undefined
        ? null
        : {
            at: input.at,
            ...(input.steps === undefined ? {} : { steps: input.steps }),
            ...(input.compactions === undefined ? {} : { compactions: input.compactions }),
          },
  };
}

/** The pill's text, since the last input: `12t · 1c · 0h`. */
export function compactNotation(counts: Counts): string {
  return `${counts.steps}t · ${counts.compactions}c · ${counts.handoffs}h`;
}

/** The pill's accessible label and tooltip, spelled out. */
export function spelledOut(counts: Counts): string {
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  return `${plural(counts.steps, "turn")}, ${plural(counts.compactions, "compaction")}, ${plural(counts.handoffs, "handoff")} since the last input`;
}

/** Whether the pill shows: more than one turn, or any compaction or handoff, since the input. */
export function worthShowing(counts: Counts): boolean {
  return counts.steps > 1 || counts.compactions > 0 || counts.handoffs > 0;
}

/** The popover's table of both stretches, as Markdown. */
export function statsTable(view: StatsView): string {
  const row = (label: string, key: keyof Counts) =>
    `| ${label} | ${view.sinceInput[key]} | ${view.session[key]} |`;
  return [
    "| | Since last input | Session |",
    "|---|---:|---:|",
    row("Turns", "steps"),
    row("Compactions", "compactions"),
    row("Handoffs", "handoffs"),
  ].join("\n");
}
