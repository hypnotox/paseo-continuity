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
  const status = { agentId: "a1", usedTokens: 31_804, windowTokens: 1_000_000, updatedAt: 5 };

  it("parses a status with and without a window", () => {
    expect(parseStatus(status)).toEqual(status);
    const { windowTokens: _window, ...withoutWindow } = status;
    expect(parseStatus(withoutWindow)).toEqual({ ...withoutWindow, windowTokens: undefined });
  });

  it("rejects malformed values", () => {
    expect(parseStatus(null)).toBeUndefined();
    expect(parseStatus({ ...status, usedTokens: -1 })).toBeUndefined();
    expect(parseStatus({ ...status, windowTokens: 0 })).toBeUndefined();
    expect(parseStatus({ ...status, agentId: 7 })).toBeUndefined();
  });
});
