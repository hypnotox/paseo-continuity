import type { PluginHookAgent } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { PREDECESSOR_KEY, predecessorOf } from "paseo-plugin-core/contracts/continuity";
import { describe, expect, it, vi } from "vitest";
import { AgentWork } from "../server/agent-work.ts";
import { CompactionCancellations } from "../server/cancellations.ts";
import {
  type HandoffContext,
  HandoffCoordinator,
  handoffMetadata,
  paseoHandoffContext,
  type SuccessorSpec,
  successorSpec,
} from "../server/handoff.ts";
import type { PaseoApi } from "../server/paseo-types.ts";
import { ActionRecovery } from "../server/recovery.ts";
import { isLiveSubagent } from "../server/subagents.ts";
import { readTransfer } from "../server/transfer.ts";
import { drain, fakeAgent, report, TURN } from "./fake-agent.ts";

const ATTACHMENT = { type: "text", mimeType: "text/plain", title: "notes", text: "x" } as never;
const ORIGIN: PluginHookAgent = {
  id: "old-agent",
  workspaceId: "wks-1",
  parentAgentId: "parent-1",
  provider: "claude",
  cwd: "/work",
  title: "worker",
  background: false,
  metadata: {},
};

/** An old agent, its queue, and Paseo around it, kept in memory. */
function fakeWorld() {
  const base = fakeAgent(ORIGIN.id);
  const state = Object.assign(base.state, {
    subagents: 0,
    created: [] as SuccessorSpec[],
    successors: [] as {
      sent: string[];
      messageIds: (string | undefined)[];
      archived: boolean;
    }[],
    failCreate: undefined as string | undefined,
    onCreate: undefined as (() => void) | undefined,
    onSuccessorSend: undefined as (() => void) | undefined,
  });
  const context = {
    agent: base.agent,
    origin: ORIGIN,
    countLiveSubagents: async () => state.subagents,
    createSuccessor: async (spec: SuccessorSpec) => {
      if (state.failCreate !== undefined) throw new Error(state.failCreate);
      state.created.push(spec);
      state.onCreate?.();
      const successor = {
        sent: [] as string[],
        messageIds: [] as (string | undefined)[],
        archived: false,
      };
      state.successors.push(successor);
      return {
        id: "successor",
        refresh: async () => null,
        queue: { list: async () => ({ held: false, items: [] }) },
        timeline: { refetch: async () => ({ entries: [] }) },
        send: async (text: string, options?: { messageId?: string }) => {
          successor.sent.push(text);
          successor.messageIds.push(options?.messageId);
          state.onSuccessorSend?.();
        },
        archive: async () => {
          successor.archived = true;
          return { archivedAt: "now" };
        },
      };
    },
    pause: async () => {},
  } as unknown as HandoffContext;
  return { state, context, endTurn: base.endTurn, queues: base.queues };
}

const live = () => new AbortController().signal;
const CARRIED = { "paseo-continuity.stats": { owner: ORIGIN.id } };
const carry = async () => CARRIED;
const completed = { kind: "completed" } as const;

async function requested(world: ReturnType<typeof fakeWorld>, kickoff = "next") {
  const coordinator = new HandoffCoordinator(new AgentWork(), report, carry);
  const result = await coordinator.request(world.context, kickoff, live());
  expect(result.isError).toBeUndefined();
  return coordinator;
}

