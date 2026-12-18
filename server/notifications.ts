import type { PluginNotifications } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { JsonValue, PaseoAgentHandle } from "./paseo-types.ts";

export interface AlertRetry {
  readonly retryAt: number;
}

const ISSUE_KEY = "paseo-continuity.issue";
const issueSchema = z.object({
  id: z.string(),
  message: z.string(),
  retryAt: z.number().optional(),
});
type IssueAgent = Pick<PaseoAgentHandle, "id" | "metadata" | "setMetadata">;

export function readIssue(metadata: IssueAgent["metadata"] | undefined) {
  const value = metadata?.[ISSUE_KEY];
  return value == null ? undefined : issueSchema.safeParse(value).data;
}

export const clearIssue = { [ISSUE_KEY]: null };

// The session warning and pending-state update must survive a notification service failure.
async function tryNotify(
  notifications: PluginNotifications,
  agentId: string,
  id: string,
  message: string,
): Promise<boolean> {
  try {
    const result = await notifications.send({
      title: "Continuity needs attention",
      body: message,
      key: id,
      open: { type: "agent", agentId },
    });
    return result.status !== "rate_limited";
  } catch {
    return false;
  }
}

/** Surface a durable, content-free warning without sending a prompt to the agent. */
export async function alertUser(
  agent: IssueAgent,
  notifications: PluginNotifications,
  id: string,
  message: string,
  patch: Record<string, JsonValue> = {},
): Promise<AlertRetry | undefined> {
  const prior = readIssue(agent.metadata);
  if (prior?.id === id && prior.message === message) {
    if (Object.keys(patch).length) await agent.setMetadata(patch);
    return retryAlert(agent, notifications);
  }
  const sent = await tryNotify(notifications, agent.id, id, message);
  const retry = sent ? undefined : { retryAt: Date.now() + 65000 };
  await agent.setMetadata({ ...patch, [ISSUE_KEY]: { id, message, ...retry } });
  return retry;
}

/** One independent retry. The issue stays visible in the session details either way. */
export async function retryAlert(
  agent: IssueAgent,
  notifications: PluginNotifications,
): Promise<AlertRetry | undefined> {
  const issue = readIssue(agent.metadata);
  if (!issue?.retryAt) return;
  if (issue.retryAt > Date.now()) return { retryAt: issue.retryAt };
  const { id, message } = issue;
  await tryNotify(notifications, agent.id, id, message);
  await agent.setMetadata({ [ISSUE_KEY]: { id, message } });
  return undefined;
}
