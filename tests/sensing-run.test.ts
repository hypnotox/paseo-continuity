import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSensing } from "../sensing/run.ts";
import { thresholdsFrom } from "../sensing/thresholds.ts";
import { DEFAULT_THRESHOLDS } from "../shared/pressure.ts";

let home: string;
const originalHome = process.env.HOME;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-continuity-"));
  process.env.HOME = home;
});

afterEach(async () => {
  process.env.HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

const reading = (usedTokens: number) => ({
  usage: { usedTokens, observedAt: 1_000 },
  compactedAt: undefined,
});

const run = (env: Record<string, string>, usedTokens = 300_000, limitTokens = 367_000) => {
  const windows: (number | undefined)[] = [];
  const result = runSensing({
    env,
    harness: "claude",
    sessionId: "session/../1",
    transcript: reading(usedTokens),
    limitFor: (windowTokens) => {
      windows.push(windowTokens);
      return limitTokens;
    },
    warn: () => {},
  });
  return { result, windows };
};

const agents = () => path.join(home, ".cache/paseo-continuity/agents");

describe("runSensing", () => {
  it("records every fresh reading at the same pressure and skips stale values after compaction", async () => {
    const env = { PASEO_AGENT_ID: "agent-1" };
    const pass = (at: number, compactedAt?: number) =>
      runSensing({
        env,
        harness: "codex",
        sessionId: "private-name",
        transcript: { usage: { observedAt: at, usedTokens: 300000 + at }, compactedAt },
        limitFor: () => 367000,
        warn: (error) => expect.fail(error),
      });
    expect(await pass(1)).toContain("pressure=high");
    expect(await pass(2)).toBeUndefined();
    expect(await pass(3, 4)).toBeUndefined();
    const file = path.join(home, ".cache", "paseo-continuity", "history", "agent-1.jsonl");
    expect(
      (await readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((row): unknown => JSON.parse(row)),
    ).toEqual([
      [1, 300001, 367000, "high"],
      [2, 300002, 367000, "high"],
    ]);
  });

  it("still announces when the history directory is unavailable", async () => {
    const dir = path.join(home, ".cache", "paseo-continuity");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "history"), "blocked");
    expect(await run({ PASEO_AGENT_ID: "a" }).result).toContain("pressure=high");
  });

  it("announces a level once per session outside Paseo, in a hashed state file", async () => {
    expect(await run({}).result).toContain("pressure=high");
    expect(await run({}).result).toBeUndefined();
    const sessions = path.join(home, ".cache/paseo-continuity/sessions");
    const [file] = await readdir(sessions);
    expect(file).toMatch(/^claude-[0-9a-f]{32}\.json$/);
    expect(JSON.parse(await readFile(path.join(sessions, file ?? ""), "utf8"))).toMatchObject({
      level: "high",
    });
  });

  it("keeps the level beside the Paseo status and measures against its window", async () => {
    await mkdir(agents(), { recursive: true });
    const status = {
      agentId: "agent-1",
      usage: { usedTokens: 1, windowTokens: 1_000_000, updatedAt: 1 },
    };
    await writeFile(path.join(agents(), "agent-1.json"), JSON.stringify(status));
    const { result, windows } = run({ PASEO_AGENT_ID: "agent-1" }, 331_000);
    expect(await result).toContain("compact_session");
    expect(windows).toEqual([1_000_000]);
    const state = await readFile(path.join(agents(), "agent-1.pressure.json"), "utf8");
    expect(JSON.parse(state)).toMatchObject({ level: "critical" });
  });

  it("gives tool advice once the agent has the tools, before Paseo reports usage", async () => {
    await mkdir(agents(), { recursive: true });
    await writeFile(path.join(agents(), "agent-3.json"), JSON.stringify({ agentId: "agent-3" }));
    const { result, windows } = run({ PASEO_AGENT_ID: "agent-3" }, 331_000);
    expect(await result).toContain("compact_session");
    expect(windows).toEqual([undefined]);
  });

  it("keeps the level per agent before the first status, so it is not repeated", async () => {
    expect(await run({ PASEO_AGENT_ID: "agent-2" }, 331_000).result).toContain("/compact");
    await mkdir(agents(), { recursive: true });
    const status = {
      agentId: "agent-2",
      usage: { usedTokens: 1, windowTokens: 1_000_000, updatedAt: 1 },
    };
    await writeFile(path.join(agents(), "agent-2.json"), JSON.stringify(status));
    expect(await run({ PASEO_AGENT_ID: "agent-2" }, 331_000).result).toBeUndefined();
  });
});

describe("thresholdsFrom", () => {
  it("falls back to the defaults and warns on an invalid override", () => {
    const warnings: string[] = [];
    const env = { PASEO_CONTINUITY_THRESHOLDS: "{" };
    expect(thresholdsFrom(env, (message) => warnings.push(message))).toBe(DEFAULT_THRESHOLDS);
    expect(warnings[0]).toContain("PASEO_CONTINUITY_THRESHOLDS");
  });
});
