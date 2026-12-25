import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentFeed } from "paseo-plugin-core/agents";
import type { PaseoAgentUpdate, PaseoApi } from "paseo-plugin-core/sdk";
import { describe, expect, it } from "vitest";
import { StatusPublisher, type StatusSink } from "../server/status-publisher.ts";
import { StatusStore } from "../server/status-store.ts";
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
  };
  return { sink, calls, statuses };
}

function fakePaseo(initial: Snapshot[] = []) {
  let handler: ((update: PaseoAgentUpdate) => void) | undefined;
  const paseo = {
    agents: {
      list: async () => ({
        entries: initial.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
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

  it("removes its own statuses on stop after pending writes and ignores later updates", async () => {
    const { sink, calls } = recordingSink();
    const publisher = new StatusPublisher(sink, () => {});
    const { paseo, emit } = fakePaseo();
    publisher.equip("a");
    await feed(publisher).start(paseo);
    emit({ kind: "upsert", agent: snapshot("a", 10) });
    await publisher.stop();
    publisher.equip("b");
    emit({ kind: "upsert", agent: snapshot("a", 30) });
    await settle();
    expect(calls).toEqual(["write a equipped", "write a 10", "remove a"]);
  });

  it("keeps another daemon's status files intact when stopping in a shared directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-continuity-shared-"));
    try {
      const directory = path.join(root, "agents");
      const first = new StatusPublisher(new StatusStore(directory), () => {});
      const second = new StatusPublisher(new StatusStore(directory), () => {});
      first.equip("agent-a");
      second.equip("agent-b");
      await settle();
      await writeFile(path.join(directory, "agent-a.pressure.json"), "{}");
      await writeFile(path.join(directory, "agent-b.pressure.json"), "{}");

      await first.stop();

      expect((await readdir(directory)).sort()).toEqual(["agent-b.json", "agent-b.pressure.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("AgentFeed", () => {
  it("listens while the first snapshot is in flight and skips entries it supersedes", async () => {
    const { paseo, emit } = fakePaseo([snapshot("gone", 10), snapshot("alive", 20)]);
    const seen: string[] = [];
    const subject = new AgentFeed([
      (update) =>
        seen.push(update.kind === "remove" ? `removed ${update.agentId}` : update.agent.id),
    ]);
    const starting = subject.start(paseo);
    emit({ kind: "remove", agentId: "gone" });
    emit({ kind: "upsert", agent: snapshot("pending", 5) });
    await starting;
    expect(seen).toEqual(["removed gone", "pending", "alive"]);
    subject.stop();
  });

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

  it("includes background agents and replays later pages without overwriting live updates", async () => {
    const { paseo: working, emit } = fakePaseo([snapshot("a", 10)]);
    const options: unknown[] = [];
    const paseo = {
      agents: {
        list: async (request: unknown) => {
          options.push(request);
          if (options.length === 1) {
            const first = await working.agents.list({ subscribe: {} });
            return { ...first, pageInfo: { hasMore: true, nextCursor: "more" } };
          }
          emit({ kind: "remove", agentId: "gone" });
          return {
            entries: [{ agent: snapshot("gone", 30) }, { agent: snapshot("b", 20) }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        subscribe: working.agents.subscribe,
      },
    } as unknown as PaseoApi;
    const seen: string[] = [];
    const subject = new AgentFeed([
      (update) => {
        if (update.kind === "upsert") seen.push(update.agent.id);
      },
    ]);
    await subject.start(paseo);
    expect(seen).toEqual(["a", "b"]);
    expect(options[0]).toMatchObject({ includeBackground: true, subscribe: {} });
    expect(options[1]).toMatchObject({ includeBackground: true, page: { cursor: "more" } });
    subject.stop();
  });

  it("releases a subscription if a later page fails and can start again", async () => {
    const { paseo: working } = fakePaseo();
    let attempts = 0;
    let released = 0;
    const paseo = {
      agents: {
        list: async () => {
          attempts++;
          if (attempts === 2) throw new Error("failed page");
          return {
            entries: [],
            subscription: {
              release: async () => {
                released++;
              },
            },
            pageInfo: { hasMore: attempts === 1, nextCursor: attempts === 1 ? "more" : null },
          };
        },
        subscribe: working.agents.subscribe,
      },
    } as unknown as PaseoApi;
    const subject = new AgentFeed([]);
    await expect(subject.start(paseo)).rejects.toThrow("failed page");
    expect(released).toBe(1);
    await subject.start(paseo);
    expect(attempts).toBe(3);
    subject.stop();
  });

  it("retries starting after a transient failure on the first agent-list call", async () => {
    const { paseo: working, emit } = fakePaseo([snapshot("a", 10)]);
    let attempts = 0;
    const paseo = {
      agents: {
        list: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("daemon starting");
          return working.agents.list({ subscribe: {} });
        },
        subscribe: working.agents.subscribe,
      },
    } as unknown as PaseoApi;
    const seen: string[] = [];
    const subject = new AgentFeed([(update) => seen.push(update.kind)]);

    await expect(subject.start(paseo)).rejects.toThrow("daemon starting");
    emit({ kind: "remove", agentId: "gone" });
    expect(seen).toEqual([]);
    await subject.start(paseo);
    emit({ kind: "remove", agentId: "a" });
    expect(attempts).toBe(2);
    expect(seen).toEqual(["upsert", "remove"]);
  });

  it("shares one in-flight start across concurrent callers", async () => {
    let listCalls = 0;
    let resolveList!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveList = resolve;
    });
    const { paseo: working } = fakePaseo([snapshot("a", 10)]);
    const paseo = {
      agents: {
        list: async () => {
          listCalls += 1;
          await gate;
          return working.agents.list({ subscribe: {} });
        },
        subscribe: working.agents.subscribe,
      },
    } as unknown as PaseoApi;
    const seen: string[] = [];
    const subject = new AgentFeed([(update) => seen.push(update.kind)]);

    const first = subject.start(paseo);
    const second = subject.start(paseo);
    resolveList();
    await Promise.all([first, second]);
    expect(listCalls).toBe(1);
    expect(seen).toEqual(["upsert"]);
  });

  it("releases the subscription without emitting if stopped while starting", async () => {
    let released = false;
    let resolveList!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveList = resolve;
    });
    const paseo = {
      agents: {
        list: async () => {
          await gate;
          return {
            entries: [{ agent: snapshot("a", 10) }],
            subscription: {
              release: async () => {
                released = true;
              },
            },
          };
        },
        subscribe: () => () => {},
      },
    } as unknown as PaseoApi;
    const seen: string[] = [];
    const subject = new AgentFeed([(update) => seen.push(update.kind)]);

    const starting = subject.start(paseo);
    subject.stop();
    resolveList();
    await starting;
    expect(released).toBe(true);
    expect(seen).toEqual([]);
  });
});
