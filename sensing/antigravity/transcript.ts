import { isRecord } from "../json.ts";
import type { TranscriptReading } from "../sense.ts";
import { countOf } from "../tokens.ts";

/**
 * Reads the latest context usage and compaction from Antigravity's
 * `transcript.jsonl` steps. Usage is the last `PLANNER_RESPONSE`'s input,
 * cache-read, and output tokens; Antigravity has no compaction hook, and a
 * compaction appears as a `CHECKPOINT` step.
 */
export function readAntigravityTranscript(records: readonly unknown[]): TranscriptReading {
  let usage: TranscriptReading["usage"];
  let compactedAt: number | undefined;
  for (const record of records) {
    if (!isRecord(record) || typeof record.created_at !== "string") continue;
    const at = Date.parse(record.created_at);
    if (Number.isNaN(at)) continue;
    if (record.type === "CHECKPOINT") {
      compactedAt = at;
      continue;
    }
    if (record.type !== "PLANNER_RESPONSE") continue;
    const usedTokens =
      countOf(record.input_tokens) +
      countOf(record.cache_read_tokens) +
      countOf(record.output_tokens);
    if (usedTokens > 0) usage = { usedTokens, observedAt: at };
  }
  return { usage, compactedAt };
}

/** The times of the compactions, `CHECKPOINT` steps, in Antigravity's transcript records. */
export function readAntigravityCompactions(records: readonly unknown[]): number[] {
  const times: number[] = [];
  for (const record of records) {
    if (!isRecord(record) || record.type !== "CHECKPOINT") continue;
    const at = typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
    if (!Number.isNaN(at)) times.push(at);
  }
  return times;
}
