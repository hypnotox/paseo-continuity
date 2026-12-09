import { describe, expect, it } from "vitest";
import { antigravityCompactionPoint } from "../sensing/antigravity/compaction-point.ts";
import { claudeCompactionPoint } from "../sensing/claude/compaction-point.ts";
import { parseTokenCount } from "../sensing/tokens.ts";

describe("parseTokenCount", () => {
  it("reads plain counts and K or M shorthands", () => {
    expect(parseTokenCount("700000")).toBe(700_000);
    expect(parseTokenCount("800K")).toBe(800_000);
    expect(parseTokenCount("0.5M")).toBe(500_000);
    expect(parseTokenCount(250_000)).toBe(250_000);
    expect(parseTokenCount("auto")).toBeUndefined();
    expect(parseTokenCount("0")).toBeUndefined();
  });
});

describe("claudeCompactionPoint", () => {
  const base = { env: {}, settings: [], model: "claude-fable-5-2", windowTokens: 1_000_000 };

  it("compacts near 367K on auto in a 1M window", () => {
    expect(claudeCompactionPoint(base)).toBe(367_000);
    expect(claudeCompactionPoint({ ...base, windowTokens: undefined })).toBe(367_000);
  });

  it("compacts near the window on auto in a smaller window", () => {
    expect(claudeCompactionPoint({ ...base, windowTokens: 200_000 })).toBe(167_000);
  });

  it("follows the top-level setting, a per-model value beating it in the same file", () => {
    const user = { autoCompactWindow: 700_000 };
    expect(claudeCompactionPoint({ ...base, settings: [user] })).toBe(667_000);
    const perModel = {
      ...user,
      modelSettings: { "claude-fable-5-2": { autoCompactWindow: 500_000 } },
    };
    expect(claudeCompactionPoint({ ...base, settings: [perModel] })).toBe(467_000);
    const dated = { ...base, model: "claude-fable-5-2-20261101", settings: [perModel] };
    expect(claudeCompactionPoint(dated)).toBe(467_000);
  });

  it("takes the first settings file that decides, then the environment over all", () => {
    const project = { autoCompactWindow: "auto" };
    const user = { autoCompactWindow: 700_000 };
    expect(claudeCompactionPoint({ ...base, settings: [project, user] })).toBe(367_000);
    const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "600k" };
    expect(claudeCompactionPoint({ ...base, env, settings: [project, user] })).toBe(567_000);
  });

  it("caps the setting at the window and ignores values below 100K", () => {
    const settings = [{ autoCompactWindow: 2_000_000 }];
    expect(claudeCompactionPoint({ ...base, settings })).toBe(967_000);
    const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200" };
    expect(claudeCompactionPoint({ ...base, env })).toBe(367_000);
  });

  it("applies the percentage override and the 200K hold", () => {
    const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50" };
    expect(claudeCompactionPoint({ ...base, env })).toBe(200_000);
    const held = { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1" };
    expect(claudeCompactionPoint({ ...base, env: held })).toBe(167_000);
  });

  it("uses the window when auto-compaction is off", () => {
    const settings = [{ autoCompactEnabled: false }];
    expect(claudeCompactionPoint({ ...base, settings })).toBe(1_000_000);
    expect(claudeCompactionPoint({ ...base, settings, windowTokens: undefined })).toBeUndefined();
    const env = { DISABLE_AUTO_COMPACT: "1" };
    expect(claudeCompactionPoint({ ...base, env })).toBe(1_000_000);
  });

  it("takes the window from CLAUDE_CODE_MAX_CONTEXT_TOKENS when Paseo gives none", () => {
    const env = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" };
    expect(claudeCompactionPoint({ ...base, env, windowTokens: undefined })).toBe(167_000);
  });

  it("matches per-model keys in their [1m] spelling and prefers the most specific", () => {
    const settings = [
      {
        modelSettings: {
          "claude-fable": { autoCompactWindow: 300_000 },
          "claude-fable-5-2[1m]": { autoCompactWindow: 500_000 },
        },
      },
    ];
    expect(claudeCompactionPoint({ ...base, settings })).toBe(467_000);
  });
});

describe("antigravityCompactionPoint", () => {
  it("reads the override as tokens or a share of the window", () => {
    expect(antigravityCompactionPoint({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "800K" }, 1_000_000)).toBe(
      800_000,
    );
    expect(antigravityCompactionPoint({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }, 1_000_000)).toBe(
      800_000,
    );
    expect(antigravityCompactionPoint({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "2M" }, 1_000_000)).toBe(
      1_000_000,
    );
  });

  it("falls back to the window without a usable override", () => {
    expect(antigravityCompactionPoint({}, 1_000_000)).toBe(1_000_000);
    expect(antigravityCompactionPoint({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }, undefined)).toBe(
      undefined,
    );
    expect(antigravityCompactionPoint({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "700000" }, undefined)).toBe(
      700_000,
    );
  });
});
