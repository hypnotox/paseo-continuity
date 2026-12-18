import { CONTINUITY_CHOICE } from "./advice.ts";
import { insertedContext } from "./inserted-context.ts";

/** Agent tools the Paseo plugin provides. */
export type ContinuityToolName = "compact_session" | "handoff_session";

export function compactToolDescription(guided: boolean): string {
  return [
    "Compact this conversation at turn end and resume in the same session.",
    "Save decisions and progress where your project keeps them.",
    guided
      ? "Optional instructions guide what the summary preserves."
      : "This harness cannot guide the summary with custom instructions.",
    "Write afterCompactMessage as resume notes with concrete references and the next step. It reaches you in a separate message after the compaction attempt.",
    "Call this tool alone, then end your turn.",
  ].join(" ");
}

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

/** Native compaction can report a completed turn even when it failed. */
export function continueAfterCompaction(afterCompactMessage: string): string {
  return insertedContext(
    "compact",
    [
      "You requested compaction. Resume any unfinished work, respecting newer user instructions. If you already resumed, do not repeat completed work. If the conversation was not summarized, check whether you still need compaction.",
      ...(afterCompactMessage ? ["", "Your resume notes", afterCompactMessage] : []),
    ].join("\n"),
  );
}

/** Why an action that waits for the end of its turn did not run. */
export type TurnActionCancellation =
  { readonly reason: "messages" } | { readonly reason: "failed"; readonly error: string };

/** Why a requested handoff did not happen; the old agent stays active. */
export type HandoffCancellation = TurnActionCancellation | { readonly reason: "subagents" };

function cancellationCause(cancellation: HandoffCancellation): string {
  switch (cancellation.reason) {
    case "messages":
      return "messages reached you before it ran";
    case "subagents":
      return "you have subagents that are not archived, which archiving this agent would archive or detach. Archive finished subagents, let running ones finish, or use compact_session";
    case "failed":
      return `it failed: ${cancellation.error}`;
  }
}

/** The notice an agent gets when its handoff is canceled; it is queued behind any waiting messages. */
export function handoffCanceled(cancellation: HandoffCancellation): string {
  const cause = cancellationCause(cancellation);
  return insertedContext(
    "handoff",
    `The handoff you requested with handoff_session was canceled because ${cause}. You remain the active agent. Review any messages received since your request before resuming. Call handoff_session again with an updated kickoff if a handoff is still right.`,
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
    `Compaction interrupted the earlier user request below. Newer user instructions take precedence even if they appear above this replay.${images}`,
  );
}

/** The successor's first prompt: the predecessor's kickoff, intact inside the frame. */
export function successorKickoff(predecessorId: string, kickoff: string): string {
  return insertedContext(
    "handoff",
    `You succeed agent ${predecessorId}, which handed its work to you with handoff_session and is being archived. Its kickoff follows.\n\n${kickoff}`,
  );
}

/** A peer can reach the same live session while the successor starts. */
export const HANDOFF_SCHEDULED =
  "The handoff is scheduled. End your turn now. Leave the work to the successor. Until the handoff is canceled or a human gives you new instructions, end any turn started solely by a peer without acting or replying.";

/** Paseo can open an archived predecessor before the plugin sees what woke it. */
export function retiredGuidance(successorId: string): string {
  return `Agent ${successorId} took over the previous task. Until a human gives you new instructions here, leave that work to the successor and end any turn started solely by a peer without acting or replying. The plugin handles forwarding during that time.`;
}
