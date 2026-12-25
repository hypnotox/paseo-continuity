import { hookCommand, planInstallation, planRemoval } from "paseo-plugin-core/codex";
import { describe, expect, it } from "vitest";
import { codexCompactionPoint } from "../sensing/codex/compaction-point.ts";
import { codexCompactionSettings, rootTomlScalars } from "../sensing/codex/config.ts";
import { isSensingCommand, sensingHooks } from "../sensing/codex/hooks-file.ts";
import { readCodexRollout } from "../sensing/codex/transcript.ts";

const at = (second: number) => `2026-12-08T22:00:${String(second).padStart(2, "0")}.000Z`;
const usage = (second: number, total: number) => ({
  timestamp: at(second),
  type: "token_usage_record",
  payload: { usage: { total_tokens: total } },
});
const event = (second: number, payload: object) => ({
  timestamp: at(second),
  type: "event_msg",
  payload,
});

describe("readCodexRollout", () => {
  it("reads the last response's total and the reported window", () => {
    const reading = readCodexRollout([
      event(1, { type: "task_started", model_context_window: 258_400 }),
      usage(2, 4_050),
      event(3, { type: "token_count", info: { model_context_window: 380_000 } }),
      usage(4, 9_500),
    ]);
    expect(reading).toEqual({
      usage: { usedTokens: 9_500, observedAt: Date.parse(at(4)) },
      compactedAt: undefined,
      windowTokens: 380_000,
    });
  });

  it("drops the usage that measured the context a compaction replaced", () => {
    const reading = readCodexRollout([
      usage(1, 240_000),
      { timestamp: at(2), type: "compacted", payload: { message: "" } },
      event(3, { type: "token_count", info: { model_context_window: 258_400 } }),
    ]);
    expect(reading.usage).toBeUndefined();
    expect(reading.compactedAt).toBe(Date.parse(at(2)));
  });

  it("sees a compaction whose large record fell outside the read tail", () => {
    const reading = readCodexRollout([
      usage(1, 240_000),
      event(2, { type: "item_completed", item: { type: "ContextCompaction" } }),
      usage(3, 20_000),
    ]);
    expect(reading.compactedAt).toBe(Date.parse(at(2)));
    expect(reading.usage?.usedTokens).toBe(20_000);
  });
});

describe("codexCompactionPoint", () => {
  const none = {
    autoCompactTokenLimit: undefined,
    autoCompactScope: undefined,
    postTurnPercent: 0,
  };

  it("is 90% of the model's window by default", () => {
    // 258,400 is the usable 95% of a 272,000-token window.
    expect(codexCompactionPoint(none, 258_400)).toBe(244_800);
  });

  it("takes a lower configured limit but never a higher one", () => {
    expect(codexCompactionPoint({ ...none, autoCompactTokenLimit: 200_000 }, 258_400)).toBe(
      200_000,
    );
    expect(codexCompactionPoint({ ...none, autoCompactTokenLimit: 300_000 }, 258_400)).toBe(
      244_800,
    );
  });

  it("compacts earlier after a final response when the post-turn percentage is set", () => {
    expect(codexCompactionPoint({ ...none, postTurnPercent: 80 }, 258_400)).toBe(206_720);
  });

  it("falls back to the usable window when the limit counts only part of the context", () => {
    expect(codexCompactionPoint({ ...none, autoCompactScope: "body_after_prefix" }, 258_400)).toBe(
      258_400,
    );
  });

  it("uses the configured limit alone while the window is unknown", () => {
    expect(codexCompactionPoint({ ...none, autoCompactTokenLimit: 150_000 }, undefined)).toBe(
      150_000,
    );
    expect(codexCompactionPoint(none, undefined)).toBeUndefined();
  });
});

describe("Codex configuration", () => {
  it("reads root scalars up to the first table", () => {
    const values = rootTomlScalars(
      [
        "# comment",
        'model = "gpt-6-luna" # trailing',
        "model_auto_compact_token_limit = 200_000",
        "project_root_markers = [",
        '  ".git",',
        "]",
        "flag = true",
        "[profiles.fast]",
        "model_auto_compact_token_limit = 100",
      ].join("\n"),
    );
    expect(Object.fromEntries(values)).toEqual({
      model: "gpt-6-luna",
      model_auto_compact_token_limit: 200_000,
      flag: true,
    });
  });

  it("is not misled by comment marks in strings or by nested arrays", () => {
    const values = rootTomlScalars(
      [
        'notify = ["notify-send", "#done"]',
        "model_auto_compact_token_limit = 200000",
        "matrix = [",
        "  [1,",
        "   2],",
        "  [3]",
        "]",
        'note = """',
        "[not.a.table]",
        '"""',
        "flag = true # set",
        "[profiles.fast]",
        "model_auto_compact_token_limit = 100",
      ].join("\n"),
    );
    expect(Object.fromEntries(values)).toEqual({
      model_auto_compact_token_limit: 200_000,
      flag: true,
    });
  });

  it("lets the first document that sets a key decide it", () => {
    const user = rootTomlScalars("model_post_turn_compact_threshold_percent = 0\n");
    const system = rootTomlScalars(
      'model_auto_compact_token_limit = 180000\nmodel_post_turn_compact_threshold_percent = 75\nmodel_auto_compact_token_limit_scope = "total"\n',
    );
    expect(codexCompactionSettings([user, system])).toEqual({
      autoCompactTokenLimit: 180_000,
      autoCompactScope: "total",
      postTurnPercent: 0,
    });
  });
});

