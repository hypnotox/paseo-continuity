import { describe, expect, it } from "vitest";
import { pendingMetadata, readPending } from "../server/pending.ts";

describe("pending action metadata", () => {
  it("round-trips a pending compaction and clears it", () => {
    const pending = { kind: "compact", messageIds: ["a", "b"] } as const;
    expect(readPending(pendingMetadata(pending))).toEqual(pending);
    expect(readPending(pendingMetadata(null))).toBeUndefined();
  });

  it("ignores metadata it did not write", () => {
    expect(readPending({ other: 1 })).toBeUndefined();
    expect(readPending({ "paseo-continuity": "x" })).toBeUndefined();
    expect(readPending(null)).toBeUndefined();
  });
});
