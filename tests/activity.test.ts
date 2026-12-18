import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentCountsKey, recordActivity } from "../sensing/activity.ts";
import { readAntigravityCompactions } from "../sensing/antigravity/transcript.ts";
import { readClaudeActivity } from "../sensing/claude/transcript.ts";
import { readCodexActivity } from "../sensing/codex/transcript.ts";
import { readOpenCodeCompactions } from "../sensing/opencode/transcript.ts";
import {
  addOccurrences,
  countAfter,
  countsFileName,
  NO_ACTIVITY,
  parseActivityCounts,
  RECENT_LIMIT,
} from "../shared/activity.ts";

const iso = (ms: number) => new Date(ms).toISOString();

describe("tallies", () => {
  it("adds only occurrences after the latest one, once each", () => {
    const tally = addOccurrences(NO_ACTIVITY.steps, [30, 10, 20, 20]);
    expect(tally).toEqual({ total: 3, recent: [10, 20, 30] });
    // A re-read of the same transcript tail adds nothing.
    expect(addOccurrences(tally, [10, 20, 30])).toBe(tally);
    expect(addOccurrences(tally, [20, 30, 40])).toEqual({ total: 4, recent: [10, 20, 30, 40] });
  });

  it("keeps only the latest times", () => {
    const times = Array.from({ length: RECENT_LIMIT + 5 }, (_, index) => index + 1);
    const tally = addOccurrences(NO_ACTIVITY.steps, times);
    expect(tally.total).toBe(RECENT_LIMIT + 5);
    expect(tally.recent).toHaveLength(RECENT_LIMIT);
    expect(tally.recent[0]).toBe(6);
  });

  it("counts occurrences after a moment while the kept times reach back to it", () => {
    const tally = { total: 10, recent: [50, 60, 70] };
    expect(countAfter(tally, 55)).toBe(2);
    expect(countAfter(tally, 50)).toBe(2);
    expect(countAfter(tally, 40)).toBeUndefined();
    expect(countAfter({ total: 3, recent: [50, 60, 70] }, 40)).toBe(3);
    expect(countAfter(NO_ACTIVITY.steps, 40)).toBe(0);
  });

  it("parses counts and rejects malformed ones", () => {
    const counts = { steps: { total: 3, recent: [1, 2] }, compactions: { total: 0, recent: [] } };
    expect(parseActivityCounts(counts)).toEqual(counts);
    expect(parseActivityCounts({ ...counts, steps: { total: 1, recent: [1, 2] } })).toBeUndefined();
    expect(parseActivityCounts({ ...counts, steps: { total: 2, recent: [2, 1] } })).toBeUndefined();
    expect(parseActivityCounts({ steps: counts.steps })).toBeUndefined();
    expect(parseActivityCounts(null)).toBeUndefined();
  });

  it("names counts files only for IDs that stay inside the directory", () => {
    expect(countsFileName({ kind: "agent", agentId: "a-1" })).toBe("a-1.json");
    expect(countsFileName({ kind: "opencode", sessionId: "ses_1" })).toBe("opencode-ses_1.json");
    expect(countsFileName({ kind: "agent", agentId: "../x" })).toBeUndefined();
  });
});

const response = (id: string | undefined, at: number, extra: object = {}) => ({
  type: "assistant",
  timestamp: iso(at),
  message: { ...(id === undefined ? {} : { id }), model: "claude", usage: {} },
  ...extra,
});

