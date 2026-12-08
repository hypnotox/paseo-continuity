import { insertedContext } from "./inserted-context.ts";

/** Agent tools the Paseo plugin provides. */
export type ContinuityToolName = "compact_session" | "handoff_session";

export const COMPACT_TOOL_DESCRIPTION = [
  "Compact this conversation with the harness's native compaction once your current turn ends, then continue automatically in the same session.",
  "Before calling, save durable state (decisions, progress, next steps) wherever your project keeps it, because compaction keeps only a summary.",
  "Supply brief, nonblank instructions identifying what matters most to preserve from the conversation. Refer to relevant context rather than retelling it; restate only essential facts that need emphasis, with concrete references rather than vague labels.",
  "Call it alone, then end your turn: compaction starts when the turn ends.",
].join(" ");

/** The system-prompt guidance for an agent that has the given tools. */
export function systemGuidance(tools: readonly ContinuityToolName[]): string {
  const lines = [
    'Text wrapped in <inserted-context source="paseo-continuity/…"> tags is inserted by paseo-continuity, not written by the user.',
    "Pressure notices from it report how full your context window is and advise what to do at that level.",
  ];
  if (tools.includes("compact_session")) {
    lines.push(
      "When advised to reduce context, finish or reach a safe checkpoint, save durable state where your project keeps it, then call compact_session to keep working in this session.",
    );
  }
  return lines.join("\n");
}

/**
 * The message queued after `/compact`. It stays true when compaction failed,
 * because a failed compaction still ends its turn normally and cannot be told
 * apart reliably. `instructions` is carried for harnesses that drop them.
 */
export function continueAfterCompaction(instructions: string | undefined): string {
  const lines = [
    "compact_session requested compaction of this conversation. If the conversation before this message was replaced by a summary, compaction ran; otherwise it did not, and you may request it again.",
    "Continue with the task.",
  ];
  if (instructions !== undefined) {
    lines.push(
      "",
      "This harness does not pass instructions to its compaction, so here are the ones you gave:",
      instructions,
    );
  }
  return insertedContext("compact", lines.join("\n"));
}
