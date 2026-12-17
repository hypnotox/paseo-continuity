import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, parseThresholds, pressureLevel } from "../shared/pressure.ts";

describe("pressureLevel", () => {
  it("uses the window fraction when the window is known", () => {
    const window = 400_000;
    expect(pressureLevel({ usedTokens: 239_999, limitTokens: window })).toBe("low");
    expect(pressureLevel({ usedTokens: 240_000, limitTokens: window })).toBe("medium");
    expect(pressureLevel({ usedTokens: 280_000, limitTokens: window })).toBe("high");
    expect(pressureLevel({ usedTokens: 359_999, limitTokens: window })).toBe("high");
    expect(pressureLevel({ usedTokens: 360_000, limitTokens: window })).toBe("critical");
  });

  it("applies the absolute limits in a large window", () => {
    const window = 1_000_000;
    expect(pressureLevel({ usedTokens: 249_999, limitTokens: window })).toBe("low");
    expect(pressureLevel({ usedTokens: 250_000, limitTokens: window })).toBe("medium");
    expect(pressureLevel({ usedTokens: 400_000, limitTokens: window })).toBe("high");
    expect(pressureLevel({ usedTokens: 500_000, limitTokens: window })).toBe("critical");
  });

  it.each([
    [17_000, 13_600],
    [32_000, 25_600],
    [128_000, 102_400],
    [200_000, 168_000],
    [244_800, 212_800],
    [320_000, 288_000],
  ])(
    "uses the earlier of the reserve and fraction for a %i token limit",
    (limitTokens, critical) => {
      expect(pressureLevel({ usedTokens: 1, limitTokens })).toBe("low");
      expect(pressureLevel({ usedTokens: critical - 1, limitTokens })).toBe("high");
      expect(pressureLevel({ usedTokens: critical, limitTokens })).toBe("critical");
    },
  );

  it("preserves a configured fixed reserve", () => {
    const thresholds = parseThresholds(
      JSON.stringify({
        ...DEFAULT_THRESHOLDS,
        critical: { fraction: 0.9, tokens: 500_000, reserveTokens: 32_000 },
      }),
    );
    expect(pressureLevel({ usedTokens: 96_000, limitTokens: 128_000 }, thresholds)).toBe(
      "critical",
    );
  });

  it("applies only the absolute limits when the window is unknown", () => {
    expect(pressureLevel({ usedTokens: 240_000, limitTokens: undefined })).toBe("low");
    expect(pressureLevel({ usedTokens: 410_000, limitTokens: undefined })).toBe("high");
  });

  it("follows overridden thresholds", () => {
    const thresholds = {
      medium: { fraction: 0.5, tokens: 1_000 },
      high: { fraction: 0.6, tokens: 2_000 },
      critical: { fraction: 0.7, tokens: 3_000 },
    };
    expect(pressureLevel({ usedTokens: 2_500, limitTokens: undefined }, thresholds)).toBe("high");
  });
});

describe("parseThresholds", () => {
  it("round-trips the defaults", () => {
    expect(parseThresholds(JSON.stringify(DEFAULT_THRESHOLDS))).toEqual(DEFAULT_THRESHOLDS);
  });

  it("rejects inverted fractions or token counts while allowing equal thresholds", () => {
    const invalid = (high: typeof DEFAULT_THRESHOLDS.high) => () =>
      parseThresholds(JSON.stringify({ ...DEFAULT_THRESHOLDS, high }));
    expect(invalid({ fraction: 0.59, tokens: 400_000 })).toThrow(/fraction/);
    expect(invalid({ fraction: 0.7, tokens: 600_000 })).toThrow(/tokens/);
    expect(invalid({ fraction: 0.6, tokens: 400_000 })).not.toThrow();
    expect(
      invalid({ fraction: 0.7, tokens: 400_000, reserveTokens: 100, reserveFraction: 2 }),
    ).toThrow(/reserveFraction/);
  });

  it("names the level that is missing or invalid", () => {
    const { critical: _critical, ...partial } = DEFAULT_THRESHOLDS;
    expect(() => parseThresholds(JSON.stringify(partial))).toThrow(/critical/);
    const negative = { ...DEFAULT_THRESHOLDS, high: { fraction: 0.8, tokens: -1 } };
    expect(() => parseThresholds(JSON.stringify(negative))).toThrow(/high/);
    const badReserve = {
      ...DEFAULT_THRESHOLDS,
      medium: { fraction: 0.5, tokens: 1, reserveTokens: 0 },
    };
    expect(() => parseThresholds(JSON.stringify(badReserve))).toThrow(/medium/);
  });
});
