---
type: Change Intent
title: Context continuity for long agent sessions
description: Why and how agents driven by Paseo should sense context pressure and compact or hand off on their own, which harnesses are targeted, the agreed architecture, what probing established, and what remains open.
---

# Intent: context continuity for long agent sessions

## Problem

Agents in long, continuous sessions fill their context window, and the harness then compacts at a point the agent did not choose. Claude Code offers the model no supported way to trigger compaction, and Antigravity has no compaction hooks; whether OpenCode and Codex allow agent-started compaction is unverified.

[pi-tools](https://github.com/hypnotox/pi-tools) solved this for Pi, which is no longer used. Its extensions are a reference, not a base to port.

## Desired outcome

- An agent sees its context pressure as it rises, with advice suited to the level.
- At a safe point it can start compaction with instructions for what to preserve, or a handoff to a fresh agent with a kickoff prompt.
- The action runs only once the agent's turn has settled, and work continues afterwards without the user stepping in. A failed compaction cannot be detected reliably, so the continue message tells the agent how to recognize one.

Done means all four harnesses work end to end: Claude Code, Antigravity (`agy`), OpenCode, and Codex. Work proceeds in that priority order, Claude Code and Antigravity first. omp is out of scope.

## Agreed direction

Agreed with the user after two probe rounds and an independent premise check. Two decision records hold it:

- [Actions in one Paseo plugin, sensing in one integration per harness](../../decisions/actions-in-paseo-sensing-per-harness.md)
- [Turn-end actions through Paseo's message queue](../../decisions/turn-end-actions-through-paseo-queue.md)

Behavior requirements that sit below those decisions:

- The plugin stores no work state. Tool descriptions tell the agent to save durable state where its project keeps it before compacting or handing off.
- Every inserted text, from the plugin or a sensing hook, is wrapped in explicit opening and closing tags naming its source, so the agent sees at once that it is inserted context ([decision](../../decisions/turn-end-actions-through-paseo-queue.md)).
- Sensing resets its level after a compaction, because usage read just afterwards can still show the pre-compaction figure.

Probing follows the isolation rules in [AGENTS.md](../../../AGENTS.md#repository-rules).

## Reusable prior work

From [pi-tools](https://github.com/hypnotox/pi-tools) (archived):

- `extensions/context-usage/index.ts`: the pressure policy. Levels are low, medium (≥70% or ≥150k tokens), high (≥80% or ≥200k), and critical (≥90% or ≥250k), each with advice. The absolute limits matter with 1M-token windows. Pi added the advice to each request instead of storing it in the transcript.
- `extensions/compact/index.ts` and `extensions/handoff/index.ts`: the tuned tool descriptions for `compact_session({ instructions })` and `handoff_session({ kickoff })`, the most reusable part of pi-tools.
- `extensions/context-lifecycle.ts` and `docs/architecture.md` ("Context-operation boundaries"): the tool records a request and returns "queued", acts once the turn has settled, then continues automatically. The code is Pi-specific, but the races it handles will recur.
- `README.md`: user-facing behavior, including the `<extension-context source="…">` wrapper for injected text.
- `extensions/handoff-continuity.ts`: carries the successor's model and thinking level, relevant to choosing the successor.

[boundary-edit](https://github.com/hypnotox/boundary-edit) is the reference for shipping one plugin to several harnesses: repository setup, gates, and packaging. Its `docs/topics/harness-loading.md` records how each harness loads plugins and how to verify that without touching live configuration.

## Probe findings

Established with Paseo 0.19.3, Claude Code 2.1.339, Antigravity 1.5.26, Codex 0.174.0, and OpenCode 2.4.5. Method: throwaway agents on an isolated Paseo daemon (`paseo daemon run --home <tmp>`), a throwaway plugin that logged hook events and exposed a test tool, and reading Paseo's source at tag `v0.19.3`. Each compaction test asked the summary to begin with a marker, then asked the agent to quote its summary's first line.

**Paseo reports per-agent context usage.** `paseo.agents.ref(id).lastUsage` carries `contextWindowUsedTokens` and `contextWindowMaxTokens` for all four providers; a tool handler can read it for its own agent mid-turn. The CLI's `paseo inspect` omits both fields. The daemon keeps `lastUsage` only in memory: it is empty after a daemon restart and, for OpenCode, until the first model step of a session ends. Claude and Codex update it per model request, OpenCode per step, Antigravity on ACP `usage_update`.

**`/compact <instructions>` sent through Paseo:**

| Provider | What Paseo does | Instructions honored | Queued behind a running turn |
|---|---|---|---|
| Claude | passes the text to Claude Code, which compacts natively | yes | yes; compaction is its own turn |
| Antigravity | passes the text to agy over ACP, which compacts natively; the timeline shows a reply, not a compaction item | yes | yes; compaction is its own turn |
| OpenCode | calls its session compaction API | no, dropped | yes; compaction is its own turn |
| Codex | calls `thread/compact/start` out of band | no, dropped | no: it runs at once, cancels the running turn, and a message queued behind it fails with `ActiveTurnNotSteerable` |

**Plugin mechanics:**

- A tool attached in `agent.open.before` reaches the agent only through Paseo's injected MCP server, so it needs Paseo tools enabled (`daemon.tools.enabled`; the probes set the older `daemon.mcp.injectIntoAgents`). `appendSystemPrompt` reached all four providers.
- A tool may call `send(text, { activeTurnBehavior: "queue" })` on its own agent: the call resolves at once, and queued messages run after the turn ends, in order, each slash command in its own turn. Plugins otherwise default to `interrupt`. The tool needs no `agent.turn.after` hook to act after the turn.
- `agent.turn.after` is fire-and-forget and runs after the queue has already started its next delivery. It fires for each compaction turn with `completed`; Codex's out-of-band compaction appears as a turn with ID `autonomous-…`.
- A tool may archive its own agent mid-turn: the turn ends `canceled` ("Interrupted") within about 2 seconds and the queue is cleared. There is no stop method on the agent handle; `send` with `interrupt`, `reload()`, and `archive()` interrupt.
- The SDK can create agents with any provider, model, mode, and initial prompt. Paseo's own provider switch keeps an agent's identity and gives the new session a `<chat-history-summary>` of recent timeline rows, but plugins cannot call it.
- Paseo's `/paseo-handoff` skill only guides an agent to write a briefing and call `create_agent`; it neither retires the old agent nor senses pressure.

**Paseo queue, permissions, and successors** (second round, same versions and isolated daemon):

- Plugin tools prompt for permission in Claude's `default` mode (what agents created without a mode get) and Codex's `auto` mode; Claude `auto`, Codex `auto-review`, OpenCode `build`, and Antigravity `full-access` do not prompt. A plugin can approve its own tools from an `agent.permission.before` hook with `respondToPermission({ behavior: "allow" })`; `toolPolicy` does not cover plugin tools.
- The queue keeps arrival order on Claude: a user message queued before the tool call runs first, and a user message queued after it merges with the continue message into one turn. Nothing was lost.
- On Codex a queued `/compact` overtakes earlier user messages, cancels the running turn, and leaves the queue held, so the user's messages wait until another prompt arrives. Sending `/compact` once the agent is idle with an empty queue still races a user prompt that arrives in between: Codex then cancels the user's turn and does not rerun it.
- `queue.list()` and `queue.withdraw(id)` work from tools and hooks. Plugin and user messages both report `sender: { kind: "user" }`, but `send(text, { messageId })` sets the item ID, so the plugin can recognize its own items. After a stop, queued items are held and run after the user's next prompt unless withdrawn.
- "Idle with an empty queue" needs a confirming re-read: at each turn boundary the status passes through `idle` for about a millisecond while queued items dispatch.
- A tool handler can create the successor through `paseo.workspaces.ref(id).agents.create(...)` with `provider: "provider/model"`, `parent`, mode, and metadata. The agent snapshot does not expose the system prompt, MCP servers, or tool policy; only an `agent.create.before` hook sees them.
- Live subagents are listed with the label filter `paseo.parent-agent-id` (`includeBackground: true`). Archiving archives same-workspace children without an open tab and detaches the others.

**Harness hooks** (second round, outside Paseo with throwaway configuration; Claude Code 2.1.339, Antigravity 1.5.26, Codex 0.174.0, OpenCode 2.4.5):

| Harness | Mid-turn injection | Stored in history | Usage source | Window size | After compaction |
|---|---|---|---|---|---|
| Claude Code | `PostToolUse` `hookSpecificOutput.additionalContext` | yes | last assistant `message.usage` in `transcript_path`, one response behind during tool hooks | not available | `SessionStart` `source: "compact"`, `PostCompact` |
| Antigravity | `PreInvocation` `injectSteps` `systemMessage`, once per model call | yes | `PLANNER_RESPONSE` tokens in `transcript.jsonl` | not available | no event; a `CHECKPOINT` step in the transcript |
| Codex | `PostToolUse` `additionalContext` | yes | `PostModelRequest` `token_usage`; rollout `token_count` | rollout `model_context_window` | `PostCompact`, `SessionStart` `source: "compact"` |
| OpenCode | plugin: session instruction entry (stored, supersedes) or `context` hook push (request only) | either | per-step `tokens` from `ctx.session.context()` | `ctx.model.list()` limits | `session.compaction.ended` |

- Hooks inherit the harness's environment, so `PASEO_AGENT_ID` reaches Claude Code, Antigravity, and Codex hooks. OpenCode plugins run in the server process and see its environment instead.
- Antigravity parses hook output strictly: unknown fields, plain text, or the documented `systemMessage.metadata` make it drop the output, logging only to its own log. Claude Code ignores malformed output silently.
- Antigravity's `-p` mode does not run `/compact`; ACP, which Paseo uses, does.
- Codex skips untrusted hooks silently in `codex exec`. Trust for a plugin's hooks covers a hash of the whole plugin directory, so every plugin update needs the user to review the hooks again.
- OpenCode's `compaction` hook can carry custom instructions by appending a user message to the summary request.
- Antigravity has no compaction hooks ([#1317](https://github.com/google-antigravity/antigravity-cli/issues/1317), [#1442](https://github.com/google-antigravity/antigravity-cli/issues/1442)).

## Open questions

None at the direction level; implementation details are settled in the plan.
