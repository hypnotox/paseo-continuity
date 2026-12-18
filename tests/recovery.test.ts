import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWork } from "../server/agent-work.ts";
import { CompactionCancellations } from "../server/cancellations.ts";
import { queueContinuation } from "../server/continuation.ts";
import { readIssue } from "../server/notifications.ts";
import type { PaseoAgentHandle, PaseoApi } from "../server/paseo-types.ts";
import { pendingMetadata, readPending } from "../server/pending.ts";
import { ActionRecovery } from "../server/recovery.ts";
import { pendingConflict } from "../server/turn-action.ts";
import { fakeAgent } from "./fake-agent.ts";

function fixture() {
  const { agent, state, endTurn } = fakeAgent();
  endTurn();
  const work = new AgentWork();
  const send = vi.fn<import("@getpaseo/plugin/server").PluginNotifications["send"]>(async () => ({
    status: "sent" as const,
    notificationId: "ok",
  }));
  const report = vi.fn();
  const live = vi.fn(() => false);
  const monitor = new ActionRecovery(
    work,
    report,
    { send },
    { isFinishing: live, cancellations: new CompactionCancellations() },
    { unwatch: vi.fn() },
  );
  const ref = agent as unknown as PaseoAgentHandle;
  const api = { agents: { ref: () => agent } } as unknown as PaseoApi;
  const observe = () => monitor.watch(api, agent.id);
  const advance = (s: number) => vi.advanceTimersByTimeAsync(s * 1000);
  const record = async (kind: "compact" | "compacting") => {
    await agent.setMetadata(
      pendingMetadata({
        kind,
        messageId: "command",
        afterCompactMessage: "resume tests",
        startedAt: Date.now(),
      }),
    );
  };
  return { monitor, api, agent, ref, state, work, send, report, live, observe, advance, record };
}

