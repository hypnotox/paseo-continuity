import { describe, expect, it } from "vitest";
import { afterCompaction, INITIAL_PRESSURE_STATE, observe } from "../shared/pressure-state.ts";

const WINDOW = 200_000;
const sample = (usedTokens: number, observedAt: number) => ({
  usedTokens,
  windowTokens: WINDOW,
  observedAt,
});

describe("observe", () => {
  it("announces a level only when it changes", () => {
    const first = observe(INITIAL_PRESSURE_STATE, sample(10_000, 1));
    expect(first.announce).toBeUndefined();
    const raised = observe(first.state, sample(150_000, 2));
    expect(raised.announce).toBe("high");
    const same = observe(raised.state, sample(155_000, 3));
    expect(same.announce).toBeUndefined();
  });

  it("ignores samples produced before the last compaction", () => {
    const stale = observe(afterCompaction(10), sample(150_000, 10));
    expect(stale.announce).toBeUndefined();
    expect(stale.state.level).toBe("low");
    const fresh = observe(afterCompaction(10), sample(20_000, 11));
    expect(fresh.announce).toBeUndefined();
    const later = observe(fresh.state, sample(150_000, 12));
    expect(later.announce).toBe("high");
  });
});
