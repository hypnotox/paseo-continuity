/**
 * The status file the Paseo plugin writes for each agent and the sensing hooks
 * read. Its presence also tells a hook that the continuity tools are available.
 */
export interface AgentStatus {
  readonly agentId: string;
  readonly usedTokens: number;
  readonly windowTokens: number | undefined;
  /** When Paseo last reported this usage, in epoch milliseconds. */
  readonly updatedAt: number;
}

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The status file name for an agent ID taken from `PASEO_AGENT_ID`, or
 * undefined when the ID could escape the status directory.
 */
export function statusFileName(agentId: string): string | undefined {
  return AGENT_ID.test(agentId) ? `${agentId}.json` : undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parses a status file's JSON, or returns undefined when it is not a status. */
export function parseStatus(value: unknown): AgentStatus | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { agentId, usedTokens, windowTokens, updatedAt } = value as Record<string, unknown>;
  if (typeof agentId !== "string" || !isCount(usedTokens) || !isCount(updatedAt)) {
    return undefined;
  }
  if (windowTokens !== undefined && !(isCount(windowTokens) && windowTokens > 0)) {
    return undefined;
  }
  return { agentId, usedTokens, windowTokens, updatedAt };
}

/**
 * The status directory relative to the user's home directory. It ignores
 * `XDG_CACHE_HOME` on purpose: the Paseo daemon and the harness processes must
 * agree on the location even when their environments differ.
 */
export const STATUS_DIRECTORY = [".cache", "paseo-continuity", "agents"] as const;