describe("hooks.json edits", () => {
  const post = { ...sensingHooks, events: ["PostToolUse"] } as const;
  const stop = { ...sensingHooks, events: ["Stop"] } as const;
  const script = "/home/user/.codex/hooks/paseo-continuity.mjs";
  const command = hookCommand(script);
  const other = { hooks: [{ type: "command", command: "python3 ~/.codex/hooks/other.py" }] };

  it("quotes the script path for a POSIX shell", () => {
    expect(hookCommand("/a b/it's.mjs")).toBe("node '/a b/it'\\''s.mjs'");
  });

  it("preserves other commands mentioning the hook on install and removal", () => {
    const commands = [`node ${script}.backup`, `echo '${script}'`, `${command} && echo done`];
    const group = { hooks: commands.map((command) => ({ type: "command", command })) };
    const original = { hooks: { Stop: [group] } };
    const installed = planInstallation(original, script, stop);
    expect(installed.actions).toEqual([{ event: "Stop", group: 1, handler: 0, action: "added" }]);
    expect(planRemoval(installed.document, script, sensingHooks).document).toEqual(original);
  });

  it("appends the hook after the user's hooks and keeps their positions", () => {
    const document = { description: "mine", hooks: { PostToolUse: [other], Stop: [other] } };
    const installed = planInstallation(document, script, post);
    expect(installed.actions).toEqual([
      { event: "PostToolUse", group: 1, handler: 0, action: "added" },
    ]);
    expect(installed.document).toEqual({
      description: "mine",
      hooks: {
        PostToolUse: [other, { hooks: [{ type: "command", command, timeout: 10 }] }],
        Stop: [other],
      },
    });
  });

  it("installs the Stop hook in its own event", () => {
    const document = { hooks: { PostToolUse: [other], Stop: [other] } };
    const installed = planInstallation(document, script, stop);
    expect(installed.actions).toEqual([{ event: "Stop", group: 1, handler: 0, action: "added" }]);
    expect(installed.document).toEqual({
      hooks: {
        PostToolUse: [other],
        Stop: [other, { hooks: [{ type: "command", command, timeout: 10 }] }],
      },
    });
    expect(planRemoval(installed.document, script, post).positions).toEqual([]);
  });

  it("reinstalls in place, so the trust key stays the same", () => {
    const first = planInstallation({}, script, post).document;
    const again = planInstallation(first, script, post);
    expect(again).toEqual({
      document: first,
      actions: [{ event: "PostToolUse", group: 0, handler: 0, action: "kept" }],
    });
  });

  it("brings an older definition up to date at its position", () => {
    const old = {
      hooks: { PostToolUse: [{ hooks: [{ type: "command", command: `node ${script}` }] }, other] },
    };
    const updated = planInstallation(old, script, post);
    expect(updated.actions).toEqual([
      { event: "PostToolUse", group: 0, handler: 0, action: "updated" },
    ]);
    expect(planRemoval(updated.document, script, post).positions).toEqual([
      { event: "PostToolUse", group: 0, handler: 0 },
    ]);
  });

  it("removes only the sensing hooks, from every event", () => {
    const both = (document: Record<string, unknown>) =>
      planInstallation(document, script, sensingHooks).document;
    expect(
      planRemoval(both({ hooks: { PostToolUse: [other] } }), script, sensingHooks).document,
    ).toEqual({
      hooks: { PostToolUse: [other] },
    });
    expect(planRemoval(both({}), script, sensingHooks).document).toEqual({ hooks: {} });
  });

  it("reinstalls in place and removes cleanly when the script path contains an apostrophe", () => {
    const quotedScript = "/tmp/o'brien/.codex/hooks/paseo-continuity.mjs";
    const quotedCommand = hookCommand(quotedScript);
    const firstPost = planInstallation({}, quotedScript, post);
    const firstBoth = planInstallation(firstPost.document, quotedScript, stop);

    expect(planRemoval(firstBoth.document, quotedScript, post).positions).toEqual([
      { event: "PostToolUse", group: 0, handler: 0 },
    ]);
    expect(planRemoval(firstBoth.document, quotedScript, stop).positions).toEqual([
      { event: "Stop", group: 0, handler: 0 },
    ]);

    const reinstalled = planInstallation(firstBoth.document, quotedScript, post);
    expect(reinstalled).toEqual({
      document: firstBoth.document,
      actions: [{ event: "PostToolUse", group: 0, handler: 0, action: "kept" }],
    });

    expect(isSensingCommand(quotedCommand, quotedScript)).toBe(true);
    expect(isSensingCommand(`node "${quotedScript}"`, quotedScript)).toBe(true);
    expect(isSensingCommand("python3 other.py", quotedScript)).toBe(false);
    expect(isSensingCommand(undefined, quotedScript)).toBe(false);
    expect(planRemoval(firstBoth.document, quotedScript, sensingHooks).document).toEqual({
      hooks: {},
    });
  });
});
