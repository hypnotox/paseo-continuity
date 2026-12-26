import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { describe, expect, it, vi } from "vitest";
import { AfterTurnCompactor } from "../server/after-turn-compaction.ts";
import { AgentWork } from "../server/agent-work.ts";
import { CompactionCancellations } from "../server/cancellations.ts";
import {
  type CompactionAgent,
  compactTool,
  requestCompaction,
  settleCompaction,
} from "../server/compaction.ts";
import { pendingMetadata, readPending } from "../server/pending.ts";

interface Sent {
  readonly text: string;
  readonly messageId: string | undefined;
}

/** A timeline entry as the fake returns it. */
interface Entry {
  readonly turnId: string;
  readonly item: { readonly type: string; readonly messageId?: string };
}

/** An agent handle that keeps metadata, a queue, the running turn, and a timeline in memory. */
function fakeAgent(options: { onSend?: (agent: FakeAgent) => void } = {}) {
  const state = {
    metadata: {} as Record<string, JsonValue>,
    queue: [] as Sent[],
    held: false,
    activeTurn: { turnId: "turn-1", startedAt: null } as { turnId: string; startedAt: null } | null,
    timeline: [] as Entry[],
  };
  const agent = {
    id: "agent-1",
    archivedAt: null,
    get metadata() {
      return state.metadata;
    },
    get activeTurn() {
      return state.activeTurn;
    },
    refresh: async () => null,
    setMetadata: async (patch: Record<string, JsonValue>) => {
      const next = { ...state.metadata };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      state.metadata = next;
    },
    send: async (text: string, sendOptions?: { messageId?: string }) => {
      state.queue.push({ text, messageId: sendOptions?.messageId });
      options.onSend?.(agent);
    },
    queue: {
      list: async () => ({
        held: state.held,
        items: state.queue.map((sent, index) => ({
          id: sent.messageId ?? `user-${index}`,
          seq: index + 1,
          enqueuedAt: "",
          text: sent.text,
          sender: { kind: "user" as const },
          held: state.held,
          state: "queued" as const,
        })),
      }),
      withdraw: async (messageId: string) => {
        const before = state.queue.length;
        state.queue = state.queue.filter((sent) => sent.messageId !== messageId);
        return before === state.queue.length
          ? { withdrawn: false as const, reason: "not_found" as const }
          : { withdrawn: true as const, item: undefined as never };
      },
    },
    timeline: {
      refetch: async () => ({ entries: state.timeline }),
    },
    state,
  };
  return agent;
}
type FakeAgent = ReturnType<typeof fakeAgent>;

const asAgent = (agent: FakeAgent) => agent as unknown as CompactionAgent;
const live = () => new AbortController().signal;
async function cancel(agent: CompactionAgent, turnId: string, reason: string) {
  const pending = readPending(agent.metadata);
  if (pending?.kind !== "compact") throw new Error("Missing command");
  const cancellations = new CompactionCancellations();
  cancellations.record(agent, pending.messageId, turnId, reason);
  await cancellations.apply(agent);
}
const COMPACT_TURN = "turn-compact";

/** Paseo starts the queued `/compact` as its own turn and records it in the timeline. */
function startCompaction(agent: FakeAgent) {
  const [compact, ...rest] = agent.state.queue;
  agent.state.queue = rest;
  agent.state.activeTurn = { turnId: COMPACT_TURN, startedAt: null };
  const item = { type: "user_message", messageId: compact?.messageId ?? "" };
  agent.state.timeline.push({ turnId: COMPACT_TURN, item });
}

/** The compaction turn produces these items, then ends. */
function endCompaction(agent: FakeAgent, items: readonly string[]) {
  for (const type of items) agent.state.timeline.push({ turnId: COMPACT_TURN, item: { type } });
  agent.state.activeTurn = null;
}

const compactInput = (instructions: string) => ({
  instructions,
  afterCompactMessage: "resume tests",
});

