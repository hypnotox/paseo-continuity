import type { Observed } from "../activity.ts";
import { isRecord } from "../json.ts";
import type { TranscriptReading } from "../sense.ts";
import { countOf } from "../tokens.ts";

export interface CodexRolloutReading extends TranscriptReading {
  /** The usable window Codex reports, already reduced by the model's headroom. */
  readonly windowTokens: number | undefined;
}

/** Whether a rollout record marks a compaction: the full record or its small completion event. */
function isCompaction(type: unknown, payload: Record<string, unknown>): boolean {
  if (type === "compacted") return true;
  return (
    type === "event_msg" &&
    payload.type === "item_completed" &&
    isRecord(payload.item) &&
    payload.item.type === "ContextCompaction"
  );
}

/** The window a `task_started` or `token_count` event reports. */
function reportedWindow(payload: Record<string, unknown>): number | undefined {
  const source = payload.type === "token_count" ? payload.info : payload;
  if (payload.type !== "token_count" && payload.type !== "task_started") return undefined;
  if (!isRecord(source)) return undefined;
  const window = countOf(source.model_context_window);
  return window > 0 ? window : undefined;
}

/**
 * Reads the latest context usage, window, and compaction from Codex rollout
 * records. Usage is the last `token_usage_record`'s total, which Codex writes
 * as each response completes, so a tool hook sees the response that called
 * the tool. A compaction discards earlier usage: the compaction call's own
 * record comes just before it and measures the context it replaced.
 */
export function readCodexRollout(records: readonly unknown[]): CodexRolloutReading {
  let usage: TranscriptReading["usage"];
  let compactedAt: number | undefined;
  let windowTokens: number | undefined;
  for (const record of records) {
    if (!isRecord(record) || !isRecord(record.payload)) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isNaN(at)) continue;
    const { type, payload } = record;
    if (isCompaction(type, payload)) {
      compactedAt = Math.max(compactedAt ?? at, at);
      usage = undefined;
      continue;
    }
    if (type === "event_msg") {
      windowTokens = reportedWindow(payload) ?? windowTokens;
      continue;
    }
    if (type !== "token_usage_record" || !isRecord(payload.usage)) continue;
    const usedTokens = countOf(payload.usage.total_tokens);
    if (usedTokens > 0) usage = { usedTokens, observedAt: at };
  }
  return { usage, compactedAt, windowTokens };
}

/** How long after a `compacted` record Codex reports the same compaction's completion. */
const COMPACTION_REPORT_WINDOW_MS = 10_000;

/**
 * The model steps and compactions in Codex rollout records. A step is one
 * `token_usage_record`, which Codex writes as each response completes,
 * except the compaction call's own, which comes right before the compaction
 * and its response items. A compaction counts at its small `item_completed`
 * event, which stays in the tail longer than the large `compacted` record,
 * so later reads place it at the same time; a `compacted` record without
 * that event counts at its own time once the rollout passes the pairing
 * window. Otherwise a hook between markers would count both timestamps.
 */
export function readCodexActivity(records: readonly unknown[]): Observed {
  const responses = new Map<string, number>();
  const compactedRecords: number[] = [];
  const completions: number[] = [];
  let latest = Number.NEGATIVE_INFINITY;
  let lastResponse: { readonly id: string; readonly at: number } | undefined;
  for (const [index, record] of records.entries()) {
    if (!isRecord(record) || !isRecord(record.payload)) continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isNaN(at)) continue;
    latest = Math.max(latest, at);
    const { type, payload } = record;
    if (isCompaction(type, payload)) {
      // The response before the compaction with no response item since is the compaction call.
      if (lastResponse !== undefined && responses.get(lastResponse.id) === lastResponse.at) {
        responses.delete(lastResponse.id);
      }
      lastResponse = undefined;
      (type === "compacted" ? compactedRecords : completions).push(at);
      continue;
    }
    if (type === "response_item") lastResponse = undefined;
    if (type !== "token_usage_record") continue;
    const id = typeof payload.response_id === "string" ? payload.response_id : `record-${index}`;
    if (responses.has(id)) continue;
    responses.set(id, at);
    lastResponse = { id, at };
  }
  const unreported = compactedRecords.filter(
    (at) =>
      latest - at > COMPACTION_REPORT_WINDOW_MS &&
      !completions.some((done) => done >= at && done - at <= COMPACTION_REPORT_WINDOW_MS),
  );
  return { steps: [...responses.values()], compactions: [...completions, ...unreported] };
}
