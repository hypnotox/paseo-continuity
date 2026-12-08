import { describe, expect, it } from "vitest";
import { continueAfterCompaction, systemGuidance } from "../shared/guidance.ts";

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
  it("explains the inserted-context tags and names only available tools", () => {
    const guidance = systemGuidance(["compact_session"]);
    expect(guidance).toContain("<inserted-context");
    expect(guidance).toContain("compact_session");
    expect(guidance).not.toContain("handoff_session");
  });
});
