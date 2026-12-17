# paseo-continuity

Keeps coding agents effective across long sessions. As a session's context fills, a lightweight harness hook warns the agent mid-turn; at a safe checkpoint of its own choosing, the agent compacts its context or hands off to a fresh agent and keeps working without you stepping in.

Supports **Claude Code**, **Antigravity** (`agy`), **OpenCode**, **Codex**, and **omp**:

- **Inside [Paseo](https://paseo.sh):** One Paseo plugin gives every agent `compact_session` and `handoff_session`, auto-approves them, and publishes context usage. Per-harness sensing injects pressure notices mid-turn.
- **Outside Paseo:** Sensing integrations still run on their own. At critical pressure, they tell the agent to ask you to run `/compact`.

## Requirements

- **Node.js 22+** on `PATH` for the sensing hooks (nothing to build or `npm install`—every hook is a single committed JavaScript bundle)
- **Paseo 0.20.3+** (optional; required for `compact_session`, `handoff_session`, and the turn counter)
- **OpenCode 2+** (if using OpenCode)
- **omp 19.4+** (if using omp)

## Installation

Install the Paseo plugin once, then install the sensing integration for each harness you use.

### 1. Paseo plugin

Enable plugins and Paseo tools (`daemon.tools.enabled`, which plugin tools rely on), then install the plugin with the Paseo daemon running:

```bash
paseo daemon config set pluginsEnabled true
paseo daemon config set daemon.tools.enabled true
paseo plugin install git:hypnotox/paseo-continuity
```

Run `paseo plugin ls` to confirm `paseo-continuity` is `running`. Existing agents pick up the tools on their next session open.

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

- **Injection:** `PostToolUse` (`additionalContext`), skipping subagent tool calls. A `Stop` hook only counts the turn's last model step for the Paseo plugin.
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

**Specifics**

- **Injection:** `PostToolUse` (`additionalContext`), skipping subagent tool calls. The `Stop` entry only counts the turn's last model step for the Paseo plugin.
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
- **Turn-end compaction:** Because Paseo runs `omp`'s `/compact` out of band (aborting active turns), the plugin waits until the agent is idle with an empty queue before sending `/compact <instructions>` (which `omp` honors), then queues the continue message.

</details>

## How it works

### Pressure levels

Sensing inserts a single `<inserted-context source="paseo-continuity/pressure">` line only when the pressure level changes—or transiently per request on `omp`, where it is never stored in history—and resets silently after compaction. A level triggers when the percentage of the context limit, the absolute token count, or the remaining-token reserve is reached (whichever comes first):

| Level | % of limit | Tokens | Reserve | Advice |
|---|---|---|---|---|
| `medium` | 60% | 250k | — | Continue normally. Preserve important information known only in this session. |
| `high` | 70% | 400k | — | Continue working and save important state. High pressure alone is no reason to compact or hand off. |
| `critical` | 90% | 500k | ≤ 32k left, capped at 20% of the limit | Reduce context at the next safe checkpoint. |

The **context limit** is where the harness would auto-compact on its own, or the context window if smaller—so warnings arrive while the agent can still choose its checkpoint. Absolute token limits keep quality and per-call cost bounded on 1M-token windows; `critical`'s reserve leaves room for a handoff briefing on small windows.

### Continuity tools

When the Paseo plugin is active, agents receive two auto-approved tools and brief system-prompt guidance:

- **`compact_session({ afterCompactMessage, instructions? })`** runs native compaction after the current turn ends. The agent writes the next step and any references it needs in `afterCompactMessage`. The plugin queues these notes after the attempt even if another message arrived or the agent already resumed. Optional `instructions` guide the summary on Claude Code, Antigravity and `omp`. Codex and OpenCode expose only `afterCompactMessage`.
- **`handoff_session({ kickoff })`** — Waits for the turn to end and the agent to go idle, creates a fresh successor in the same workspace and under the same parent (keeping provider, model, mode, thinking level, and captured creation settings), sends the kickoff, and archives the old agent.

At critical pressure, agents should prefer handoff between phases when saved state and a kickoff are enough for a fresh agent. For example, an independent verification pass can start fresh. An investigation that depends on the live session should use compaction.

Every message the plugin or a hook inserts is wrapped in `<inserted-context source="paseo-continuity/…">` tags so the agent can distinguish it from user text.

### Turn counter

A pill above each agent's composer shows how much the agent did on its own since your last message, as `12t · 1c · 0h`: turns, compactions, and handoffs. A turn is one model step with the actions it requests; the harness's sensing integration counts them exactly, so the counter needs it installed. The pill appears after more than one turn, or after any compaction or handoff. Pressing it shows the same counts since your last message and for the whole session.

- **Last input:** Your message, or the parent agent's prompt to a subagent, that starts a turn. Messages steered into a running turn do not reset the counter; one that arrives after the agent settled starts a new turn and does. Notifications, messages from subagents or other agents, schedules, and the plugin's own messages never reset it.
- **Session:** Starts with a new agent, including a fork, and continues across `handoff_session`, whose successor inherits the counts.
- **Compactions:** Manual, automatic, and `compact_session` compactions all count. Claude Code runs no hook after a manual `/compact`, so it appears with the agent's next step.

### Handoff metadata for other Paseo plugins

Each handoff successor is created with metadata `"paseo-continuity.predecessor"` set to its immediate predecessor's Paseo agent ID (string). Other Paseo plugins see it in `agent.create.before`, `agent.open.before`, `agent.create.after`, and agent snapshots.

- **Immediate predecessor only:** A subsequent handoff points to the agent that handed off, not the original session.
- **Predecessor is still live at creation:** The old agent stays unarchived during the successor's `agent.create.before` and initial `agent.open.before`, and is archived only after the kickoff is sent and the old agent is confirmed still quiet.
- **Creation is not proof of completion:** If a message reaches the old agent during creation or kickoff, or sending the kickoff fails, the successor is archived while the old agent continues; a later handoff creates another successor with the same predecessor ID. Avoid irreversible teardown on the predecessor at creation time.
- Other `paseo-continuity` metadata keys (`"paseo-continuity"`, `"paseo-continuity.creation"`, and `"paseo-continuity.stats"`) are internal.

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

- **Turns settle first:** Actions wait for the requesting turn to finish. Stopping a turn cancels a pending compaction or handoff.
- **User messages take precedence on handoff:** Any queued or steered message cancels a pending handoff and notifies the agent so it can answer you with full context. On Claude Code, Antigravity, and OpenCode, earlier messages keep their place ahead of compaction and the follow-up. On Codex and `omp`, a message arriving before the agent goes quiet cancels compaction with a notice.
- **No handoff with open subagents:** `handoff_session` refuses while non-archived subagents exist (archiving the parent would archive or detach them) and points the agent to `compact_session`.
- **Pre-existing agents on handoff:** System prompt, MCP servers, and tool policy are captured when an agent is created (`agent.create.before`), so agents created before the plugin was installed hand off without those settings. Captured settings are stored in agent metadata, which is readable through the daemon API (including any credentials in MCP server definitions). Provider options and launch environment are not carried over.
- **Compaction failures:** Failed compactions still report completed turns on Claude Code and Antigravity, so the post-compaction message is neutral and tells the agent how to recognize if compaction did not run.
- **Codex race recovery:** If `/compact` interrupts a user prompt just as it starts, the plugin resends its text after compaction and flags missing images. A visible Stop or held queue suppresses recovery. Paseo can report a Stop as an interruption without a held queue, so in rare cases the plugin may resend a stopped prompt.
- **Resume delivery** is confirmed when the message appears in Paseo's transcript and has left its queue. Paseo stores pending resume notes in agent metadata. The plugin retries a failed send once with the same ID and warns you if delivery stalls or cannot be verified. It never forces a held queue to run. After a reload, recovery starts on the next agent event or stats subscription.
- **Project state** belongs in the project. Before either action the agent should save decisions and progress where a fresh session can find them.

## Development

Development requires **Node.js 22.18+** (which runs the TypeScript bundle script directly). No lockfile is committed.

```bash
npm install
npm run bundle    # rebuild committed hook bundles in dist/
npm run format    # apply formatting and import order
npm run check     # format, lint, typecheck, deadcode, bundle freshness, tests, plugin validators
./awf check       # validate docs/ knowledge bundle and workflow files
```

`npm run check` runs the `claude` and `agy` plugin validators; CI runs `npm run check:ci` without them. See [AGENTS.md](AGENTS.md) for contributor rules and workflow, and `docs/topics/` for subsystem documentation.

## License

[AGPL-3.0-only](LICENSE). See [NOTICE](NOTICE).
