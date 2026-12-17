import { describe, expect, it } from "vitest";
import { type SenseInput, sense } from "../sensing/sense.ts";
import { DEFAULT_THRESHOLDS } from "../shared/pressure.ts";
import { INITIAL_PRESSURE_STATE } from "../shared/pressure-state.ts";

const input = (overrides: Partial<SenseInput> = {}): SenseInput => ({
  state: INITIAL_PRESSURE_STATE,
  transcript: { usage: { usedTokens: 300_000, observedAt: 10 }, compactedAt: undefined },
  status: undefined,
  audience: "user",
  limitTokens: 367_000,
  thresholds: DEFAULT_THRESHOLDS,
  ...overrides,
});

const usage = { usedTokens: 100_000, windowTokens: 1_000_000, updatedAt: 50 };
const status = { agentId: "a", usage };
const withUsage = (patch: Partial<typeof usage>) => ({ ...status, usage: { ...usage, ...patch } });

describe("sense", () => {
  it("measures usage against the context limit", () => {
    const result = sense(input());
    expect(result.state.level).toBe("high");
    expect(result.notice).toContain("context-limit=~367000");
    expect(result.notice).not.toContain("/compact");
  });

  it("announces only a change of level", () => {
    const first = sense(input());
    expect(sense(input({ state: first.state })).notice).toBeUndefined();
  });

  it("resets silently after a compaction the transcript records", () => {
    const high = sense(input()).state;
    const result = sense(
      input({
        state: high,
        transcript: { usage: { usedTokens: 300_000, observedAt: 10 }, compactedAt: 20 },
      }),
    );
    expect(result).toEqual({
      state: { level: "low", compactedAt: 20 },
      notice: undefined,
      cleared: true,
    });
  });

  it("prefers the newer of the transcript's and the status's readings", () => {
    expect(sense(input({ status })).notice).toBeUndefined();
    const raised = sense(input({ status: withUsage({ usedTokens: 331_000 }) }));
    // 331,000 of 367,000 is critical; the older transcript figure alone would be high.
    expect(raised.state.level).toBe("critical");
  });

  it("adds action advice when pressure rises from high to critical", () => {
    const state = sense(input()).state;
    const critical = { state, status: withUsage({ usedTokens: 331_000 }) };
    expect(sense(input(critical)).notice).toContain("/compact");
    expect(sense(input({ ...critical, audience: "tools" })).notice).toContain("compact_session");
  });

  it("ignores the status after a compaction until the transcript shows a newer response", () => {
    const critical = { level: "critical" as const, compactedAt: undefined };
    // Paseo published the compaction call's usage after the compaction record.
    const stale = withUsage({ usedTokens: 860_000, updatedAt: 28 });
    const compacted = { usage: { usedTokens: 300_000, observedAt: 10 }, compactedAt: 20 };
    const result = sense(input({ state: critical, status: stale, transcript: compacted }));
    expect(result).toEqual({
      state: { level: "low", compactedAt: 20 },
      notice: undefined,
      cleared: true,
    });
    const later = { usage: { usedTokens: 20_000, observedAt: 30 }, compactedAt: 20 };
    const fresh = withUsage({ usedTokens: 21_000, updatedAt: 31 });
    expect(sense(input({ state: result.state, status: fresh, transcript: later })).notice).toBe(
      undefined,
    );
  });
});
