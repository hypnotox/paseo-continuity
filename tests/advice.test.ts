import { describe, expect, it } from "vitest";
import { pressureNotice } from "../shared/advice.ts";

describe("pressureNotice", () => {
  it("is wrapped in inserted-context tags naming its source", () => {
    const notice = pressureNotice({ usedTokens: 85_000, limitTokens: 100_000 }, "high", "tools");
    expect(notice).toMatch(
      /^<inserted-context source="paseo-continuity\/pressure">\n.*\n<\/inserted-context>$/s,
    );
    expect(notice).toContain("used=~85.0%");
    expect(notice).toContain("pressure=high");
  });

  it.each(["medium", "high"] as const)(
    "encourages continued work at %s without action prompts",
    (level) => {
      const usage = { usedTokens: 171_360, limitTokens: 244_800 };
      const notice = pressureNotice(usage, level, "tools");
      expect(notice).toBe(pressureNotice(usage, level, "user"));
      expect(notice).toContain("Continue");
      expect(notice).not.toMatch(/compact_session|handoff_session|\/compact/);
    },
  );

  it("discourages compaction or handoff solely because pressure is high", () => {
    const notice = pressureNotice({ usedTokens: 171_360, limitTokens: 244_800 }, "high", "tools");
    expect(notice).toContain("Do not compact or hand off");
  });

  it("names the available actions at critical pressure", () => {
    const usage = { usedTokens: 260_000, limitTokens: undefined };
    const forTools = pressureNotice(usage, "critical", "tools");
    expect(forTools).toContain("next safe checkpoint");
    expect(forTools).toContain("compact_session");
    expect(forTools).toContain("handoff_session");
    expect(forTools).toMatch(/prefer handoff_session.*phase/i);
    expect(forTools).toMatch(/compact_session.*live session/i);
    expect(forTools).not.toContain("/compact");
    const forUser = pressureNotice(usage, "critical", "user");
    expect(forUser).not.toMatch(/compact_session|handoff_session/);
    expect(forUser).toContain("/compact");
    expect(forUser).toContain("context-limit=unknown");
  });
});
