---
type: Project Topic
title: Sensing hooks
description: How the Claude Code, Antigravity, and Codex hooks, the OpenCode plugin, and the omp extension measure context usage, find where their harness compacts on its own, remember or re-emit pressure notices, insert them, and count model steps and compactions for the Paseo plugin, and how they are bundled, packaged, and installed; read before changing sensing/, the bundles, the harness manifests, the Codex install command, or package.json plugin entries.
paths:
  - "sensing/**"
  - "shared/activity.ts"
  - "shared/history.ts"
  - "dist/**"
  - "scripts/**"
  - "hooks.json"
  - "hooks/**"
  - "plugin.json"
  - ".claude-plugin/**"
  - "package.json"
---

# Sensing hooks

Each harness runs a small hook or server plugin that warns the agent mid-turn as context fills, so it can act before automatic compaction hits. Shared policy, wording, and reset rules live in [Pressure policy](pressure-policy.md); the architectural split is in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md).

## Hook pass (Claude Code, Antigravity, Codex)

| Harness | Bundle | Event | Injection shape | Subagent handling |
|---|---|---|---|---|
| Claude Code | `dist/claude-hook.mjs` | `PostToolUse`; `Stop` (metrics only) | `additionalContext` | Skips inputs with `agent_id` |
| Codex | Installed copy of `dist/codex-hook.mjs` | `PostToolUse`; `Stop` (metrics only) | `additionalContext` | Skips inputs with `agent_id` (subagents have own rollout) |
| Antigravity | `dist/antigravity-hook.mjs` | `PreInvocation` (once/call) | `systemMessage` step (exact documented fields only—extra fields are silently dropped) | — |

Each hook reads the last 1 MB of the harness transcript and delegates to `runSensing` (`sensing/run.ts`):

- **Claude Code transcript:** Usage is the last main-chain assistant response's input + cache + output tokens (one response behind during tool hooks, so parallel tool calls in the first response cannot be measured). `compact_boundary` marks compaction.
- **Antigravity transcript:** Usage is the last `PLANNER_RESPONSE`'s tokens (stamped to the second). `CHECKPOINT` marks compaction; Antigravity has no compaction hooks ([#1317](https://github.com/google-antigravity/antigravity-cli/issues/1317), [#1442](https://github.com/google-antigravity/antigravity-cli/issues/1442)), and `-p` mode does not run `/compact` (ACP under Paseo does).
- **Codex rollout:** Usage is the last `token_usage_record`'s `total_tokens` (written as each response finishes, so tool hooks see the calling response); window is the last `model_context_window` on a `task_started` or `token_count` event. `compacted`—or `item_completed` with `ContextCompaction` when the large `compacted` record falls outside the 1 MB tail—marks compaction and discards earlier usage.
- **Paseo status:** When `PASEO_AGENT_ID` is set and a status file exists (written as soon as the agent receives continuity tools, even before first usage), advice targets `tools` and the window comes from `usage` once present. Otherwise advice targets `user`.
- **Reading selection (`sensing/sense.ts`):** A newer compaction resets the level silently. The newer of transcript and status usage wins, except right after compaction where status is ignored until the transcript shows a newer response (Paseo can publish the compaction call's pre-compaction size after the compaction marker).
- **Level state:** Stored as `<agent id>.pressure.json` beside the status file whenever `PASEO_AGENT_ID` is set (cleaned up by the Paseo plugin), or hashed under `~/.cache/paseo-continuity/sessions/` outside Paseo (never cleaned up). Atomic temp-file rename; overlapping parallel hooks can both announce the same level.
- **Fault isolation:** Unreadable transcripts or invalid overrides log to stderr and exit 0 so sensing never disturbs a session. Inputs missing a session ID or transcript path are ignored.

## OpenCode plugin

`dist/opencode-plugin.mjs` is an OpenCode 2 server plugin (`setup(ctx)`, established with OpenCode 2.4.5 and Paseo 0.19.3). Under Paseo it loads in Paseo's OpenCode server beside Paseo's bridge plugin; it does not read `PASEO_AGENT_ID` or status files because OpenCode exposes everything directly.

- **Hook timing (`sensing/opencode/sensing.ts`):** Runs in the `context` hook before each model call. Record the step at hook entry time once the session is known to be a main Paseo session. Read the transcript separately for usage and compactions so a failed or slow read cannot lose or move the step. Hooks scope automatically to the plugin's project, whereas server events reach every instance and `session.step.ended` arrives after the next request is built.
- **Readings:** `ctx.session.context()` supplies stored messages. Usage comes from the last assistant message (counting cached input separately from `input`), skipping the summary call's own tokens on a completed `compaction` message (which gives compaction time). Unlike OpenCode's own counter, failed or cross-provider assistant messages are not skipped. Subagent sessions (`parentID`) are ignored.
- **Tool detection:** Targets `tools` when the request's tool list includes `paseo_compact_session` (the name Paseo's bridge gives `compact_session`).
- **Injection and reset:** On level change, writes session instruction entry `paseo-continuity-pressure` AND appends a system message to the current request (OpenCode otherwise applies instruction entries one step later). Because OpenCode's compaction preserves recent messages (~15K tokens by default) verbatim, clearing an announced level writes `pressureResetNotice` to both the entry and the request to supersede any surviving line.
- **State and fault isolation** — Persists level and compaction time in `ctx.storage` under `pressure/<session ID>` across restarts. Errors log to server stderr and leave the request untouched. After 5 s the request proceeds. A timed-out or superseded read cannot publish a pressure change. Once an instruction write starts, the next pass for that session waits for the matching state write before reading the baseline.