describe("compact_session input", () => {
  it.each(["claude", "antigravity", "opencode", "codex", "omp"])(
    "offers only supported parameters on %s",
    (provider) => {
      const work = new AgentWork();
      const tool = compactTool(provider, new AfterTurnCompactor(work, () => {}), work);
      const guided = provider !== "codex" && provider !== "opencode";
      expect(tool.input.safeParse({ afterCompactMessage: "next step" }).success).toBe(true);
      expect(tool.input.safeParse(compactInput("save plan")).success).toBe(guided);
      expect(tool.input.safeParse({ instructions: "save plan" }).success).toBe(false);
      expect(tool.input.safeParse({ afterCompactMessage: " " }).success).toBe(false);
      expect(tool.input.safeParse(compactInput(" ")).success).toBe(false);
    },
  );
});

/** Requests compaction in the requesting turn, which then ends with `/compact` delivered. */
async function compactionRunning(provider = "claude") {
  const agent = fakeAgent();
  await requestCompaction(
    asAgent(agent),
    provider,
    provider === "opencode"
      ? { afterCompactMessage: "resume tests" }
      : compactInput("keep the plan"),
    live(),
  );
  agent.state.timeline.push({ turnId: "turn-1", item: { type: "tool_call" } });
  startCompaction(agent);
  await settleCompaction(asAgent(agent), "turn-1", new CompactionCancellations());
  return agent;
}

const texts = (agent: FakeAgent) => agent.state.queue.map((sent) => sent.text);

describe("requestCompaction", () => {
  it("queues only /compact, tagged with a plugin message ID", async () => {
    const agent = fakeAgent();
    const result = await requestCompaction(
      asAgent(agent),
      "claude",
      compactInput("keep the plan"),
      live(),
    );
    expect(result.isError).toBeUndefined();
    expect(agent.state.queue).toHaveLength(1);
    expect(agent.state.queue[0]?.text).toBe("/compact keep the plan");
    expect(agent.state.queue[0]?.messageId).toMatch(/^paseo-continuity-compact-/);
  });

  it.each(["claude", "opencode"])(
    "queues a bare command when no summary instructions are supplied on %s",
    async (provider) => {
      const agent = fakeAgent();
      await requestCompaction(
        asAgent(agent),
        provider,
        { afterCompactMessage: "next step" },
        live(),
      );
      expect(texts(agent)).toEqual(["/compact"]);
    },
  );

  it("refuses a second request while the first is queued", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("first"), live());
    const second = await requestCompaction(
      asAgent(agent),
      "claude",
      compactInput("second"),
      live(),
    );
    expect(second.isError).toBe(true);
    expect(agent.state.queue).toHaveLength(1);
  });

  it("does not let a second request overwrite the notes after /compact left the queue", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("first"), live());
    agent.state.queue = [];
    const again = await requestCompaction(asAgent(agent), "claude", compactInput("again"), live());
    expect(again.isError).toBe(true);
    expect(agent.state.queue).toEqual([]);
  });

  it("refuses while a handoff is pending for the running turn", async () => {
    const agent = fakeAgent();
    const handoff = {
      kind: "handoff",
      turnId: "turn-1",
      kickoff: "next",
      userMessageAt: null,
    } as const;
    await agent.setMetadata(pendingMetadata(handoff));
    const result = await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    expect(result.isError).toBe(true);
    expect(agent.state.queue).toEqual([]);
  });

  it("withdraws /compact when the turn was stopped while it was sent", async () => {
    const stop = new AbortController();
    const agent = fakeAgent({ onSend: () => stop.abort() });
    const result = await requestCompaction(
      asAgent(agent),
      "claude",
      compactInput("keep"),
      stop.signal,
    );
    expect(result.isError).toBe(true);
    expect(agent.state.queue).toEqual([]);
    expect(agent.state.metadata).toEqual({});
  });

  it("withdraws its own command if the post-send read fails and leaves other messages alone", async () => {
    const agent = fakeAgent();
    agent.state.queue.push({ text: "peer", messageId: "peer-id" });
    vi.spyOn(agent, "refresh")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("lost reply"));
    await expect(
      requestCompaction(asAgent(agent), "claude", compactInput("keep"), live()),
    ).rejects.toThrow("lost reply");
    expect(texts(agent)).toEqual(["peer"]);
    expect(agent.state.metadata).toEqual({});
  });

  it("never queues a command for an already stopped call", async () => {
    const agent = fakeAgent();
    const send = vi.spyOn(agent, "send");
    const result = await requestCompaction(
      asAgent(agent),
      "claude",
      compactInput("keep"),
      AbortSignal.abort(),
    );
    expect(result.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the notes if dispatch beats withdrawal after a lost reply", async () => {
    const agent = fakeAgent({
      onSend: (target) => {
        if (target.state.queue[0]?.text.startsWith("/compact")) startCompaction(target);
      },
    });
    vi.spyOn(agent, "refresh")
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("lost reply"));
    await expect(
      requestCompaction(asAgent(agent), "claude", compactInput("keep"), live()),
    ).rejects.toThrow("lost reply");
    endCompaction(agent, ["compaction"]);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(texts(agent)).toEqual([expect.stringContaining("resume tests")]);
  });

  it("serializes simultaneous queued compact_session tool calls through AgentWork", async () => {
    const agent = fakeAgent();
    const work = new AgentWork();
    const tool = compactTool("claude", new AfterTurnCompactor(work, () => {}), work);
    const context = {
      agent: { id: "agent-1", provider: "claude" },
      paseo: { agents: { ref: () => agent } },
      signal: live(),
    } as never;
    const [first, second] = await Promise.all([
      tool.execute(compactInput("first"), context),
      tool.execute(compactInput("second"), context),
    ]);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(texts(agent)).toEqual(["/compact first"]);
  });
});

