# paseo-continuity

Keeps coding agents effective across long sessions. As a session's context fills, a lightweight harness hook warns the agent mid-turn; at a safe checkpoint of its own choosing, the agent compacts its context or hands off to a fresh agent and keeps working without you stepping in.

Supports **Claude Code**, **Antigravity** (`agy`), **OpenCode**, **Codex**, and **omp**:

- **Inside [Paseo](https://paseo.sh):** One Paseo plugin gives every agent `compact_session` and `handoff_session`, auto-approves them, and publishes context usage. Per-harness sensing injects pressure notices mid-turn.
- **Outside Paseo:** Sensing integrations still run on their own. At critical pressure, they tell the agent to ask you to run `/compact`.

Part of [paseo-plugins](https://github.com/hypnotox/paseo-plugins), a catalog of published Paseo plugins.

## Requirements

- Paseo Git installation and updates need **npm** on the daemon host and access to GitHub. Paseo installs the pinned [paseo-plugin-core](https://github.com/hypnotox/paseo-plugin-core) library automatically. For a local path install, run `npm ci` in the checkout first.
- **Node.js 22+** on `PATH` for the sensing hooks (nothing to build or `npm install`—every hook is a single committed JavaScript bundle)
- **Paseo 0.20.3+** (optional; required for `compact_session`, `handoff_session`, and session activity)
- **OpenCode 2+** (if using OpenCode)
- **omp 19.4+** (if using omp)

## Installation

Install the Paseo plugin once, then install the sensing integration for each harness you use.

### 1. Paseo plugin

Check `paseo plugin ls` before upgrading. If the installed ID is `paseo-continuity`, run `paseo plugin disable paseo-continuity` first, then install the current plugin below. Approve the new ID in each app. If you already have `hypnotox-continuity`, use `paseo plugin update hypnotox-continuity`.

Enable plugins and Paseo tools (`daemon.tools.enabled`, which plugin tools rely on), then install the plugin with the Paseo daemon running:

```bash
paseo daemon config set pluginsEnabled true
paseo daemon config set daemon.tools.enabled true
paseo plugin install git:hypnotox/paseo-continuity
```

Run `paseo plugin ls` to confirm `hypnotox-continuity` is `running`. Existing agents pick up the tools on their next session open.

### 2. Harness sensing

Expand the harnesses you use:

<details>
<summary><strong>Claude Code</strong></summary>

Inside Claude Code (2.1.275+):

```text
/plugin install paseo-continuity --marketplace hypnotox/paseo-continuity
```

Or from the shell:

```bash
claude plugin marketplace add hypnotox/paseo-continuity
claude plugin install paseo-continuity@paseo-continuity
```

For one session from a local checkout: `claude --plugin-dir /path/to/paseo-continuity`.

**Specifics**

- **Injection:** `PostToolUse` (`additionalContext`), skipping subagent tool calls. `Stop` records the final step and context usage for Paseo silently.
- **Context limit:** Follows `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `autoCompactWindow` / `modelSettings`, `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, and auto-compact disable flags; defaults to ~367k on 1M models (`400k − 33k`).
- **Outside Paseo:** The context window is unknown unless `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is set, so models with windows smaller than 400k may auto-compact before a notice fires.

</details>

<details>
<summary><strong>Antigravity (<code>agy</code>)</strong></summary>

Clone into the global plugins directory:

```bash
git clone https://github.com/hypnotox/paseo-continuity.git ~/.gemini/config/plugins/paseo-continuity
```

Or install from a local checkout:

```bash
agy plugin install /path/to/paseo-continuity
```

**Specifics**

- **Injection:** `PreInvocation` (`systemMessage` step), once per model call.
- **Context limit:** Follows `AGY_CLI_AUTO_COMPACT_OVERRIDE` if set; otherwise uses the context window (Antigravity's server-chosen auto-compaction point is not exposed to hooks).
- **Outside Paseo:** The context window is unknown, so only absolute token thresholds apply unless `AGY_CLI_AUTO_COMPACT_OVERRIDE` sets a token count.

</details>

<details>
<summary><strong>OpenCode</strong></summary>

```bash
opencode plugin add git+https://github.com/hypnotox/paseo-continuity.git
```

This adds the plugin to your global OpenCode configuration, where Paseo's OpenCode server also loads it. For a local checkout, add `/path/to/paseo-continuity` to `"plugins"` in `~/.config/opencode/opencode.json`.

**Specifics**

- **Injection:** Server plugin running in the `context` hook (skipping subagent sessions).
- **Context limit:** Reads `compaction.buffer` (or `reserved`) and `compaction.auto` from OpenCode's configuration files (default: 15% buffer, at least 16k).
- **Post-compaction reset:** Because OpenCode's compaction keeps recent messages verbatim, the plugin emits a reset notice after compaction to supersede any surviving pressure line.
- **Compaction instructions:** OpenCode's compaction API takes no custom instructions. The tool asks only for resume notes.

</details>

<details>
<summary><strong>Codex</strong></summary>

Codex ties plugin-hook trust to a hash of the entire plugin directory, which would require re-review after every update. Sensing therefore installs as a user-level hook whose trust covers only its definition:

```bash
npx -p github:hypnotox/paseo-continuity paseo-continuity-codex
```

The installer previews every change and asks before writing (`--yes` skips confirmation). It copies the hook to `$CODEX_HOME/hooks/paseo-continuity.mjs` (`~/.codex` by default), appends one `PostToolUse` and one `Stop` entry to `hooks.json`, and records trust through `codex app-server`. No clone is needed: the installed hook does not depend on npm's cache.

- **Update:** Run the same command again; it fetches the latest commit and keeps trust intact. Installs from before the turn counter have no `Stop` entry; re-running adds and trusts it.
- **Remove:** `npx -p github:hypnotox/paseo-continuity paseo-continuity-codex --remove`.

Removal may leave an empty group in `hooks.json` to preserve trust for later groups. If you manually combined handlers in the same group, review those following the removed handler.

**Specifics**

- **Injection:** `PostToolUse` (`additionalContext`), skipping subagent tool calls. `Stop` records the final step and context usage for Paseo silently.
- **Context limit:** Reads root keys (`model_auto_compact_token_limit`, `model_post_turn_compact_threshold_percent`, `model_auto_compact_token_limit_scope`) from `$CODEX_HOME/config.toml` and `/etc/codex/config.toml`; defaults to 90% of the model window (e.g., 244,800 on a 272k model). Does not read project `.codex/config.toml`, `--profile`, `-c`, or Paseo per-thread overrides.
- **Turn-end compaction:** Because Paseo runs Codex's `/compact` out of band (canceling active turns), the plugin waits until the agent is idle with an empty queue before sending `/compact`, sends the resume notes, and re-sends any user prompt text canceled in the brief race window.

</details>

<details>
<summary><strong>omp (Oh My Pi)</strong></summary>

```bash
omp plugin install github:hypnotox/paseo-continuity
```

For a local checkout: `omp plugin link /path/to/paseo-continuity` (or one session with `omp -e /path/to/paseo-continuity/dist/omp-extension.mjs`). To drive `omp` from Paseo, make sure the `omp` provider is enabled in Paseo's configuration.

**Specifics**

- **Injection:** In-process extension running in the `context` hook (skipping subagents), appending a transient custom message on every model call while pressure is `medium`, `high`, or `critical` (silent at `low`, and never stored in session history).
- **Context limit:** Reads live token usage, window size, and `omp`'s exact auto-compaction threshold directly from `ctx.getContextBreakdown()` (falling back to `ctx.getContextUsage()`).
- **Turn-end compaction** on `omp` waits for an idle agent and an empty queue because `/compact` can abort an active turn. Continuity sends `/compact <instructions>`, which `omp` honors, then sends the resume notes behind it.

</details>

## How it works

Continuity can host other plugins’ modules in the [shared runtime](https://github.com/hypnotox/paseo-plugin-core/blob/v0.4.0/runtime.md) when an agent opens. Continuity handles compaction, handoff and recovery directly. It keeps resume notes, session settings and history out of shared hooks and runtime checkpoints.

### Pressure levels

Sensing inserts a single `<inserted-context source="paseo-continuity/pressure">` line only when the pressure level changes—or transiently per request on `omp`, where the notice stays out of the conversation history—and resets silently after compaction. A level triggers when the percentage of the context limit, the absolute token count, or the remaining-token reserve is reached (whichever comes first):

| Level | % of limit | Tokens | Reserve | Advice |
|---|---|---|---|---|
| `medium` | 60% | 250k | — | Continue normally. Preserve important information known only in this session. |
| `high` | 70% | 400k | — | Continue working and save important state. High pressure alone is no reason to compact or hand off. |
| `critical` | 90% | 500k | ≤ 32k left, capped at 20% of the limit | Reduce context at the next safe checkpoint. |

The **context limit** is where the harness would auto-compact on its own, or the context window if smaller—so warnings arrive while the agent can still choose its checkpoint. Absolute token limits keep quality and per-call cost bounded on 1M-token windows; `critical`'s reserve leaves room for a handoff briefing on small windows.

### Continuity tools

When the Paseo plugin is active, agents receive two auto-approved tools and brief system-prompt guidance:

- **`compact_session({ afterCompactMessage, instructions? })`** runs native compaction after the current turn ends. The agent writes the next step and any references it needs in `afterCompactMessage`. Continuity sends these notes as a message from the agent to itself. They can join a running turn even when a peer got there first. Optional `instructions` guide the summary on Claude Code, Antigravity and `omp`. Codex and OpenCode expose only `afterCompactMessage`.
- **`handoff_session({ kickoff })`** — Waits for the turn to end and the agent to go idle, creates a fresh successor in the same workspace and under the same parent (keeping provider, model, mode, thinking level, and captured creation settings), sends the kickoff, and archives the old agent.

At critical pressure, agents should prefer handoff between phases when saved state and a kickoff are enough for a fresh agent. For example, an independent verification pass can start fresh. An investigation that depends on the live session should use compaction.

Every message the plugin or a hook inserts is wrapped in `<inserted-context source="paseo-continuity/…">` tags so the agent can distinguish it from user text.

### Session activity

The pill above the composer shows turns, compactions, and handoffs since your last input, for example `12t · 1c · 0h`. It appears after the second turn in a session or the first compaction or handoff. A clock marks a pending action and a warning icon flags a delivery problem. Press the pill to see the details.

**Context used** shows the last measured pressure and usage against the effective context limit. The graph follows the session across compactions and handoffs. Hover, tap, or use the arrow keys to inspect a reading. If a limit is unknown, the graph uses tokens. After a reset, the previous peak stays on the graph while the dialog waits for a new reading.

**Activity** compares work since your last input with the whole session.

- A turn is one model response and the actions it requests. A message from you or a parent agent starts a new count when it starts a turn. Steering a running turn, peer messages, notifications, schedules and the plugin's own messages leave the count intact.
- A new agent or fork starts a session. A handoff continues it, carrying earlier counts and readings forward.
- Manual, automatic, and tool-requested compactions count. Claude Code runs no hook after a manual `/compact`, so it appears with the next step.

Update the Paseo plugin **and** each harness's sensing integration for the graph. History begins with the updated integration. Where only Paseo reports window usage, a **Context** pill can show that value without a pressure estimate. Pending actions and problems are visible even without counts.

Under Paseo the hooks keep local readings in `~/.cache/paseo-continuity/history/`. They store timestamps, token counts, limits, pressure levels and compaction markers. They never store prompt or response text there. These files retain every reading, including after archival, so successors can show earlier history. Deleting the files removes that history.

### Handoff metadata for other Paseo plugins

Each handoff successor is created with metadata `"paseo-continuity.predecessor"` set to its immediate predecessor's Paseo agent ID (string). Other Paseo plugins see it in `agent.create.before`, `agent.open.before`, `agent.create.after`, and agent snapshots.

- Each new handoff points to its direct predecessor. The predecessor stays live through creation. A late prompt before kickoff can still cancel a handoff, so avoid irreversible cleanup at creation time.
- The plugin waits for the kickoff to leave the queue and appear in the successor's transcript before archiving the predecessor. If a peer wakes an archived agent, the plugin forwards peer-only input to the current successor with the original sender and archives the old agent again. The old harness can start a request before the plugin sees the wake.
- A new human prompt stays with the agent you addressed. If delivery or archival cannot be verified, the plugin warns you through Paseo. All continuity metadata except the predecessor ID is internal.

## Configuration

Override the default thresholds with the `PASEO_CONTINUITY_THRESHOLDS` environment variable. Set it in the harness's environment (for OpenCode, the environment its server starts in—under Paseo, that is the Paseo daemon's environment).

All three levels (`medium`, `high`, `critical`) are required. Fractions and token counts must each stay the same or increase as urgency rises. An optional `reserveTokens` sets a fixed reserve. Add `reserveFraction` to cap it at a share of the effective limit. For example, the default 32k reserve shrinks to 6.4k at a 32k limit, leaving 80% for work.

This override uses a fixed 40k reserve.

```json
{
  "medium": {
    "fraction": 0.5,
    "tokens": 200000
  },
  "high": {
    "fraction": 0.65,
    "tokens": 300000
  },
  "critical": {
    "fraction": 0.8,
    "tokens": 400000,
    "reserveTokens": 40000
  }
}
```

Invalid JSON or missing fields are logged to hook stderr and fall back to the defaults.

## Behavior and limits

- **Stop** cancels a pending action when you stop the requesting turn. Once compaction is underway, an already dispatched `omp` follow-up can still run. If the plugin was offline when you stopped a turn, it may see a normal completion on recovery.
- **User messages take precedence on handoff.** A queued or steered message before kickoff cancels the pending handoff so the original agent can respond. On Claude Code, Antigravity and OpenCode, earlier messages keep their place ahead of the compaction command. On Codex and `omp`, a message arriving before the agent goes quiet cancels compaction with a notice.
- **No handoff with open subagents:** `handoff_session` refuses while non-archived subagents exist (archiving the parent would archive or detach them) and points the agent to `compact_session`.
- **Pre-existing agents on handoff:** System prompt, MCP servers, and tool policy are captured when an agent is created (`agent.create.before`), so agents created before the plugin was installed hand off without those settings. Captured settings are stored in agent metadata, which is readable through the daemon API (including any credentials in MCP server definitions). Provider options and launch environment are not carried over.
- **Compaction failures:** Failed compactions can still look complete in Paseo on Claude Code, Antigravity and OpenCode, so the post-compaction message is neutral and tells the agent how to recognize if compaction did not run.
- **Codex race recovery:** If `/compact` interrupts a user prompt just as it starts, the plugin resends its text after compaction and flags missing images. A visible Stop or held queue suppresses recovery. Paseo can report a Stop as an interruption without a held queue, so in rare cases the plugin may resend a stopped prompt.
- **Resume order** depends on Paseo and the provider. A peer can start the next turn before Continuity sends the notes. If they stay queued for at least five seconds during a turn started by a peer, Continuity can retry steering once. If steering still fails, Paseo can interrupt that turn to deliver the notes.
- **Retry limits** protect your work. Continuity skips the retry if it sees a Stop, a hold on the queue or the notes, another queued prompt, a pending permission, or user input in the turn. It also skips the retry if it cannot verify who started the turn. A Stop, permission request or new prompt arriving after the corresponding check can still race the retry.
- **Resume delivery** is confirmed when the exact message appears in Paseo's transcript and has left its queue. Paseo stores pending notes in agent metadata. Continuity can retry an unconfirmed send once with the same ID. It warns you if delivery stalls or cannot be verified. After a reload, recovery starts on the next agent open, turn start, turn end or stats subscription.
- **Project state** belongs in the project. Before either action the agent should save decisions and progress where a fresh session can find them.

## Development

Development requires **Node.js 22.18+**, npm and tar. The [harness-tooling](https://github.com/hypnotox/harness-tooling) development dependency builds the committed hooks, checks release manifests and tests the packed plugin.

```bash
npm ci
npm run bundle           # rebuild the committed hooks and session dialog
npm run check:manifests  # check release versions and harness entry points
npm run format           # apply formatting and import order
npm run check            # format, lint, typecheck, deadcode, bundle freshness, tests, plugin validators
./awf check              # validate docs/ knowledge bundle and workflow files
```

`npm run check` runs the `claude` and `agy` plugin validators. CI runs `npm run check:ci` without them. For releases, `npm run set-version -- X.Y.Z` updates the manifests and lockfile together. See [AGENTS.md](AGENTS.md) for contributor rules and workflow, and `docs/topics/` for subsystem documentation.

## License

[AGPL-3.0-only](LICENSE). See [NOTICE](NOTICE).
