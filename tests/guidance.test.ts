import { describe, expect, it } from "vitest";
import {
  canceledByCompaction,
  compactToolDescription,
  continueAfterCompaction,
  retiredGuidance,
  systemGuidance,
} from "../shared/guidance.ts";

it("identifies replayed prompts as earlier requests even when their replacements appear above", () => {
  const replay = canceledByCompaction(false);
  expect(replay).toMatch(/earlier|before compaction/i);
  expect(replay).toMatch(/newer.*(first|precedence|priority)/i);
});

it("limits the retired agent's peer rule to the period before a human returns", () => {
  const line = retiredGuidance("abc");
  expect(line).toContain("abc");
  expect(line).toMatch(/peer/i);
  expect(line).toMatch(/until.*(human|user)/i);
});

it("describes the local summary capability and the separate follow-up", () => {
  expect(compactToolDescription(false)).toContain("cannot guide");
  expect(compactToolDescription(true)).toContain("instructions");
  for (const guided of [false, true])
    expect(compactToolDescription(guided)).toContain("afterCompactMessage");
});

describe("continueAfterCompaction", () => {
  it("is wrapped as inserted context from compact", () => {
    const message = continueAfterCompaction("next step");
    expect(message.startsWith('<inserted-context source="paseo-continuity/compact">\n')).toBe(true);
    expect(message.endsWith("\n</inserted-context>")).toBe(true);
  });

  it("gives newer directions priority and avoids duplicate work", () => {
    const message = continueAfterCompaction("next step");
    expect(message).toContain("next step");
    expect(message).toContain("newer user");
    expect(message).toContain("repeat");
  });
});

describe("systemGuidance", () => {
  it("prefers handoff between phases and compaction for live dependencies", () => {
    const guidance = systemGuidance(["compact_session", "handoff_session"]);
    expect(guidance).toMatch(/prefer handoff_session.*phase/i);
    expect(guidance).toMatch(/compact_session.*live session/i);
    expect(guidance).toContain("subagents");
  });

  it("only suggests handoff when that is the only available tool", () => {
    const guidance = systemGuidance(["handoff_session"]);
    expect(guidance).toContain("handoff_session");
    expect(guidance).not.toContain("compact_session");
  });
  it("explains the inserted-context tags and names only available tools", () => {
    const guidance = systemGuidance(["compact_session"]);
    expect(guidance).toContain("<inserted-context");
    expect(guidance).toContain("compact_session");
    expect(guidance).not.toContain("handoff_session");
  });
});
