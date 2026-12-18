import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { type CountsSource, CountsStore } from "../server/counts-store.ts";
import type { PaseoAgentUpdate, PaseoApi } from "../server/paseo-types.ts";
import { SessionStatsTracker } from "../server/session-stats.ts";
import { inputTime } from "../server/turn-input.ts";
import { type ActivityCounts, NO_ACTIVITY } from "../shared/activity.ts";
import {
  compactNotation,
  freshStats,
  NO_COUNTS,
  STATS_KEY,
  type StatsView,
  spelledOut,
  statsMetadata,
  statsOf,
  successorStats,
  viewOf,
  withInput,
  withInputTotals,
  worthShowing,
} from "../shared/session-stats.ts";

const counts = (steps: number[], compactions: number[] = [], extra = 0): ActivityCounts => ({
  steps: { total: steps.length + extra, recent: steps },
  compactions: { total: compactions.length, recent: compactions },
});

describe("session stats", () => {
  it("counts everything since the session started until the first input", () => {
    const view = viewOf(freshStats("a"), counts([10, 20], [15]));
    expect(view).toEqual({
      sinceInput: { steps: 2, compactions: 1, handoffs: 0 },
      session: { steps: 2, compactions: 1, handoffs: 0 },
    });
  });

  it("places occurrences after the input by time, including late-counted earlier ones", () => {
    const stats = withInput(freshStats("a"), 25);
    expect(viewOf(stats, counts([10, 20, 30, 40], [15, 35])).sinceInput).toEqual({
      steps: 2,
      compactions: 1,
      handoffs: 0,
    });
  });

  it("stays exact through the input's totals once the kept times no longer reach it", () => {
    const stats = withInputTotals(withInput(freshStats("a"), 25), counts([10, 20, 30]));
    expect(stats.input).toEqual({ at: 25, steps: 2, compactions: 0 });
    // Ten more steps later, the tally keeps only the last three times.
    expect(viewOf(stats, counts([110, 120, 130], [], 10)).sinceInput.steps).toBe(11);
    // Without saved totals, it shows at least what the tally keeps.
    expect(
      viewOf(withInput(freshStats("a"), 25), counts([110, 120], [], 10)).sinceInput.steps,
    ).toBe(2);
  });

  it("carries a session across a handoff and continues it in the successor", () => {
    const view: StatsView = {
      sinceInput: { steps: 3, compactions: 1, handoffs: 0 },
      session: { steps: 9, compactions: 2, handoffs: 1 },
    };
    const carried = statsMetadata(successorStats("old", view));
    const adopted = statsOf("new", "old", carried);
    expect(adopted.owner).toBe("new");
    expect(viewOf(adopted, counts([5]))).toEqual({
      sinceInput: { steps: 4, compactions: 1, handoffs: 1 },
      session: { steps: 10, compactions: 2, handoffs: 2 },
    });
  });

  it("starts a new session for stats it does not own, such as a fork's copy", () => {
    const carried = statsMetadata(withInput(freshStats("other"), 5));
    expect(statsOf("fork", undefined, carried)).toEqual(freshStats("fork"));
    expect(statsOf("fork", "someone-else", carried)).toEqual(freshStats("fork"));
    expect(statsOf("a", undefined, { owner: "a", carriedSession: {} })).toEqual(freshStats("a"));
  });

  it("round-trips through metadata", () => {
    const stats = withInputTotals(withInput(freshStats("a"), 25), counts([10, 30]));
    expect(statsOf("a", undefined, JSON.parse(JSON.stringify(statsMetadata(stats))))).toEqual(
      stats,
    );
    expect(statsMetadata(freshStats("a"))).toEqual({
      owner: "a",
      carriedSession: NO_COUNTS,
      carriedSinceInput: NO_COUNTS,
      input: null,
    });
  });
});

