import { describe, expect, it } from "vitest";
import { isOwnMessage, pendingMetadata, readPending } from "../server/pending.ts";

describe("pending action metadata", () => {
  it("round-trips a pending compaction and clears it", () => {
    const pending = { kind: "compact", messageIds: ["a", "b"] } as const;
    expect(readPending(pendingMetadata(pending))).toEqual(pending);
    expect(readPending(pendingMetadata(null))).toBeUndefined();
  });

  it("round-trips a pending handoff", () => {
    const pending = {
      kind: "handoff",
      turnId: "turn-1",
      kickoff: "next",
      userMessageAt: null,
    } as const;
    expect(readPending(pendingMetadata(pending))).toEqual(pending);
  });

  it("round-trips a compaction that waits for the end of its turn", () => {
    const pending = {
      kind: "compact-after-turn",
      turnId: "turn-1",
      instructions: "keep the plan",
      userMessageAt: "t0",
    } as const;
    expect(readPending(pendingMetadata(pending))).toEqual(pending);
  });

  it("tells the plugin's own queued messages apart by their ID", () => {
    expect(isOwnMessage({ id: "paseo-continuity-notice-1" })).toBe(true);
    expect(isOwnMessage({ id: "msg-1" })).toBe(false);
  });

  it("ignores metadata it did not write", () => {
    expect(readPending({ other: 1 })).toBeUndefined();
    expect(readPending({ "paseo-continuity": "x" })).toBeUndefined();
    expect(readPending(null)).toBeUndefined();
  });
});
