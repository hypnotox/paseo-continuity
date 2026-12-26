import { canceledByCompaction, continueAfterCompaction } from "../shared/guidance.ts";
import type { CompactionCancellations } from "./cancellations.ts";
import { type DeliveryAgent, deliver, newDelivery } from "./delivery.ts";
import { clearIssue } from "./notifications.ts";
import type { PaseoAgentHandle } from "./paseo-types.ts";
import { OWN_MESSAGE_PREFIX, type PendingAction, pendingMetadata, readPending } from "./pending.ts";
import { findTimelineRows } from "./timeline.ts";
import { isPeerTurn } from "./turn-input.ts";

type ResumeAgent = DeliveryAgent & Pick<PaseoAgentHandle, "metadata" | "setMetadata">;
type Resume = Extract<PendingAction, { kind: "resume" }>;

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
export async function queueContinuation(
  agent: ResumeAgent,
  text: string,
  cancellations: CompactionCancellations,
) {
  const command = readPending(agent.metadata);
  // Codex can still be compacting at the timeout. Leave that turn undisturbed.
  const route = agent.activeTurn?.turnId.startsWith("autonomous-") ? "queue" : "self";
  const message = {
    kind: "resume" as const,
    delivery: newDelivery("continue", text, route),
    retrySteer: route === "self",
    ...(command && "messageId" in command ? { commandId: command.messageId } : {}),
  };
  await agent.setMetadata(pendingMetadata(message));
  await checkContinuation(agent, message, cancellations);
}

async function checkContinuation(
  agent: ResumeAgent,
  message: Resume,
  cancellations: CompactionCancellations,
) {
  const result = await deliver(
    agent,
    message.delivery,
    (delivery, held) =>
      delivery.accepted
        ? cancellations.saveReceipt(agent, {
            ...message,
            delivery,
            retrySteer: held ? false : message.retrySteer,
          })
        : agent.setMetadata(pendingMetadata({ ...message, delivery })),
    Date.now(),
    () => cancellations.canSend(agent.id),
  );
  if (result === "confirmed") await agent.setMetadata({ ...pendingMetadata(null), ...clearIssue });
  // A newly discovered acceptance already saved the hold in the same write.
  if (
    message.retrySteer &&
    (result === "blocked" || (result === "held" && message.delivery.accepted))
  )
    await cancellations.saveReceipt(agent, { ...message, retrySteer: false });
  return result;
}

const STEER_GRACE_MS = 5000;

function canPromote(agent: PaseoAgentHandle, turnId: string) {
  return (
    !agent.archivedAt &&
    agent.status === "running" &&
    agent.activeTurn?.turnId === turnId &&
    !turnId.startsWith("autonomous-") &&
    agent.pendingPermissions?.length === 0
  );
}

// Promotion can release a held queue and dispatch other items in the same batch.
function soleResume(
  queue: Awaited<ReturnType<DeliveryAgent["queue"]["list"]>>,
  agentId: string,
  messageId: string,
) {
  const [item] = queue.items;
  return (
    !queue.held &&
    queue.items.length === 1 &&
    item?.id === messageId &&
    !item.held &&
    item.state === "queued" &&
    item.sender.kind === "agent_message" &&
    item.sender.agentId === agentId &&
    item.sender.serverId === undefined
  );
}

/** Paseo can quietly downgrade an agent steer to a queue entry. After one grace
 * period the monitor may promote that same item, which can replace a peer turn
 * if steering still fails. Only the normal receipt check can confirm it. */
export async function recoverContinuation(
  agent: PaseoAgentHandle,
  message: Resume,
  cancellations: CompactionCancellations,
) {
  const result = await checkContinuation(agent, message, cancellations);
  const { delivery } = message;
  const turnId = agent.activeTurn?.turnId;
  if (
    result !== "waiting" ||
    !message.retrySteer ||
    delivery.route !== "self" ||
    !delivery.accepted ||
    !turnId ||
    Date.now() - delivery.attemptedAt < STEER_GRACE_MS ||
    !cancellations.canSend(agent.id)
  )
    return result;

  const userMessageAt = agent.current()?.lastUserMessageAt;
  const stillSafe = () =>
    cancellations.canSend(agent.id) &&
    canPromote(agent, turnId) &&
    agent.current()?.lastUserMessageAt === userMessageAt;
  const queue = await agent.queue.list();
  const item = queue.items.find((candidate) => candidate.id === delivery.messageId);
  // A slow first steer is still dispatching. Wait until Paseo decides whether to queue it.
  if (!queue.held && !item?.held && item?.state !== "queued") return result;
  // Consume the opportunity before promotion. An uncertain reply must never cause a second interruption.
  await cancellations.saveReceipt(agent, { ...message, retrySteer: false });
  if (!soleResume(queue, agent.id, delivery.messageId) || !stillSafe()) return result;
  if (!(await isPeerTurn(agent, turnId))) return result;

  await agent.refresh();
  const latest = await agent.queue.list();
  if (soleResume(latest, agent.id, delivery.messageId) && stillSafe())
    await agent.queue.promote(delivery.messageId, "steer");
  return result;
}