describe("the pill", () => {
  const counts12 = { steps: 12, compactions: 1, handoffs: 0 };

  it("uses the compact notation and spells it out for its title", () => {
    expect(compactNotation(counts12)).toBe("12t · 1c · 0h");
    expect(spelledOut({ steps: 1, compactions: 0, handoffs: 2 })).toBe(
      "1 turn, 0 compactions, 2 handoffs since the last input",
    );
  });

  it("keeps activity accessible after a new input resets the displayed counts", () => {
    const show = (session: typeof NO_COUNTS) => worthShowing({ sinceInput: NO_COUNTS, session });
    expect(show(NO_COUNTS)).toBe(false);
    expect(show({ ...NO_COUNTS, steps: 1 })).toBe(false);
    expect(show({ ...NO_COUNTS, steps: 2 })).toBe(true);
    expect(show({ ...NO_COUNTS, compactions: 1 })).toBe(true);
    expect(show({ ...NO_COUNTS, handoffs: 1 })).toBe(true);
  });

  it("provides access to operations, problems and window usage even without counts", () => {
    const empty = { sinceInput: NO_COUNTS, session: NO_COUNTS, countsUnavailable: true } as const;
    expect(worthShowing(empty)).toBe(false);
    expect(worthShowing({ ...empty, operation: "Compacting" })).toBe(true);
    expect(worthShowing({ ...empty, problem: "Check queue" })).toBe(true);
    expect(worthShowing({ ...empty, window: { usedTokens: 52, maxTokens: null } })).toBe(true);
  });
});

type Entry = Parameters<typeof inputTime>[0][number];
const entry = (turnId: string, timestamp: string, item: object) =>
  ({ turnId, timestamp, item }) as unknown as Entry;
const user = (messageId?: string) => ({ type: "user_message", text: "hi", messageId });
const delivered = (name: string, senderId?: string) => ({
  type: "tool_call",
  callId: `paseo-agent-message:${name}`,
  name,
  status: "completed",
  ...(senderId === undefined ? {} : { agentMessage: { sender: { id: senderId } } }),
});
const T = "2026-12-10T10:00:00.000Z";

describe("inputTime", () => {
  it("finds a person's message that starts the turn", () => {
    const entries = [entry("t0", T, user()), entry("t1", T, user("m1"))];
    expect(inputTime(entries, "t1", null)).toBe(Date.parse(T));
  });

  it("finds the parent's prompt but not other senders, notifications, or schedules", () => {
    const from = (item: object) => [entry("t1", T, item)];
    expect(inputTime(from(delivered("agent_message", "parent")), "t1", "parent")).toBe(
      Date.parse(T),
    );
    expect(inputTime(from(delivered("agent_message", "child")), "t1", "parent")).toBeUndefined();
    expect(inputTime(from(delivered("agent_message", "peer")), "t1", null)).toBeUndefined();
    expect(inputTime(from(delivered("agent_finished")), "t1", "parent")).toBeUndefined();
    const heartbeat = { ...delivered("heartbeat"), callId: "paseo-system:x" };
    expect(inputTime(from(heartbeat), "t1", null)).toBeUndefined();
  });

  it("ignores the plugin's own messages and messages steered in after the model started", () => {
    expect(inputTime([entry("t1", T, user("paseo-continuity-compact-1"))], "t1", null)).toBe(
      undefined,
    );
    const steered = [
      entry("t1", T, delivered("agent_finished")),
      entry("t1", T, { type: "assistant_message", text: "working" }),
      entry("t1", T, user("m2")),
    ];
    expect(inputTime(steered, "t1", null)).toBeUndefined();
    // A notification batched with a person's message still starts with input.
    const batched = [entry("t1", T, delivered("agent_finished")), entry("t1", T, user("m3"))];
    expect(inputTime(batched, "t1", null)).toBe(Date.parse(T));
  });
});

function fakeCounts(initial: Record<string, ActivityCounts> = {}) {
  const files = new Map<string, ActivityCounts | undefined>(Object.entries(initial));
  const removed: string[] = [];
  let notify: ((fileName: string) => void) | undefined;
  const source: CountsSource = {
    read: async (fileName) => files.get(fileName),
    remove: async (fileName) => {
      removed.push(fileName);
      files.delete(fileName);
    },
    watch: (onChange) => {
      notify = onChange;
      return () => {
        notify = undefined;
      };
    },
  };
  return {
    source,
    removed,
    write(fileName: string, value: ActivityCounts | undefined) {
      files.set(fileName, value);
      notify?.(fileName);
    },
  };
}

