import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AfterTurnCompactor, paseoCompactionContext } from "./server/after-turn-compaction.ts";
import { AgentWork } from "./server/agent-work.ts";
import { compactTool, settleCompaction } from "./server/compaction.ts";
import { recordCreation } from "./server/creation.ts";
import { HandoffCoordinator, handoffTool, paseoHandoffContext } from "./server/handoff.ts";
import { readPending } from "./server/pending.ts";
import { ownToolApproval } from "./server/permissions.ts";
import { StatusPublisher } from "./server/status-publisher.ts";
import { StatusStore } from "./server/status-store.ts";
import { systemGuidance } from "./shared/guidance.ts";

const report = (error: unknown) => console.error("paseo-continuity:", error);

export default function contribute(server: PluginServerContext) {
  const publisher = new StatusPublisher(new StatusStore(), report);
  const work = new AgentWork();
  const handoffs = new HandoffCoordinator(work, report);
  const afterTurnCompactions = new AfterTurnCompactor(work, report);
  const tools = [compactTool(afterTurnCompactions), handoffTool(handoffs)];
  const toolNames = tools.map((tool) => tool.name);

  // The snapshot does not expose these settings, so a successor can only inherit them from here.
  server.addHook("agent.create.before", async ({ request }) => recordCreation(request));

  // The plugin process has one Paseo API for its lifetime, but only hooks receive it.
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    publisher.start(paseo).catch(report);
    if (request.purpose !== "interactive") return;
    publisher.equip(request.agentId);
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        systemGuidance(["compact_session", "handoff_session"]),
      ],
    };
  });

  // Several harness modes prompt for plugin tools and would otherwise stall unattended runs.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    const response = ownToolApproval(request, toolNames);
    if (response === undefined) return;
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    publisher.start(paseo).catch(report);
    // Before anything else: a running Codex compaction waits for this turn end.
    work.turnEnded(agent.id, { turnId, outcome });
    // The payload carries the agent's metadata, so most turn ends need no further call.
    switch (readPending(agent.metadata)?.kind) {
      // Not awaited: these can outlast Paseo's 30-second hook timeout.
      case "compact":
        work
          .run(agent.id, () => settleCompaction(paseo.agents.ref(agent.id), turnId, outcome))
          .catch(report);
        return;
      case "handoff":
        handoffs.settle(paseoHandoffContext(paseo, agent), turnId, outcome).catch(report);
        return;
      case "compact-after-turn":
        afterTurnCompactions
          .settle(paseoCompactionContext(paseo, agent), turnId, outcome)
          .catch(report);
        return;
      case undefined:
        return;
    }
  });

  return () => {
    handoffs.stop();
    work.stop();
    return publisher.stop();
  };
}