## omp extension

`dist/omp-extension.mjs` is an in-process `omp` extension (`sensing/omp/extension.ts`, `sensing/omp/sensing.ts`), established with `omp` 19.4.9 and Paseo 0.19.3. It reads `PASEO_AGENT_ID` for local metrics. Pressure sensing uses live usage, auto-compaction thresholds, and active tools directly from `omp`.

- **Hook timing and injection:** Registers `pi.on("context", async (event, ctx) => ...)` and returns a new `{ messages: [...event.messages, customMsg] }` (never mutating `event.messages`) with `role: "custom"`, `customType: "paseo-continuity-pressure"`, and `display: false`. `omp` passes `custom` messages through `convertToLlm` without persisting them in session history, so the extension emits on every model call while pressure is `medium`, `high`, or `critical`, stays silent at `low`, and needs no persisted level state or post-compaction reset notice.
- **Readings:** Calls `ctx.getContextBreakdown()` for `usedTokens`, `contextWindow`, and `thresholdTokens` (falling back field-by-field to `ctx.getContextUsage()` only when core breakdown fields are absent). Non-positive readings are ignored so cold starts or unset models never trigger false critical notices. Subagents (`ctx.agent?.kind === "sub"`) are skipped.
- **Tool detection:** Calls `pi.getActiveTools()` inside the `context` handler (never at extension load time, where `omp` throws because the runtime is not initialized) and targets `tools` when `compact_session` or `handoff_session` is active.
- **Fault isolation:** Any error in the handler logs to `console.error` and returns `undefined`, leaving the model call untouched.

## Activity counts

