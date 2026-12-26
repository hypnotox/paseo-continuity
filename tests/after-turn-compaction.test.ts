import { describe, expect, it } from "vitest";
import {
  type AfterTurnCompactionContext,
  AfterTurnCompactor,
} from "../server/after-turn-compaction.ts";
import { AgentWork } from "../server/agent-work.ts";
import { drain, fakeAgent, report, TURN } from "./fake-agent.ts";

const PENDING = "paseo-continuity";
const COMPACTION_TURN = "autonomous-1";
const completed = { kind: "completed" } as const;
const live = () => new AbortController().signal;

/** An after-turn compaction agent; pauses for polling return at once, the compaction timeout never elapses. */
function fakeAfterTurn(
  provider: "codex" | "omp" = "codex",
  onError: (error: unknown) => void = report,
) {
  const fake = fakeAgent();
  const work = new AgentWork();
  const compactor = new AfterTurnCompactor(work, onError);
  const context = {
    provider,
    agent: fake.agent,
    pause: (ms: number, signal?: AbortSignal) =>
      ms > 60_000
        ? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()))
        : Promise.resolve(),
  } as unknown as AfterTurnCompactionContext;
  /** Paseo reports a turn end to the plugin's hook. */
  const turnEnds = (turnId: string, outcome: Parameters<AgentWork["turnEnded"]>[1]["outcome"]) =>
    work.turnEnded(fake.agent.id, { turnId, outcome });
  const texts = () => fake.state.queue.map((item) => item.text);
  return { ...fake, work, compactor, context, turnEnds, texts };
}

const fakeCodex = () => fakeAfterTurn("codex");

async function requested(codex: ReturnType<typeof fakeAfterTurn>, instructions?: string) {
  const result = await codex.compactor.request(
    codex.context,
    { afterCompactMessage: "resume tests", instructions },
    live(),
  );
  expect(result.isError).toBeUndefined();
}

describe("AfterTurnCompactor.request", () => {
  it.each(["omp", "codex"] as const)(
    "keeps in-flight 0.2.x instructions in their original role on %s",
    async (provider) => {
      const harness = fakeAfterTurn(provider);
      harness.state.metadata[PENDING] = {
        kind: "compact-after-turn",
        turnId: TURN,
        userMessageAt: "t0",
        instructions: "keep the plan",
      };
      harness.endTurn();
      const settled = harness.compactor.settle(harness.context, TURN, completed);
      await drain();
      if (provider === "codex") harness.turnEnds(COMPACTION_TURN, completed);
      await settled;
      const [command, followUp] = harness.texts();
      expect(command).toBe(provider === "omp" ? "/compact keep the plan" : "/compact");
      expect(followUp).toContain("You requested compaction");
      expect(followUp?.includes("keep the plan")).toBe(provider === "codex");
    },
  );

  it("records the compaction for the running turn without queuing anything", async () => {
    const codex = fakeCodex();
    await requested(codex);
    expect(codex.state.metadata[PENDING]).toEqual({
      kind: "compact-after-turn",
      turnId: TURN,
      instructions: null,
      afterCompactMessage: "resume tests",
      userMessageAt: "t0",
    });
    expect(codex.state.queue).toEqual([]);
  });

  it("cannot execute a request if both confirmation and cleanup lose their connection", async () => {
    const omp = fakeAfterTurn("omp");
    let reads = 0;
    Object.assign(omp.agent, {
      refresh: async () => {
        if ([2, 3].includes(++reads)) throw new Error("offline");
      },
    });
    await expect(
      omp.compactor.request(omp.context, { afterCompactMessage: "notes" }, live()),
    ).rejects.toThrow("offline");
    omp.endTurn();
    await omp.compactor.settle(omp.context, TURN, completed);
    expect(omp.texts()).toEqual([]);
  });

  it("refuses a second request in the same turn", async () => {
    const codex = fakeCodex();
    await requested(codex);
    const again = await codex.compactor.request(
      codex.context,
      { afterCompactMessage: "again" },
      live(),
    );
    expect(again.isError).toBe(true);
  });

  it("refuses a simultaneous second request and keeps the first instructions", async () => {
    const codex = fakeCodex();
    const [first, second] = await Promise.all([
      codex.compactor.request(codex.context, { afterCompactMessage: "first" }, live()),
      codex.compactor.request(codex.context, { afterCompactMessage: "second" }, live()),
    ]);
    expect(first.isError).toBeUndefined();
    expect(second.isError).toBe(true);
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "compact-after-turn",
      afterCompactMessage: "first",
    });
  });

  it("cannot execute a request rejected during confirmation", async () => {
    const codex = fakeCodex();
    let reads = 0;
    Object.assign(codex.context.agent, {
      refresh: async () => {
        if (++reads === 2) throw new Error("confirmation failed");
      },
    });
    await expect(
      codex.compactor.request(codex.context, { afterCompactMessage: "next" }, live()),
    ).rejects.toThrow("confirmation failed");
    expect(codex.state.metadata[PENDING]).toBeUndefined();
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.texts()).toEqual([]);
  });

  it("refuses when the turn was stopped during the call", async () => {
    const codex = fakeCodex();
    const stop = new AbortController();
    stop.abort();
    const result = await codex.compactor.request(
      codex.context,
      { afterCompactMessage: "x" },
      stop.signal,
    );
    expect(result.isError).toBe(true);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });
});

