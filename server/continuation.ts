import { canceledByCompaction, continueAfterCompaction } from "../shared/guidance.ts";
import { type DeliveryAgent, deliver, newDelivery } from "./delivery.ts";
import { clearIssue } from "./notifications.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, type PendingAction, pendingMetadata, readPending } from "./pending.ts";
import { findTimelineRows } from "./timeline.ts";

type ResumeAgent = DeliveryAgent & Pick<PaseoAgentHandle, "metadata" | "setMetadata">;

export async function rememberInterruption(
  agent: Pick<PaseoAgentHandle, "metadata" | "setMetadata">,
  turnId: string,
) {
  const pending = readPending(agent.metadata);
  if (pending?.kind !== "compacting") return;
  const interrupted = pending.interrupted ?? [];
  if (!interrupted.includes(turnId)) {
    await agent.setMetadata(pendingMetadata({ ...pending, interrupted: [...interrupted, turnId] }));
  }
}

/** Rebuild the same Codex recovery message even if the plugin restarted during compaction. */
export async function resumeText(
  agent: ResumeAgent,
  action: Extract<PendingAction, { kind: "compact" | "compacting" }>,
) {
  const parts = [continueAfterCompaction(action.afterCompactMessage)];
  const prompts: string[] = [];
  let hadImages = false;
  for (const id of action.kind === "compacting" ? (action.interrupted ?? []) : []) {
    const rows = await findTimelineRows(
      agent.timeline,
      { since: action.startedAt, wholeTurns: true },
      (entry) => entry.turnId === id,
    );
    if (!rows.length) throw new Error("Cannot find the interrupted turn in the transcript");
    for (const { item } of rows) {
      if (
        item.type !== "user_message" ||
        [item.messageId, item.clientMessageId].some((key) => key?.startsWith(OWN_MESSAGE_PREFIX))
      )
        continue;
      hadImages ||= (item.images?.length ?? 0) > 0;
      prompts.push(item.text);
    }
  }
  if (prompts.length) parts.push(canceledByCompaction(hadImages), ...prompts);
  return parts.join("\n\n");
}

/** Replace the command with a resumable delivery in one metadata write. */
export async function queueContinuation(agent: ResumeAgent, text: string, canSend?: () => boolean) {
  const command = readPending(agent.metadata);
  const message = {
    kind: "resume" as const,
    delivery: newDelivery("continue", text),
    ...(command && "messageId" in command ? { commandId: command.messageId } : {}),
  };
  await agent.setMetadata(pendingMetadata(message));
  await checkContinuation(agent, message, canSend);
}

export async function checkContinuation(
  agent: ResumeAgent,
  message: Extract<PendingAction, { kind: "resume" }>,
  canSend?: () => boolean,
) {
  const result = await deliver(
    agent,
    message.delivery,
    (delivery) => agent.setMetadata(pendingMetadata({ ...message, delivery })),
    Date.now(),
    canSend,
  );
  if (result === "confirmed") await agent.setMetadata({ ...pendingMetadata(null), ...clearIssue });
  return result;
}
