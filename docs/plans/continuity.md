---
type: Implementation Plan
title: Context continuity, first release
description: Route from an empty repository to compaction, handoff, and context-pressure sensing working end to end on Claude Code, Antigravity, OpenCode, and Codex, in coherent units with their dependencies, early checks, and verification.
---

# Plan: context continuity, first release

## Basis

- Outcome and done criteria: [the continuity intent](../changes/continuity/intent.md). Done means all four harnesses end to end, built in priority order: Claude Code and Antigravity, then OpenCode, then Codex.
- Settled architecture: [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md) and [turn-end actions through Paseo's queue](../decisions/turn-end-actions-through-paseo-queue.md).
- Evidence for the mechanisms: the intent's probe findings. Reusable wording and policy: pi-tools' `context-usage`, `compact`, and `handoff` extensions.
- All verification runs on throwaway homes and the isolated Paseo daemon (AGENTS.md). Antigravity agents started by any Paseo daemon write tool schemas into the user's real `~/.gemini/antigravity-cli/mcp/paseo/`; remove probe-only tool files after each Antigravity check.

## Layout

Paseo compiles a plugin's TypeScript itself and accepts only `index.server.ts`, `index.client.ts`, and modules under `server/`, `client/`, and `shared/` of the plugin directory; `shared/` may not import Node built-ins. Its host modules are `@getpaseo/plugin/*` and `zod`. Hence, at the repository root:

- `paseo-plugin.json` and `index.server.ts`: the Paseo plugin entry.
- `shared/`: pure code used by the plugin and the hooks: pressure policy, advice wording, the injected-text wrapper, the status-file shape. A lint rule keeps Node built-ins out.
- `server/`: the Paseo plugin's own modules, including status-file writes.
- `sensing/<harness>/`: hook sources, outside the Paseo build, importing `shared/` and Node built-ins.
- `dist/`: committed esbuild bundles of the hook entries (not `server/`, which now means the Paseo plugin), with a freshness check in the gate.
- Harness manifests at the root as in boundary-edit (`.claude-plugin/`, Antigravity's `plugin.json`), with hook declarations that point into `dist/`. The repository must not contain a root `.agents/hooks.json`: Antigravity reads that as workspace configuration for anyone who opens the repository.

The unit 1 spike verified this layout with Paseo 0.19.3, Claude Code 2.1.339, and Antigravity 1.5.26: Paseo installed the root plugin from a Git URL and compiled an entry importing `shared/` and `server/` modules with `.ts` extensions; Claude Code ran only the hooks in `hooks/hooks.json`; Antigravity read plugin hooks only from the root `hooks.json`, and its validator advises relative `./dist/…` commands over `${PLUGIN_ROOT}`, which older versions do not set.

`tsconfig.json`, `vitest.config.ts`, `biome.json`, and `knip.json` move from `src/` to these paths in unit 1. `package.json` must keep no `build`, `prepare`, or install-time script, because OpenCode's embedded npm cannot prepare a Git dependency (boundary-edit's harness-loading topic).

## Units

### 1. Shared core and packaging check

- Pressure policy: levels (low, medium at ≥60% or ≥250k tokens, high at ≥70% or ≥400k, critical at ≥85% or ≥500k or ≤32k tokens left; revised with the user for 1M-token windows), the level from used tokens and an optional window size, and the advice line per level in two variants: with the continuity tools, and asking the user to compact. An environment override of the thresholds, so end-to-end checks can reach a level without a long session.
- Reset after compaction: record when a compaction happened and ignore usage samples not newer than it, so a stale pre-compaction figure cannot re-raise the level.
- Status-file contract: location keyed by `PASEO_AGENT_ID`, and shape (the agent ID from the moment the agent gets the tools, then used tokens, window size, and update time). No staleness rule: the plugin removes an agent's file when the agent closes or is archived and all files when it is disabled, and agents do not outlive the daemon. The Paseo plugin writes it (`server/`); hooks read it (`sensing/`). Per-agent level state lives in the same directory, and the plugin's cleanup removes both.
- Injected-text wrapper: explicit opening and closing tags naming the source, used by every message and line the plugin or a hook inserts; adapted from pi-tools' `<extension-context>`.
- Packaging spike on the real layout, before units 2–4 rely on it: install the root plugin, with its entry importing the unit 1 core, from a local Git URL on the isolated daemon; load the Claude Code plugin with a hook under `--plugin-dir` and the Antigravity plugin with a hook through `agy plugin install` under a throwaway `HOME`, and check that each harness loads only its own hook declarations. Adjust the layout if any fails.
- Remove `passWithNoTests` with the first tests.

Verify with unit tests of the policy, the reset rule, and the status contract.

### 2. Paseo plugin: compaction, guidance, status, permissions

Depends on 1.

- First, force a compaction failure on Claude Code and Antigravity and record what the plugin observes and when. `agent.turn.after` arrives after the continue message has been dispatched, and Antigravity reports compaction as an ordinary completed reply. Choose from that how failure reaches the agent, or record that the neutral continue message suffices, before building recovery.
  - Result: a failed compaction ends its turn `completed` on both. Claude Code shows `Error: No messages to compact` in the timeline; Antigravity, before it has advertised its commands, passes `/compact` to the model as plain text. The outcome therefore cannot signal failure, and the continue message is already dispatched when the turn ends. Decision: no separate recovery path; the continue message is neutral and tells the agent that if its conversation was not replaced by a summary, compaction did not run.
- `compact_session({ instructions })` with tagged queue messages, the neutral continue message (carrying the instructions for OpenCode and Codex), and withdrawal when a stop holds the queue, including a stop that arrives while the tool is still queuing.
- One pending action per agent in plugin metadata; an entry whose messages have left the queue is stale and replaced.
- Guidance through `appendSystemPrompt`, with tool descriptions adapted from pi-tools; the description tells the agent to save durable state where its project keeps it.
- Self-approval in `agent.permission.before`.
- Status publisher: subscribe to agent updates and write each agent's status file; remove it with the level state when the agent closes or is archived.
- Codex agents get neither the tool nor the guidance until unit 6.

Verify end to end on the isolated daemon with Claude Code and Antigravity agents, in default and full-access modes: compaction runs after the turn and the agent continues; a stop withdraws the queued messages; a user message queued during the turn is not lost; the status file tracks usage.

### 3. Paseo plugin: handoff

Depends on 2 (pending state, queue tagging).

- `handoff_session({ kickoff })`: refuse while live subagents exist; otherwise record the pending action, wait for an idle agent with an empty queue (confirmed by a second read), create the successor with the same provider, model, mode, and thinking level in the same workspace and parent, archive the old agent.
- Cancellation by queued user messages: refuse when user items are already queued at the call; while a handoff is pending, watch the queue, and on a user item cancel the handoff and put the wrapped cancellation notice ahead of the user's messages. Whether that means withdrawing and re-sending the user items with the notice prepended (keeping attachments), or another queue operation, is settled by a check at the start of this unit.
  - Result: the queue API offers only withdrawal and promotion to interrupt or steer, so the plugin withdraws the waiting messages and sends them again, the first with the notice in front, keeping attachments. Paseo records the plugin's own sends as user messages, so the plugin's messages are told apart by their ID prefix. Verified on Claude Code and Antigravity.
  - Review follow-up: any message that reaches the agent cancels the handoff, including a steered message (Paseo's app steers by default on Claude Code), detected through the agent's last user message time; a stopped, interrupted, or failed turn cancels it with a notice. Messages that a resend would change stay in place, with the notice queued after them. Verified on Claude Code (queued, steered) and Antigravity (queued).
- Capture the system prompt, MCP servers, and tool policy in metadata from `agent.create.before`, and pass them to the successor when present.

Verify end to end with Claude Code and Antigravity: successor configuration, cancellation by a user message queued during the handoff turn (notice before the message, no handoff), and refusal with a live subagent.

### 4. Claude Code and Antigravity sensing

Depends on 1; built alongside 2 and 3. Its inside-Paseo check needs unit 2's status publisher.

- Claude Code: `PostToolUse` injects on level change; the transcript's `compact_boundary` records the compaction; usage is the newer of the status file and the transcript's last response (one response behind).
- Antigravity: `PreInvocation` injects on level change using exactly the documented output fields; a `CHECKPOINT` step records the compaction; usage is the newer of the status file and `transcript.jsonl`.
- Outside Paseo, level state is keyed by the harness session.
- Thresholds are a user setting: export the override's environment variable name from `shared/` and document it in the README, so users can trade cost against quality.
- Find where each harness compacts on its own relative to the window size it reports. If that comes before the window is full, measure the fractions and critical's reserve against that point, so critical fires while the agent can still act.
  - Result: hooks see neither the window nor the threshold, so each hook resolves the threshold from its harness's configuration: Claude Code's `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, settings (`modelSettings`, `autoCompactWindow`), and "auto" at 400K, compacting about 33K earlier; Antigravity's `AGY_CLI_AUTO_COMPACT_OVERRIDE`, else the window. Both hooks also read compaction from the transcript (`compact_boundary`, `CHECKPOINT`) rather than from compaction hooks. Verified outside Paseo through each harness's plugin loading and inside Paseo through the full loop (pressure line, `compact_session`, compaction, reset) on Claude Code and Antigravity.

Add manifest validation to the gate (`claude plugin validate .`, `agy plugin validate .`) with the manifests, as boundary-edit does.

Verify with transcript fixtures trimmed from the probes (including a compaction), then once per harness inside Paseo with the plugin (tool advice, window from the status file) and outside Paseo (user advice, absolute limits).

### 5. OpenCode

Depends on 1, 2, and 3.

- First, check under a throwaway `HOME` and the isolated daemon that an OpenCode plugin loads in the OpenCode server Paseo starts, and how a user installs one there. If it does not, stop and revisit the first ADR with the user.
- OpenCode plugin: usage from `ctx.session.context()`, the window from `ctx.model.list()`, injection through a session instruction entry on level change, the continuity tools detected from the request's tool list, compaction recorded at `session.compaction.ended`.
- Verify sensing inside and outside Paseo, and the Paseo plugin's compaction (the continue message carries the instructions) and handoff on OpenCode.
  - Result: with OpenCode 2.4.5 and Paseo 0.19.3, a plugin listed in the global `plugins` loads in the server Paseo starts, beside Paseo's bridge plugin, which exposes the Paseo tools as `paseo_<name>`; users install it with `opencode plugin add git+<url>` through the package's `exports["./server"]`. The plugin senses in the `context` hook from `ctx.session.context()`, because server events reach every plugin instance and arrive after the next request is built. It adds a changed line to the current request as well as the instruction entry, and after a compaction, which keeps recent messages verbatim, puts a reset line over the last one. The compaction point is the window minus `compaction.buffer`, read from OpenCode's configuration files.

### 6. Codex

Depends on 1, 2, and 3.

- First, under a throwaway `CODEX_HOME`, check that a user-level hook installed with a trust entry written by an external command runs in Codex as Paseo launches it (app-server, not `exec`), and what the trust hash covers. Then decide where the installed hook script lives so its definition, and therefore its trust, stays the same across updates.
- Paseo plugin: the Codex compaction path (wait for idle and empty, send, wait for the compaction turn, continue, resend a canceled user prompt).
- Hooks: `PostToolUse` injection, usage from `PostModelRequest` and the rollout, compaction recorded at `PostCompact`; an install command that writes the hook and its trust entry after the user approves.
- Draft the upstream report about Codex compaction running out of band; filing it is the user's call.

Verify end to end on the isolated daemon: compaction with a user message queued during the turn, handoff, and sensing inside and outside Paseo, including the install command.
  - Result: with Codex 0.174.0 and Paseo 0.19.3, a trusted user-level hook runs under `codex app-server`; trust covers the normalized hook definition, not the script, so the install command copies the hook to a fixed path under `CODEX_HOME`, appends it last in `hooks.json`, and has Codex record the trust through its app-server; rerunning it updates the script without new review. One `PostToolUse` hook suffices: the rollout gives usage, window, and compaction. On Codex, `compact_session` records the request for its turn and, once the agent is quiet, sends `/compact` and the continue message; a prompt Codex cancels in the gap is read from the timeline and sent again, and a message that arrives before the agent is quiet cancels the compaction with a notice. Handoff and Codex compaction share their turn-end steps. Verifying in Paseo showed that a hook could run before Paseo's first usage report and advise as if the tools were missing, so the status file now exists from the moment the agent gets the tools.

### 7. Acceptance, documentation, retirement

Runs alongside each unit for docs; the acceptance pass closes the effort.

- README: what the project does, installation per harness (including enabling Paseo plugins and Paseo tools, `daemon.tools.enabled`, which plugin tools follow), behavior, limits.
- Acceptance per harness: install by the documented route under isolated homes, lower the thresholds through the override, and run the full loop: a pressure line appears, the agent calls a tool, the action runs, the level resets, work continues.
- Topics: move the verified harness and Paseo facts from the intent into path-routed topics as their code lands.
- Activate the ADRs once implementation is verified, then retire the intent and this plan.
