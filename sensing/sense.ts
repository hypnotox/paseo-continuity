import { type AdviceAudience, pressureNotice } from "../shared/advice.ts";
import type { Reading } from "../shared/history.ts";
import type { Thresholds } from "../shared/pressure.ts";
import { afterCompaction, observe, type PressureState } from "../shared/pressure-state.ts";
import type { AgentStatus } from "../shared/status.ts";

/** What a hook read from its harness's transcript; times are epoch milliseconds. */
export interface TranscriptReading {
  readonly usage: { readonly usedTokens: number; readonly observedAt: number } | undefined;
  /** When the transcript last recorded a compaction. */
  readonly compactedAt: number | undefined;
}

export interface SenseInput {
  readonly state: PressureState;
  readonly transcript: TranscriptReading;
  /** The Paseo plugin's status for this agent, when the harness can read it. */
  readonly status: AgentStatus | undefined;
  /** Whether the agent has the continuity tools, which decides the advice. */
  readonly audience: AdviceAudience;
  /** Where the harness compacts on its own, or the window, when known. */
  readonly limitTokens: number | undefined;
  readonly thresholds: Thresholds;
}

export interface SenseResult {
  readonly reading?: Reading;
  readonly state: PressureState;
  /** The pressure line to insert, when the level changed. */
  readonly notice: string | undefined;
  /** Whether a compaction reset a level the agent had been told about. */
  readonly cleared: boolean;
}

/**
 * The status reading, unless the transcript has not shown a response since
 * the last compaction: Paseo can publish the compaction call's own usage,
 * about the size of the context before it, after the compaction record.
 */
function statusReading(
  status: AgentStatus | undefined,
  transcript: TranscriptReading,
  compactedAt: number | undefined,
): TranscriptReading["usage"] {
  const usage = status?.usage;
  if (usage === undefined) return undefined;
  const settled =
    compactedAt === undefined ||
    (transcript.usage !== undefined && transcript.usage.observedAt > compactedAt);
  return settled ? { usedTokens: usage.usedTokens, observedAt: usage.updatedAt } : undefined;
}

/**
 * Applies one hook run's readings to the remembered state. A compaction the
 * transcript records after the last known one resets the level silently; the
 * newer of the transcript's and the status file's usage is measured against
 * the context limit.
 */
export function sense(input: SenseInput): SenseResult {
  const { transcript, status } = input;
  const recorded = transcript.compactedAt;
  const known = input.state.compactedAt;
  const compacted = recorded !== undefined && (known === undefined || recorded > known);
  const state = compacted ? afterCompaction(recorded) : input.state;
  const cleared = compacted && input.state.level !== "low";
  const fromStatus = statusReading(status, transcript, state.compactedAt);
  const fromTranscript = transcript.usage;
  const usage =
    fromStatus !== undefined &&
    (fromTranscript === undefined || fromStatus.observedAt > fromTranscript.observedAt)
      ? fromStatus
      : fromTranscript;
  if (usage === undefined) return { state, notice: undefined, cleared };
  const sample = { ...usage, limitTokens: input.limitTokens };
  const observation = observe(state, sample, input.thresholds);
  if (!observation.sample) return { state, notice: undefined, cleared };
  const notice =
    observation.announce === undefined
      ? undefined
      : pressureNotice(sample, observation.announce, input.audience);
  return {
    reading: [
      sample.observedAt,
      sample.usedTokens,
      sample.limitTokens ?? null,
      observation.state.level,
    ],
    state: observation.state,
    notice,
    cleared,
  };
}
