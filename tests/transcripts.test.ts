import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readAntigravityTranscript } from "../sensing/antigravity/transcript.ts";
import { readClaudeTranscript } from "../sensing/claude/transcript.ts";

const assistant = (timestamp: string, usage: object, extra: object = {}) => ({
  type: "assistant",
  timestamp,
  message: { id: "msg", model: "claude-fable-5-2", usage },
  ...extra,
});

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as unknown);

describe("probe transcripts with a compaction", () => {
  it("read Claude Code's usage after its compact_boundary", () => {
    expect(readClaudeTranscript(fixture("claude-transcript.jsonl"))).toEqual({
      usage: { usedTokens: 25_420, observedAt: Date.parse("2026-12-08T22:08:30.090Z") },
      compactedAt: Date.parse("2026-12-08T22:08:04.826Z"),
      model: "claude-haiku-5-5",
    });
  });

  it("read Antigravity's usage after its CHECKPOINT step", () => {
    expect(readAntigravityTranscript(fixture("antigravity-transcript.jsonl"))).toEqual({
      usage: { usedTokens: 10_685, observedAt: Date.parse("2026-12-08T22:12:32Z") },
      compactedAt: Date.parse("2026-12-08T22:12:13Z"),
    });
  });
});

describe("readClaudeTranscript", () => {
  it("reads the last main-chain usage, the last compaction, and the model", () => {
    const reading = readClaudeTranscript([
      assistant("2026-12-09T10:00:00Z", { input_tokens: 1, output_tokens: 1 }),
      { type: "system", subtype: "compact_boundary", timestamp: "2026-12-09T10:01:00Z" },
      assistant("2026-12-09T10:02:00Z", {
        input_tokens: 10,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 3_000,
        output_tokens: 40,
      }),
      assistant("2026-12-09T10:03:00Z", { input_tokens: 99_999 }, { isSidechain: true }),
      {
        type: "assistant",
        timestamp: "2026-12-09T10:04:00Z",
        message: { model: "<synthetic>", usage: { input_tokens: 0 } },
      },
      "not a record",
    ]);
    expect(reading).toEqual({
      usage: { usedTokens: 3_250, observedAt: Date.parse("2026-12-09T10:02:00Z") },
      compactedAt: Date.parse("2026-12-09T10:01:00Z"),
      model: "claude-fable-5-2",
    });
  });

  it("reads nothing from an empty transcript", () => {
    expect(readClaudeTranscript([])).toEqual({
      usage: undefined,
      compactedAt: undefined,
      model: undefined,
    });
  });
});

describe("readAntigravityTranscript", () => {
  it("reads the last planner response and the last checkpoint", () => {
    const reading = readAntigravityTranscript([
      { type: "USER_INPUT", created_at: "2026-12-09T10:00:00Z" },
      { type: "PLANNER_RESPONSE", created_at: "2026-12-09T10:00:05Z", input_tokens: 9_000 },
      {
        type: "CHECKPOINT",
        created_at: "2026-12-09T10:01:00Z",
        input_tokens: 3_000,
        cache_read_tokens: 7_000,
      },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-09T10:02:00Z",
        input_tokens: 1_000,
        cache_read_tokens: 8_000,
        output_tokens: 100,
      },
    ]);
    expect(reading).toEqual({
      usage: { usedTokens: 9_100, observedAt: Date.parse("2026-12-09T10:02:00Z") },
      compactedAt: Date.parse("2026-12-09T10:01:00Z"),
    });
  });
});
