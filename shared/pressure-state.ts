import {
  type ContextUsage,
  DEFAULT_THRESHOLDS,
  PRESSURE_LEVELS,
  type PressureLevel,
  pressureLevel,
  type Thresholds,
} from "./pressure.ts";

/** What a sensing integration remembers between samples for one agent. */
export interface PressureState {
  /** The level the agent was last told about; it starts at low, which is never announced. */
  readonly level: PressureLevel;
  /** When the context was last compacted, in epoch milliseconds. */
  readonly compactedAt: number | undefined;
}

export const INITIAL_PRESSURE_STATE: PressureState = { level: "low", compactedAt: undefined };

/** Parses saved state, falling back to the initial state for anything else. */
export function parsePressureState(value: unknown): PressureState {
  if (typeof value !== "object" || value === null) return INITIAL_PRESSURE_STATE;
  const { level, compactedAt } = value as Record<string, unknown>;
  const known = PRESSURE_LEVELS.find((candidate) => candidate === level);
  if (known === undefined) return INITIAL_PRESSURE_STATE;
  return { level: known, compactedAt: typeof compactedAt === "number" ? compactedAt : undefined };
}

/** A usage reading and when the harness produced it, in epoch milliseconds. */
export interface UsageSample extends ContextUsage {
  readonly observedAt: number;
}

export interface Observation {
  /** Accepted samples include unchanged levels and exclude stale readings after a reset. */
  readonly sample?: UsageSample;
  readonly state: PressureState;
  /** The new level to announce, when it changed. */
  readonly announce: PressureLevel | undefined;
}

/** Compaction resets the level without an announcement. */
export function afterCompaction(at: number): PressureState {
  return { level: "low", compactedAt: at };
}

/**
 * Updates the state from a sample. Samples produced before the last compaction
 * are ignored, because usage read just after compacting can still show the old
 * figure and would re-raise the level the compaction just cleared.
 */
export function observe(
  state: PressureState,
  sample: UsageSample,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
): Observation {
  if (state.compactedAt !== undefined && sample.observedAt <= state.compactedAt) {
    return { state, announce: undefined };
  }
  const level = pressureLevel(sample, thresholds);
  if (level === state.level) return { sample, state, announce: undefined };
  return { sample, state: { ...state, level }, announce: level };
}
