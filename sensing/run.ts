import { type Harness, readState, readStatus, type StateKey, writeState } from "./files.ts";
import { recordHistory } from "./history.ts";
import { sense, type TranscriptReading } from "./sense.ts";
import { type Env, thresholdsFrom } from "./thresholds.ts";

export interface HookRun {
  readonly env: Env;
  /** At Stop, take the last reading without consuming the next alert. */
  readonly endOfTurn?: boolean;
  readonly harness: Harness;
  readonly sessionId: string;
  readonly transcript: TranscriptReading;
  /** Where the harness compacts on its own, given the window size when known. */
  readonly limitFor: (windowTokens: number | undefined) => number | undefined;
  readonly warn: (message: string) => void;
}

/**
 * One sensing pass: read the Paseo status when the agent runs under Paseo and
 * the remembered level, and return the pressure line to insert when the level
 * changed. Under Paseo the level is kept per agent even before its first
 * status exists, so it does not move between keys and repeat itself.
 */
export async function runSensing(run: HookRun): Promise<string | undefined> {
  const agentId = run.env.PASEO_AGENT_ID;
  const status = agentId ? await readStatus(agentId) : undefined;
  const key: StateKey = agentId
    ? { kind: "agent", agentId }
    : { kind: "session", harness: run.harness, sessionId: run.sessionId };
  const before = await readState(key);
  const result = sense({
    state: before,
    transcript: run.transcript,
    status,
    // The status file exists only for agents the Paseo plugin gives the tools.
    audience: status === undefined ? "user" : "tools",
    limitTokens: run.limitFor(status?.usage?.windowTokens),
    thresholds: thresholdsFrom(run.env, run.warn),
  });
  if (agentId && result.reading)
    await recordHistory({ kind: "agent", agentId }, [result.reading], run.warn);
  if (run.endOfTurn) return undefined;
  if (result.state.level !== before.level || result.state.compactedAt !== before.compactedAt) {
    await writeState(key, result.state);
  }
  return result.notice;
}
