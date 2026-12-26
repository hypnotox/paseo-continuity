import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWork } from "../server/agent-work.ts";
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
    { isFinishing: live },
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
  const resume = (text: string) => queueContinuation(ref, text, work.cancellations);
  const conflict = () => pendingConflict(ref, work.cancellations);
  return {
    monitor,
    api,
    agent,
    resume,
    conflict,
    state,
    work,
    send,
    report,
    live,
    observe,
    advance,
    record,
  };
}

async function peerTurn() {
  const test = fixture();
  const { agent, resume, state } = test;
  state.status = "running";
  state.activeTurn = { turnId: "peer", startedAt: null };
  state.timeline.push({
    turnId: "peer",
    text: "peer prompt",
    messageId: "from-peer",
    senderId: "other",
  });
  const permissions: string[] = [];
  const promote = vi.fn(async () => ({ promoted: true }));
  Object.assign(agent.queue, { promote });
  Object.assign(agent, { pendingPermissions: [] });
  agent.refresh = async () => {
    Object.assign(agent, { pendingPermissions: [...permissions] });
    return null;
  };
  const attempts = vi.spyOn(agent, "send");
  await resume("notes");
  return { ...test, promote, permissions, attempts, id: state.queue[0]?.id ?? "" };
}

describe("action recovery on an agent snapshot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds a queued follow-up after restart and clears it only on a matching transcript row", async () => {
    const { agent, resume, state, observe, advance, send } = fixture();
    await resume("next step");
    const id = state.queue[0]?.id ?? "";
    observe();
    observe();
    await advance(6);
    expect(state.queue).toHaveLength(1);
    expect(readPending(agent.metadata)?.kind).toBe("resume");
    state.queue = [];
    state.timeline.push({ turnId: "t", text: "next step", messageId: id, senderId: agent.id });
    await advance(12);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(state.queue).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries once then alerts the user without a notice that would wake the agent", async () => {
    const { agent, resume, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("offline"));
    await resume("private instructions");
    observe();
    await advance(45);
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(attempts.mock.calls[0]?.[1]).toMatchObject({
      sourceAgentId: agent.id,
      activeTurnBehavior: "steer",
    });
    expect(attempts.mock.calls[1]).toEqual(attempts.mock.calls[0]);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ open: { type: "agent", agentId: agent.id } }),
    );
    expect(JSON.stringify(send.mock.calls)).not.toContain("private instructions");
    expect(readIssue(agent.metadata)?.message).toContain("resume");
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("notifies once on a held queue and clears the problem on eventual delivery", async () => {
    const { agent, resume, state, observe, advance, send } = fixture();
    await resume("resume notes");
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
    state.timeline.push({ turnId: "t", text: "resume notes", messageId: id, senderId: agent.id });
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
    const { agent, resume, observe, state, advance, send, report } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("lost reply"));
    await resume("notes");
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

  it("steers after an out-of-band command when a different turn is already running", async () => {
    const { record, observe, state, advance } = fixture();
    await record("compacting");
    state.timeline.push({ turnId: undefined, text: "/compact", messageId: "command" });
    state.activeTurn = { turnId: "peer", startedAt: null };
    observe();
    await advance(15);
    expect(state.queue.map((x) => x.text)).toEqual([expect.stringContaining("resume tests")]);
    expect(state.queue[0]?.behavior).toBe("steer");
  });

  it("keeps ownership of an accepted but held item when the send response was lost", async () => {
    const { agent, resume, observe, state, advance, send } = fixture();
    const original = agent.send;
    vi.spyOn(agent, "send").mockImplementation(async (text, options) => {
      await original(text, options);
      throw new Error("lost");
    });
    await resume("notes");
    const list = agent.queue.list;
    agent.queue.list = async () => ({ ...(await list()), held: true });
    const writes = vi.spyOn(agent, "setMetadata");
    observe();
    await advance(5);
    expect(readPending(writes.mock.calls[0]?.[0])).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
      retrySteer: false,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(state.queue).toHaveLength(1);
    expect(readPending(agent.metadata)).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
    });
  });

  it.each([true, false])(
    "remembers acceptance through a lost reply, failed save and withdrawal (held %s)",
    async (held) => {
      const { agent, resume, observe, state, advance, send } = fixture();
      const dispatch = agent.send;
      const attempts = vi.spyOn(agent, "send").mockImplementation(async (text, options) => {
        await dispatch(text, options);
        throw new Error("lost reply");
      });
      await resume("notes");
      const list = agent.queue.list;
      agent.queue.list = async () => ({ ...(await list()), held });
      const writes = vi.spyOn(agent, "setMetadata").mockRejectedValue(new Error("offline"));
      observe();
      await advance(5);
      expect(writes).toHaveBeenCalled();
      state.queue = [];
      agent.queue.list = list;
      writes.mockRestore();
      await advance(6);
      expect(readPending(agent.metadata)).toMatchObject({
        kind: "resume",
        delivery: { accepted: true },
        retrySteer: !held,
      });
      await advance(35);
      expect(attempts).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(1);
      expect(readIssue(agent.metadata)?.message).toContain("missing from the transcript");
    },
  );

  it("never recreates a withdrawn message after a successful send but failed acceptance write", async () => {
    const { agent, resume, observe, state, advance, send } = fixture();
    const dispatch = agent.send;
    const attempts = vi.spyOn(agent, "send").mockImplementation(async (text, options) => {
      await dispatch(text, options);
      vi.spyOn(agent, "setMetadata").mockRejectedValueOnce(new Error("offline"));
    });
    await expect(resume("notes")).rejects.toThrow("offline");
    expect(state.queue).toHaveLength(1);
    state.queue = [];
    observe();
    await advance(45);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(state.queue).toHaveLength(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(readIssue(agent.metadata)?.message).toContain("missing from the transcript");
  });

  it("retries a rate-limited alert without repeating the action", async () => {
    const { agent, resume, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    send.mockResolvedValueOnce({ status: "rate_limited" });
    await resume("notes");
    observe();
    await advance(40);
    expect(readIssue(agent.metadata)).toBeDefined();
    await advance(75);
    expect(send).toHaveBeenCalledTimes(2);
    expect(attempts).toHaveBeenCalledTimes(2);
  });

  it("keeps the problem visible and finishes the action even if both notifications fail", async () => {
    const { agent, resume, observe, advance, send } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    send.mockRejectedValue(new Error("notification service unavailable"));
    await resume("notes");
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
    const { agent, resume, conflict, state } = fixture();
    await resume("next step");
    const id = state.queue[0]?.id ?? "";
    state.timeline.push({ turnId: "t", text: "next step", messageId: id, senderId: agent.id });
    expect(await conflict()).toContain("pending");
    state.queue = [];
    expect(await conflict()).toBeUndefined();
    expect(agent.metadata).toEqual({});
  });

  it("does not retry after an explicit Stop between failed attempts", async () => {
    const { agent, resume, monitor, api, observe, advance } = fixture();
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    await resume("next step");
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
    const { agent, monitor, api, resume, state, advance } = fixture();
    const send = agent.send;
    agent.send = async (text, options) => {
      await send(text, options);
      throw new Error("lost");
    };
    await resume("notes");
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
    const { agent, resume, observe, advance, send } = fixture();
    send.mockResolvedValueOnce({ status: "rate_limited" });
    vi.spyOn(agent, "send").mockRejectedValue(new Error("lost reply"));
    await resume("notes");
    vi.spyOn(agent.timeline, "refetch").mockRejectedValue(new Error("timeline outage"));
    observe();
    await advance(120);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("observes a replacement action promptly even while a prior warning is rate-limited", async () => {
    const { agent, resume, monitor, api, observe, advance, send, state } = fixture();
    send.mockResolvedValueOnce({ status: "rate_limited" });
    const attempts = vi.spyOn(agent, "send").mockRejectedValue(new Error("not admitted"));
    await resume("first");
    observe();
    await advance(15);
    expect(readIssue(agent.metadata)?.retryAt).toBeDefined();
    attempts.mockRestore();
    await resume("replacement");
    const [queued] = state.queue;
    state.queue = [];
    state.timeline.push({
      turnId: "replacement",
      messageId: queued?.id ?? "",
      senderId: agent.id,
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
    const { agent, resume, conflict, observe, advance, state, work, send } = fixture();
    await resume("notes");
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
    state.timeline.push({
      turnId: "confirmed",
      text: "notes",
      messageId: message?.id ?? "",
      senderId: agent.id,
    });
    const confirm = work.run(agent.id, () => conflict());
    await advance(1);
    finish();
    await confirm;
    await advance(1);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(readIssue(agent.metadata)).toBeUndefined();
  });

  it("preserves the original queue request when retrying a pre-upgrade resume", async () => {
    const { agent, state, observe, advance } = fixture();
    const id = "paseo-continuity-continue-old";
    await agent.setMetadata({
      "paseo-continuity": {
        kind: "resume",
        delivery: {
          messageId: id,
          text: "legacy",
          startedAt: Date.now(),
          attemptedAt: Date.now(),
          accepted: false,
          attempts: 1,
        },
      },
    });
    const send = vi.spyOn(agent, "send");
    observe();
    await advance(6);
    expect(send).toHaveBeenCalledExactlyOnceWith("legacy", {
      messageId: id,
      activeTurnBehavior: "queue",
    });
    state.queue = [];
    state.timeline.push({ turnId: "t", text: "legacy", messageId: id });
    await advance(6);
    expect(readPending(agent.metadata)).toBeUndefined();
  });

  it("confirms a self steer with a lost reply from its projected row without sending again", async () => {
    const { agent, resume, observe, advance } = fixture();
    const send = vi.spyOn(agent, "send").mockRejectedValue(new Error("lost reply"));
    await resume("continue");
    const id = send.mock.calls[0]?.[1]?.messageId;
    const row = {
      type: "tool_call",
      callId: `paseo-agent-message:${id}`,
      name: "agent_message",
      status: "completed",
      agentMessage: { event: "message", sender: { id: agent.id } },
    };
    const entries = [
      { item: { ...row, name: "agent_finished" } },
      { item: { ...row, status: "running" } },
      { item: { ...row, callId: "paseo-agent-message:unrelated" } },
      { item: { ...row, agentMessage: { event: "message", sender: { id: "other" } } } },
      {
        item: {
          ...row,
          agentMessage: { event: "message", sender: { id: agent.id, serverId: "other" } },
        },
      },
      { item: { ...row, agentMessage: { event: "finished", sender: { id: agent.id } } } },
    ];
    Object.assign(agent.timeline, { refetch: async () => ({ entries }) });
    observe();
    await advance(1);
    expect(readPending(agent.metadata)?.kind).toBe("resume");
    entries.push({ item: row });
    await advance(5);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries a queued steer once during a peer turn and still waits for the exact receipt", async () => {
    const { agent, state, observe, advance, promote, id, attempts, send } = await peerTurn();
    const refetch = vi.spyOn(agent.timeline, "refetch");
    observe();
    await advance(4);
    expect(promote).not.toHaveBeenCalled();
    await advance(3);
    expect(promote).toHaveBeenCalledExactlyOnceWith(id, "steer");
    expect(refetch).toHaveBeenCalledWith({ direction: "tail", limit: 1, wholeTurns: true });
    expect(readPending(agent.metadata)?.kind).toBe("resume");
    state.queue = [];
    await advance(6);
    expect(readPending(agent.metadata)?.kind).toBe("resume");
    state.timeline.push({
      turnId: "replacement",
      text: "notes",
      messageId: id,
      senderId: agent.id,
    });
    await advance(6);
    expect(readPending(agent.metadata)).toBeUndefined();
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("consumes the one promotion before calling Paseo even if the reply is lost and the plugin restarts", async () => {
    const { agent, state, observe, advance, promote, work, attempts } = await peerTurn();
    let snapshot = {};
    promote.mockImplementation(async () => {
      snapshot = structuredClone(agent.metadata);
      throw new Error("lost reply");
    });
    observe();
    await advance(12);
    expect(promote).toHaveBeenCalledTimes(1);
    work.stop();
    state.metadata = snapshot;
    const restart = fixture();
    restart.monitor.watch({ agents: { ref: () => agent } } as unknown as PaseoApi, agent.id);
    await advance(30);
    expect(readPending(agent.metadata)).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
    });
    expect(promote).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveBeenCalledTimes(1);
  });

  it.each([
    "user",
    "mixed",
    "self",
    "unknown",
    "different",
    "autonomous",
    "permission",
    "another prompt",
    "wrong sender",
    "gap",
    "compacting",
  ] as const)("leaves the queued notes alone with %s input or state", async (condition) => {
    const { agent, state, observe, advance, promote, attempts, permissions } = await peerTurn();
    switch (condition) {
      case "user":
        state.timeline = [{ turnId: "peer", text: "question" }];
        break;
      case "mixed":
        state.timeline.push({ turnId: "peer", text: "steered question" });
        break;
      case "self":
        state.timeline = [{ turnId: "peer", text: "me", senderId: agent.id }];
        break;
      case "unknown":
        state.timeline = [];
        break;
      case "different":
        state.activeTurn = { turnId: "new", startedAt: null };
        break;
      case "autonomous":
        state.activeTurn = { turnId: "autonomous-1", startedAt: null };
        state.timeline = [{ turnId: "autonomous-1", text: "peer", senderId: "other" }];
        break;
      case "permission":
        permissions.push("request");
        break;
      case "another prompt":
        state.queue.push({ id: "human", text: "question" });
        break;
      case "wrong sender":
        state.queue = state.queue.map((item) => ({
          ...item,
          sender: { kind: "agent_message", agentId: "other" },
        }));
        break;
      case "gap":
      case "compacting": {
        const refetch = agent.timeline.refetch;
        Object.assign(agent.timeline, {
          refetch: async () => {
            const { entries } = await refetch();
            return condition === "gap"
              ? { entries, gap: true }
              : { entries: [...entries, { turnId: "peer", item: { type: "compaction" } }] };
          },
        });
      }
    }
    observe();
    await advance(20);
    expect(promote).not.toHaveBeenCalled();
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(readPending(agent.metadata)?.kind).toBe("resume");
  });

  it.each(["Stop", "queue hold", "item hold", "hold seen by a tool"] as const)(
    "does not promote after %s even if the queue reopens",
    async (condition) => {
      const { agent, conflict, observe, advance, monitor, api, promote } = await peerTurn();
      const list = agent.queue.list;
      agent.queue.list = async () => ({
        held: condition !== "item hold" && condition !== "Stop",
        items: (await list()).items.map((item) => ({ ...item, held: condition === "item hold" })),
      });
      if (condition === "Stop") await monitor.turnCanceled(api, agent.id, "peer", "stop");
      else if (condition === "hold seen by a tool") await conflict();
      else {
        observe();
        await advance(2);
      }
      agent.queue.list = list;
      observe();
      await advance(15);
      expect(readPending(agent.metadata)?.kind).toBe("resume");
      expect(promote).not.toHaveBeenCalled();
    },
  );

  it.each([
    "Stop",
    "hold",
    "another prompt",
    "permission",
    "turn change",
    "user input",
    "shutdown",
  ] as const)("rechecks for %s while recording the promotion", async (change) => {
    const { agent, state, observe, advance, promote, monitor, api, work, permissions } =
      await peerTurn();
    const save = agent.setMetadata;
    const duringSave = vi.spyOn(agent, "setMetadata").mockImplementationOnce(async (patch) => {
      await save(patch);
      switch (change) {
        case "Stop":
          void monitor.turnCanceled(api, agent.id, "peer", "stop");
          break;
        case "hold": {
          const list = agent.queue.list;
          agent.queue.list = async () => ({ ...(await list()), held: true });
          break;
        }
        case "another prompt":
          state.queue.unshift({ id: "human", text: "question" });
          break;
        case "permission":
          permissions.push("request");
          break;
        case "turn change":
          state.activeTurn = { turnId: "peer2", startedAt: null };
          state.timeline = [{ turnId: "peer2", text: "new peer", senderId: "other" }];
          break;
        case "user input":
          state.timeline.push({ turnId: "peer", text: "steered question" });
          break;
        case "shutdown":
          work.stop();
          break;
      }
    });
    observe();
    await advance(15);
    expect(duringSave).toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
  });

  it("waits while dispatching, then promotes a steer that actually fell back to the queue", async () => {
    const { agent, observe, advance, promote, id } = await peerTurn();
    const list = agent.queue.list;
    agent.queue.list = async () => ({
      held: false,
      items: (await list()).items.map((item) => ({ ...item, state: "dispatching" })),
    });
    observe();
    await advance(12);
    expect(promote).not.toHaveBeenCalled();
    agent.queue.list = list;
    await advance(6);
    expect(promote).toHaveBeenCalledExactlyOnceWith(id, "steer");
  });

  it("skips a retry when a user steers into the same turn during the history read", async () => {
    const { agent, state, observe, advance, promote } = await peerTurn();
    const read = agent.timeline.refetch;
    agent.timeline.refetch = async () => {
      const page = await read();
      state.lastUserMessageAt = "later";
      return page;
    };
    observe();
    await advance(16);
    expect(state.lastUserMessageAt).toBe("later");
    expect(promote).not.toHaveBeenCalled();
  });

  it("refreshes the permission snapshot after checking the peer turn", async () => {
    const { agent, observe, advance, promote, permissions } = await peerTurn();
    const read = agent.timeline.refetch;
    agent.timeline.refetch = async () => {
      const page = await read();
      permissions.push("new");
      return page;
    };
    observe();
    await advance(16);
    expect(permissions.length).toBeGreaterThan(0);
    expect(promote).not.toHaveBeenCalled();
  });

  it("remembers a held resume item observed only at interruption", async () => {
    const { agent, monitor, api, advance, promote } = await peerTurn();
    const list = agent.queue.list;
    agent.queue.list = async () => ({
      held: false,
      items: (await list()).items.map((item) => ({ ...item, held: true })),
    });
    const stopped = monitor.turnCanceled(api, agent.id, "peer", "interrupted");
    agent.queue.list = list;
    await stopped;
    await advance(16);
    expect(promote).not.toHaveBeenCalled();
    expect(readPending(agent.metadata)).toMatchObject({ kind: "resume", retrySteer: false });
  });

  it.each(["monitor", "tool"])(
    "keeps a hold seen by the %s across a metadata outage",
    async (source) => {
      const { agent, conflict, observe, advance, promote } = await peerTurn();
      const list = agent.queue.list;
      agent.queue.list = async () => ({ ...(await list()), held: true });
      const writes = vi
        .spyOn(agent, "setMetadata")
        .mockRejectedValue(new Error("metadata offline"));
      if (source === "tool") await expect(conflict()).rejects.toThrow("metadata offline");
      else {
        observe();
        await advance(2);
      }
      expect(writes).toHaveBeenCalled();
      agent.queue.list = list;
      writes.mockRestore();
      observe();
      await advance(16);
      expect(promote).not.toHaveBeenCalled();
      expect(readPending(agent.metadata)).toMatchObject({ kind: "resume", retrySteer: false });
    },
  );

  it.each([
    { boundary: "untagged plugin row", prior: undefined, epoch: "e", allowed: false },
    { boundary: "same turn", prior: "peer", epoch: "e", allowed: false },
    { boundary: "epoch change", prior: "command", epoch: "new", allowed: false },
    { boundary: "previous turn", prior: "command", epoch: "e", allowed: true },
  ])("checks the row before the peer prompt ($boundary)", async ({ prior, epoch, allowed }) => {
    const { agent, observe, advance, promote } = await peerTurn();
    const tail = await agent.timeline.refetch();
    // A row without an ID can split a whole-turn page after an earlier user prompt.
    const refetch = vi.fn(async ({ direction }: { direction: string }) =>
      direction === "tail"
        ? { ...tail, hasOlder: true, startCursor: { seq: 3, epoch: "e" } }
        : {
            entries: [{ turnId: prior, item: { type: "plugin" } }],
            endCursor: { seq: 2, epoch },
            hasOlder: true,
            hasNewer: true,
          },
    );
    Object.assign(agent.timeline, { refetch });
    observe();
    await advance(15);
    expect(promote).toHaveBeenCalledTimes(allowed ? 1 : 0);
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
