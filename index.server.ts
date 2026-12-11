import type { PluginServerContext } from "@getpaseo/plugin/server";
import { AfterTurnCompactor, paseoCompactionContext } from "./server/after-turn-compaction.ts";
import { AgentFeed } from "./server/agent-feed.ts";
import { AgentWork } from "./server/agent-work.ts";
import { compactTool, settleCompaction } from "./server/compaction.ts";
import { CountsStore } from "./server/counts-store.ts";
import { recordCreation } from "./server/creation.ts";
import { HandoffCoordinator, handoffTool, paseoHandoffContext } from "./server/handoff.ts";
import type { PaseoApi } from "./server/paseo-types.ts";
import { readPending } from "./server/pending.ts";
import { ownToolApproval } from "./server/permissions.ts";
import { SessionStatsTracker } from "./server/session-stats.ts";
import { StatusPublisher } from "./server/status-publisher.ts";
import { StatusStore } from "./server/status-store.ts";
import { systemGuidance } from "./shared/guidance.ts";
import { sessionStatsSubscription } from "./shared/stats-contract.ts";

const report = (error: unknown) => console.error("paseo-continuity:", error);

export default function contribute(server: PluginServerContext) {
  const publisher = new StatusPublisher(new StatusStore(), report);
  const stats = new SessionStatsTracker(new CountsStore(), report);
  const feed = new AgentFeed([
    (update) => publisher.apply(update),
    (update) => stats.apply(update),
  ]);
  // The plugin process has one Paseo API for its lifetime, but only hooks and handlers receive it.
  const begin = (paseo: PaseoApi) => {
    stats.start(paseo);
    feed.start(paseo).catch(report);
  };
  const work = new AgentWork();
  const handoffs = new HandoffCoordinator(work, report, (origin) =>
    stats.successorMetadata(origin),
  );
  const afterTurnCompactions = new AfterTurnCompactor(work, report);
  const tools = [compactTool(afterTurnCompactions, work), handoffTool(handoffs)];
  const toolNames = tools.map((tool) => tool.name);

  // The snapshot does not expose these settings, so a successor can only inherit them from here.
  server.addHook("agent.create.before", async ({ request }) => recordCreation(request));

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    begin(paseo);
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

  // A person's message or the parent's prompt that starts a turn resets the counter since input.
  server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    begin(paseo);
    await stats.turnStarted(agent, turnId, paseo).catch(report);
  });

  server.handle(sessionStatsSubscription, ({ agentId }, { paseo, push, signal }) => {
    begin(paseo);
    const release = stats.subscribe(agentId, (view) => {
      push(view).catch(report);
    });
    if (signal.aborted) release();
    else signal.addEventListener("abort", release, { once: true });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    begin(paseo);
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
    feed.stop();
    stats.stop();
    return publisher.stop();
  };
}
