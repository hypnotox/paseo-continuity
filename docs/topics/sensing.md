---
type: Project Topic
title: Sensing hooks
description: How the Claude Code and Antigravity hooks and the OpenCode plugin measure context usage, find where their harness compacts on its own, remember the announced level, and insert pressure lines, and how they are bundled and packaged; read before changing sensing/, the bundles, the harness manifests, or the package's OpenCode entry.
paths:
  - "sensing/**"
  - "dist/**"
  - "scripts/**"
  - "hooks.json"
  - "hooks/**"
  - "plugin.json"
  - ".claude-plugin/**"
  - "package.json"
---

# Sensing hooks

Each harness gets a small hook or plugin that tells the agent how full its context is, inserted between tool calls, so it can act before the harness compacts at a point nobody chose. The policy, wording, and reset rule are in [Pressure policy](pressure-policy.md); this topic covers how the hooks feed it. Why sensing lives in per-harness integrations is in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md).

## One pass

Claude Code runs `dist/claude-hook.mjs` on `PostToolUse` and inserts the line as `additionalContext`; it skips subagent tool calls, whose input carries `agent_id`. Antigravity runs `dist/antigravity-hook.mjs` on `PreInvocation`, once per model call, and inserts the line as a `systemMessage` step with exactly the documented fields, because it silently drops output with any other field.

Each hook reads the last megabyte of the transcript its harness names and passes the reading to `runSensing` (`sensing/run.ts`):

- **Transcript.** Claude Code's usage is the last main-chain assistant response's input, cache, and output tokens, one response behind during a tool hook, so a batch of parallel tool calls in the first response cannot be measured; a `compact_boundary` record marks a compaction. Antigravity's usage is the last `PLANNER_RESPONSE`'s tokens, and a `CHECKPOINT` step marks a compaction, since Antigravity has no compaction hook. Both stamp whole records, Antigravity to the second.
- **Paseo status.** With `PASEO_AGENT_ID` set and a status file present, the agent has the continuity tools: the advice names them, and the window comes from the file once it carries usage. The file exists from the moment the agent gets the tools, because a hook can run before Paseo reports the first usage. Otherwise the advice asks the user to run `/compact`.
- **Reading choice** (`sensing/sense.ts`). A compaction newer than the remembered one resets the level silently. The newer of the transcript's and the status file's usage wins, except that after a compaction the status is ignored until the transcript shows a later response: Paseo can publish the compaction call's own usage, about the size of the context before it, after the compaction record.
- **State.** The announced level and the last compaction time live beside the agent's status as `<agent id>.pressure.json` whenever `PASEO_AGENT_ID` is set, even before its first status, so the key never changes mid-session; the Paseo plugin removes the file with the status. Outside Paseo they live under `~/.cache/paseo-continuity/sessions/`, named by a hash of harness and session ID, and are never cleaned up. Writes go through a temporary file and a rename; hooks that overlap, as for parallel tool calls, can both announce the same level.
- **Failures**, including an unreadable transcript or an invalid threshold override, go to stderr and the hook still succeeds, so sensing never disturbs a session. Input without a session ID or transcript path is ignored.

## OpenCode

OpenCode runs plugins inside its server, so `dist/opencode-plugin.mjs` is a server plugin rather than a hook process; under Paseo it loads in the OpenCode server Paseo starts, beside Paseo's own bridge plugin. It cannot see `PASEO_AGENT_ID`, because the server keeps its own environment, and does not need the Paseo status: OpenCode reports everything itself. It needs OpenCode 2, whose plugin API (`setup(ctx)`) it uses; established with OpenCode 2.4.5 and Paseo 0.19.3.

- **When.** The `context` hook, which runs before each model call of the agent loop, does one pass through `OpenCodeSensing` (`sensing/opencode/sensing.ts`). OpenCode runs hooks only for sessions in the plugin instance's own project, while server events reach every instance, and a `session.step.ended` event arrives after OpenCode has already built the next request; acting on events would therefore need filtering by session and would reach the model one call later.
- **Readings.** `ctx.session.context()` returns the session's stored messages: the last assistant message's tokens, with cached input counted apart from `input`, give the usage, and a completed `compaction` message, which leads the list after a compaction, gives the compaction time. That message's own tokens belong to the summary call and are skipped. Unlike OpenCode's own measure, the reading does not skip assistant messages that failed or came from another provider. Subagent sessions, which have a `parentID`, are left alone.
- **Tools.** The agent has the continuity tools when the request's tool list contains `paseo_compact_session`, the name Paseo's bridge gives `compact_session`.
- **Insertion.** On a level change the plugin puts the line as the session instruction entry `paseo-continuity-pressure` and also appends it to the outgoing request as a system message. OpenCode announces an entry at the next step boundary and keeps the announcement in history, superseding the previous value, so without the request copy the line would reach the model one call later. OpenCode's compaction keeps the most recent conversation, about 15K tokens by default, verbatim beside the summary, so the last pressure line usually survives it; after a compaction that clears an announced level, the plugin therefore puts a reset line (`pressureResetNotice`) in the entry and the request, superseding it.
- **State.** The announced level and the last compaction time live in the plugin's `ctx.storage` under `pressure/<session ID>`, which survives server restarts and is never cleaned up.
- **Failures** are logged to the server's stderr and the hook returns without changing the request; a pass that takes longer than five seconds lets the model call go ahead without a line.

