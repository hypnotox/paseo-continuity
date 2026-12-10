import { isRecord } from "../json.ts";
import type { TranscriptReading } from "../sense.ts";
import { countOf } from "../tokens.ts";

const timeOf = (message: Record<string, unknown>, field: string): number | undefined => {
  const { time } = message;
  return isRecord(time) && typeof time[field] === "number" ? time[field] : undefined;
};

/**
 * A step's context: everything its model call read and wrote. OpenCode counts
 * cached input apart from `input`, so the parts add up.
 */
function usedTokens(tokens: unknown): number {
  if (!isRecord(tokens)) return 0;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  return (
    countOf(tokens.input) +
    countOf(tokens.output) +
    countOf(tokens.reasoning) +
    countOf(cache.read) +
    countOf(cache.write)
  );
}

/**
 * Reads a session's stored messages as `ctx.session.context()` returns them
 * (OpenCode 2.4.5): the last assistant message's tokens are the latest
 * usage, and a completed `compaction` message, which leads the list after a
 * compaction, records when it started. A compaction's own tokens are the
 * summary call's, not the session's.
 */
export function readOpenCodeMessages(messages: readonly unknown[]): TranscriptReading {
  let usage: TranscriptReading["usage"];
  let compactedAt: number | undefined;
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.type === "compaction" && message.status === "completed") {
      compactedAt = timeOf(message, "created") ?? compactedAt;
      continue;
    }
    if (message.type !== "assistant") continue;
    const used = usedTokens(message.tokens);
    const observedAt = timeOf(message, "completed") ?? timeOf(message, "created");
    if (used > 0 && observedAt !== undefined) usage = { usedTokens: used, observedAt };
  }
  return { usage, compactedAt };
}

/**
 * The start times of the completed compactions in a session's stored
 * messages. Each compaction replaces the messages before it, so a session
 * shows at most its latest one.
 */
export function readOpenCodeCompactions(messages: readonly unknown[]): number[] {
  const times: number[] = [];
  for (const message of messages) {
    if (!isRecord(message) || message.type !== "compaction" || message.status !== "completed") {
      continue;
    }
    const at = timeOf(message, "created");
    if (at !== undefined) times.push(at);
  }
  return times;
}
