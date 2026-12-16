import { CONTINUITY_CHOICE } from "./advice.ts";
import { insertedContext } from "./inserted-context.ts";

/** Agent tools the Paseo plugin provides. */
export type ContinuityToolName = "compact_session" | "handoff_session";

export const COMPACT_TOOL_DESCRIPTION = [
  "Compact this conversation with the harness's native compaction once your current turn ends, then continue automatically in the same session.",
  "Save decisions, progress, and next steps where your project keeps them.",
  "On Codex and OpenCode, write brief resume notes with concrete references and the next step. These reach you only in the continue message, if sent, and cannot guide the summary.",
  "On other harnesses, briefly identify what the summary should preserve with concrete references.",
  "Call it alone, then end your turn: compaction starts when the turn ends.",
].join(" ");

export const HANDOFF_TOOL_DESCRIPTION = [
  "Replace this agent with a fresh one once your current turn ends: a successor with the same provider, model, mode, and thinking level starts in the same workspace with your kickoff as its first prompt, and this agent is archived.",
  "Prefer it when the next phase can start from saved state, especially for independent verification or when failed approaches or repeated summaries obscure the work.",
  "Before calling, save durable state (decisions, progress, next steps) wherever your project keeps it.",
  "The kickoff must let an agent without this conversation continue: the goal, the current state, where durable state lives, the next step, and constraints. Refer to files and documents rather than retelling them.",
  "It is refused while you have subagents that are not archived or messages queued for you, and any message that reaches you before the handoff runs cancels it.",
  "Call it alone, then end your turn: the handoff starts when the turn ends.",
].join(" ");

/** The system-prompt guidance for an agent that has the given tools. */
export function systemGuidance(tools: readonly ContinuityToolName[]): string {
  const lines = [
    'Text wrapped in <inserted-context source="paseo-continuity/…"> tags is inserted by paseo-continuity, not written by the user.',
    "Pressure notices from it report how full your context window is and advise what to do at that level.",
  ];
  if (tools.length === 0) return lines.join("\n");
  lines.push(
    "When advised to reduce context and work remains, reach a safe checkpoint, save durable state where your project keeps it, and choose how to continue. If the task is complete, finish normally.",
  );
  if (tools.includes("handoff_session") && tools.includes("compact_session")) {
    lines.push(
      CONTINUITY_CHOICE,
      "A fresh start also helps when failed attempts or repeated summaries obscure the next step.",
    );
  } else if (tools.includes("compact_session")) {
    lines.push("Call compact_session to continue in this session.");
  } else {
    lines.push("Call handoff_session when a fresh agent can continue safely.");
  }
  if (tools.includes("handoff_session")) {
    lines.push("Handoff is unavailable with unarchived subagents or queued messages.");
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

/** Why an action that waits for the end of its turn did not run. */
export type TurnActionCancellation =
  | { readonly reason: "messages" }
  | { readonly reason: "stopped" }
  | { readonly reason: "failed"; readonly error: string };

/** Why a requested handoff did not happen; the old agent stays active. */
export type HandoffCancellation = TurnActionCancellation | { readonly reason: "subagents" };

function cancellationCause(cancellation: HandoffCancellation): string {
  switch (cancellation.reason) {
    case "messages":
      return "messages reached you before it ran";
    case "subagents":
      return "you have subagents that are not archived, which archiving this agent would archive or detach. Archive finished subagents, let running ones finish, or use compact_session";
    case "stopped":
      return "your turn was stopped or interrupted before it ran";
    case "failed":
      return `it failed: ${cancellation.error}`;
  }
}

/** The notice an agent gets when its handoff is canceled; it is queued behind any waiting messages. */
export function handoffCanceled(cancellation: HandoffCancellation): string {
  const cause = cancellationCause(cancellation);
  return insertedContext(
    "handoff",
    `The handoff you requested with handoff_session was canceled because ${cause}. You remain the active agent. Call handoff_session again with an updated kickoff if a handoff is still right.`,
  );
}

/** The notice an agent gets when its compaction is canceled; the conversation stays as it was. */
export function compactionCanceled(cancellation: TurnActionCancellation): string {
  const cause = cancellationCause(cancellation);
  return insertedContext(
    "compact",
    `The compaction you requested with compact_session was canceled because ${cause}. Your context was not compacted. Call compact_session again if compaction is still right.`,
  );
}

/**
 * The frame for user messages that compaction canceled when it started,
 * which the plugin sends again after it; images cannot be sent again.
 */
export function canceledByCompaction(imagesDropped: boolean): string {
  const images = imagesDropped
    ? " Their images could not be sent again; ask the user for them if they matter."
    : "";
  return insertedContext(
    "compact",
    `Compaction canceled the user's message below when it started, so it is sent again.${images}`,
  );
}

/** The successor's first prompt: the predecessor's kickoff, intact inside the frame. */
export function successorKickoff(predecessorId: string, kickoff: string): string {
  return insertedContext(
    "handoff",
    `You succeed agent ${predecessorId}, which handed its work to you with handoff_session and is being archived. Its kickoff follows.\n\n${kickoff}`,
  );
}

/** The notice for an old agent that its successor took over but archiving it failed. */
export function handoffArchiveFailed(successorId: string, error: string): string {
  return insertedContext(
    "handoff",
    `Your handoff ran: agent ${successorId} took over with your kickoff. Archiving this agent failed (${error}), so it is still open. Do not continue the task here; the user can archive this agent.`,
  );
}
