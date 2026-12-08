import type { PluginServerContext } from "@getpaseo/plugin/server";
import { compactSession, settleCompaction } from "./server/compaction.ts";
import { recordCreation } from "./server/creation.ts";
import { HandoffCoordinator, handoffTool, paseoHandoffContext } from "./server/handoff.ts";
import { readPending } from "./server/pending.ts";
import { isOwnToolRequest } from "./server/permissions.ts";
import { hasContinuityTools } from "./server/providers.ts";
import { StatusPublisher } from "./server/status-publisher.ts";
import { StatusStore } from "./server/status-store.ts";
import { systemGuidance } from "./shared/guidance.ts";

const report = (error: unknown) => console.error("paseo-continuity:", error);

export default function contribute(server: PluginServerContext) {
  const publisher = new StatusPublisher(new StatusStore(), report);
  const handoffs = new HandoffCoordinator(report);
  const tools = [compactSession, handoffTool(handoffs)];
  const toolNames = tools.map((tool) => tool.name);

  // The snapshot does not expose these settings, so a successor can only inherit them from here.
  server.addHook("agent.create.before", async ({ request }) => recordCreation(request));

  // The plugin process has one Paseo API for its lifetime, but only hooks receive it.
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    publisher.start(paseo).catch(report);
    if (request.purpose !== "interactive") return;
    const hasTools = hasContinuityTools(request.provider);
    publisher.equip(request.agentId, hasTools);
    if (!hasTools) return;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        systemGuidance(["compact_session", "handoff_session"]),
      ],
    };
  });

  // Claude Code's default mode and Codex's auto mode would prompt for the tools and stall the agent.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (!isOwnToolRequest(request, toolNames)) return;
    await paseo.agents
      .ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    publisher.start(paseo).catch(report);
    // The payload carries the agent's metadata, so most turn ends need no further call.
    if (readPending(agent.metadata) === undefined) return;
    await settleCompaction(paseo.agents.ref(agent.id), outcome);
    // Not awaited: a handoff can outlast Paseo's 30-second hook timeout.
    handoffs.settle(paseoHandoffContext(paseo, agent), turnId, outcome).catch(report);
  });

  return () => {
    handoffs.stop();
    return publisher.stop();
  };
}
