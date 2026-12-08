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
- The action runs only once the agent's turn has settled, and work continues afterwards without the user stepping in, with recovery text if anything fails.

Done means all four harnesses work end to end: Claude Code, Antigravity (`agy`), OpenCode, and Codex. Work proceeds in that priority order, Claude Code and Antigravity first. omp is out of scope.

## Agreed direction

Agreed with the user after probing ([Probe findings](#probe-findings) hold the evidence). An independent premise check and a second probe round then corrected the mechanisms; the bullets include those corrections.

- **One Paseo plugin performs the actions** and adds cross-harness guidance through `appendSystemPrompt`. It stores no work state: tool descriptions tell the agent to save durable state where its project keeps it before acting. It keeps one pending action per agent and records it in the agent's plugin metadata, so a daemon or plugin restart can finish or drop it instead of leaving the agent idle. It approves its own tools from `agent.permission.before`, so they never prompt.
- **`compact_session({ instructions })`** queues `/compact <instructions>` and then a continue message on its own agent, so both run in order once the turn ends. Where a provider drops the instructions (OpenCode, Codex), the continue message carries them. The continue message is worded so it stays true if compaction failed; a failed compaction turn gets recovery text. The plugin tags both messages with its own message IDs; if the originating turn is canceled, it withdraws them, since Paseo would otherwise hold and run them after the user's next prompt.
- **Codex** runs `/compact` at once even when it is queued, canceling the running turn and holding the queue. The plugin therefore waits until the agent is idle with an empty queue (confirmed by a second read), sends `/compact`, waits for the resulting compaction turn to end, then sends the continue message. A user prompt arriving in the gap of a few milliseconds would still be canceled; if that happens, the plugin resends that prompt's text after compaction. The underlying mismatch, Paseo treating Codex compaction as harmless out-of-band work, is worth reporting upstream.
- **`handoff_session({ kickoff })`** records the request. Once the agent is idle with an empty queue, the plugin creates a successor with the kickoff as its first prompt, in the same workspace and under the same parent, moves any user messages still queued to the successor, then archives the old agent. The successor uses the same provider, model, mode, and thinking level; choosing another is out of scope for now. Its system prompt and MCP servers are copied only if the plugin saw the old agent's creation and stored them in metadata then. Because archiving also archives the old agent's live subagents, `handoff_session` refuses while the agent has any, and its description and refusal tell the agent to compact instead.
- **Sensing lives in a separate integration per harness**, a harness plugin or, for Codex, user-level hooks, whose hooks inject one pressure line only when the level changes, since injected text stays in the transcript (OpenCode's request-time `context` hook may not need that limit). The Codex sensing hooks install as user-level hooks rather than a Codex plugin, because Codex ties a plugin's hook trust to a hash of the whole plugin directory and would ask for review after every update; a user-level hook's trust covers only its definition. Under Paseo, the Paseo plugin writes each agent's used tokens and window size to a status file keyed by `PASEO_AGENT_ID`, which reaches Claude Code, Antigravity, and Codex hooks; the hooks read it. The OpenCode plugin reads tokens and the window from OpenCode itself, and tells whether the continuity tools are present from the request's tool list. Without that file the hooks compute usage from the harness's own data and apply the absolute token limits. Hooks reset their level after a compaction, because usage read just afterwards can still show the old figure.
- **Outside Paseo**, or under Paseo without the continuity plugin, the advice asks the user to compact instead of naming tools that are not there. The status file tells the hooks which case applies; `PASEO_AGENT_ID` alone does not, because Paseo sets it for every agent.
- **One repository**, not one per harness, holds the Paseo plugin, the shared policy and wording, and every harness plugin.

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

- A tool attached in `agent.open.before` reaches the agent only through Paseo's injected MCP server, so it needs `daemon.mcp.injectIntoAgents`. `appendSystemPrompt` reached all four providers.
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