function fakePaseo(
  entries: Entry[] = [],
  refetch: () => Promise<object> = async () => ({ entries }),
) {
  const metadata = new Map<string, Record<string, unknown>>();
  const paseo = {
    agents: {
      ref: (id: string) => ({
        setMetadata: async (patch: Record<string, unknown>) => {
          metadata.set(id, { ...metadata.get(id), ...patch });
        },
        timeline: { refetch },
      }),
    },
  } as unknown as PaseoApi;
  return { paseo, metadata };
}

const upsert = (agent: object) =>
  ({
    kind: "upsert",
    agent: { archivedAt: null, provider: "claude", metadata: {}, ...agent },
  }) as unknown as PaseoAgentUpdate;
const hookAgent = (id: string, extra: object = {}) =>
  ({ id, provider: "claude", parentAgentId: null, metadata: {}, ...extra }) as PluginHookAgent;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("SessionStatsTracker", () => {
  it("pushes the view at once and when the agent's counts change", async () => {
    const files = fakeCounts({ "a.json": counts([10]) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo } = fakePaseo();
    tracker.start(paseo);
    tracker.apply(upsert({ id: "a" }));
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    await settle();
    files.write("a.json", counts([10, 20]));
    files.write("other.json", counts([1]));
    await settle();
    expect(views.map((view) => view.sinceInput.steps)).toEqual([1, 2]);
  });

  it("resets the count since input when a person's message starts a turn", async () => {
    const files = fakeCounts({ "a.json": counts([Date.parse(T) - 10, Date.parse(T) + 10]) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo, metadata } = fakePaseo([entry("t1", T, user("m1"))]);
    tracker.start(paseo);
    tracker.apply(upsert({ id: "a" }));
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    await tracker.turnStarted(hookAgent("a"), "t1", paseo);
    await settle();
    expect(views.at(-1)).toEqual({
      sinceInput: { steps: 1, compactions: 0, handoffs: 0 },
      session: { steps: 2, compactions: 0, handoffs: 0 },
    });
    expect(metadata.get("a")?.[STATS_KEY]).toMatchObject({
      owner: "a",
      input: { at: Date.parse(T), steps: 1, compactions: 0 },
    });
  });

  it("keeps counting since input past the kept times while nobody watches", async () => {
    const at = Date.parse(T);
    const before = [at - 20, at - 10];
    const files = fakeCounts({ "a.json": counts(before) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo } = fakePaseo([entry("t1", T, user("m1"))]);
    tracker.start(paseo);
    tracker.apply(upsert({ id: "a" }));
    await tracker.turnStarted(hookAgent("a"), "t1", paseo);
    const after = Array.from({ length: 100 }, (_, index) => at + 1 + index);
    files.write("a.json", counts(after.slice(-64), [], before.length + after.length - 64));
    await settle();
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    await settle();
    expect(views.at(-1)?.sinceInput.steps).toBe(100);
    const carried = await tracker.successorMetadata(hookAgent("a"));
    expect(carried[STATS_KEY]).toMatchObject({ carriedSinceInput: { steps: 100, handoffs: 1 } });
  });

  it("finds the input when a later notification turn already fills the timeline tail", async () => {
    const refetch = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          entry("t2", T, delivered("agent_finished")),
          entry("t2", T, { type: "assistant_message" }),
        ],
        hasOlder: true,
        startCursor: { epoch: "e", seq: 4 },
      })
      .mockResolvedValueOnce({ entries: [entry("t1", T, user("m1"))] });
    const { paseo, metadata } = fakePaseo([], refetch);
    const tracker = new SessionStatsTracker(fakeCounts().source, (e) => expect.fail(String(e)));
    tracker.start(paseo);
    await tracker.turnStarted(hookAgent("a"), "t1", paseo);
    expect(metadata.get("a")?.[STATS_KEY]).toMatchObject({ input: { at: Date.parse(T) } });
    expect(refetch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        direction: "before",
        wholeTurns: true,
        cursor: { epoch: "e", seq: 4 },
      }),
    );
  });

  it("surfaces timeline errors rather than treating them as turns without input", async () => {
    const { paseo } = fakePaseo([], async () => ({ entries: [], error: "unavailable" }));
    const tracker = new SessionStatsTracker(fakeCounts().source, (e) => expect.fail(String(e)));
    tracker.start(paseo);
    await expect(tracker.turnStarted(hookAgent("a"), "t1", paseo)).rejects.toThrow("unavailable");
  });

  it("keeps the later input mark when turn hooks finish out of order", async () => {
    const later = "2026-12-10T10:00:05.000Z";
    const files = fakeCounts();
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo, metadata } = fakePaseo([
      entry("t1", T, user("m1")),
      entry("t2", later, user("m2")),
    ]);
    tracker.start(paseo);
    tracker.apply(upsert({ id: "a" }));
    await tracker.turnStarted(hookAgent("a"), "t2", paseo);
    await tracker.turnStarted(hookAgent("a"), "t1", paseo);
    expect(metadata.get("a")?.[STATS_KEY]).toMatchObject({ input: { at: Date.parse(later) } });
  });

  it("names OpenCode counts by session once Paseo reports it", async () => {
    const files = fakeCounts({ "opencode-ses_1.json": counts([10, 20]) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    tracker.start(fakePaseo().paseo);
    tracker.apply(upsert({ id: "a", provider: "opencode" }));
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    await settle();
    tracker.apply(upsert({ id: "a", provider: "opencode", persistence: { sessionId: "ses_1" } }));
    await settle();
    expect(views.map((view) => view.session.steps)).toEqual([2]);
  });

  it("keeps known history and fresh counts on handoff if saving an input total fails", async () => {
    const files = fakeCounts();
    const errors: unknown[] = [];
    const tracker = new SessionStatsTracker(files.source, (e) => errors.push(e));
    const { paseo, metadata } = fakePaseo();
    const saved = withInput(freshStats("old"), 10);
    tracker.start(paseo);
    tracker.apply(upsert({ id: "old", metadata: { [STATS_KEY]: statsMetadata(saved) } }));
    await settle();
    vi.spyOn(files.source, "read").mockResolvedValueOnce(counts([1, 21]));
    const failure = new Error("metadata offline");
    vi.spyOn(metadata, "set").mockImplementationOnce(() => {
      throw failure;
    });
    const carried = await tracker.successorMetadata(hookAgent("old"));
    expect(errors).toContain(failure);
    expect(carried[STATS_KEY]).toMatchObject({
      carriedSession: { steps: 2, handoffs: 1 },
      carriedSinceInput: { steps: 1, handoffs: 1 },
      history: [{ fileName: "old.jsonl", until: expect.any(Number) }],
    });
  });

  it("carries OpenCode readings and counts when only the handoff snapshot has the session ID", async () => {
    const files = fakeCounts({ "opencode-ses_1.json": counts([10, 20], [15]) });
    const tracker = new SessionStatsTracker(files.source, (e) => expect.fail(String(e)));
    tracker.start(fakePaseo().paseo);
    tracker.apply(upsert({ id: "old", provider: "opencode" }));
    const snapshot = { provider: "opencode", persistence: { sessionId: "ses_1" } };
    const carried = await tracker.successorMetadata(hookAgent("old", snapshot));
    expect(carried[STATS_KEY]).toMatchObject({
      carriedSession: { steps: 2, compactions: 1, handoffs: 1 },
      history: [{ fileName: "opencode-ses_1.jsonl", until: expect.any(Number) }],
    });
  });

  it("preserves input totals until OpenCode reports the session and across failed reads", async () => {
    const saved = withInputTotals(withInput(freshStats("a"), 100), counts([100], [90], 99));
    const agent = {
      id: "a",
      provider: "opencode",
      metadata: { [STATS_KEY]: statsMetadata(saved) },
    };
    const recent = Array.from({ length: 64 }, (_, i) => i + 137);
    const files = fakeCounts();
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo, metadata } = fakePaseo();
    tracker.start(paseo);
    tracker.apply(upsert(agent));
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    await settle();
    expect(views).toEqual([]);
    const hook = hookAgent("a", agent);
    const pending = await tracker.successorMetadata(hook);
    expect(pending[STATS_KEY]).toMatchObject({
      carriedSession: { steps: 100, compactions: 1, handoffs: 1 },
      carriedSinceInput: { steps: 0, compactions: 0, handoffs: 1 },
    });
    tracker.apply(upsert({ ...agent, persistence: { sessionId: "ses_1" } }));
    await settle();
    expect(views).toEqual([]);
    files.write("opencode-ses_1.json", counts(recent, [90, 150], 136));
    await settle();
    files.write("opencode-ses_1.json", undefined);
    const carried = await tracker.successorMetadata(hook);
    expect(carried[STATS_KEY]).toMatchObject({
      carriedSession: { steps: 200, compactions: 2, handoffs: 1 },
      carriedSinceInput: { steps: 100, compactions: 1, handoffs: 1 },
    });
    expect(views).toEqual([
      {
        session: { steps: 200, compactions: 2, handoffs: 0 },
        sinceInput: { steps: 100, compactions: 1, handoffs: 0 },
      },
    ]);
    files.write("opencode-ses_1.json", counts([...recent.slice(1), 201], [90, 150], 137));
    await settle();
    expect(views.at(-1)?.sinceInput.steps).toBe(101);
    expect(metadata.has("a")).toBe(false);
  });

  it("hands its session to a successor, which adopts it", async () => {
    const files = fakeCounts({ "old.json": counts([10, 20]) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    const { paseo, metadata } = fakePaseo();
    tracker.start(paseo);
    tracker.apply(upsert({ id: "old" }));
    const carried = await tracker.successorMetadata(hookAgent("old"));
    tracker.apply(
      upsert({ id: "new", metadata: { ...carried, "paseo-continuity.predecessor": "old" } }),
    );
    const views: StatsView[] = [];
    tracker.subscribe("new", (view) => views.push(view));
    await settle();
    expect(views).toEqual([
      {
        sinceInput: { steps: 2, compactions: 0, handoffs: 1 },
        session: { steps: 2, compactions: 0, handoffs: 1 },
      },
    ]);
    expect(metadata.get("new")?.[STATS_KEY]).toMatchObject({ owner: "new" });
  });

  it("keeps context sources across OpenCode handoffs, including a late session ID", async () => {
    const tracker = new SessionStatsTracker(fakeCounts().source, (e) => expect.fail(String(e)));
    tracker.start(fakePaseo().paseo);
    const old = { id: "old", provider: "opencode", persistence: { sessionId: "ses_1" } };
    tracker.apply(upsert(old));
    const first = await tracker.successorMetadata(hookAgent("old", old));
    const next = {
      id: "next",
      provider: "opencode",
      metadata: { ...first, "paseo-continuity.predecessor": "old" },
    };
    const seen: unknown[] = [];
    tracker.subscribe("next", (_view, source) => seen.push(source));
    tracker.apply(upsert(next));
    await settle();
    tracker.apply(upsert({ ...next, persistence: { sessionId: "ses_2" } }));
    await settle();
    const before = { fileName: "opencode-ses_1.jsonl", until: expect.any(Number) };
    expect(seen).toEqual([
      { previous: [before], current: null },
      { previous: [before], current: "opencode-ses_2.jsonl" },
    ]);
    const second = await tracker.successorMetadata(hookAgent("next", next));
    expect(second[STATS_KEY]).toMatchObject({
      history: [before, { fileName: "opencode-ses_2.jsonl", until: expect.any(Number) }],
    });
    expect(statsOf("fork", undefined, second[STATS_KEY]).history).toBeUndefined();
  });

  it("shows a pending action or delivery issue even before sensing starts without disclosing notes", async () => {
    const tracker = new SessionStatsTracker(fakeCounts().source, (e) => expect.fail(String(e)));
    tracker.start(fakePaseo().paseo);
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    tracker.apply(
      upsert({
        id: "a",
        metadata: {
          "paseo-continuity": {
            kind: "compact",
            messageId: "secret-id",
            startedAt: 1,
            afterCompactMessage: "private notes",
          },
        },
      }),
    );
    await settle();
    expect(views.at(-1)).toMatchObject({
      operation: "Compaction requested",
      countsUnavailable: true,
    });
    tracker.apply(
      upsert({
        id: "a",
        metadata: { "paseo-continuity.issue": { id: "secret-id", message: "Check this queue." } },
      }),
    );
    await settle();
    expect(views.at(-1)).toMatchObject({ problem: "Check this queue." });
    expect(JSON.stringify(views)).not.toMatch(/secret|private/);
    tracker.apply(upsert({ id: "a" }));
    await settle();
    expect(views.at(-1)?.problem).toBeUndefined();
    expect(views.at(-1)?.operation).toBeUndefined();
  });

  it("labels the raw Paseo window separately until sensing supplies counts", async () => {
    const files = fakeCounts();
    const tracker = new SessionStatsTracker(files.source, (e) => expect.fail(String(e)));
    tracker.start(fakePaseo().paseo);
    const views: StatsView[] = [];
    tracker.subscribe("a", (view) => views.push(view));
    tracker.apply(
      upsert({
        id: "a",
        lastUsage: { contextWindowUsedTokens: 81000, contextWindowMaxTokens: 200000 },
      }),
    );
    await settle();
    expect(views.at(-1)).toMatchObject({
      countsUnavailable: true,
      window: { usedTokens: 81000, maxTokens: 200000 },
    });
    files.write("a.json", counts([5]));
    await settle();
    expect(views.at(-1)?.session.steps).toBe(1);
    expect(views.at(-1)?.window).toBeUndefined();
  });

  it("drops unsafe source names without losing valid counts", () => {
    const saved = {
      ...statsMetadata(freshStats("a")),
      history: [
        { fileName: "../private.jsonl", until: 100 },
        { fileName: "known.jsonl", until: Number.MAX_SAFE_INTEGER },
      ],
    };
    expect(statsOf("a", undefined, saved)).toEqual(freshStats("a"));
  });

  it("removes an archived agent's counts", async () => {
    const files = fakeCounts({ "a.json": counts([10]) });
    const tracker = new SessionStatsTracker(files.source, (error) => expect.fail(String(error)));
    tracker.apply(upsert({ id: "a" }));
    tracker.apply(upsert({ id: "a", archivedAt: "2026-12-10T00:00:00Z" }));
    await settle();
    expect(files.removed).toEqual(["a.json"]);
  });
});

describe("CountsStore", () => {
  it("distinguishes unavailable counts from a valid zero", async () => {
    const directory = path.join(homedir(), ".cache", "paseo-continuity", "counts");
    const store = new CountsStore();
    await mkdir(path.join(directory, "unreadable.json"), { recursive: true });
    expect(await store.read("unreadable.json")).toBeUndefined();
    const file = path.join(directory, "bad.json");
    await writeFile(file, "{");
    expect(await store.read("bad.json")).toBeUndefined();
    await writeFile(file, "{}");
    expect(await store.read("bad.json")).toBeUndefined();
    await writeFile(file, JSON.stringify(NO_ACTIVITY));
    expect(await store.read("bad.json")).toEqual(NO_ACTIVITY);
  });

  it("reads, watches, and removes counts files in the home's counts directory", async () => {
    const directory = path.join(homedir(), ".cache", "paseo-continuity", "counts");
    const store = new CountsStore();
    const changed: string[] = [];
    const unwatch = store.watch(
      (fileName) => changed.push(fileName),
      (error) => expect.fail(String(error)),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "a.json"), JSON.stringify(counts([10])));
    await expect.poll(() => changed).toContain("a.json");
    expect(await store.read("a.json")).toEqual(counts([10]));
    expect(await store.read("missing.json")).toBeUndefined();
    await store.remove("a.json");
    expect(await store.read("a.json")).toBeUndefined();
    unwatch();
  });
});
