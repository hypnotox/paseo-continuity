import { describe, expect, it } from "vitest";
import {
  COMPACT_TOOL_DESCRIPTION,
  continueAfterCompaction,
  systemGuidance,
} from "../shared/guidance.ts";

it("explains how to write resume notes on providers with unguided compaction", () => {
  expect(COMPACT_TOOL_DESCRIPTION).toContain("Codex");
  expect(COMPACT_TOOL_DESCRIPTION).toContain("OpenCode");
  expect(COMPACT_TOOL_DESCRIPTION).toMatch(/resume notes/i);
});

describe("continueAfterCompaction", () => {
  it("is wrapped as inserted context from compact", () => {
    const message = continueAfterCompaction(undefined);
    expect(message.startsWith('<inserted-context source="paseo-continuity/compact">\n')).toBe(true);
    expect(message.endsWith("\n</inserted-context>")).toBe(true);
  });

  it("carries the instructions only when the harness drops them", () => {
    expect(continueAfterCompaction(undefined)).not.toContain("keep the test plan");
    expect(continueAfterCompaction("keep the test plan")).toContain("keep the test plan");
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
