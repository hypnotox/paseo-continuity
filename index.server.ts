import type { PluginServerContext } from "@getpaseo/plugin/server";
import { compactSession, settleCompaction } from "./server/compaction.ts";
import { isOwnToolRequest } from "./server/permissions.ts";
import { supportsQueuedCompaction } from "./server/providers.ts";
import { StatusPublisher } from "./server/status-publisher.ts";
import { StatusStore } from "./server/status-store.ts";
import { systemGuidance } from "./shared/guidance.ts";

const report = (error: unknown) => console.error("paseo-continuity:", error);

export default function contribute(server: PluginServerContext) {
  const publisher = new StatusPublisher(new StatusStore(), report);

  // The plugin process has one Paseo API for its lifetime, but only hooks receive it.
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    publisher.start(paseo).catch(report);
    if (request.purpose !== "interactive") return;
    const hasTools = supportsQueuedCompaction(request.provider);
    publisher.equip(request.agentId, hasTools);
    if (!hasTools) return;
    return {
      ...request,
      tools: [...request.tools, compactSession],
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        systemGuidance(["compact_session"]),
      ],
    };
  });

  // Claude Code's default mode and Codex's auto mode would prompt for the tool and stall the agent.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (!isOwnToolRequest(request, [compactSession.name])) return;
    await paseo.agents
      .ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });

  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    publisher.start(paseo).catch(report);
    await settleCompaction(paseo.agents.ref(agent.id), outcome);
  });

  return () => publisher.stop();
}
