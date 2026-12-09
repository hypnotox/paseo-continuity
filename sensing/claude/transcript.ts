import { isRecord } from "../json.ts";
import type { TranscriptReading } from "../sense.ts";
import { countOf } from "../tokens.ts";

export interface ClaudeTranscriptReading extends TranscriptReading {
  readonly model: string | undefined;
}

/**
 * Reads the latest context usage and compaction from Claude Code transcript
 * records. Usage is the last main-chain assistant response's input, cache, and
 * output tokens; during a tool hook it is one response behind. Compaction is
 * the last `compact_boundary` system record.
 */
export function readClaudeTranscript(records: readonly unknown[]): ClaudeTranscriptReading {
  let usage: TranscriptReading["usage"];
  let compactedAt: number | undefined;
  let model: string | undefined;
  for (const record of records) {
    if (!isRecord(record) || record.isSidechain === true) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isNaN(at)) continue;
    if (record.type === "system" && record.subtype === "compact_boundary") {
      compactedAt = at;
      continue;
    }
    if (record.type !== "assistant" || !isRecord(record.message)) continue;
    const { usage: tokens, model: responseModel } = record.message;
    // Claude Code writes synthetic responses, such as for interruptions, with zero usage.
    if (!isRecord(tokens) || responseModel === "<synthetic>") continue;
    const usedTokens =
      countOf(tokens.input_tokens) +
      countOf(tokens.cache_creation_input_tokens) +
      countOf(tokens.cache_read_input_tokens) +
      countOf(tokens.output_tokens);
    if (usedTokens === 0) continue;
    usage = { usedTokens, observedAt: at };
    if (typeof responseModel === "string") model = responseModel;
  }
  return { usage, compactedAt, model };
}
