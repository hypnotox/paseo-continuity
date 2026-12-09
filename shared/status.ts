/** An agent's context usage as Paseo last reported it. */
interface StatusUsage {
  readonly usedTokens: number;
  readonly windowTokens: number | undefined;
  /** When Paseo reported this usage, in epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * The status file the Paseo plugin writes for each agent and the sensing hooks
 * read. It exists from the moment the agent gets the continuity tools, which
 * its presence tells a hook, and carries usage once Paseo has reported some.
 */
export interface AgentStatus {
  readonly agentId: string;
  readonly usage: StatusUsage | undefined;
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseUsage(value: unknown): StatusUsage | undefined {
  if (!isObject(value)) return undefined;
  const { usedTokens, windowTokens, updatedAt } = value;
  if (!isCount(usedTokens) || !isCount(updatedAt)) return undefined;
  if (windowTokens !== undefined && !(isCount(windowTokens) && windowTokens > 0)) {
    return undefined;
  }
  return { usedTokens, windowTokens, updatedAt };
}

/** Parses a status file's JSON, or returns undefined when it is not a status. */
export function parseStatus(value: unknown): AgentStatus | undefined {
  if (!isObject(value) || typeof value.agentId !== "string") return undefined;
  const usage = parseUsage(value.usage);
  if (value.usage !== undefined && usage === undefined) return undefined;
  return { agentId: value.agentId, usage };
}

/**
 * The status directory relative to the user's home directory. It ignores
 * `XDG_CACHE_HOME` on purpose: the Paseo daemon and the harness processes must
 * agree on the location even when their environments differ.
 */
export const STATUS_DIRECTORY = [".cache", "paseo-continuity", "agents"] as const;