describe("action recovery on an agent snapshot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds a queued follow-up after restart and clears it only on a matching transcript row", async () => {
    const { agent, ref, state, observe, advance, send } = fixture();
    await queueContinuation(ref, "next step");
    const id = state.queue[0]?.id ?? "";
    observe();
    observe();
    await advance(6);
    expect(state.queue).toHaveLength(1);
    expect(readPending(agent.metadata)?.kind).toBe("resume");
    state.queue = [];
    state.timeline.push({ turnId: "t", text: "next step", messageId: id });
    await advance(12);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(state.queue).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries once then alerts the user without a notice that would wake the agent", async () => {
    const { agent, ref, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("offline"));
    await queueContinuation(ref, "private instructions");
    observe();
    await advance(45);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ open: { type: "agent", agentId: agent.id } }),
    );
    expect(JSON.stringify(send.mock.calls)).not.toContain("private instructions");
    expect(readIssue(agent.metadata)?.message).toContain("resume");
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("notifies once on a held queue and clears the problem on eventual delivery", async () => {
    const { agent, ref, state, observe, advance, send } = fixture();
    await queueContinuation(ref, "resume notes");
    const id = state.queue[0]?.id ?? "";
    const list = agent.queue.list;
    agent.queue.list = async () => ({ ...(await list()), held: true });
    observe();
    await advance(5);
    observe();
    await advance(60);
    expect(send).toHaveBeenCalledTimes(1);
    expect(state.queue).toHaveLength(1);
    expect(readIssue(agent.metadata)?.message).toContain("held");
    agent.queue.list = list;
    state.queue = [];
    state.timeline.push({ turnId: "t", text: "resume notes", messageId: id });
    observe();
    await advance(5);
    expect(agent.metadata).toEqual({});
  });

  it.each(["compact", "compacting"] as const)(
    "recovers a missed %s turn end without replaying the command",
    async (kind) => {
      const { state, live, record, observe, advance } = fixture();
      await record(kind);
      state.timeline.push({ turnId: "t", text: "/compact", messageId: "command" });
      state.activeTurn = { turnId: "t", startedAt: null };
      observe();
      await advance(10);
      expect(state.queue).toEqual([]);
      state.activeTurn = null;
      live.mockReturnValue(true);
      await advance(20);
      expect(state.queue).toEqual([]);
      live.mockReturnValue(false);
      await advance(24);
      expect(state.queue.map((x) => x.text)).toEqual([expect.stringContaining("resume tests")]);
    },
  );

  it("alerts when a disappeared command cannot be verified instead of re-running it", async () => {
    const { record, observe, state, advance, send } = fixture();
    await record("compact");
    observe();
    await advance(120);
    expect(state.queue).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readPending(state.metadata)).toBeUndefined();
  });

  it("does not mistake a failed history read for permission to resend", async () => {
    const { agent, ref, observe, state, advance, send, report } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("lost reply"));
    await queueContinuation(ref, "notes");
    vi.spyOn(agent.timeline, "refetch").mockRejectedValue(new Error("timeline outage"));
    observe();
    await advance(60);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(readPending(state.metadata)?.kind).toBe("resume");
  });

  it("clears a canceled autonomous operation after restart even if the command has no turn ID", async () => {
    const { agent, monitor, api, record, observe, state, advance } = fixture();
    await record("compacting");
    state.timeline.push({ turnId: undefined, text: "/compact", messageId: "command" });
    observe();
    await monitor.turnCanceled(api, agent.id, "autonomous-1", "stop");
    await advance(12);
    expect(state.queue).toEqual([]);
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("queues after an out-of-band command when a different turn is already running", async () => {
    const { record, observe, state, advance } = fixture();
    await record("compacting");
    state.timeline.push({ turnId: undefined, text: "/compact", messageId: "command" });
    state.activeTurn = { turnId: "peer", startedAt: null };
    observe();
    await advance(15);
    expect(state.queue.map((x) => x.text)).toEqual([expect.stringContaining("resume tests")]);
  });

  it("keeps ownership of an accepted but held item when the send response was lost", async () => {
    const { agent, ref, observe, state, advance, send } = fixture();
    const original = agent.send;
    vi.spyOn(agent, "send").mockImplementation(async (text, options) => {
      await original(text, options);
      throw new Error("lost");
    });
    await queueContinuation(ref, "notes");
    const list = agent.queue.list;
    agent.queue.list = async () => ({ ...(await list()), held: true });
    observe();
    await advance(5);
    expect(send).toHaveBeenCalledTimes(1);
    expect(state.queue).toHaveLength(1);
    expect(readPending(agent.metadata)).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
    });
  });

  it("retries a rate-limited alert without repeating the action", async () => {
    const { agent, ref, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    send.mockResolvedValueOnce({ status: "rate_limited" });
    await queueContinuation(ref, "notes");
    observe();
    await advance(40);
    expect(readIssue(agent.metadata)).toBeDefined();
    await advance(75);
    expect(send).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveBeenCalledTimes(2);
  });

  it("keeps the problem visible and finishes the action even if both notifications fail", async () => {
    const { agent, ref, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    send.mockRejectedValue(new Error("notification service unavailable"));
    await queueContinuation(ref, "notes");
    observe();
    await advance(15);
    expect(readIssue(agent.metadata)?.message).toContain("resume");
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    await advance(180);
    expect(send).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(readIssue(agent.metadata)?.message).toContain("resume");
    expect(readIssue(agent.metadata)?.retryAt).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not block a tool called in the confirmed resume turn before the next timer", async () => {
    const { agent, ref, state } = fixture();
    await queueContinuation(ref, "next step");
    const id = state.queue[0]?.id ?? "";
    state.timeline.push({ turnId: "t", text: "next step", messageId: id });
    expect(await pendingConflict(ref)).toContain("pending");
    state.queue = [];
    expect(await pendingConflict(ref)).toBeUndefined();
    expect(agent.metadata).toEqual({});
  });

  it("does not retry after an explicit Stop between failed attempts", async () => {
    const { agent, ref, monitor, api, observe, advance } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    await queueContinuation(ref, "next step");
    observe();
    await monitor.turnCanceled(api, agent.id, "peer-turn", "stop");
    await advance(15);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(agent.metadata).toEqual({});
  });
  it("latches Stop while an inferred completion saves the notes", async () => {
    const { agent, monitor, api, record, observe, state, advance } = fixture();
    await record("compacting");
    state.timeline.push({ turnId: undefined, text: "/compact", messageId: "command" });
    const save = agent.setMetadata;
    let stopped = false;
    agent.setMetadata = async (patch) => {
      await save(patch);
      if (!stopped && readPending(agent.metadata)?.kind === "resume") {
        stopped = true;
        void monitor.turnCanceled(api, agent.id, "autonomous-1", "stop");
      }
    };
    observe();
    await advance(20);
    expect(stopped).toBe(true);
    expect(state.queue).toEqual([]);
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("remembers a Stop across a failed cleanup read", async () => {
    const { agent, monitor, api, record, state, advance } = fixture();
    await record("compacting");
    state.timeline.push({ turnId: undefined, text: "/compact", messageId: "command" });
    vi.spyOn(agent, "refresh").mockRejectedValueOnce(new Error("lost reply"));
    await monitor.turnCanceled(api, agent.id, "autonomous-1", "stop").catch(() => {});
    await advance(15);
    expect(state.queue).toEqual([]);
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("samples a hold at interruption before waiting for the agent after restart", async () => {
    const { agent, monitor, api, record, state, work, advance } = fixture();
    await record("compacting");
    state.timeline.push(
      { turnId: "gap", text: "do not replay" },
      { turnId: undefined, text: "/compact", messageId: "command" },
    );
    let held = true;
    agent.queue.list = async () => ({ held, items: [] });
    let release = () => {};
    void work.run(
      agent.id,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await Promise.resolve();
    const canceled = monitor.turnCanceled(api, agent.id, "gap", "interrupted");
    held = false;
    release();
    await canceled;
    await advance(15);
    expect(state.queue).toEqual([]);
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it.each(["stop", "interrupted"])(
    "remembers a canceled queued command through a failed read (%s)",
    async (reason) => {
      const { agent, monitor, api, record, state, advance } = fixture();
      await record("compact");
      state.timeline.push({ turnId: "compaction", text: "/compact", messageId: "command" });
      vi.spyOn(agent, "refresh").mockRejectedValueOnce(new Error("lost reply"));
      await monitor.turnCanceled(api, agent.id, "compaction", reason).catch(() => {});
      await advance(15);
      expect(state.queue).toEqual([]);
      expect(readPending(agent.metadata)).toBeUndefined();
    },
  );

  it("never applies a delayed Stop from one command to its replacement", async () => {
    const { agent, monitor, api, record } = fixture();
    await record("compact");
    const prior = readPending(agent.metadata);
    if (prior?.kind !== "compact") throw new Error("Missing command");
    await agent.setMetadata(pendingMetadata({ ...prior, messageId: "replacement" }));
    await monitor.turnCanceled(api, agent.id, "old", "stop", prior);
    expect(readPending(agent.metadata)).toMatchObject({ messageId: "replacement" });
  });

  it("recovers a user interruption that arrives after restart", async () => {
    const { agent, monitor, api, record, state, advance } = fixture();
    await record("compacting");
    state.timeline.push(
      { turnId: "gap", text: "user prompt" },
      { turnId: undefined, text: "/compact", messageId: "command" },
    );
    await monitor.turnCanceled(api, agent.id, "gap", "interrupted");
    await advance(15);
    expect(state.queue[0]?.text).toContain("user prompt");
  });

  it("retains a held receipt even across Stop after a lost response", async () => {
    const { agent, monitor, api, ref, state, advance } = fixture();
    const send = agent.send;
    agent.send = async (text, options) => {
      await send(text, options);
      throw new Error("lost");
    };
    await queueContinuation(ref, "notes");
    const list = agent.queue.list;
    agent.queue.list = async () => ({ ...(await list()), held: true });
    await monitor.turnCanceled(api, agent.id, "turn1", "stop");
    await advance(10);
    expect(readPending(agent.metadata)).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
    });
    expect(state.queue).toHaveLength(1);
  });

  it("retries a rate-limited warning independently of the timeline outage", async () => {
    const { agent, ref, observe, advance, send } = fixture();
    send.mockResolvedValueOnce({ status: "rate_limited" });
    vi.spyOn(agent, "send").mockRejectedValue(new Error("lost reply"));
    await queueContinuation(ref, "notes");
    vi.spyOn(agent.timeline, "refetch").mockRejectedValue(new Error("timeline outage"));
    observe();
    await advance(120);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("observes a replacement action promptly even while a prior warning is rate-limited", async () => {
    const { agent, ref, monitor, api, observe, advance, send, state } = fixture();
    send.mockResolvedValueOnce({ status: "rate_limited" });
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    await queueContinuation(ref, "first");
    observe();
    await advance(15);
    expect(readIssue(agent.metadata)?.retryAt).toBeDefined();
    attempts.mockRestore();
    await queueContinuation(ref, "replacement");
    const [queued] = state.queue;
    state.queue = [];
    state.timeline.push({
      turnId: "replacement",
      messageId: queued?.id ?? "",
      text: "replacement",
    });
    monitor.watch(api, agent.id, 0);
    await advance(3);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(readIssue(agent.metadata)).toBeUndefined();
    await advance(90);
    expect(send).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("serializes the final check warning with confirmation of the same receipt", async () => {
    const { agent, ref, observe, advance, state, work, send } = fixture();
    await queueContinuation(ref, "notes");
    const [message] = state.queue;
    state.queue = [];
    const failed = vi.spyOn(agent.timeline, "refetch").mockRejectedValue(new Error("outage"));
    let finish!: () => void;
    const sending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    send.mockImplementationOnce(async () => {
      await sending;
      return { status: "sent", notificationId: "delayed" };
    });
    observe();
    await advance(12);
    expect(send).toHaveBeenCalledTimes(1);
    failed.mockRestore();
    state.timeline.push({ turnId: "confirmed", text: "notes", messageId: message?.id ?? "" });
    const confirm = work.run(agent.id, () => pendingConflict(ref));
    await advance(1);
    finish();
    await confirm;
    await advance(1);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(readIssue(agent.metadata)).toBeUndefined();
  });

  it("cancels its timers on shutdown", async () => {
    const { record, observe, advance, state, work } = fixture();
    await record("compacting");
    observe();
    work.stop();
    expect(vi.getTimerCount()).toBe(0);
    await advance(60);
    expect(state.queue).toEqual([]);
  });
});
