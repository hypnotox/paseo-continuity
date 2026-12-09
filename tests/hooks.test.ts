import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// These run the committed bundles, which `npm run bundle:check` keeps fresh.
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = (name: string) => path.join(root, "tests", "fixtures", name);
const LOW = JSON.stringify({
  medium: { fraction: 0.99, tokens: 3_000 },
  high: { fraction: 0.99, tokens: 6_000 },
  critical: { fraction: 0.99, tokens: 9_000 },
});

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-continuity-hook-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function runHook(bundle: string, input: object): string {
  const { PASEO_AGENT_ID: _agent, ...inherited } = process.env;
  const result = spawnSync(process.execPath, [path.join(root, "dist", bundle)], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: {
      ...inherited,
      HOME: home,
      CLAUDE_CONFIG_DIR: home,
      CLAUDE_PROJECT_DIR: home,
      CODEX_HOME: home,
      PASEO_CONTINUITY_THRESHOLDS: LOW,
    },
  });
  expect(result.status).toBe(0);
  return result.stdout;
}

describe("the Claude Code hook", () => {
  const input = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    transcript_path: fixture("claude-transcript.jsonl"),
    cwd: home,
  };

  it("answers PostToolUse with additionalContext only", () => {
    const output = JSON.parse(runHook("claude-hook.mjs", input));
    expect(Object.keys(output)).toEqual(["hookSpecificOutput"]);
    expect(Object.keys(output.hookSpecificOutput)).toEqual(["hookEventName", "additionalContext"]);
    expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(output.hookSpecificOutput.additionalContext).toContain("pressure=critical");
  });

  it("stays silent for other events and for subagent tool calls", () => {
    expect(runHook("claude-hook.mjs", { ...input, hook_event_name: "Stop" })).toBe("");
    expect(runHook("claude-hook.mjs", { ...input, agent_id: "sub-1" })).toBe("");
  });
});

describe("the Antigravity hook", () => {
  it("answers PreInvocation with exactly one documented systemMessage step", () => {
    const input = {
      hookEventName: "PreInvocation",
      conversationId: "conversation-1",
      transcriptPath: fixture("antigravity-transcript.jsonl"),
    };
    const output = JSON.parse(runHook("antigravity-hook.mjs", input));
    expect(Object.keys(output)).toEqual(["injectSteps"]);
    expect(output.injectSteps).toHaveLength(1);
    expect(Object.keys(output.injectSteps[0])).toEqual(["systemMessage"]);
    expect(Object.keys(output.injectSteps[0].systemMessage)).toEqual(["systemMessage"]);
    expect(output.injectSteps[0].systemMessage.systemMessage).toContain("pressure=critical");
  });
});

describe("the Codex hook", () => {
  const input = {
    hook_event_name: "PostToolUse",
    session_id: "session-1",
    transcript_path: fixture("codex-rollout.jsonl"),
    cwd: home,
  };

  it("answers PostToolUse with additionalContext only", () => {
    const output = JSON.parse(runHook("codex-hook.mjs", input));
    expect(Object.keys(output)).toEqual(["hookSpecificOutput"]);
    expect(Object.keys(output.hookSpecificOutput)).toEqual(["hookEventName", "additionalContext"]);
    expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(output.hookSpecificOutput.additionalContext).toContain("pressure=critical");
  });

  it("stays silent for other events and for subagent tool calls", () => {
    expect(runHook("codex-hook.mjs", { ...input, hook_event_name: "Stop" })).toBe("");
    expect(runHook("codex-hook.mjs", { ...input, agent_id: "sub-1" })).toBe("");
  });
});
