import type { PaseoAgentUpdate, PaseoApi } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { AgentFeed } from "../server/agent-feed.ts";
import { StatusPublisher, type StatusSink } from "../server/status-publisher.ts";
import type { AgentStatus } from "../shared/status.ts";

type Snapshot = Extract<PaseoAgentUpdate, { kind: "upsert" }>["agent"];

function recordingSink() {
  const calls: string[] = [];
  const statuses = new Map<string, AgentStatus>();
  const sink: StatusSink = {
    write: async (status) => {
      calls.push(`write ${status.agentId} ${status.usage?.usedTokens ?? "equipped"}`);
      statuses.set(status.agentId, status);
    },
    remove: async (agentId) => {
      calls.push(`remove ${agentId}`);
      statuses.delete(agentId);
    },
    clear: async () => {
      calls.push("clear");
      statuses.clear();
    },
  };
  return { sink, calls, statuses };
}

function fakePaseo(initial: Snapshot[] = []) {
  let handler: ((update: PaseoAgentUpdate) => void) | undefined;
  const paseo = {
    agents: {
      list: async () => ({
        entries: initial.map((agent) => ({ agent })),
        subscription: { release: async () => {} },
      }),
      subscribe: (next: (update: PaseoAgentUpdate) => void) => {
        handler = next;
        return () => {
          handler = undefined;
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, emit: (update: PaseoAgentUpdate) => handler?.(update) };
}

const snapshot = (id: string, used: number | undefined, extra: Partial<Snapshot> = {}) =>
  ({
    id,
    status: "running",
    archivedAt: null,
    lastUsage:
      used === undefined
        ? undefined
        : { contextWindowUsedTokens: used, contextWindowMaxTokens: 1000 },
    ...extra,
  }) as unknown as Snapshot;

const feed = (publisher: StatusPublisher) => new AgentFeed([(update) => publisher.apply(update)]);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("StatusPublisher", () => {
  it("publishes only agents opened with the tools, and only changed usage", async () => {
    const { sink, calls } = recordingSink();
    const publisher = new StatusPublisher(sink, () => {});
    const { paseo, emit } = fakePaseo();
    publisher.equip("with-tools");
    await feed(publisher).start(paseo);
    emit({ kind: "upsert", agent: snapshot("with-tools", 10) });
    emit({ kind: "upsert", agent: snapshot("with-tools", 10, { title: "renamed" }) });
    emit({ kind: "upsert", agent: snapshot("without-tools", 10) });
    emit({ kind: "upsert", agent: snapshot("with-tools", 20) });
    await settle();
    expect(calls).toEqual([
      "write with-tools equipped",
      "write with-tools 10",
      "write with-tools 20",
    ]);
  });

  it("publishes an agent with the tools before Paseo reports its usage", async () => {
    const { sink, statuses } = recordingSink();
    const publisher = new StatusPublisher(sink, () => {});
    publisher.equip("a");
    publisher.equip("a");
    await settle();
    expect([...statuses.values()]).toEqual([{ agentId: "a", usage: undefined }]);
  });

  it("removes a status when the agent is archived", async () => {
    const { sink, statuses } = recordingSink();
    const publisher = new StatusPublisher(sink, () => {});
    const { paseo, emit } = fakePaseo([snapshot("a", 10), snapshot("b", 10)]);
    publisher.equip("a");
    publisher.equip("b");
    await feed(publisher).start(paseo);
    await settle();
    expect([...statuses.keys()].sort()).toEqual(["a", "b"]);
    emit({ kind: "upsert", agent: snapshot("a", 10, { archivedAt: "2026-12-08T00:00:00Z" }) });
    await settle();
    expect([...statuses.keys()]).toEqual(["b"]);
  });

  it("clears everything on stop after pending writes and ignores later updates", async () => {
    const { sink, calls } = recordingSink();
    const publisher = new StatusPublisher(sink, () => {});
    const { paseo, emit } = fakePaseo();
    publisher.equip("a");
    await feed(publisher).start(paseo);
    emit({ kind: "upsert", agent: snapshot("a", 10) });
    await publisher.stop();
    emit({ kind: "upsert", agent: snapshot("a", 30) });
    await settle();
    expect(calls).toEqual(["write a equipped", "write a 10", "clear"]);
  });
});

describe("AgentFeed", () => {
  it("replays known agents, forwards updates once started, and stops forwarding on stop", async () => {
    const { paseo, emit } = fakePaseo([snapshot("a", 10)]);
    const seen: string[] = [];
    const subject = new AgentFeed([(update) => seen.push(update.kind)]);
    await subject.start(paseo);
    await subject.start(paseo);
    emit({ kind: "remove", agentId: "a" });
    subject.stop();
    emit({ kind: "remove", agentId: "a" });
    expect(seen).toEqual(["upsert", "remove"]);
  });
});
