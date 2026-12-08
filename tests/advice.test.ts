import { describe, expect, it } from "vitest";
import { pressureNotice } from "../shared/advice.ts";

describe("pressureNotice", () => {
  it("is wrapped in inserted-context tags naming its source", () => {
    const notice = pressureNotice({ usedTokens: 85_000, windowTokens: 100_000 }, "high", "tools");
    expect(notice).toMatch(
      /^<inserted-context source="paseo-continuity\/pressure">\n.*\n<\/inserted-context>$/s,
    );
    expect(notice).toContain("used=~85.0%");
    expect(notice).toContain("pressure=high");
  });

  it("names the tools only when the agent has them", () => {
    const usage = { usedTokens: 260_000, windowTokens: undefined };
    expect(pressureNotice(usage, "critical", "tools")).toContain("compact_session");
    const forUser = pressureNotice(usage, "critical", "user");
    expect(forUser).not.toContain("compact_session");
    expect(forUser).toContain("/compact");
    expect(forUser).toContain("context-window=unknown");
  });
});
