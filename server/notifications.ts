import type { PluginNotifications } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { JsonValue, PaseoAgentHandle } from "./paseo-types.ts";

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

/** Surface a durable, content-free warning without sending a prompt to the agent. */
export async function alertUser(
  agent: IssueAgent,
  notifications: PluginNotifications,
  id: string,
  message: string,
  patch: Record<string, JsonValue> = {},
): Promise<number | undefined> {
  const prior = readIssue(agent.metadata);
  if (prior?.id === id && prior.message === message) {
    if (Object.keys(patch).length) await agent.setMetadata(patch);
    return retryAlert(agent, notifications);
  }
  const result = await notifications.send({
    title: "Continuity needs attention",
    body: message,
    key: id,
    open: { type: "agent", agentId: agent.id },
  });
  const retry = result.status === "rate_limited" ? { retryAt: Date.now() + 65000 } : {};
  await agent.setMetadata({ ...patch, [ISSUE_KEY]: { id, message, ...retry } });
  return retry.retryAt ? 65000 : undefined;
}

/** One independent retry. The issue stays visible in the session details either way. */
export async function retryAlert(
  agent: IssueAgent,
  notifications: PluginNotifications,
): Promise<number | undefined> {
  const issue = readIssue(agent.metadata);
  if (!issue?.retryAt) return;
  if (issue.retryAt > Date.now()) return issue.retryAt - Date.now();
  const { id, message } = issue;
  await notifications.send({
    title: "Continuity needs attention",
    body: message,
    key: id,
    open: { type: "agent", agentId: agent.id },
  });
  await agent.setMetadata({ [ISSUE_KEY]: { id, message } });
  return undefined;
}
