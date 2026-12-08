import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { type CompactionAgent, requestCompaction, settleCompaction } from "../server/compaction.ts";
import { pendingMetadata } from "../server/pending.ts";

interface Sent {
  readonly text: string;
  readonly messageId: string | undefined;
}

/** An agent handle that keeps metadata and a queue in memory. */
function fakeAgent(options: { onSend?: (agent: FakeAgent) => void } = {}) {
  const state = {
    metadata: {} as Record<string, JsonValue>,
    queue: [] as Sent[],
    held: false,
  };
  const agent = {
    get metadata() {
      return state.metadata;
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
    state,
  };
  return agent;
}
type FakeAgent = ReturnType<typeof fakeAgent>;

const asAgent = (agent: FakeAgent) => agent as unknown as CompactionAgent;
const live = () => new AbortController().signal;

describe("requestCompaction", () => {
  it("queues /compact and a tagged continue message with plugin message IDs", async () => {
    const agent = fakeAgent();
    const result = await requestCompaction(asAgent(agent), "claude", "keep the plan", live());
    expect(result.isError).toBeUndefined();
    const [compact, resume] = agent.state.queue;
    expect(compact?.text).toBe("/compact keep the plan");
    expect(compact?.messageId).toMatch(/^paseo-continuity-compact-/);
    expect(resume?.text).toContain('<inserted-context source="paseo-continuity/compact">');
    expect(resume?.text).not.toContain("keep the plan");
    expect(resume?.messageId).toMatch(/^paseo-continuity-continue-/);
  });

  it("carries the instructions for harnesses whose compaction drops them", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "opencode", "keep the plan", live());
    expect(agent.state.queue[1]?.text).toContain("keep the plan");
  });

  it("refuses a second request while the first is queued", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", "first", live());
    const second = await requestCompaction(asAgent(agent), "claude", "second", live());
    expect(second.isError).toBe(true);
    expect(agent.state.queue).toHaveLength(2);
  });

  it("replaces a pending entry whose messages already left the queue", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", "first", live());
    agent.state.queue = [];
    const again = await requestCompaction(asAgent(agent), "claude", "again", live());
    expect(again.isError).toBeUndefined();
    expect(agent.state.queue[0]?.text).toBe("/compact again");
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
    Object.assign(agent, { activeTurn: { turnId: "turn-1", startedAt: null } });
    const result = await requestCompaction(asAgent(agent), "claude", "keep", live());
    expect(result.isError).toBe(true);
    expect(agent.state.queue).toEqual([]);
  });

  it("withdraws its messages when the turn was stopped while they were sent", async () => {
    const stop = new AbortController();
    const agent = fakeAgent({
      onSend: (self) => {
        if (self.state.queue.length === 1) stop.abort();
      },
    });
    const result = await requestCompaction(asAgent(agent), "claude", "keep", stop.signal);
    expect(result.isError).toBe(true);
    expect(agent.state.queue).toEqual([]);
  });
});

describe("settleCompaction", () => {
  it("leaves the queued messages and clears the entry when the turn completed", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", "keep", live());
    await settleCompaction(asAgent(agent), { kind: "completed" });
    expect(agent.state.queue).toHaveLength(2);
    expect(agent.state.metadata).toEqual({});
  });

  it("withdraws the messages when a stop left the queue held", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", "keep", live());
    agent.state.queue.push({ text: "a user message", messageId: undefined });
    agent.state.held = true;
    await settleCompaction(asAgent(agent), { kind: "canceled", reason: "stopped" });
    expect(agent.state.queue.map((sent) => sent.text)).toEqual(["a user message"]);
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
    await settleCompaction(asAgent(agent), { kind: "completed" });
    expect(agent.state.metadata).toEqual(pendingMetadata(handoff));
  });

  it("keeps the messages when a cancellation released the queue", async () => {
    const agent = fakeAgent();
    await requestCompaction(asAgent(agent), "claude", "keep", live());
    await settleCompaction(asAgent(agent), { kind: "canceled", reason: "interrupted" });
    expect(agent.state.queue).toHaveLength(2);
  });
});