describe("HandoffCoordinator.request", () => {
  it("explains ownership before a peer can wake the still-open predecessor", async () => {
    const world = fakeWorld();
    const result = await new HandoffCoordinator(new AgentWork(), report, carry).request(
      world.context,
      "next",
      live(),
    );
    expect(result.text).toMatch(/end your turn/i);
    expect(result.text).toMatch(/peer/i);
    expect(result.text).toMatch(/cancel/i);
    expect(result.text).toMatch(/human|user/i);
  });

  it("records the handoff for the running turn", async () => {
    const world = fakeWorld();
    await requested(world);
    expect(world.state.metadata["paseo-continuity"]).toEqual({
      kind: "handoff",
      turnId: TURN,
      kickoff: "next",
      userMessageAt: "t0",
    });
  });

  it("refuses while subagents are not archived and points to compaction", async () => {
    const world = fakeWorld();
    world.state.subagents = 1;
    const result = await new HandoffCoordinator(new AgentWork(), report, carry).request(
      world.context,
      "next",
      live(),
    );
    expect(result.isError).toBe(true);
    expect(result.text).toContain("compact_session");
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
  });

  it("refuses while messages are queued", async () => {
    const world = fakeWorld();
    world.queues("question");
    const result = await new HandoffCoordinator(new AgentWork(), report, carry).request(
      world.context,
      "next",
      live(),
    );
    expect(result.isError).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
  });

  it("refuses a second request in the same turn but replaces a stale one", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world, "first");
    expect((await coordinator.request(world.context, "second", live())).isError).toBe(true);
    world.state.activeTurn = { turnId: "turn-2", startedAt: null };
    expect((await coordinator.request(world.context, "third", live())).isError).toBeUndefined();
  });

  it("refuses a simultaneous second request and keeps the first kickoff", async () => {
    const world = fakeWorld();
    const coordinator = new HandoffCoordinator(new AgentWork(), report, carry);
    const [first, second] = await Promise.all([
      coordinator.request(world.context, "first", live()),
      coordinator.request(world.context, "second", live()),
    ]);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toMatchObject({
      kind: "handoff",
      kickoff: "first",
    });
  });

  it("refuses without a reported turn", async () => {
    const world = fakeWorld();
    world.state.activeTurn = null;
    const result = await new HandoffCoordinator(new AgentWork(), report, carry).request(
      world.context,
      "next",
      live(),
    );
    expect(result.isError).toBe(true);
  });

  it("refuses when a parallel compaction replaced its entry", async () => {
    const world = fakeWorld();
    const coordinator = new HandoffCoordinator(new AgentWork(), report, carry);
    const setMetadata = world.context.agent.setMetadata;
    Object.assign(world.context.agent, {
      setMetadata: async (patch: Record<string, JsonValue>) => {
        await setMetadata(patch);
        await setMetadata({ "paseo-continuity": { kind: "compact", messageIds: ["c"] } });
      },
    });
    const result = await coordinator.request(world.context, "next", live());
    expect(result.isError).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toEqual({
      kind: "compact",
      messageIds: ["c"],
    });
  });

  it("withdraws a request and its watcher when confirmation fails", async () => {
    const world = fakeWorld();
    const coordinator = new HandoffCoordinator(new AgentWork(), report, carry);
    let reads = 0;
    Object.assign(world.context.agent, {
      refresh: async () => {
        if (++reads === 2) throw new Error("confirmation failed");
      },
    });
    await expect(coordinator.request(world.context, "next", live())).rejects.toThrow(
      "confirmation failed",
    );
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
    const before = reads;
    world.queues("later message");
    await drain();
    expect(reads).toBe(before);
  });

  it("refuses when the turn was stopped during the call", async () => {
    const world = fakeWorld();
    const stop = new AbortController();
    stop.abort();
    const result = await new HandoffCoordinator(new AgentWork(), report, carry).request(
      world.context,
      "next",
      stop.signal,
    );
    expect(result.isError).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
  });
});

