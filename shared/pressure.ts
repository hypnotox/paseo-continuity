/** Context pressure levels, from least to most urgent. */
export type PressureLevel = "low" | "medium" | "high" | "critical";

/** A level is reached at this fraction of the context window or this many tokens, whichever comes first. */
interface LevelThreshold {
  readonly fraction: number;
  readonly tokens: number;
}

export type Thresholds = Readonly<Record<Exclude<PressureLevel, "low">, LevelThreshold>>;

/**
 * The absolute token limits matter with 1M-token windows, where a fraction alone
 * would let context grow far past the point where models degrade.
 */
export const DEFAULT_THRESHOLDS: Thresholds = {
  medium: { fraction: 0.7, tokens: 150_000 },
  high: { fraction: 0.8, tokens: 200_000 },
  critical: { fraction: 0.9, tokens: 250_000 },
};

/** Tokens in use, and the window size when the harness or Paseo reports one. */
export interface ContextUsage {
  readonly usedTokens: number;
  readonly windowTokens: number | undefined;
}

const URGENT_FIRST = ["critical", "high", "medium"] as const;

export function pressureLevel(
  usage: ContextUsage,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
): PressureLevel {
  const fraction =
    usage.windowTokens === undefined ? undefined : usage.usedTokens / usage.windowTokens;
  for (const level of URGENT_FIRST) {
    const threshold = thresholds[level];
    if (usage.usedTokens >= threshold.tokens) return level;
    if (fraction !== undefined && fraction >= threshold.fraction) return level;
  }
  return "low";
}

function parseThreshold(value: unknown, level: string): LevelThreshold {
  if (typeof value !== "object" || value === null) {
    throw new Error(`threshold "${level}" must be an object with fraction and tokens`);
  }
  const { fraction, tokens } = value as Record<string, unknown>;
  if (typeof fraction !== "number" || !(fraction > 0)) {
    throw new Error(`threshold "${level}" needs a positive fraction`);
  }
  if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) {
    throw new Error(`threshold "${level}" needs a positive whole number of tokens`);
  }
  return { fraction, tokens };
}

/**
 * Parses a threshold override, the JSON form of {@link Thresholds}, such as
 * `{"medium":{"fraction":0.01,"tokens":1000},…}`. Every level must be given.
 * Throws an Error naming the offending level.
 */
export function parseThresholds(text: string): Thresholds {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) {
    throw new Error("thresholds must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  return {
    medium: parseThreshold(record.medium, "medium"),
    high: parseThreshold(record.high, "high"),
    critical: parseThreshold(record.critical, "critical"),
  };
}