Every integration also counts the agent's model steps (one model response with the actions it requests) and compactions for the Paseo plugin's turn counter. Paseo offers no per-step signal: its usage updates arrive several times per request on Claude Code and from a timer on `omp` (established by reading Paseo 0.20.3's provider adapters), and its timeline cannot tell sequential tool-only steps from parallel calls. Why counting lives here and is placed by time: [Turn counting in the sensing integrations](../decisions/turn-counting-in-sensing-integrations.md).

- **Counts files (`shared/activity.ts`, `sensing/activity.ts`):** `~/.cache/paseo-continuity/counts/<agent id>.json`, or `opencode-<session id>.json` for OpenCode, which serves every agent from one shared server without `PASEO_AGENT_ID`; Paseo's session ID for an OpenCode agent is the `ses_…` session ID. Each holds a total and the latest 64 occurrence times per kind, so the plugin can place a moment such as the last user message among them. Unlike status files they outlive the plugin process; the plugin removes them when the agent is archived or removed. Only a missing file starts a new tally. If a read or validation fails the hook warns and leaves the file intact. Writes use atomic renames.
- **Only under Paseo:** Hooks and `omp` count only with `PASEO_AGENT_ID` set; OpenCode only when the request's tools include `paseo_compact_session`. Subagents are skipped as for pressure.
- **Re-reading a tail** — Transcript counters add only occurrences later than the latest counted time. The Claude hook also remembers the latest response ID in the step tally. This keeps a later block of that response from counting again once the first block leaves the 1 MiB tail. A legacy tally without the ID learns it on an overlapping read.

| Harness | Steps | Compactions |
|---|---|---|
| Claude Code | Distinct main-chain response message IDs (first record time); `<synthetic>` responses skipped. `Stop` counts the turn's final response, which no tool hook sees. | `compact_boundary` records |
| Codex | Distinct `token_usage_record` response IDs, except the compaction call's own record (directly before the compaction marker, with no response item in between). `Stop` counts the final response. | `item_completed` `ContextCompaction` time. A lone `compacted` record counts only once the rollout advances more than 10 s past it, while it remains in the tail. This avoids counting both markers across hook reads. Pressure still resets immediately. |
| Antigravity | One per `PreInvocation` run | `CHECKPOINT` steps |
| OpenCode | One per `context` hook run | The completed `compaction` message leading `session.context()` |
| `omp` | One per `context` event | `session_compact` event (entry timestamp) |

Established with Paseo 0.20.3, Claude Code 2.1.340, Codex 0.175.0, Antigravity 1.5.28, OpenCode 2.5.0, and `omp` 19.4.9 through an isolated daemon with throwaway agents: Claude Code's `Stop` fires at each main turn end with the same `session_id`; Claude Code, `omp`, and the agent process of each provider other than OpenCode carry `PASEO_AGENT_ID`; `omp` runs one process per agent; `omp` emits `session_compact` after every compaction path (read from its bundle). Not established: whether Antigravity's `PreInvocation` also runs for its compaction call, or OpenCode's `context` hook for retries.

## Context history

Under Paseo the integrations append one JSON line per accepted reading to `~/.cache/paseo-continuity/history/<id>.jsonl`, with the same base name as the counts file. Each tuple holds observation time in epoch milliseconds, tokens used, effective limit (null if unknown) and the pressure level under the actual thresholds. Each newly counted compaction adds a time and `"compaction"`, even beyond the tally's 64 recent entries.

- Record unchanged levels too. Skip stale samples from before a reset. Claude Code and Codex also measure at `Stop` without writing notice state. Repeated hook calls may see the same sample.
- History contains no prompts, responses or tool arguments. A failed append only logs. The graph needs predecessor history after archive, so these files outlive agent counts. No downsampling or expiry is applied.

## Where each harness compacts

Pressure levels measure against the context limit—where automatic compaction triggers, or the context window if smaller. Each integration resolves its harness's limit from local configuration:

### Claude Code (`sensing/claude/compaction-point.ts`, Claude Code 2.1.339)

- **Window:** Paseo's reported window, else `CLAUDE_CODE_MAX_CONTEXT_TOKENS`; `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` caps at 200K.
- **Auto-compact window:** `CLAUDE_CODE_AUTO_COMPACT_WINDOW` wins, then settings files in precedence order (managed → project-local → project under `CLAUDE_PROJECT_DIR` or `cwd` → user in `CLAUDE_CONFIG_DIR` or `~/.claude`). Within a file, the most specific `modelSettings` match (handling dated and `[1m]` forms) beats top-level `autoCompactWindow`. Default `"auto"` is 400K on 1M models (capped at window; values `< 100K` ignored).
- **Effective limit:** Auto-compact triggers ~33K before that window (400K → ~367K), or earlier under `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. With auto-compact disabled (`DISABLE_AUTO_COMPACT`, `DISABLE_COMPACT`, or `autoCompactEnabled: false` in settings or `.claude.json`), the window is the limit.
- **Not visible:** `--autocompact` and launch-only flags. Outside Paseo without a known window, `"auto"` counts as 400K, so smaller-window models can compact before any notice.

### OpenCode (`sensing/opencode/compaction-point.ts`, `config.ts`, OpenCode 2.4.5)

- **Window:** Model `limit.input` capped at `limit.context` from `ctx.model.list()` (includes configured overrides).
- **Auto-compact limit:** Triggers once free space falls to `compaction.buffer` (`"1%"`–`"99%"` or tokens below window; default 15%, minimum 16K for windows ≥ 32K—e.g. 850K on 1M). `buffer` beats legacy `reserved` within a file; invalid values are ignored; `compaction.auto: false` falls back to the window.
- **Config layering (lowest to highest):** Global `opencode.json` / `opencode.jsonc` (`OPENCODE_CONFIG_DIR` or `$XDG_CONFIG_HOME/opencode`) → `OPENCODE_CONFIG` → root-to-project `opencode.json(c)` → root-to-project `.opencode/` files → `OPENCODE_CONFIG_CONTENT` → `/etc/opencode`. `OPENCODE_CONFIG_PROJECT_DISABLE` or `OPENCODE_DISABLE_PROJECT_CONFIG` skips project files.
- **Not read:** macOS managed preferences, global per-project overlays, remote config, and per-model compaction types.

### Codex (`sensing/codex/compaction-point.ts`, `config.ts`, Codex 0.174.0)

- **Window:** The reported window (Paseo or rollout) is the usable window—95% of the model's window across Codex's catalog.
- **Auto-compact limit:** Derived from `ModelInfo::auto_compact_token_limit` and `context_window.rs`: `min(model_auto_compact_token_limit, 90% of model window)` capped at the usable window (244,800 on a 272K model), or earlier after a final response when `model_post_turn_compact_threshold_percent` is set. When `model_auto_compact_token_limit_scope` is `body_after_prefix`, the usable window stands in.
- **Config reading:** Parses root scalars (stopping at the first table) from `$CODEX_HOME/config.toml` (else `~/.codex`) then `/etc/codex/config.toml`. Legacy `[profiles.*]` cannot set these keys.
- **Not read:** Trusted project `.codex/config.toml`, `--profile`, `-c` overrides, managed config, and per-thread Paseo provider options.

### Antigravity (`sensing/antigravity/compaction-point.ts`, Antigravity 1.5.26)

- Follows `AGY_CLI_AUTO_COMPACT_OVERRIDE` (1.5.15+: tokens, `K`/`M` suffix, or `%` of window).
- Without an override, Antigravity's server picks the point invisibly to hooks, so the window stands in; outside Paseo the window is also unknown and only absolute token limits apply.

### omp (`sensing/omp/sensing.ts`, omp 19.4.9)

- Reads `thresholdTokens` and `contextWindow` directly from `ctx.getContextBreakdown()`, using `min(thresholdTokens, contextWindow)` when both are positive and `contextWindow` when auto-compaction is off (`thresholdTokens` absent). No harness config files need to be parsed.

## Packaging

- **Multi-harness root:** The repository root is both the Claude Code plugin (`.claude-plugin/`, `hooks/hooks.json`) and the Antigravity plugin (`plugin.json`, root `hooks.json`). Verified with Paseo 0.19.3, Claude Code 2.1.339, and Antigravity 1.5.26: each harness reads only its own hook declarations. Antigravity uses relative `node ./dist/…` commands (advised by its validator over `${PLUGIN_ROOT}`).
- **No root `.agents/hooks.json`:** Antigravity treats a root `.agents/hooks.json` as workspace configuration for anyone opening this repository, so it must never be added.
- **Committed bundles:** `scripts/bundle.ts` uses `harness-tooling/bundle` to bundle each sensing entry into `dist/` with esbuild so harnesses run directly from a clone. `npm run bundle:check` guards freshness of these entries and the [session dialog](paseo-plugin.md#bundler-constraints). `npm run check` runs `claude plugin validate .` and `agy plugin validate .`. CI runs `npm run check:ci` without them. `agy plugin install <path>` copies the directory and fails on sockets or special files.
- **Package checks:** `npm test` runs `npm run check:manifests` before Vitest. The packaging test imports the packed OpenCode server in a fresh Node process without installing dependencies and checks that the archive contains the omp extension, Codex installer and hook.
- **OpenCode entry:** `package.json` exposes `exports["./server"]` → `dist/opencode-plugin.mjs` (default export `{ id, setup }`) with inline minimal types instead of depending on `@opencode/plugin` (which pulls Electron/Vite peers). `opencode plugin add git+<url>` uses OpenCode's embedded npm, so `package.json` must have no `build`, `prepare`, or install-time script.
- **omp entry:** `package.json` declares `"omp": { "extensions": ["./dist/omp-extension.mjs"] }` with inline minimal types (no `@oh-my-pi/*` dependency). `omp plugin install github:<owner>/<repo>` installs via Bun (`omp plugin link <path>` links a local checkout).

## Codex installation

Codex silently skips untrusted hooks in `codex exec` and `app-server` (which Paseo runs). Trust is stored in `config.toml` under `[hooks.state."<hooks.json path>:<event>:<group>:<handler>"] trusted_hash`, hashing the normalized definition (event, matcher, command, timeout—default 600 s—and status message), not the script body or JSON formatting. Plugin hooks additionally hash the entire plugin directory, which is why Codex uses a user-level hook (established with Codex 0.174.0 under a throwaway `CODEX_HOME`).

`dist/codex-install.mjs` (`sensing/codex/install.ts`) is the package's only `bin`, `paseo-continuity-codex`, so users run it with `npx -p github:hypnotox/paseo-continuity paseo-continuity-codex` without a clone; the bundle carries a shebang for that. npm re-resolves a git spec on every `npx` run, so re-running fetches the latest commit (established with npm 11.20.0 against a `git+file:` source, which uses the same git fetcher as `github:`). The install copies the hook into `$CODEX_HOME`, so nothing runs from npm's cache afterwards. Codex 0.175.0's TUI also has a `/hooks` view to manage hooks (from its binary's strings); whether trusting there covers `app-server` is not established.

- **Install / update:** Copies `dist/codex-hook.mjs` to `$CODEX_HOME/hooks/paseo-continuity.mjs` and appends one `PostToolUse` and one `Stop` handler (`node '<path>'`, 10 s timeout), each as the last group of its event in `hooks.json` so no existing hooks shift. Re-running updates existing handlers in place, adds a missing one (installs before activity counting had only `PostToolUse`), and replaces only the script, keeping trust intact. Updates and removal recognize only complete `node` commands for the installed path, including older quoting variants. Trust changes apply only to user hooks for those two events. Installation verifies each event through `hooks/list` and records its hash via `config/batchWrite`. Close app-server stdin on exit. In a sandbox with Codex 0.178.0 and a throwaway home, SIGTERM alone left the installer waiting. Previews changes and prompts before writing (`--yes` skips confirmation).
- **Remove (`--remove`):** Deletes the trust entry first via `config/value/write` (`null`), because keys encode positions in `hooks.json`, then removes the handler and script. The shared `paseo-plugin-core/codex` installer preserves symlinks when writing and leaves a group empty if deleting it would shift a later trust key. Manually combined handlers after a removed handler in the same group still need review. Cycling both plugins can leave inert groups. Only trailing empty groups can be deleted without shifting later groups.

## Verifying changes

- **Unit tests:** Cover compaction points, transcript readers against content-free probe fixtures (including compactions), activity readers and counts files, sensing cores, throwaway-`HOME` passes, OpenCode and Codex config readers, `hooks.json` edits, bundled hook processes, importing the bundled OpenCode plugin with a substitute context, and `omp` usage/notice logic plus importing the bundled `dist/omp-extension.mjs` with a fake extension API.
- **Test environment:** `tests/setup.ts` removes `PASEO_*` variables and points `HOME` at a temporary directory, because tests run inside Paseo sessions and would otherwise count into the real cache.
- **Live checks (isolated only):** Set `PASEO_CONTINUITY_THRESHOLDS` low—including a run low enough to trigger on the first tool call, exercising cold-start status handling—and ask for sequential tool calls:
  - **Claude Code:** Throwaway `CLAUDE_CONFIG_DIR` with `claude plugin marketplace add` + `claude plugin install` (or `--plugin-dir <checkout>` outside Paseo).
  - **Antigravity:** Throwaway `HOME` with `agy plugin install <clean-copy>` (and project `.agents/hooks.json` in a throwaway directory when testing inside Paseo if auth prevents a blank `HOME`). Do not run Antigravity under a daemon whose `XDG_CONFIG_HOME` is overridden for OpenCode (hides Antigravity's auth scope), and preserve `ANTIGRAVITY_APP_DATA_DIR` when relying on existing auth.
  - **OpenCode:** Throwaway `XDG_{CONFIG,DATA,STATE,CACHE}_HOME` with `opencode plugin add git+file://<checkout>` (inherited by Paseo's OpenCode server from the daemon's environment).
  - **Codex:** Throwaway `CODEX_HOME` with a temporary copy of `auth.json` (installing alone needs none), run `npx --yes -p git+file://<clean clone> paseo-continuity-codex --yes` with a throwaway `npm_config_cache`, test via `codex app-server` or the isolated Paseo daemon, and delete the copied credentials afterwards.
  - **omp:** Throwaway `HOME` with `omp plugin link <clean-copy>` to verify plugin registration; standalone `omp -p --no-extensions --no-session -e <bundle>` outside Paseo; inside Paseo on the isolated daemon (`agents.providers.omp.enabled: true`) with a throwaway project `.omp/config.yml` listing the bundle in `extensions`.
