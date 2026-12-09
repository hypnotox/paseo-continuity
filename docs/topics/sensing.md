---
type: Project Topic
title: Sensing hooks
description: How the Claude Code and Antigravity hooks measure context usage, find where their harness compacts on its own, remember the announced level, and insert pressure lines, and how they are bundled and packaged; read before changing sensing/, the bundles, or the harness manifests.
paths:
  - "sensing/**"
  - "dist/**"
  - "scripts/**"
  - "hooks.json"
  - "hooks/**"
  - "plugin.json"
  - ".claude-plugin/**"
---

# Sensing hooks

Each harness gets a small hook that tells the agent how full its context is, inserted between tool calls, so it can act before the harness compacts at a point nobody chose. The policy, wording, and reset rule are in [Pressure policy](pressure-policy.md); this topic covers how the hooks feed it. Why sensing lives in per-harness integrations is in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md).

## One pass

Claude Code runs `dist/claude-hook.mjs` on `PostToolUse` and inserts the line as `additionalContext`; it skips subagent tool calls, whose input carries `agent_id`. Antigravity runs `dist/antigravity-hook.mjs` on `PreInvocation`, once per model call, and inserts the line as a `systemMessage` step with exactly the documented fields, because it silently drops output with any other field.

Each hook reads the last megabyte of the transcript its harness names and passes the reading to `runSensing` (`sensing/run.ts`):

- **Transcript.** Claude Code's usage is the last main-chain assistant response's input, cache, and output tokens, one response behind during a tool hook, so a batch of parallel tool calls in the first response cannot be measured; a `compact_boundary` record marks a compaction. Antigravity's usage is the last `PLANNER_RESPONSE`'s tokens, and a `CHECKPOINT` step marks a compaction, since Antigravity has no compaction hook. Both stamp whole records, Antigravity to the second.
- **Paseo status.** With `PASEO_AGENT_ID` set and a status file present, the agent has the continuity tools: the advice names them and the window comes from the file. Otherwise the advice asks the user to run `/compact`.
- **Reading choice** (`sensing/sense.ts`). A compaction newer than the remembered one resets the level silently. The newer of the transcript's and the status file's usage wins, except that after a compaction the status is ignored until the transcript shows a later response: Paseo can publish the compaction call's own usage, about the size of the context before it, after the compaction record.
- **State.** The announced level and the last compaction time live beside the agent's status as `<agent id>.pressure.json` whenever `PASEO_AGENT_ID` is set, even before its first status, so the key never changes mid-session; the Paseo plugin removes the file with the status. Outside Paseo they live under `~/.cache/paseo-continuity/sessions/`, named by a hash of harness and session ID, and are never cleaned up. Writes go through a temporary file and a rename; hooks that overlap, as for parallel tool calls, can both announce the same level.
- **Failures**, including an unreadable transcript or an invalid threshold override, go to stderr and the hook still succeeds, so sensing never disturbs a session. Input without a session ID or transcript path is ignored.

## Where the harness compacts

Levels measure against the context limit: where the harness compacts on its own, or the window, whichever comes first. Hooks see neither the window nor the threshold in their input, so each hook resolves the threshold from the harness's own configuration.

**Claude Code** (`sensing/claude/compaction-point.ts`, from its documentation and 2.1.339):

- The window is Paseo's figure, else `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` holds it at 200K.
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` wins; then the first settings file that decides, in the order managed, project-local, project (under `CLAUDE_PROJECT_DIR`, else the hook's `cwd`), user (`$CLAUDE_CONFIG_DIR` or `~/.claude`). Within a file, a `modelSettings` entry for the transcript's model beats the top-level `autoCompactWindow`; a key matches its dated and `[1m]` spellings and the most specific key wins. Otherwise "auto": 400K on current 1M models, the window on smaller ones. Values below 100K are ignored, and the window caps the setting.
- Compaction runs about 33K before that window (400K compacts near 367K), or earlier under `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`.
- With auto-compaction off (`DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`, or `autoCompactEnabled: false` in a settings file or the global configuration, `.claude.json`), the window is the limit.
- Not visible to a hook: the `--autocompact` launch flag and settings passed only at launch. Without a known window, "auto" counts as 400K, so outside Paseo a model with a smaller window can compact before any notice.

**Antigravity** (`sensing/antigravity/compaction-point.ts`): `AGY_CLI_AUTO_COMPACT_OVERRIDE` (1.5.15 and later) takes tokens, a `K` or `M` shorthand, or a percentage of the window. Without it the server decides, which no hook can see, so the window stands in; outside Paseo the window is unknown too, and only the token limits apply.

## Packaging

The repository root is the Claude Code plugin (`.claude-plugin/`, `hooks/hooks.json`) and the Antigravity plugin (`plugin.json`, root `hooks.json`); each harness reads only its own hook declarations, as the unit 1 spike in [the plan](../plans/continuity.md) established. Antigravity's command is relative (`node ./dist/…`), which its validator recommends. `scripts/bundle.ts` bundles each hook with esbuild into `dist/`, which is committed because harnesses run it straight from a clone; `npm run bundle:check` fails on a stale bundle. `npm run check` also runs both harnesses' plugin validators, which CI lacks, so CI runs `npm run check:ci`. `agy plugin install <path>` copies the whole directory and fails on sockets or other special files in a working checkout.

## Verifying changes

Unit tests cover the compaction points, the transcript readers against content-free fixtures trimmed from probe transcripts with a compaction, the sensing core, passes against a throwaway `HOME`, and the bundled hooks run as processes for their output contracts. A live check sets `PASEO_CONTINUITY_THRESHOLDS` low and asks for sequential tool calls: outside Paseo with `claude -p --plugin-dir <checkout>`, and with `agy plugin install` of a clean copy under a throwaway `HOME`; inside Paseo by giving a throwaway project its own hook configuration (`.claude/settings.json`, `.agents/hooks.json`) that runs the bundles, on the isolated daemon started with the override in its environment.
