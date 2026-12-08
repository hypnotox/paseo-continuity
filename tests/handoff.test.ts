import type { PaseoAgentQueueItem, PaseoAgentQueueState } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import {
  type HandoffContext,
  HandoffCoordinator,
  isLiveSubagent,
  type SuccessorSpec,
  successorSpec,
} from "../server/handoff.ts";

interface Queued {
  readonly id: string;
  readonly text: string;
  readonly attachments?: PaseoAgentQueueItem["attachments"];
  readonly sender?: PaseoAgentQueueItem["sender"];
}

const TURN = "turn-1";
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
  let nextId = 0;
  const state = {
    metadata: {} as Record<string, JsonValue>,
    status: "running" as string,
    activeTurn: { turnId: TURN, startedAt: null } as { turnId: string; startedAt: null } | null,
    lastUserMessageAt: "t0" as string | null,
    queue: [] as Queued[],
    archived: false,
    failArchive: false,
    subagents: 0,
    created: [] as SuccessorSpec[],
    successors: [] as { sent: string[]; archived: boolean }[],
    failCreate: undefined as string | undefined,
    onCreate: undefined as (() => void) | undefined,
  };
  const listeners = new Set<(queue: PaseoAgentQueueState) => void>();
  const queueState = (): PaseoAgentQueueState => ({
    held: false,
    items: state.queue.map((item, index) => ({
      id: item.id,
      seq: index + 1,
      enqueuedAt: "",
      text: item.text,
      attachments: item.attachments,
      sender: item.sender ?? { kind: "user" },
      held: false,
      state: "queued",
    })),
  });
  const notify = () => {
    for (const listener of listeners) listener(queueState());
  };
  const agent = {
    id: ORIGIN.id,
    get metadata() {
      return state.metadata;
    },
    get status() {
      return state.status;
    },
    get activeTurn() {
      return state.activeTurn;
    },
    current: () => ({
      provider: "claude",
      model: "opus",
      currentModeId: "default",
      thinkingOptionId: "high",
      metadata: state.metadata,
      lastUserMessageAt: state.lastUserMessageAt,
    }),
    refresh: async () => null,
    setMetadata: async (patch: Record<string, JsonValue>) => {
      const next = { ...state.metadata };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      state.metadata = next;
    },
    send: async (
      text: string,
      options?: { messageId?: string; attachments?: Queued["attachments"] },
    ) => {
      nextId += 1;
      state.queue.push({
        id: options?.messageId ?? `sent-${nextId}`,
        text,
        attachments: options?.attachments,
      });
      notify();
    },
    archive: async () => {
      if (state.failArchive) throw new Error("archive refused");
      state.archived = true;
      return { archivedAt: "now" };
    },
    queue: {
      list: async () => queueState(),
      withdraw: async (messageId: string) => {
        const item = queueState().items.find((candidate) => candidate.id === messageId);
        if (item === undefined) return { withdrawn: false as const, reason: "not_found" as const };
        state.queue = state.queue.filter((queued) => queued.id !== messageId);
        return { withdrawn: true as const, item };
      },
      subscribe: (listener: (queue: PaseoAgentQueueState) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const context = {
    agent,
    origin: ORIGIN,
    countLiveSubagents: async () => state.subagents,
    createSuccessor: async (spec: SuccessorSpec) => {
      if (state.failCreate !== undefined) throw new Error(state.failCreate);
      state.created.push(spec);
      state.onCreate?.();
      const successor = { sent: [] as string[], archived: false };
      state.successors.push(successor);
      return {
        id: "successor",
        send: async (text: string) => {
          successor.sent.push(text);
        },
        archive: async () => {
          successor.archived = true;
          return { archivedAt: "now" };
        },
      };
    },
    pause: async () => {},
  } as unknown as HandoffContext;
  /** The requesting turn ends and the agent goes idle. */
  const endTurn = () => {
    state.status = "idle";
    state.activeTurn = null;
  };
  /** Someone queues a message while the turn runs; the user unless a sender is given. */
  const queues = (text: string, extra: Partial<Queued> = {}) => {
    nextId += 1;
    state.queue.push({ id: `queued-${nextId}`, text, ...extra });
    notify();
  };
  return { state, context, endTurn, queues };
}

const live = () => new AbortController().signal;
const completed = { kind: "completed" } as const;
const report = (error: unknown) => {
  throw error;
};

/** Lets queued serialized work run. */
const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

async function requested(world: ReturnType<typeof fakeWorld>, kickoff = "next") {
  const coordinator = new HandoffCoordinator(report);
  const result = await coordinator.request(world.context, kickoff, live());
  expect(result.isError).toBeUndefined();
  return coordinator;
}

describe("HandoffCoordinator.request", () => {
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
    const result = await new HandoffCoordinator(report).request(world.context, "next", live());
    expect(result.isError).toBe(true);
    expect(result.text).toContain("compact_session");
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
  });

  it("refuses while messages are queued", async () => {
    const world = fakeWorld();
    world.queues("question");
    const result = await new HandoffCoordinator(report).request(world.context, "next", live());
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

  it("refuses without a reported turn", async () => {
    const world = fakeWorld();
    world.state.activeTurn = null;
    const result = await new HandoffCoordinator(report).request(world.context, "next", live());
    expect(result.isError).toBe(true);
  });

  it("refuses when a parallel compaction replaced its entry", async () => {
    const world = fakeWorld();
    const coordinator = new HandoffCoordinator(report);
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

  it("refuses when the turn was stopped during the call", async () => {
    const world = fakeWorld();
    const stop = new AbortController();
    stop.abort();
    const result = await new HandoffCoordinator(report).request(world.context, "next", stop.signal);
    expect(result.isError).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
  });
});

describe("HandoffCoordinator.settle", () => {
  it("creates the successor with the old configuration, sends the kickoff, and archives", async () => {
    const world = fakeWorld();
    world.state.metadata["paseo-continuity.creation"] = { systemPrompt: "be terse" };
    const coordinator = await requested(world, "do the next step");
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([
      expect.objectContaining({
        provider: "claude/opus",
        modeId: "default",
        thinkingOptionId: "high",
        creation: { systemPrompt: "be terse" },
      }),
    ]);
    const kickoff = world.state.successors[0]?.sent[0] ?? "";
    expect(kickoff).toMatch(/^<inserted-context source="paseo-continuity\/handoff">/);
    expect(kickoff).toContain("do the next step");
    expect(world.state.archived).toBe(true);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue).toEqual([]);
  });

  it("cancels with a notice when the turn was stopped", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, { kind: "canceled", reason: "stop" });
    expect(world.state.created).toEqual([]);
    expect(world.state.archived).toBe(false);
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    expect(world.state.queue[0]?.text).toContain("stopped or interrupted");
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

  it("reports a failed creation to the agent", async () => {
    const world = fakeWorld();
    world.state.failCreate = "no such model";
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.archived).toBe(false);
    expect(world.state.queue[0]?.text).toContain("no such model");
  });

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

  it("tells the old agent when archiving it fails after the successor took over", async () => {
    const world = fakeWorld();
    world.state.failArchive = true;
    const coordinator = await requested(world);
    world.endTurn();
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.successors[0]?.sent).toHaveLength(1);
    expect(world.state.queue[0]?.text).toContain("Do not continue the task here");
  });
});

describe("a message queued during the handoff turn", () => {
  it("cancels the handoff and gets the notice in front", async () => {
    const world = fakeWorld();
    const coordinator = await requested(world);
    world.queues("first question", { attachments: [ATTACHMENT] });
    world.queues("second question");
    await drain();
    expect(world.state.metadata["paseo-continuity"]).toBeUndefined();
    const [first, second] = world.state.queue;
    expect(first?.text).toMatch(/^<inserted-context source="paseo-continuity\/handoff">/);
    expect(first?.text).toMatch(/<\/inserted-context>\n\nfirst question$/);
    expect(first?.attachments).toEqual([ATTACHMENT]);
    expect(second?.text).toBe("second question");
    expect(world.state.queue).toHaveLength(2);

    world.endTurn();
    world.state.queue = [];
    await coordinator.settle(world.context, TURN, completed);
    expect(world.state.created).toEqual([]);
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
    expect(successorSpec({ ...ORIGIN, workspaceId: null, parentAgentId: null }, snapshot)).toEqual({
      provider: "antigravity",
      modeId: undefined,
      thinkingOptionId: undefined,
      creation: {},
      title: "worker",
      background: false,
      parentAgentId: undefined,
      workspaceId: undefined,
      cwd: "/work",
    });
  });
});

describe("isLiveSubagent", () => {
  it("counts every child that is neither closed nor archived", () => {
    expect(isLiveSubagent({ status: "idle", archivedAt: null })).toBe(true);
    expect(isLiveSubagent({ status: "running", archivedAt: undefined })).toBe(true);
    expect(isLiveSubagent({ status: "closed", archivedAt: null })).toBe(false);
    expect(isLiveSubagent({ status: "idle", archivedAt: "2026-12-09T00:00:00Z" })).toBe(false);
  });
});