describe("recordActivity", () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "paseo-continuity-activity-"));
    previousHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(async () => {
    process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const countsDirectory = () => path.join(home, ".cache", "paseo-continuity", "counts");
  const read = async (name: string) =>
    JSON.parse(await readFile(path.join(countsDirectory(), name), "utf8"));

  it("accumulates occurrences in the key's counts file", async () => {
    const key = { kind: "agent", agentId: "a1" } as const;
    const warn = (message: string) => expect.fail(message);
    await recordActivity(key, { steps: [10, 20], compactions: [15] }, warn);
    await recordActivity(key, { steps: [20, 30] }, warn);
    expect(await read("a1.json")).toEqual({
      steps: { total: 3, recent: [10, 20, 30] },
      compactions: { total: 1, recent: [15] },
    });
    expect(await readdir(countsDirectory())).toEqual(["a1.json"]);
  });

  it("keeps every compaction time even beyond the counter's recent tail", async () => {
    const key = { kind: "opencode", sessionId: "ses_1" } as const;
    const warn = (message: string) => expect.fail(message);
    const compactions = Array.from({ length: 200 }, (_, i) => i + 1);
    await recordActivity(key, { compactions }, warn);
    await recordActivity(key, { steps: [201], compactions }, warn);
    const file = path.join(home, ".cache", "paseo-continuity", "history", "opencode-ses_1.jsonl");
    expect((await readFile(file, "utf8")).trim().split("\n")).toEqual(
      compactions.map((at) => JSON.stringify([at, "compaction"])),
    );
  });

  it("counts a Claude response once when its first block drops out of the tail", async () => {
    const key = { kind: "agent", agentId: "a1" } as const;
    const warn = (message: string) => expect.fail(message);
    const record = (tail: unknown[]) => recordActivity(key, readClaudeActivity(tail), warn);
    await record([response("m1", 2), response("m1", 3)]);
    await record([response("m1", 3), response("m2", 4)]);
    await record([{ type: "system", subtype: "compact_boundary", timestamp: iso(5) }]);
    await record([response("m2", 6)]);
    expect(await read("a1.json")).toMatchObject({
      steps: { total: 2, recent: [2, 4] },
      compactions: { total: 1, recent: [5] },
    });
    await record([response(undefined, 7)]);
    await record([response(undefined, 8)]);
    expect((await read("a1.json")).steps.recent).toEqual([2, 4, 7, 8]);
  });

  it("learns the last response from a re-read of a legacy time-only tally", async () => {
    const key = { kind: "agent", agentId: "a1" } as const;
    const warn = (message: string) => expect.fail(message);
    await recordActivity(key, { steps: [1, 2] }, warn);
    await recordActivity(key, readClaudeActivity([response("m1", 2), response("m1", 3)]), warn);
    await recordActivity(key, readClaudeActivity([response("m1", 3), response("m2", 4)]), warn);
    expect((await read("a1.json")).steps.recent).toEqual([1, 2, 4]);
  });

  it.each(["{", '{"steps":{"total":1000}}'])(
    "never replaces an unreadable tally with a single observation (%s)",
    async (content) => {
      const file = path.join(countsDirectory(), "a1.json");
      await mkdir(countsDirectory(), { recursive: true });
      await writeFile(file, content);
      const warnings: string[] = [];
      await recordActivity({ kind: "agent", agentId: "a1" }, { steps: [999] }, (message) =>
        warnings.push(message),
      );
      expect(await readFile(file, "utf8")).toBe(content);
      expect(warnings).toEqual([expect.stringContaining("cannot record activity")]);
    },
  );

  it("reports a failure instead of throwing", async () => {
    const warnings: string[] = [];
    // A directory where the file should be makes reading it fail.
    await mkdir(path.join(countsDirectory(), "a1.json"), { recursive: true });
    await recordActivity({ kind: "agent", agentId: "a1" }, { steps: [2] }, (message) =>
      warnings.push(message),
    );
    expect(warnings).toEqual([expect.stringContaining("cannot record activity")]);
  });

  it("keys an agent by its Paseo agent ID only under Paseo", () => {
    expect(agentCountsKey({ PASEO_AGENT_ID: "a1" })).toEqual({ kind: "agent", agentId: "a1" });
    expect(agentCountsKey({})).toBeUndefined();
  });
});

describe("readClaudeActivity", () => {
  it("counts each main-chain response once, at its first record, and each compaction", () => {
    const activity = readClaudeActivity([
      { type: "user", timestamp: iso(1) },
      response("m1", 2),
      response("m1", 3),
      response("m2", 4),
      response("s1", 5, { isSidechain: true }),
      { ...response("x", 6), message: { id: "x", model: "<synthetic>" } },
      { type: "system", subtype: "compact_boundary", timestamp: iso(7) },
      response(undefined, 8),
    ]);
    expect(activity).toEqual({
      steps: [{ at: 2, responseId: "m1" }, { at: 4, responseId: "m2" }, 8],
      compactions: [7],
    });
  });
});

describe("readCodexActivity", () => {
  const usage = (responseId: string, at: number) => ({
    type: "token_usage_record",
    timestamp: iso(at),
    payload: { response_id: responseId, usage: { total_tokens: 10 } },
  });
  const item = (at: number) => ({
    type: "response_item",
    timestamp: iso(at),
    payload: { type: "message" },
  });
  const compacted = (at: number) => ({ type: "compacted", timestamp: iso(at), payload: {} });
  const completion = (at: number) => ({
    type: "event_msg",
    timestamp: iso(at),
    payload: { type: "item_completed", item: { type: "ContextCompaction" } },
  });

  it("counts responses but not the compaction call, and each compaction at its completion", () => {
    const activity = readCodexActivity([
      item(1),
      usage("r1", 2),
      item(3),
      usage("r2", 4),
      usage("r2", 5),
      item(6),
      usage("summary", 7),
      compacted(8),
      completion(9),
      item(10),
      usage("r3", 11),
    ]);
    expect(activity).toEqual({ steps: [2, 4, 11], compactions: [9] });
  });

  it("places a compaction at the same time when the tail lost its large record", () => {
    expect(readCodexActivity([completion(9), item(10)]).compactions).toEqual([9]);
  });

  it("counts a compaction without a completion event at its record", () => {
    expect(readCodexActivity([compacted(8), item(30_000)]).compactions).toEqual([8]);
  });

  it("counts once when a hook reads between the two markers", () => {
    let tally = NO_ACTIVITY.compactions;
    for (const tail of [
      [compacted(8)],
      [compacted(8), item(10_008)],
      [compacted(8), item(10_008), completion(10_008)],
      [completion(10_008)],
    ]) {
      tally = addOccurrences(tally, readCodexActivity(tail).compactions ?? []);
    }
    expect(tally).toEqual({ total: 1, recent: [10_008] });
  });
});

describe("compaction readers", () => {
  it("reads Antigravity's checkpoints", () => {
    expect(
      readAntigravityCompactions([
        { type: "PLANNER_RESPONSE", created_at: iso(1) },
        { type: "CHECKPOINT", created_at: iso(2_000) },
        { type: "CHECKPOINT" },
      ]),
    ).toEqual([2_000]);
  });

  it("reads OpenCode's completed compactions", () => {
    expect(
      readOpenCodeCompactions([
        { type: "compaction", status: "completed", time: { created: 30 } },
        { type: "compaction", status: "running", time: { created: 40 } },
        { type: "assistant", time: { created: 50 } },
      ]),
    ).toEqual([30]);
  });
});
