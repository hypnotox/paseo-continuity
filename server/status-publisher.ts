import type { PaseoAgentUpdate, PaseoApi } from "@getpaseo/client";
import type { StatusStore } from "./status-store.ts";

/**
 * Mirrors each eligible agent's context usage from Paseo into the status
 * store, so sensing hooks inside the harness can read it mid-turn.
 * `eligible` decides which agents have the continuity tools; only they get a
 * status, because its presence tells a hook that the tools exist.
 */
export async function publishStatus(
  paseo: PaseoApi,
  store: StatusStore,
  eligible: (provider: string) => boolean,
  report: (error: unknown) => void,
): Promise<() => void> {
  const apply = async (update: PaseoAgentUpdate): Promise<void> => {
    if (update.kind === "remove") return store.remove(update.agentId);
    const agent = update.agent;
    if (agent.archivedAt || agent.status === "closed") return store.remove(agent.id);
    const usage = agent.lastUsage;
    if (!eligible(agent.provider) || usage?.contextWindowUsedTokens === undefined) return;
    await store.write({
      agentId: agent.id,
      usedTokens: usage.contextWindowUsedTokens,
      windowTokens: usage.contextWindowMaxTokens,
      updatedAt: Date.parse(agent.updatedAt) || Date.now(),
    });
  };
  // Updates reach a client only while it holds an agent-list subscription.
  const { subscription, entries } = await paseo.agents.list({ subscribe: {} });
  for (const { agent } of entries) apply({ kind: "upsert", agent }).catch(report);
  const unsubscribe = paseo.agents.subscribe((update) => {
    apply(update).catch(report);
  });
  return () => {
    unsubscribe();
    void subscription.release();
  };
}