describe("HandoffCoordinator.settle", () => {
  it("releases the queue watcher when recovery abandons a missed turn", async () => {
    const world = fakeWorld();
    const agent = world.context.agent;
    const work = new AgentWork();
    const handoffs = new HandoffCoordinator(work, report, carry);
    const recovery = new ActionRecovery(
      work,
      report,
      { send: async () => ({ status: "sent", notificationId: "ok" }) },
      { isFinishing: () => false, cancellations: new CompactionCancellations() },
      handoffs,
    );
    await handoffs.request(world.context, "next", live());
    world.endTurn();
    vi.useFakeTimers();
    try {
      recovery.watch({ agents: { ref: () => agent } } as unknown as PaseoApi, agent.id);
      await vi.advanceTimersByTimeAsync(15000);
      expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
      expect(world.state.created).toEqual([]);
      const refresh = vi.spyOn(agent, "refresh");
      world.queues("later");
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      work.stop();
      handoffs.stop();
      vi.useRealTimers();
    }
  });

  it("keeps the original request visible through preparation until the kickoff is recorded", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    let during: unknown;
    world.state.onCreate = () => {
      during = world.state.metadata["paseo-continuity"];
    };
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(during).toMatchObject({ kind: "handoff", turnId: TURN });
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(readTransfer(world.state.metadata)?.phase).toBe("starting");
  });

  it("does not start a successor when the plugin stops during the quiet check", async () => {
    const world = fakeWorld();
    const work = new AgentWork();
    const coordinator = new HandoffCoordinator(work, report, carry);
    await coordinator.request(world.context, "next", live());
    world.endTurn();
    await coordinator.settle({ ...world.context, pause: async () => work.stop() }, TURN, completed);
    expect(world.state.created).toEqual([]);
    expect(world.state.queue).toEqual([]);
    expect(world.state.metadata["paseo-continuity"]).toMatchObject({ kind: "handoff" });
  });

  it("uses the current snapshot when carrying a predecessor's stats", async () => {
    const world = fakeWorld();
    const snapshot = world.context.agent.current();
    const persistence = { sessionId: "ses_1" };
    Object.assign(world.context.agent, {
      current: () => ({ ...snapshot, id: ORIGIN.id, provider: "opencode", persistence }),
    });
    const seen: unknown[] = [];
    const coordinator = new HandoffCoordinator(new AgentWork(), report, async (agent) => {
      seen.push(agent);
      return CARRIED;
    });
    await coordinator.request(world.context, "next", live());
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(seen).toEqual([expect.objectContaining({ id: ORIGIN.id, persistence })]);
  });

  it("creates the successor with the old configuration and records ownership before sending the kickoff", async () => {
    const world = fakeWorld();
    world.state.metadata["paseo-continuity.creation"] = { systemPrompt: "be terse" };
    world.state.metadata["paseo-continuity.predecessor"] = "earlier-agent";
    const coordinator = await requested(world, "do the next step");
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([
      expect.objectContaining({
        provider: "claude/opus",
        modeId: "default",
        thinkingOptionId: "high",
        creation: { systemPrompt: "be terse" },
        predecessorAgentId: ORIGIN.id,
        carriedMetadata: CARRIED,
      }),
    ]);
    const kickoff = world.state.successors[0]?.sent[0] ?? "";
    expect(kickoff).toMatch(/^<inserted-context source="paseo-continuity\/handoff">/);
    // The plugin's own message, so the successor's turn counter keeps running.
    expect(world.state.successors[0]?.messageIds[0]).toMatch(/^paseo-continuity-kickoff-/);
    expect(kickoff).toContain("do the next step");
    expect(world.state.archived).toBe(false);
    expect(readTransfer(world.state.metadata)).toMatchObject({
      phase: "starting",
      successorId: "successor",
      delivery: { accepted: true },
    });
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue).toEqual([]);
  });

  it("leaves a stopped agent idle without sending it a notice", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, { kind: "canceled", reason: "stop" });
    expect(world.state.created).toEqual([]);
    expect(world.state.archived).toBe(false);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue).toEqual([]);
  });

  it("cancels when user input was steered into the turn", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.state.lastUserMessageAt = "t1";
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
    expect(world.state.queue[0]?.text).toContain("messages reached you");
  });

  it("keeps an entry whose turn still runs when another turn's end arrives", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    await coordinator.settle(world.context, null, completed);
    await coordinator.settle(world.context, "turn-0", completed);
    expect(world.state.metadata["paseo-continuity"]).toMatchObject({ kind: "handoff" });
    expect(world.state.queue).toEqual([]);
  });

  it("clears an entry whose turn end was missed and tells the agent", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, "turn-9", completed);
    expect(world.state.created).toEqual([]);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue[0]?.text).toContain("missed the end");
  });

  it("cancels when subagents started during the turn", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.state.subagents = 1;
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
    expect(world.state.queue[0]?.text).toContain("subagents");
    expect(world.state.queue[0]?.id).toMatch(/^paseo-continuity-notice-/);
  });

  it("cancels when the agent never becomes idle", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.state.activeTurn = null;
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
    expect(world.state.queue[0]?.text).toContain("did not become idle");
  });

  it("surfaces a failed preflight after the requesting turn", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(
      {
        ...world.context,
        countLiveSubagents: async () => {
          throw new Error("subagent lookup failed");
        },
      },
      TURN,
      completed,
    );
    expect(world.state.created).toEqual([]);
    expect(world.state.queue[0]?.text).toContain("subagent lookup failed");
  });

  it("reports a failed creation to the agent", async () => {
    const world = fakeWorld();
    world.state.failCreate = "no such model";
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.archived).toBe(false);
    expect(world.state.queue[0]?.text).toContain("no such model");
  });

  it.each([false, true])(
    "reconciles an initial transfer write error (committed %s)",
    async (committed) => {
      const world = fakeWorld();
      const coordinator = await requested(world);
      world.endTurn();
      const save = world.context.agent.setMetadata;
      let failed = false;
      Object.assign(world.context.agent, {
        setMetadata: async (patch: Record<string, JsonValue>) => {
          if (!failed && readTransfer(patch)) {
            failed = true;
            if (committed) await save(patch);
            throw new Error("storage");
          }
          await save(patch);
        },
      });
      await coordinator.settle(world.context, TURN, completed);
      expect(world.state.successors[0]?.sent).toHaveLength(committed ? 1 : 0);
      expect(world.state.successors[0]?.archived).toBe(!committed);
      if (!committed) expect(world.state.queue[0]?.text).toContain("canceled");
    },
  );

  it("archives the successor when a user prompt reaches the old agent during creation", async () => {
    const world = fakeWorld();
    world.state.onCreate = () => {
      world.state.status = "running";
      world.state.activeTurn = { turnId: "turn-user", startedAt: null };
    };
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.successors[0]?.archived).toBe(true);
    expect(world.state.successors[0]?.sent).toEqual([]);
    expect(world.state.archived).toBe(false);
  });

  it.each(["running", "completed", "disconnected"])(
    "does not roll back a possibly delivered kickoff on late input or lost connection (%s)",
    async (phase) => {
      const world = fakeWorld();
      let recorded = false;
      world.state.onSuccessorSend = () => {
        recorded = readTransfer(world.state.metadata)?.phase === "starting";
        if (phase === "running") {
          world.state.status = "running";
          world.state.activeTurn = { turnId: "turn-user", startedAt: null };
        } else if (phase === "completed") world.state.lastUserMessageAt = "t1";
        else throw new Error("lost reply");
      };
      const coordinator = await requested(world);
      world.endTurn();
      await coordinator.settle(world.context, TURN, completed);
      expect(recorded).toBe(true);
      expect(world.state.successors[0]?.archived).toBe(false);
      expect(world.state.archived).toBe(false);
      expect(world.state.queue).toEqual([]);
      world.state.activeTurn = { turnId: "late", startedAt: null };
      const result = await coordinator.request(world.context, "again", live());
      expect(result.isError).toBe(true);
      expect(world.state.created).toHaveLength(1);
    },
  );

  it("cancels the handoff, leaves queued user messages untouched, and queues the notice after them", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.queues("first question", { attachments: [ATTACHMENT] });
    world.queues("second question");
    const originalIds = world.state.queue.map((item) => item.id);
    await drain();
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    const [first, second, notice] = world.state.queue;
    expect(first?.id).toBe(originalIds[0]);
    expect(first?.text).toBe("first question");
    expect(first?.attachments).toEqual([ATTACHMENT]);
    expect(second?.id).toBe(originalIds[1]);
    expect(second?.text).toBe("second question");
    expect(notice?.id).toMatch(/^paseo-continuity-notice-/);
    expect(notice?.text).toMatch(/^<inserted-context source="paseo-continuity\/handoff">/);
    expect(world.state.queue).toHaveLength(3);

    world.endTurn();
    world.state.queue = [];
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
  });

  it("preserves queued user messages even if sending the cancellation notice fails", async () => {
    const world = fakeWorld();
    const errors: unknown[] = [];
    const coordinator = new HandoffCoordinator(
      new AgentWork(),
      (error) => errors.push(error),
      carry,
    );
    expect((await coordinator.request(world.context, "next", live())).isError).toBeUndefined();
    Object.assign(world.context.agent, {
      send: async () => {
        throw new Error("send unavailable");
      },
    });
    world.queues("first question", { attachments: [ATTACHMENT] });
    world.queues("second question");
    await drain();
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue.map((item) => item.text)).toEqual([
      "first question",
      "second question",
    ]);
    expect(world.state.queue[0]?.attachments).toEqual([ATTACHMENT]);
    expect(errors).toHaveLength(1);
  });

  it("leaves a slash command untouched and queues the notice after it", async () => {
    const world = fakeWorld();
    await requested(world);
    world.queues("/compact keep the plan");
    await drain();
    expect(world.state.queue.map((item) => item.text)).toEqual([
      "/compact keep the plan",
      expect.stringContaining("handoff_session was canceled"),
    ]);
  });

  it("leaves another agent's message untouched and queues the notice after it", async () => {
    const world = fakeWorld();
    await requested(world);
    world.queues("from the orchestrator", { sender: { kind: "agent_message", agentId: "p" } });
    await drain();
    expect(world.state.queue[0]?.text).toBe("from the orchestrator");
    expect(world.state.queue[0]?.sender).toEqual({ kind: "agent_message", agentId: "p" });
    expect(world.state.queue[1]?.text).toContain("handoff_session was canceled");
  });
});

