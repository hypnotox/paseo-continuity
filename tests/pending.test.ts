import { describe, expect, it } from "vitest";
import { isOwnMessage, pendingMetadata, readPending } from "../server/pending.ts";

describe("pending action metadata", () => {
  it("round-trips a pending compaction and clears it", () => {
    const pending = {
      kind: "compact",
      startedAt: 123,
      messageId: "a",
      afterCompactMessage: "keep",
    } as const;
    expect(readPending(pendingMetadata(pending))).toEqual(pending);
    expect(readPending(pendingMetadata(null))).toBeUndefined();
  });

  it("ignores a compaction recorded by 0.1.0, which queued its continue message itself", () => {
    const legacy = { "paseo-continuity": { kind: "compact", messageIds: ["a", "b"] } };
    expect(readPending(legacy)).toBeUndefined();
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
      afterCompactMessage: "run tests",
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
