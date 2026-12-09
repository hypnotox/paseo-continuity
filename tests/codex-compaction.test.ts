import { describe, expect, it } from "vitest";
import { AgentWork } from "../server/agent-work.ts";
import { type CodexCompactionContext, CodexCompactor } from "../server/codex-compaction.ts";
import { drain, fakeAgent, report, TURN } from "./fake-agent.ts";

const PENDING = "paseo-continuity";
const COMPACTION_TURN = "autonomous-1";
const completed = { kind: "completed" } as const;
const live = () => new AbortController().signal;

/** A Codex agent; pauses for polling return at once, the compaction timeout never elapses. */
function fakeCodex() {
  const fake = fakeAgent();
  const work = new AgentWork();
  const compactor = new CodexCompactor(work, report);
  const context = {
    agent: fake.agent,
    pause: (ms: number, signal?: AbortSignal) =>
      ms > 60_000
        ? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()))
        : Promise.resolve(),
  } as unknown as CodexCompactionContext;
  /** Paseo reports a turn end to the plugin's hook. */
  const turnEnds = (turnId: string, outcome: Parameters<AgentWork["turnEnded"]>[1]["outcome"]) =>
    work.turnEnded(fake.agent.id, { turnId, outcome });
  const texts = () => fake.state.queue.map((item) => item.text);
  return { ...fake, work, compactor, context, turnEnds, texts };
}

async function requested(codex: ReturnType<typeof fakeCodex>, instructions = "keep the plan") {
  const result = await codex.compactor.request(codex.context, instructions, live());
  expect(result.isError).toBeUndefined();
}

describe("CodexCompactor.request", () => {
  it("records the compaction for the running turn without queuing anything", async () => {
    const codex = fakeCodex();
    await requested(codex);
    expect(codex.state.metadata[PENDING]).toEqual({
      kind: "compact-after-turn",
      turnId: TURN,
      instructions: "keep the plan",
      userMessageAt: "t0",
    });
    expect(codex.state.queue).toEqual([]);
  });

  it("refuses a second request in the same turn", async () => {
    const codex = fakeCodex();
    await requested(codex);
    const again = await codex.compactor.request(codex.context, "again", live());
    expect(again.isError).toBe(true);
  });

  it("refuses when the turn was stopped during the call", async () => {
    const codex = fakeCodex();
    const stop = new AbortController();
    stop.abort();
    const result = await codex.compactor.request(codex.context, "x", stop.signal);
    expect(result.isError).toBe(true);
    expect(codex.state.metadata[PENDING]).toBeUndefined();
  });
});

describe("CodexCompactor.settle", () => {
  it("sends /compact once quiet and the continue message after the compaction turn", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    const settled = codex.compactor.settle(codex.context, TURN, completed);
    await drain();
    expect(codex.texts()).toEqual(["/compact"]);
    expect(codex.state.queue[0]?.behavior).toBe("interrupt");
    expect(codex.state.metadata[PENDING]).toBeUndefined();
    codex.turnEnds(COMPACTION_TURN, completed);
    await settled;
    const continued = codex.texts()[1] ?? "";
    expect(continued).toMatch(/^<inserted-context source="paseo-continuity\/compact">/);
    expect(continued).toContain("keep the plan");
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
    expect(continued).toContain("keep the plan");
    expect(continued).toContain("images could not be sent again");
    expect(continued.endsWith("please also check the logs")).toBe(true);
    expect(continued).not.toContain("the earlier request");
  });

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

  it("puts the notice in front of a message still waiting in the queue", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.queues("a question");
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, completed);
    expect(codex.texts()).toHaveLength(1);
    expect(codex.texts()[0]?.endsWith("a question")).toBe(true);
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

  it("cancels with a notice when the requesting turn was stopped", async () => {
    const codex = fakeCodex();
    await requested(codex);
    codex.endTurn();
    await codex.compactor.settle(codex.context, TURN, { kind: "canceled", reason: "stop" });
    expect(codex.texts()).toHaveLength(1);
    expect(codex.texts()[0]).toContain("stopped or interrupted");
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
  });

  it("sends nothing when the plugin stops while waiting for a quiet agent", async () => {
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