describe("successorSpec", () => {
  it("keeps the configuration and places the successor where the old agent was", () => {
    const snapshot = {
      provider: "antigravity",
      model: null,
      currentModeId: null,
      thinkingOptionId: null,
      metadata: {},
    } as const;
    const origin = { ...ORIGIN, workspaceId: null, parentAgentId: null };
    expect(successorSpec(origin, snapshot, CARRIED)).toEqual({
      provider: "antigravity",
      modeId: undefined,
      thinkingOptionId: undefined,
      creation: {},
      predecessorAgentId: ORIGIN.id,
      carriedMetadata: CARRIED,
      title: "worker",
      background: false,
      parentAgentId: undefined,
      workspaceId: undefined,
      cwd: "/work",
    });
  });
});

it("replaces the predecessor while preserving selected handoff metadata", () => {
  const carried = Object.freeze({ [PREDECESSOR_KEY]: "first", codexAccount: "2" });
  const metadata = handoffMetadata("second", carried);
  expect(metadata).toEqual({ "paseo-continuity.predecessor": "second", codexAccount: "2" });
  expect(predecessorOf({ metadata })).toBe("second");
  expect(handoffMetadata("first", {})).toEqual({ "paseo-continuity.predecessor": "first" });
});

it("preserves carried field types and widens string indexes for the predecessor", () => {
  const carried = { [PREDECESSOR_KEY]: null, codexAccount: "2", flags: [true] };
  const metadata = handoffMetadata("agent-2", carried);
  metadata[PREDECESSOR_KEY] satisfies string;
  metadata.codexAccount satisfies string;
  metadata.flags satisfies boolean[];
  predecessorOf({ metadata }) satisfies string | null;
  handoffMetadata("agent-1", {}) satisfies Record<string, string>;

  const counts: Record<string, number> = { turns: 2 };
  const mixed = handoffMetadata("agent-2", counts);
  mixed[PREDECESSOR_KEY] satisfies string;
  mixed satisfies Record<string, number | string>;
  // @ts-expect-error The predecessor adds a string even when the input only held numbers.
  mixed satisfies Record<string, number>;
});

