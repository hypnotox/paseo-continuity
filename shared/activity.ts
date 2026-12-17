/**
 * How many times something happened in an agent's harness session, with the
 * times of the latest occurrences, in epoch milliseconds and ascending. The
 * times let a reader place a moment, such as the last user message, among the
 * occurrences without having read the tally at that moment.
 */
export interface Tally {
  readonly total: number;
  readonly recent: readonly number[];
  /** For multi-block responses, the ID of the step at the latest time. */
  readonly lastResponseId?: string;
}

/**
 * What the sensing integrations count for one agent: model steps (one model
 * response with the actions it requests) and compactions.
 */
export interface ActivityCounts {
  readonly steps: Tally;
  readonly compactions: Tally;
}

/** How many occurrence times a tally keeps. */
export const RECENT_LIMIT = 64;

const EMPTY_TALLY: Tally = { total: 0, recent: [] };

export const NO_ACTIVITY: ActivityCounts = { steps: EMPTY_TALLY, compactions: EMPTY_TALLY };

/**
 * Keep only occurrences later than the last tallied time. Transcript readers
 * pass the whole tail, so this cursor keeps a second read from counting the
 * same occurrence again. Equal times count once.
 */
export function freshOccurrences(tally: Tally, times: readonly number[]): number[] {
  const latest = tally.recent.at(-1) ?? Number.NEGATIVE_INFINITY;
  return [...new Set(times)]
    .filter((time) => Number.isFinite(time) && time > latest)
    .sort((a, b) => a - b);
}

export function addOccurrences(tally: Tally, times: readonly number[]): Tally {
  const fresh = freshOccurrences(tally, times);
  if (fresh.length === 0) return tally;
  return {
    total: tally.total + fresh.length,
    recent: [...tally.recent, ...fresh].slice(-RECENT_LIMIT),
  };
}

/**
 * How many occurrences came after `at`, or undefined when the tally no longer
 * keeps the times that would tell.
 */
export function countAfter(tally: Tally, at: number): number | undefined {
  const oldest = tally.recent[0];
  const complete = tally.recent.length === tally.total;
  if (!complete && (oldest === undefined || oldest > at)) return undefined;
  return tally.recent.filter((time) => time > at).length;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseTally(value: unknown): Tally | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { total, recent, lastResponseId } = value as Record<string, unknown>;
  if (!isCount(total) || !Array.isArray(recent) || recent.length > total) return undefined;
  if (!recent.every((time, index) => isCount(time) && (index === 0 || time > recent[index - 1]))) {
    return undefined;
  }
  return typeof lastResponseId === "string" ? { total, recent, lastResponseId } : { total, recent };
}

/** Parses a counts file's JSON, or returns undefined when it is not one. */
export function parseActivityCounts(value: unknown): ActivityCounts | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { steps, compactions } = value as Record<string, unknown>;
  const parsedSteps = parseTally(steps);
  const parsedCompactions = parseTally(compactions);
  if (parsedSteps === undefined || parsedCompactions === undefined) return undefined;
  return { steps: parsedSteps, compactions: parsedCompactions };
}

/**
 * Whose counts a file holds. Integrations that run in a process of their own
 * agent read its Paseo agent ID; OpenCode serves every agent from one server,
 * so its counts are named by the OpenCode session, which is the agent's
 * Paseo session ID.
 */
export type CountsKey =
  | { readonly kind: "agent"; readonly agentId: string }
  | { readonly kind: "opencode"; readonly sessionId: string };

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The counts file name for a key, or undefined when the ID could escape the directory. */
export function countsFileName(key: CountsKey): string | undefined {
  const id = key.kind === "agent" ? key.agentId : key.sessionId;
  if (!SAFE_ID.test(id)) return undefined;
  return key.kind === "agent" ? `${id}.json` : `opencode-${id}.json`;
}

/**
 * The counts directory relative to the user's home directory, beside the
 * status directory. Unlike statuses, counts outlive the plugin process: the
 * plugin removes an agent's counts only when the agent is archived or removed.
 */
export const COUNTS_DIRECTORY = [".cache", "paseo-continuity", "counts"] as const;
