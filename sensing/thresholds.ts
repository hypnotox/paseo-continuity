import {
  DEFAULT_THRESHOLDS,
  parseThresholds,
  THRESHOLDS_ENV,
  type Thresholds,
} from "../shared/pressure.ts";

/** The environment a hook or plugin runs in. */
export type Env = Readonly<Record<string, string | undefined>>;

/**
 * The user's threshold override, or the defaults when it is absent or
 * invalid; `warn` receives the reason an override is ignored.
 */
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