describe("AfterTurnCompactor.settle (Codex)", () => {
  it("sends /compact once quiet and the continue message after the compaction turn", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    expect(codex.texts()).toEqual(["/compact"]);
    expect(codex.state.queue[0]?.behavior).toBe("interrupt");
    expect(codex.state.metadata[PENDING]).toMatchObject({ kind: "compacting" });
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    const continued = codex.texts()[1] ?? "";
    expect(continued).toMatch(/^<inserted-context source="paseo-continuity\/compact">/);
    expect(continued).toContain("resume tests");
  });

  it("sends a user message that compaction canceled again after the continue notice", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.state.timeline = [
      { turnId: TURN, text: "the earlier request" },
      { turnId: "user-turn", text: "please also check the logs", images: [{}] },
      { turnId: undefined, text: "/compact", messageId: "paseo-continuity-compact-1" },
    ];
    codex.turnEnds("user-turn", { kind: "canceled", reason: "interrupted" });
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    const continued = codex.texts()[1] ?? "";
    expect(continued).toContain("resume tests");
    expect(continued).toContain("images could not be sent again");
    expect(continued.endsWith("please also check the logs")).toBe(true);
    expect(continued).not.toContain("the earlier request");
  });

  it.each([
    { reason: "stop", held: false },
    { reason: "interrupted", held: true },
  ])(
    "respects a stopped user turn during compaction ($reason, held=$held)",
    async ({ reason, held }) => {
      const codex = fakeCodex();
      await requested(codex);
      codex.endTurn();
      const settled = codex.compactor.settle(codex.context, TURN, completed);
      await drain();
      codex.state.timeline = [{ turnId: "user-turn", text: "do not replay" }];
      codex.agent.queue.list = async () => ({ held, items: [] });
      codex.turnEnds("user-turn", { kind: "canceled", reason });
      codex.turnEnds(COMPACTION_TURN, completed);
      await settled;
      expect(codex.texts()).toEqual(["/compact"]);
    },
  );

  it("remembers a hold observed at interruption even if another prompt reopens the queue", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    let held = true;
    codex.agent.queue.list = async () => ({ held, items: [] });
    codex.turnEnds("user-turn", { kind: "canceled", reason: "interrupted" });
    await drain();
    held = false;
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.texts()).toEqual(["/compact"]);
  });

  it.each(["stop", "interrupted"])(
    "does not resume after a late cancellation during recovery (%s)",
    async (reason) => {
      const codex = fakeCodex();
      await requested(codex);
      codex.endTurn();
      const settled = codex.compactor.settle(codex.context, TURN, completed);
      await drain();
      const read = codex.agent.timeline.refetch;
      codex.agent.timeline.refetch = async () => {
        await drain();
        codex.agent.queue.list = async () => ({ held: true, items: [] });
        codex.turnEnds("next-turn", { kind: "canceled", reason });
        await drain();
        codex.agent.queue.list = async () => ({ held: false, items: [] });
        return read();
      };
      codex.turnEnds("user-turn", { kind: "canceled", reason: "interrupted" });
      codex.turnEnds(COMPACTION_TURN, completed);
      await settled;
      expect(codex.texts()).toEqual(["/compact"]);
    },
  );

  it("cancels with a notice after a message the turn end already delivered", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.queues("a question");
    codex.endTurn({ deliver: true });
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.texts()).toHaveLength(1);
    expect(codex.texts()[0]).toContain(
      "compaction you requested with compact_session was canceled",
    );
    expect(codex.texts()).not.toContain("/compact");
  });

  it("leaves a waiting message untouched and queues the notice after it", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.queues("a question");
    const originalId = codex.state.queue[0]?.id;
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.state.queue).toHaveLength(2);
    expect(codex.state.queue[0]?.id).toBe(originalId);
    expect(codex.state.queue[0]?.text).toBe("a question");
    expect(codex.state.queue[1]?.id).toMatch(/^paseo-continuity-notice-/);
    expect(codex.state.queue[1]?.text).toContain("canceled");
  });

  it("cancels with a notice when user input was steered into the requesting turn", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.state.lastUserMessageAt = "t1";
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.texts()).toHaveLength(1);
    expect(codex.texts()[0]).toContain("messages reached you");
  });

  it("tells the agent when /compact could not be sent", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const send = codex.agent.send;
    Object.assign(codex.agent, {
      send: async (text: string, options?: object) => {
        if (text === "/compact") throw new Error("daemon gone");
        return send(text, options);
      },
    });
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.texts()).toHaveLength(1);
    expect(codex.texts()[0]).toContain("daemon gone");
  });

  it("does not wake a stopped agent to tell it the request was canceled", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, { kind: "canceled", reason: "stop" });
    expect(codex.texts()).toEqual([]);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });

  it("steers into a peer turn that won the race and retains the pending receipt", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.state.queue = [];
    codex.state.activeTurn = { turnId: "peer", startedAt: null };
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.state.queue).toEqual([
      expect.objectContaining({
        text: expect.stringContaining("resume tests"),
        behavior: "steer",
        sender: { kind: "agent_message", agentId: codex.agent.id },
      }),
    ]);
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "resume",
      delivery: { messageId: codex.state.queue[0]?.id, accepted: true },
    });
  });

  it("keeps notes out of a still-running autonomous compaction at the timeout", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    codex.context.pause = async (ms) => {
      if (ms > 60_000) codex.state.activeTurn = { turnId: COMPACTION_TURN, startedAt: null };
    };
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.state.queue[1]?.behavior).toBe("queue");
    expect(codex.state.queue[1]?.sender).toBeUndefined();
  });

  it("remembers a pending resume until the transcript confirms it, including with a peer queued", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.queues("from a peer");
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.texts()).toEqual([
      "/compact",
      "from a peer",
      expect.stringContaining("resume tests"),
    ]);
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "resume",
      delivery: { messageId: codex.state.queue.at(-1)?.id, accepted: true },
    });
  });

  it("does not revive a stopped compaction when looking up the queue would fail", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.agent.queue.list = async () => {
      throw new Error("offline");
    };
    codex.turnEnds(COMPACTION_TURN, { kind: "canceled", reason: "stop" });
    await settled;
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });

  it("honors Stop while saving the resume message", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    const save = codex.agent.setMetadata;
    codex.agent.setMetadata = async (patch) => {
      await save(patch);
      if (patch[PENDING]) codex.turnEnds("next-turn", { kind: "canceled", reason: "stop" });
    };
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.texts()).toEqual(["/compact"]);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });

  it("preserves interrupted text after a transient queue lookup error", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.state.timeline = [{ turnId: "gap", text: "recover this input" }];
    const list = codex.agent.queue.list;
    let attempts = 0;
    codex.agent.queue.list = async () => {
      if (!attempts++) throw new Error("offline");
      return list();
    };
    codex.turnEnds("gap", { kind: "canceled", reason: "interrupted" });
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.texts()[1]).toContain("recover this input");
  });

  it("keeps an interrupted prompt through a failed metadata write", async () => {
    const errors: unknown[] = [];
    const codex = fakeAfterTurn("codex", (error) => errors.push(error));
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.state.timeline = [{ turnId: "gap", text: "recover this input" }];
    const save = codex.agent.setMetadata;
    let failed = false;
    codex.agent.setMetadata = async (patch) => {
      if (!failed && JSON.stringify(patch).includes('"interrupted"')) {
        failed = true;
        throw new Error("offline");
      }
      await save(patch);
    };
    codex.turnEnds("gap", { kind: "canceled", reason: "interrupted" });
    await drain();
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(failed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(codex.texts()[1]).toContain("recover this input");
  });

  it("saves an interrupted turn ID across restart and retries a transient read error", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.state.timeline = [{ turnId: "gap", text: "recover this input" }];
    const read = codex.agent.timeline.refetch;
    let attempts = 0;
    codex.agent.timeline.refetch = async () => {
      if (!attempts++) throw new Error("offline");
      return read();
    };
    codex.turnEnds("gap", { kind: "canceled", reason: "interrupted" });
    await drain();
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "compacting",
      interrupted: ["gap"],
    });
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    expect(codex.texts()[1]).toContain("recover this input");
  });

  it("sends nothing more when the compaction turn itself was stopped", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.turnEnds(COMPACTION_TURN, { kind: "canceled", reason: "stop" });
    await settled;
    expect(codex.texts()).toEqual(["/compact"]);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });

  it("preserves the request for a warning if the plugin stops while waiting for quiet", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.state.activeTurn = null;
    const context = {
      ...codex.context,
      pause: async () => {
        codex.work.stop();
        codex.state.status = "idle";
      },
    };
    await codex.compactor.settle(context, TURN, completed);
    expect(codex.texts()).toEqual([]);
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "compact-after-turn",
      turnId: TURN,
    });
  });

  it("sends nothing more when the plugin stops during compaction", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    codex.work.stop();
    await settled;
    expect(codex.texts()).toEqual(["/compact"]);
    expect(codex.state.metadata[PENDING]).toMatchObject({
      kind: "compacting",
      afterCompactMessage: "resume tests",
    });
  });

  it("releases the Codex turn listener if startup and reconciliation both fail", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    codex.agent.send = async () => {
      throw new Error("send failed");
    };
    codex.agent.timeline.refetch = async () => {
      throw new Error("read failed");
    };
    await expect(codex.compactor.settle(codex.context, TURN, completed)).rejects.toThrow(
      "read failed",
    );
    codex.turnEnds("unrelated", { kind: "canceled", reason: "stop" });
    await drain();
    expect(codex.state.metadata[PENDING]).toMatchObject({ kind: "compacting" });
  });

  it("keeps an entry whose turn still runs and clears a stale one with a notice", async () => {
    const codex = fakeCodex();
    await requested(codex);
    await codex.compactor.settle(codex.context, "turn-0", completed);
    expect(codex.state.metadata[PENDING]).toBeDefined();
    codex.state.activeTurn = { turnId: "turn-2", startedAt: null };
    await codex.compactor.settle(codex.context, "turn-0", completed);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
    expect(codex.texts()[0]).toContain("missed the end of the turn");
  });
});