describe("settleCompaction", () => {
  it("waits while /compact is still queued behind the requesting turn", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    agent.state.activeTurn = null;
    await settleCompaction(asAgent(agent), "turn-1", new CompactionCancellations());
    expect(texts(agent)).toEqual(["/compact keep"]);
    expect(agent.state.metadata).not.toEqual({});
  });

  it("waits while the compaction turn that Paseo already started runs", async () => {
    const agent = await compactionRunning();
    expect(agent.state.queue).toEqual([]);
    expect(agent.state.metadata).not.toEqual({});
  });

  it("sends the continue message when the compaction turn only compacted", async () => {
    const agent = await compactionRunning();
    endCompaction(agent, ["assistant_message"]);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(agent.state.queue).toHaveLength(1);
    const [resume] = agent.state.queue;
    expect(resume?.text).toContain('<inserted-context source="paseo-continuity/compact">');
    expect(resume?.text).not.toContain("keep the plan");
    expect(resume?.text).toContain("resume tests");
    expect(resume?.messageId).toMatch(/^paseo-continuity-continue-/);
    expect(agent.state.metadata["paseo-continuity"]).toMatchObject({
      kind: "resume",
      delivery: { messageId: resume?.messageId, accepted: true },
    });
  });

  it("delivers resume notes independently of the summary on OpenCode", async () => {
    const agent = await compactionRunning("opencode");
    endCompaction(agent, []);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(agent.state.queue[0]?.text).toContain("resume tests");
  });

  it.each(["antigravity", "opencode", "claude"])(
    "follows %s compaction despite tool activity or a delivered peer message",
    async (provider) => {
      const agent = await compactionRunning(provider);
      endCompaction(agent, ["reasoning", "tool_call", "assistant_message"]);
      await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
      await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
      expect(texts(agent)).toEqual([expect.stringContaining("resume tests")]);
    },
  );

  it("sends nothing when the compaction turn was stopped", async () => {
    const agent = await compactionRunning();
    endCompaction(agent, []);
    await cancel(asAgent(agent), COMPACT_TURN, "stopped");
    expect(agent.state.queue).toEqual([]);
    expect(agent.state.metadata).toEqual({});
  });

  it("preserves an explicit Stop when the timeline is unavailable", async () => {
    const agent = await compactionRunning();
    endCompaction(agent, []);
    vi.spyOn(agent.timeline, "refetch").mockRejectedValueOnce(new Error("offline"));
    await cancel(asAgent(agent), COMPACT_TURN, "stop");
    expect(agent.state.metadata).toEqual({});
    expect(agent.state.queue).toEqual([]);
  });

  it("preserves queue order and sends resume notes even with a waiting message", async () => {
    const agent = await compactionRunning("opencode");
    agent.state.queue.push({ text: "a user message", messageId: undefined });
    endCompaction(agent, []);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(texts(agent)).toEqual(["a user message", expect.stringContaining("resume tests")]);
  });

  it("steers the resume notes into a turn Paseo already started after compaction", async () => {
    const agent = await compactionRunning();
    endCompaction(agent, []);
    agent.state.activeTurn = { turnId: "turn-user", startedAt: null };
    const send = vi.spyOn(agent, "send");
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(texts(agent)).toEqual([expect.stringContaining("resume tests")]);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("resume tests"), {
      activeTurnBehavior: "steer",
      sourceAgentId: agent.id,
      messageId: expect.stringMatching(/^paseo-continuity-continue-/),
    });
  });

  it("also follows up when a message was steered into the compaction turn", async () => {
    const agent = await compactionRunning();
    agent.state.timeline.push({ turnId: COMPACT_TURN, item: { type: "user_message" } });
    endCompaction(agent, ["assistant_message"]);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(texts(agent)).toEqual([expect.stringContaining("resume tests")]);
  });

  it("waits for the compaction turn's own end when it ended before the requesting turn settled", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    agent.state.timeline.push({ turnId: "turn-1", item: { type: "tool_call" } });
    startCompaction(agent);
    endCompaction(agent, []);
    await settleCompaction(asAgent(agent), "turn-1", new CompactionCancellations());
    expect(agent.state.queue).toEqual([]);
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(agent.state.queue).toHaveLength(1);
    expect(agent.state.metadata["paseo-continuity"]).toMatchObject({ kind: "resume" });
  });

  it("preserves the follow-up when a later turn ends before the compaction hook", async () => {
    const agent = await compactionRunning();
    endCompaction(agent, []);
    agent.state.timeline.push({ turnId: "turn-later", item: { type: "user_message" } });
    await settleCompaction(asAgent(agent), "turn-later", new CompactionCancellations());
    await settleCompaction(asAgent(agent), COMPACT_TURN, new CompactionCancellations());
    expect(texts(agent)).toEqual([expect.stringContaining("resume tests")]);
  });

  it("retains the pending action while a missing command is investigated", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    agent.state.queue = [];
    agent.state.activeTurn = null;
    await settleCompaction(asAgent(agent), "turn-9", new CompactionCancellations());
    expect(agent.state.queue).toEqual([]);
    expect(agent.state.metadata["paseo-continuity"]).toMatchObject({ kind: "compact" });
  });

  it("withdraws /compact when a stop left the queue held", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    agent.state.queue.push({ text: "a user message", messageId: undefined });
    agent.state.held = true;
    await cancel(asAgent(agent), "turn-1", "stopped");
    expect(texts(agent)).toEqual(["a user message"]);
    expect(agent.state.metadata).toEqual({});
  });

  it("keeps /compact when a cancellation released the queue", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", compactInput("keep"), live());
    await cancel(asAgent(agent), "turn-1", "interrupted");
    expect(texts(agent)).toEqual(["/compact keep"]);
    expect(agent.state.metadata).not.toEqual({});
  });

  it("leaves a pending handoff to the handoff coordinator", async () => {
    const agent = fakeAgent();
    const handoff = {
      kind: "handoff",
      turnId: "turn-1",
      kickoff: "next",
      userMessageAt: null,
    } as const;
    await agent.setMetadata(pendingMetadata(handoff));
    await settleCompaction(asAgent(agent), "turn-1", new CompactionCancellations());
    expect(agent.state.metadata).toEqual(pendingMetadata(handoff));
  });
});