describe("paseoHandoffContext.createSuccessor", () => {
  const baseSpec: SuccessorSpec = {
    provider: "claude/opus",
    modeId: "default",
    thinkingOptionId: "high",
    creation: { systemPrompt: "be terse" },
    predecessorAgentId: ORIGIN.id,
    carriedMetadata: CARRIED,
    title: "worker",
    background: false,
    parentAgentId: "parent-1",
    workspaceId: "wks-1",
    cwd: "/work",
  };

  function stubPaseo() {
    const workspaceCalls: { workspaceId: string; options: unknown }[] = [];
    const plainCalls: unknown[] = [];
    const paseo = {
      agents: {
        ref: () => ({ id: ORIGIN.id }),
        create: async (options: unknown) => {
          plainCalls.push(options);
          return { id: "successor" };
        },
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          agents: {
            create: async (options: unknown) => {
              workspaceCalls.push({ workspaceId, options });
              return { id: "successor" };
            },
          },
        }),
      },
    } as unknown as PaseoApi;
    return { paseo, workspaceCalls, plainCalls };
  }

  it("passes paseo-continuity.predecessor metadata when creating in a workspace", async () => {
    const { paseo, workspaceCalls, plainCalls } = stubPaseo();
    await paseoHandoffContext(paseo, ORIGIN).createSuccessor(baseSpec);
    expect(plainCalls).toEqual([]);
    expect(workspaceCalls).toEqual([
      {
        workspaceId: "wks-1",
        options: expect.objectContaining({
          metadata: { ...CARRIED, "paseo-continuity.predecessor": ORIGIN.id },
        }),
      },
    ]);
  });

  it("passes paseo-continuity.predecessor metadata when creating without a workspace", async () => {
    const { paseo, workspaceCalls, plainCalls } = stubPaseo();
    await paseoHandoffContext(paseo, { ...ORIGIN, workspaceId: null }).createSuccessor({
      ...baseSpec,
      workspaceId: undefined,
    });
    expect(workspaceCalls).toEqual([]);
    expect(plainCalls).toEqual([
      expect.objectContaining({
        cwd: "/work",
        metadata: { ...CARRIED, "paseo-continuity.predecessor": ORIGIN.id },
      }),
    ]);
  });
});

describe("isLiveSubagent", () => {
  it("checks children beyond the first page before allowing a handoff", async () => {
    const pages = [
      { entries: [{ agent: { status: "closed" } }], pageInfo: { hasMore: true, nextCursor: "c" } },
      {
        entries: [{ agent: { status: "running" } }],
        pageInfo: { hasMore: false, nextCursor: null },
      },
    ];
    const paseo = {
      agents: { ref: () => ({}), list: async () => pages.shift() },
    } as unknown as PaseoApi;
    expect(await paseoHandoffContext(paseo, ORIGIN).countLiveSubagents()).toBe(1);
  });

  it("counts every child that is neither closed nor archived", () => {
    expect(isLiveSubagent({ status: "idle", archivedAt: null })).toBe(true);
    expect(isLiveSubagent({ status: "running", archivedAt: undefined })).toBe(true);
    expect(isLiveSubagent({ status: "closed", archivedAt: null })).toBe(false);
    expect(isLiveSubagent({ status: "idle", archivedAt: "2026-12-09T00:00:00Z" })).toBe(false);
  });
});
