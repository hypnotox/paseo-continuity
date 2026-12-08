import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, parseThresholds, pressureLevel } from "../shared/pressure.ts";

describe("pressureLevel", () => {
  it("uses the window fraction when the window is known", () => {
    const window = 100_000;
    expect(pressureLevel({ usedTokens: 69_999, windowTokens: window })).toBe("low");
    expect(pressureLevel({ usedTokens: 70_000, windowTokens: window })).toBe("medium");
    expect(pressureLevel({ usedTokens: 80_000, windowTokens: window })).toBe("high");
    expect(pressureLevel({ usedTokens: 90_000, windowTokens: window })).toBe("critical");
  });

  it("applies the absolute limits in a large window", () => {
    const window = 1_000_000;
    expect(pressureLevel({ usedTokens: 149_999, windowTokens: window })).toBe("low");
    expect(pressureLevel({ usedTokens: 150_000, windowTokens: window })).toBe("medium");
    expect(pressureLevel({ usedTokens: 200_000, windowTokens: window })).toBe("high");
    expect(pressureLevel({ usedTokens: 250_000, windowTokens: window })).toBe("critical");
  });

  it("applies only the absolute limits when the window is unknown", () => {
    expect(pressureLevel({ usedTokens: 140_000, windowTokens: undefined })).toBe("low");
    expect(pressureLevel({ usedTokens: 210_000, windowTokens: undefined })).toBe("high");
  });

  it("follows overridden thresholds", () => {
    const thresholds = {
      medium: { fraction: 0.5, tokens: 1_000 },
      high: { fraction: 0.6, tokens: 2_000 },
      critical: { fraction: 0.7, tokens: 3_000 },
    };
    expect(pressureLevel({ usedTokens: 2_500, windowTokens: undefined }, thresholds)).toBe("high");
  });
});

describe("parseThresholds", () => {
  it("round-trips the defaults", () => {
    expect(parseThresholds(JSON.stringify(DEFAULT_THRESHOLDS))).toEqual(DEFAULT_THRESHOLDS);
  });

  it("names the level that is missing or invalid", () => {
    const { critical: _critical, ...partial } = DEFAULT_THRESHOLDS;
    expect(() => parseThresholds(JSON.stringify(partial))).toThrow(/critical/);
    const negative = { ...DEFAULT_THRESHOLDS, high: { fraction: 0.8, tokens: -1 } };
    expect(() => parseThresholds(JSON.stringify(negative))).toThrow(/high/);
  });
});