## Where the harness compacts

Levels measure against the context limit: where the harness compacts on its own, or the window, whichever comes first. The Claude Code and Antigravity hooks see neither the window nor the threshold in their input, and the OpenCode plugin sees the window but not the threshold, so each integration resolves the threshold from the harness's own configuration.

**Claude Code** (`sensing/claude/compaction-point.ts`, from its documentation and 2.1.339):

- The window is Paseo's figure, else `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` holds it at 200K.
- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` wins; then the first settings file that decides, in the order managed, project-local, project (under `CLAUDE_PROJECT_DIR`, else the hook's `cwd`), user (`$CLAUDE_CONFIG_DIR` or `~/.claude`). Within a file, a `modelSettings` entry for the transcript's model beats the top-level `autoCompactWindow`; a key matches its dated and `[1m]` spellings and the most specific key wins. Otherwise "auto": 400K on current 1M models, the window on smaller ones. Values below 100K are ignored, and the window caps the setting.
- Compaction runs about 33K before that window (400K compacts near 367K), or earlier under `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`.
- With auto-compaction off (`DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`, or `autoCompactEnabled: false` in a settings file or the global configuration, `.claude.json`), the window is the limit.
- Not visible to a hook: the `--autocompact` launch flag and settings passed only at launch. Without a known window, "auto" counts as 400K, so outside Paseo a model with a smaller window can compact before any notice.

**OpenCode** (`sensing/opencode/compaction-point.ts` and `config.ts`, from OpenCode 2.4.5's compaction and configuration documentation and its code): the window is the model's `limit.input` capped at `limit.context` from `ctx.model.list()`, which reflects configured limit overrides. Automatic compaction starts once the conversation leaves `compaction.buffer` free: a share of the window from `"1%"` to `"99%"`, or a token count below the window, by default 15% and at least 16K from a 32K window up (a 1M window compacts at 850K). `buffer` beats its older name `reserved` within a file, a later file overrides an earlier one, and an invalid value is dropped. With `compaction.auto: false` the window is the limit. Plugins get no configuration reader, so the plugin reads the JSON or JSONC files itself, from lowest precedence: the global `opencode.json` then `opencode.jsonc` (in `OPENCODE_CONFIG_DIR`, else `opencode` under `XDG_CONFIG_HOME`), `OPENCODE_CONFIG`, direct project files from the filesystem root down to the project, the project's `.opencode/` files in the same order, `OPENCODE_CONFIG_CONTENT`, and the system directory (`/etc/opencode`). `OPENCODE_CONFIG_PROJECT_DISABLE` or `OPENCODE_DISABLE_PROJECT_CONFIG` drops the project files. Not read: macOS managed preferences, per-project overlays in the global directory, remote configuration, and per-model compaction types.

**Antigravity** (`sensing/antigravity/compaction-point.ts`): `AGY_CLI_AUTO_COMPACT_OVERRIDE` (1.5.15 and later) takes tokens, a `K` or `M` shorthand, or a percentage of the window. Without it the server decides, which no hook can see, so the window stands in; outside Paseo the window is unknown too, and only the token limits apply.

## Packaging

The repository root is the Claude Code plugin (`.claude-plugin/`, `hooks/hooks.json`) and the Antigravity plugin (`plugin.json`, root `hooks.json`); each harness reads only its own hook declarations, as the unit 1 spike in [the plan](../plans/continuity.md) established. Antigravity's command is relative (`node ./dist/…`), which its validator recommends. `scripts/bundle.ts` bundles each hook with esbuild into `dist/`, which is committed because harnesses run it straight from a clone; `npm run bundle:check` fails on a stale bundle. `npm run check` also runs both harnesses' plugin validators, which CI lacks, so CI runs `npm run check:ci`. `agy plugin install <path>` copies the whole directory and fails on sockets or other special files in a working checkout.

OpenCode loads the package through `exports["./server"]`, which names `dist/opencode-plugin.mjs`; its default export is `{ id, setup }`, and the plugin declares the narrow slice of OpenCode's plugin context it uses instead of depending on `@opencode/plugin`, whose peer dependencies include Electron and Vite. `opencode plugin add git+<url>` installs the package with OpenCode's embedded npm and adds it to the global `plugins`; a local checkout's directory in `plugins` loads the same way. Either works only while `package.json` has no `prepare` or install-time script.

## Verifying changes

Unit tests cover the compaction points, the transcript readers against content-free fixtures trimmed from probe transcripts with a compaction, the sensing cores, passes against a throwaway `HOME`, the OpenCode configuration reader against throwaway files, the bundled hooks run as processes for their output contracts, and the bundled OpenCode plugin imported with a substitute context. A live check sets `PASEO_CONTINUITY_THRESHOLDS` low and asks for sequential tool calls: outside Paseo with `claude -p --plugin-dir <checkout>`, and with `agy plugin install` of a clean copy under a throwaway `HOME`; inside Paseo by giving a throwaway project its own hook configuration (`.claude/settings.json`, `.agents/hooks.json`) that runs the bundles, on the isolated daemon started with the override in its environment. For OpenCode, point `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` at throwaway directories whose global `opencode.json` lists the checkout in `plugins`, for both `opencode run` and the isolated daemon, since the server Paseo starts inherits the daemon's environment; a second throwaway plugin that logs each request's messages from its own `context` hook shows when a line reaches the model.
