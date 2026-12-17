/** Context pressure levels, from least to most urgent. */
export const PRESSURE_LEVELS = ["low", "medium", "high", "critical"] as const;
export type PressureLevel = (typeof PRESSURE_LEVELS)[number];

/**
 * A level is reached at this fraction of the context window, at this many
 * tokens, or, with `reserveTokens`, once no more than that many tokens remain,
 * whichever comes first.
 */
interface LevelThreshold {
  readonly fraction: number;
  readonly tokens: number;
  readonly reserveTokens?: number;
  /** Cap a fixed reserve on small windows. Omitted for fixed-size overrides. */
  readonly reserveFraction?: number;
}

export type Thresholds = Readonly<Record<Exclude<PressureLevel, "low">, LevelThreshold>>;

/**
 * The token limits bound quality loss and per-call cost, which grow with the
 * tokens in use whatever the window size, so they decide in 1M-token windows.
 * The fractions decide in smaller windows, and critical's reserve leaves room
 * for a handoff briefing or a compaction in the smallest.
 */
export const DEFAULT_THRESHOLDS: Thresholds = {
  medium: { fraction: 0.6, tokens: 250_000 },
  high: { fraction: 0.7, tokens: 400_000 },
  critical: { fraction: 0.9, tokens: 500_000, reserveTokens: 32_000, reserveFraction: 0.2 },
};

/**
 * Tokens in use, and the context limit when known: where the harness compacts
 * on its own or the window ends, whichever comes first. Levels measure against
 * the limit, because past it the harness compacts at a point nobody chose.
 */
export interface ContextUsage {
  readonly usedTokens: number;
  readonly limitTokens: number | undefined;
}

/** The environment variable through which users override the thresholds, as JSON. */
export const THRESHOLDS_ENV = "PASEO_CONTINUITY_THRESHOLDS";

const URGENT_FIRST = ["critical", "high", "medium"] as const;

export function pressureLevel(
  usage: ContextUsage,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
): PressureLevel {
  const fraction =
    usage.limitTokens === undefined ? undefined : usage.usedTokens / usage.limitTokens;
  for (const level of URGENT_FIRST) {
    const threshold = thresholds[level];
    if (usage.usedTokens >= threshold.tokens) return level;
    if (fraction !== undefined && fraction >= threshold.fraction) return level;
    const { reserveTokens, reserveFraction } = threshold;
    if (reserveTokens === undefined || usage.limitTokens === undefined) continue;
    const reserve =
      reserveFraction === undefined
        ? reserveTokens
        : Math.min(reserveTokens, usage.limitTokens * reserveFraction);
    if (usage.limitTokens - usage.usedTokens <= reserve) return level;
  }
  return "low";
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseThreshold(value: unknown, level: string): LevelThreshold {
  if (typeof value !== "object" || value === null) {
    throw new Error(`threshold "${level}" must be an object with fraction and tokens`);
  }
  const { fraction, tokens, reserveTokens, reserveFraction } = value as Record<string, unknown>;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0) {
    throw new Error(`threshold "${level}" needs a positive fraction`);
  }
  if (!isPositiveInteger(tokens)) {
    throw new Error(`threshold "${level}" needs a positive whole number of tokens`);
  }
  if (reserveTokens === undefined && reserveFraction === undefined) return { fraction, tokens };
  if (!isPositiveInteger(reserveTokens)) {
    throw new Error(`threshold "${level}" needs a positive whole number of reserve tokens`);
  }
  if (reserveFraction === undefined) return { fraction, tokens, reserveTokens };
  if (typeof reserveFraction !== "number" || !(reserveFraction > 0 && reserveFraction <= 1)) {
    throw new Error(`threshold "${level}" needs reserveFraction in (0, 1]`);
  }
  return { fraction, tokens, reserveTokens, reserveFraction };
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
  const thresholds = {
    medium: parseThreshold(record.medium, "medium"),
    high: parseThreshold(record.high, "high"),
    critical: parseThreshold(record.critical, "critical"),
  };
  const { medium, high, critical } = thresholds;
  for (const field of ["fraction", "tokens"] as const) {
    if (medium[field] > high[field] || high[field] > critical[field]) {
      throw new Error(`threshold ${field} must not decrease from medium to high to critical`);
    }
  }
  return thresholds;
}
