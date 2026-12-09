import {
  DEFAULT_THRESHOLDS,
  parseThresholds,
  THRESHOLDS_ENV,
  type Thresholds,
} from "../shared/pressure.ts";
import { type Harness, readState, readStatus, type StateKey, writeState } from "./files.ts";
import { sense, type TranscriptReading } from "./sense.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** The user's threshold override, or the defaults when it is absent or invalid. */
export function thresholdsFrom(env: Env, warn: (message: string) => void): Thresholds {
  const override = env[THRESHOLDS_ENV];
  if (override === undefined || override.trim() === "") return DEFAULT_THRESHOLDS;
  try {
    return parseThresholds(override);
  } catch (error) {
    warn(`paseo-continuity: ignoring ${THRESHOLDS_ENV}: ${(error as Error).message}`);
    return DEFAULT_THRESHOLDS;
  }
}

export interface HookRun {
  readonly env: Env;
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
    limitTokens: run.limitFor(status?.windowTokens),
    thresholds: thresholdsFrom(run.env, run.warn),
  });
  if (result.state.level !== before.level || result.state.compactedAt !== before.compactedAt) {
    await writeState(key, result.state);
  }
  return result.notice;
}