describe("AfterTurnCompactor.settle (omp)", () => {
  it("sends /compact with instructions once quiet, then steers the notes without repeating them", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp, "preserve the decision");
    omp.endTurn();
    await omp.compactor.settle(omp.context, TURN, completed);
    expect(omp.texts()).toHaveLength(2);
    expect(omp.texts()[0]).toBe("/compact preserve the decision");
    expect(omp.state.queue[0]?.behavior).toBe("interrupt");
    const continued = omp.texts()[1] ?? "";
    expect(continued).toMatch(/^<inserted-context source="paseo-continuity\/compact">/);
    expect(continued).not.toContain("preserve the decision");
    expect(continued).toContain("resume tests");
    expect(omp.state.queue[1]).toMatchObject({
      behavior: "steer",
      sender: { kind: "agent_message", agentId: omp.agent.id },
    });
    expect(omp.state.metadata[PENDING]).toMatchObject({
      kind: "resume",
      delivery: { accepted: true },
    });
  });

  it("cancels with a notice when a message was steered into the requesting turn", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.state.lastUserMessageAt = "t1";
    omp.endTurn();
    await omp.compactor.settle(omp.context, TURN, completed);
    expect(omp.texts()).toHaveLength(1);
    expect(omp.texts()[0]).toContain("canceled");
  });

  it("notifies the agent when sending /compact fails and skips the continue message", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.endTurn();
    const originalSend = omp.agent.send;
    let first = true;
    omp.agent.send = (text, options) => {
      if (first) {
        first = false;
        return Promise.reject(new Error("omp rpc down"));
      }
      return originalSend(text, options);
    };
    await omp.compactor.settle(omp.context, TURN, completed);
    expect(omp.texts()).toHaveLength(1);
    expect(omp.texts()[0]).toContain("omp rpc down");
  });

  it("sends nothing when the plugin stops during the quiet wait", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.state.activeTurn = null;
    const context = {
      ...omp.context,
      pause: async () => {
        omp.work.stop();
        omp.state.status = "idle";
      },
    };
    await omp.compactor.settle(context, TURN, completed);
    expect(omp.texts()).toEqual([]);
  });

  it("remembers Stop while omp is still sending the notes outside the work chain", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.endTurn();
    const send = omp.agent.send;
    omp.agent.send = async (text, options) => {
      await send(text, options);
      if (options?.sourceAgentId) omp.turnEnds("peer", { kind: "canceled", reason: "stop" });
    };
    await omp.compactor.settle(omp.context, TURN, completed);
    expect(omp.state.metadata[PENDING]).toMatchObject({
      kind: "resume",
      retrySteer: false,
      delivery: { accepted: true },
    });
  });

  it("keeps ownership of an omp delivery until its send has finished", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.endTurn();
    let release = () => {};
    const reply = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = omp.agent.send;
    omp.agent.send = async (text, options) => {
      if (!options?.messageId?.startsWith("paseo-continuity-continue-")) return send(text, options);
      omp.state.queue = [];
      omp.state.timeline.push({
        turnId: "next",
        text,
        messageId: options.messageId,
        senderId: omp.agent.id,
      });
      omp.state.activeTurn = { turnId: "next", startedAt: null };
      omp.state.status = "running";
      await reply;
    };
    const previous = omp.compactor.settle(omp.context, TURN, completed);
    await drain();
    const update = await omp.compactor.request(
      omp.context,
      { afterCompactMessage: "new work" },
      live(),
    );
    release();
    await previous;
    expect(update.isError).toBe(true);
    await requested(omp);
    expect(omp.state.metadata[PENDING]).toMatchObject({
      kind: "compact-after-turn",
      turnId: "next",
    });
  });

  it("releases the agent task chain before sending the continue message", async () => {
    const omp = fakeAfterTurn("omp");
    await requested(omp);
    omp.endTurn();
    const originalSend = omp.agent.send;
    let releaseContinue: () => void = () => {};
    let sends = 0;
    omp.agent.send = (text, options) => {
      sends += 1;
      if (sends === 2) {
        return new Promise((resolve) => {
          releaseContinue = () => resolve(originalSend(text, options));
        });
      }
      return originalSend(text, options);
    };
    const settled = omp.compactor.settle(omp.context, TURN, completed);
    await drain();
    let ranWhileContinueBlocked = false;
    await omp.work.run(omp.agent.id, async () => {
      ranWhileContinueBlocked = true;
    });
    expect(ranWhileContinueBlocked).toBe(true);
    releaseContinue();
    await settled;
    expect(omp.texts()).toHaveLength(2);
  });
});
