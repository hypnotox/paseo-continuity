import { describe, expect, it } from "vitest";
import { parseStatus, statusFileName } from "../shared/status.ts";

describe("statusFileName", () => {
  it("accepts Paseo agent IDs", () => {
    expect(statusFileName("308455e9-da20-4dfd-bf2f-6a1d6da3cc18")).toBe(
      "308455e9-da20-4dfd-bf2f-6a1d6da3cc18.json",
    );
  });

  it("rejects IDs that could leave the status directory", () => {
    expect(statusFileName("../etc")).toBeUndefined();
    expect(statusFileName("a/b")).toBeUndefined();
    expect(statusFileName("")).toBeUndefined();
  });
});

describe("parseStatus", () => {
  const usage = { usedTokens: 31_804, windowTokens: 1_000_000, updatedAt: 5 };
  const status = { agentId: "a1", usage };

  it("parses a status with and without a window", () => {
    expect(parseStatus(status)).toEqual(status);
    const { windowTokens: _window, ...withoutWindow } = usage;
    expect(parseStatus({ ...status, usage: withoutWindow })).toEqual({
      ...status,
      usage: { ...withoutWindow, windowTokens: undefined },
    });
  });

  it("parses the status of an agent with the tools but no reported usage yet", () => {
    expect(parseStatus({ agentId: "a1" })).toEqual({ agentId: "a1", usage: undefined });
  });

  it("rejects malformed values", () => {
    expect(parseStatus(null)).toBeUndefined();
    expect(parseStatus({ ...status, usage: { ...usage, usedTokens: -1 } })).toBeUndefined();
    expect(parseStatus({ ...status, usage: { ...usage, windowTokens: 0 } })).toBeUndefined();
    expect(parseStatus({ ...status, agentId: 7 })).toBeUndefined();
  });
});
