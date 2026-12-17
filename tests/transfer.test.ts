import type { PluginNotifications } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { readIssue } from "../server/notifications.ts";
import type { PaseoAgentHandle, PaseoApi } from "../server/paseo-types.ts";
import {
  beginTransfer,
  checkTransfer,
  readTransfer,
  transferMetadata,
} from "../server/transfer.ts";
import { fakeAgent } from "./fake-agent.ts";

type Row = { turnId: string; item: object };
function fixture() {
  const old = fakeAgent("old"),
    next = fakeAgent("next"),
    latest = fakeAgent("latest");
  old.endTurn();
  next.endTurn();
  latest.endTurn();
  const origin = old.agent as unknown as PaseoAgentHandle;
  const successor = next.agent as unknown as PaseoAgentHandle;
  const registry = new Map([old, next, latest].map(({ agent }) => [agent.id, agent]));
  for (const instance of [old, next, latest])
    Object.defineProperty(instance.agent, "archivedAt", {
      get: () => (instance.state.archived ? "now" : null),
    });
  let children = 0;
  const paseo = {
    agents: {
      ref: (id: string) => registry.get(id),
      list: async () => ({
        entries: Array.from({ length: children }, () => ({ agent: { status: "running" } })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as unknown as PaseoApi;
  const alert = vi
    .fn<PluginNotifications["send"]>()
    .mockResolvedValue({ status: "sent", notificationId: "ok" });
  const issued = () => readIssue(old.state.metadata);
  const rows: Row[] = [];
  const read = vi.fn(async (opts: { cursor?: { seq: number } }) => ({
    entries: rows
      .map((row, index) => ({ ...row, seqStart: index + 1, seqEnd: index + 1 }))
      .slice(opts.cursor?.seq ?? 0),
    endCursor: { epoch: "e", seq: rows.length },
    hasNewer: false,
  }));
  Object.assign(old.agent.timeline, { refetch: read });
  const addPeer = (id = "p1", sender = "another", turnId = "woken") => {
    old.state.archived = false;
    old.state.activeTurn = { turnId, startedAt: null };
    old.state.status = "running";
    rows.push({
      turnId,
      item: {
        type: "tool_call",
        name: "agent_message",
        callId: `paseo-agent-message:${id}`,
        agentMessage: {
          event: "message",
          text: `hello ${id}`,
          sender: { id: sender, serverId: "server" },
        },
      },
    });
  };
  const human = (turnId = "woken") => {
    old.state.archived = false;
    old.state.lastUserMessageAt = "t1";
    rows.push({
      turnId,
      item: { type: "user_message", messageId: "person", text: "new instructions" },
    });
  };
  const signal = new AbortController().signal;
  const begin = () => beginTransfer(origin, successor, "kickoff", { epoch: "e", seq: 0 }, "t0");
  const check = () => checkTransfer(paseo, origin, { send: alert }, signal);
  const received = () => {
    const [item] = next.state.queue;
    if (!item) throw new Error("no kickoff");
    next.state.timeline.push({ turnId: "started", text: item.text, messageId: item.id });
    next.state.queue = [];
    next.state.activeTurn = { turnId: "started", startedAt: null };
    next.state.status = "running";
  };
  const retired = async () => {
    await begin();
    received();
    await check();
    expect(old.state.archived).toBe(true);
  };
  return {
    old,
    next,
    latest,
    begin,
    check,
    received,
    retired,
    alert,
    issued,
    paseo,
    read,
    rows,
    human,
    addPeer,
    setChildren: (n: number) => {
      children = n;
    },
  };
}

describe("handoff ownership", () => {
  it("archives the old agent only once the kickoff left the queue and appears in the transcript", async () => {
    const { old, next, begin, received, check } = fixture();
    await begin();
    expect(next.state.queue[0]?.id).toMatch(/^paseo-continuity-kickoff-/);
    await check();
    expect(old.state.archived).toBe(false);
    const queued = next.state.queue;
    received();
    next.state.queue = queued;
    await check();
    expect(old.state.archived).toBe(false);
    next.state.queue = [];
    await check();
    expect(old.state.archived).toBe(true);
    expect(readTransfer(old.state.metadata)).toMatchObject({
      phase: "retired",
      successorId: "next",
    });
    expect(JSON.stringify(old.state.metadata)).not.toContain("kickoff");
  });

  it("uses the same successor even if the kickoff response was lost", async () => {
    const { begin, next, old, received, check } = fixture();
    const send = next.agent.send;
    const spy = vi.spyOn(next.agent, "send").mockImplementation(async (text, opts) => {
      await send(text, opts);
      throw new Error("offline");
    });
    await begin();
    received();
    await check();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(old.state.archived).toBe(true);
    expect(next.state.archived).toBe(false);
  });

  it("does not archive either agent or send a notice prompt on a held kickoff", async () => {
    const { old, next, begin, check, alert } = fixture();
    await begin();
    const list = next.agent.queue.list;
    next.agent.queue.list = async () => ({ ...(await list()), held: true });
    expect(await check()).toBeGreaterThan(0);
    await check();
    expect(old.state.archived || next.state.archived).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(old.state.queue).toEqual([]);
  });

  it("retries archival once, then warns the user without waking the predecessor", async () => {
    const { old, next, begin, received, check, issued, alert } = fixture();
    old.state.failArchive = true;
    const archive = vi.spyOn(old.agent, "archive");
    await begin();
    received();
    await check();
    await check();
    await check();
    expect(archive).toHaveBeenCalledTimes(2);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(issued()?.message).toContain("archive");
    expect(old.state.queue).toEqual([]);
    expect(next.state.archived).toBe(false);
  });

  it("retries a rate-limited archive warning without retrying the archive again", async () => {
    const { old, begin, received, check, alert } = fixture();
    old.state.failArchive = true;
    const archive = vi.spyOn(old.agent, "archive");
    alert.mockResolvedValueOnce({ status: "rate_limited" });
    await begin();
    received();
    await check();
    await check();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 70000);
    try {
      await check();
    } finally {
      clock.mockRestore();
    }
    expect(alert).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenCalledTimes(2);
  });

  it("allows a new peer wake after a failed archive incident", async () => {
    const { old, next, begin, received, check, addPeer } = fixture();
    old.state.failArchive = true;
    await begin();
    received();
    await check();
    await check();
    old.state.failArchive = false;
    addPeer("new");
    await check();
    expect(next.state.queue.map((x) => x.text)).toEqual(["hello new"]);
    expect(old.state.archived).toBe(true);
  });

  it("retries a transient archive failure", async () => {
    const { old, begin, received, check, alert } = fixture();
    old.state.failArchive = true;
    await begin();
    received();
    await check();
    old.state.failArchive = false;
    await check();
    expect(old.state.archived).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });

  it("leaves a new child and late human input intact after takeover", async () => {
    const { begin, received, old, next, check, setChildren } = fixture();
    await begin();
    received();
    setChildren(1);
    await check();
    expect(old.state.archived).toBe(false);
    expect(next.state.archived).toBe(false);
  });

  it("keeps a prompt arriving during kickoff on the old agent without rolling back the successor", async () => {
    const { begin, received, old, next, check, human, alert } = fixture();
    await begin();
    human();
    received();
    await check();
    expect(old.state.archived || next.state.archived).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(old.state.queue).toEqual([]);
    expect(readTransfer(old.state.metadata)).toBeUndefined();
  });
});

describe("peer messages after transfer", () => {
  it("forwards a peer message received during kickoff with its ID and source before archiving", async () => {
    const { begin, received, old, next, check, addPeer } = fixture();
    await begin();
    addPeer();
    received();
    const send = vi.spyOn(next.agent, "send");
    await check();
    expect(send).toHaveBeenCalledWith(
      "hello p1",
      expect.objectContaining({
        messageId: "p1",
        sourceAgentId: "another",
        sourceAgentServerId: "server",
        activeTurnBehavior: "queue",
      }),
    );
    expect(old.state.archived).toBe(true);
    expect(next.state.archived).toBe(false);
  });

  it("follows a chain to the current successor and archives again without forwarding twice", async () => {
    const { retired, old, next, latest, check, addPeer } = fixture();
    await retired();
    const marker = readTransfer(old.state.metadata);
    if (marker?.phase !== "retired") throw new Error("missing retirement");
    await next.agent.setMetadata(transferMetadata({ ...marker, successorId: "latest" }));
    next.state.archived = true;
    addPeer();
    await check();
    expect(old.state.archived).toBe(true);
    expect(latest.state.queue.map((x) => x.text)).toEqual(["hello p1"]);
    expect(next.state.queue).toEqual([]);
    old.state.archived = false;
    old.endTurn();
    await check();
    expect(old.state.archived).toBe(false);
    expect(latest.state.queue).toHaveLength(1);
  });

  it("keeps historical routing when the middle agent was deliberately reopened", async () => {
    const { retired, old, next, latest, check, addPeer, paseo, alert } = fixture();
    await retired();
    const marker = readTransfer(old.state.metadata);
    if (marker?.phase !== "retired") throw new Error("missing retirement");
    await next.agent.setMetadata(
      transferMetadata({ ...marker, cursor: null, successorId: "latest" }),
    );
    next.state.timeline.push({ turnId: "new-task", text: "human request" });
    await checkTransfer(
      paseo,
      next.agent as unknown as PaseoAgentHandle,
      { send: alert },
      new AbortController().signal,
    );
    expect(readTransfer(next.state.metadata)).toBeUndefined();
    addPeer();
    await check();
    expect(next.state.queue).toEqual([]);
    expect(latest.state.queue.map((x) => x.text)).toEqual(["hello p1"]);
  });

  it("preserves a mixed turn, a queued human prompt and an explicit reopen", async () => {
    for (const mode of ["mixed", "queued", "reopen"]) {
      const { retired, old, next, check, addPeer, human } = fixture();
      await retired();
      if (mode !== "reopen") addPeer();
      if (mode === "queued") old.queues("new request");
      else human();
      await check();
      expect(old.state.archived || next.state.archived).toBe(false);
      expect(next.state.queue).toEqual([]);
    }
  });

  it("remembers a forwarded prefix after a partial failure and another handoff", async () => {
    const { retired, old, next, latest, check, addPeer } = fixture();
    await retired();
    addPeer("first");
    addPeer("second");
    const send = next.agent.send;
    next.agent.send = async (text, options) => {
      if (text === "hello second") throw new Error("offline");
      await send(text, options);
    };
    await expect(check()).rejects.toThrow("offline");
    const marker = readTransfer(old.state.metadata);
    if (marker?.phase !== "retired") throw new Error("missing retirement");
    await next.agent.setMetadata(transferMetadata({ ...marker, successorId: "latest" }));
    await check();
    expect(next.state.queue.map((x) => x.text)).toEqual(["hello first"]);
    expect(latest.state.queue.map((x) => x.text)).toEqual(["hello second"]);
    expect(old.state.archived).toBe(true);
  });

  it("does not resend an already forwarded batch to a newer successor", async () => {
    const { retired, old, next, latest, check, addPeer } = fixture();
    await retired();
    addPeer("first");
    const send = next.agent.send;
    next.agent.send = async (text, options) => {
      await send(text, options);
      addPeer("second");
    };
    await check();
    const marker = readTransfer(old.state.metadata);
    if (marker?.phase !== "retired") throw new Error("missing retirement");
    await next.agent.setMetadata(transferMetadata({ ...marker, successorId: "latest" }));
    await check();
    expect(next.state.queue.map((x) => x.text)).toEqual(["hello first"]);
    expect(latest.state.queue.map((x) => x.text)).toEqual(["hello second"]);
  });

  it("rechecks children that appeared during forwarding", async () => {
    const { retired, old, next, check, addPeer, setChildren } = fixture();
    await retired();
    addPeer();
    const send = next.agent.send;
    next.agent.send = async (text, opts) => {
      await send(text, opts);
      setChildren(1);
    };
    await check();
    expect(old.state.archived).toBe(false);
  });

  it("rechecks for a late steer before archiving", async () => {
    const { retired, old, next, check, addPeer, human } = fixture();
    await retired();
    addPeer();
    const send = next.agent.send;
    next.agent.send = async (text, opts) => {
      await send(text, opts);
      human();
    };
    await check();
    expect(old.state.archived).toBe(false);
    expect(next.state.archived).toBe(false);
  });

  it("does not archive an unknown turn or forward a notification as a peer prompt", async () => {
    const { retired, old, next, check, rows, addPeer } = fixture();
    await retired();
    old.state.archived = false;
    addPeer("update", "other", "unknown");
    rows.push({
      turnId: "unknown",
      item: {
        type: "tool_call",
        name: "agent_finished",
        callId: "paseo-agent-message:notice",
        detail: { type: "plain_text", text: "done" },
      },
    });
    await check();
    expect(next.state.queue).toEqual([]);
    expect(old.state.archived).toBe(false);
  });

  it("does not bounce an update back to its sender", async () => {
    const { retired, old, next, check, addPeer } = fixture();
    await retired();
    addPeer("p", "next");
    await check();
    expect(next.state.queue).toEqual([]);
    expect(old.state.archived).toBe(true);
  });

  it("does not revive an archived final successor or silently lose the peer message", async () => {
    const { retired, old, next, check, addPeer, alert } = fixture();
    await retired();
    next.state.archived = true;
    addPeer();
    await check();
    expect(next.state.queue).toEqual([]);
    expect(old.state.archived).toBe(false);
    expect(alert).toHaveBeenCalledTimes(1);
  });
});
