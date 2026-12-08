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

Agreed with the user after probing ([Probe findings](#probe-findings) hold the evidence). An independent premise check then found races and stale-state problems in the mechanisms; the bullets include its corrections, which the user has not yet reviewed.

- **One Paseo plugin performs the actions** and adds cross-harness guidance through `appendSystemPrompt`. It stores no work state: tool descriptions tell the agent to save durable state where its project keeps it before acting. It keeps one pending action per agent and records it in the agent's plugin metadata, so a daemon or plugin restart can finish or drop it instead of leaving the agent idle.
- **`compact_session({ instructions })`** queues `/compact <instructions>` and then a continue message on its own agent, so both run in order once the turn ends. Where a provider drops the instructions (OpenCode, Codex), the continue message carries them. The continue message is worded so it stays true if compaction failed; a failed compaction turn gets recovery text. If the originating turn is canceled, the plugin withdraws both queued messages, since Paseo would otherwise hold and run them after the user's next prompt.
- **Codex** runs `/compact` at once even when it is queued, canceling the running turn. The plugin therefore waits until the agent is idle with an empty queue, sends `/compact`, waits for the resulting compaction turn to end, then sends the continue message.
- **`handoff_session({ kickoff })`** records the request. Once the agent is idle with an empty queue, the plugin creates a successor with the kickoff as its first prompt, in the same workspace and under the same parent, moves any user messages still queued to the successor, then archives the old agent. The successor uses the same provider, model, mode, and thinking level; choosing another is out of scope for now. Archiving also archives the old agent's live subagents.
- **Sensing lives in separate harness plugins**, one per harness, whose hooks inject one pressure line only when the level changes, since injected text stays in the transcript (OpenCode's request-time `context` hook may not need that limit). Under Paseo, the Paseo plugin writes each agent's used tokens and window size to a status file keyed by `PASEO_AGENT_ID`, which Paseo already sets in every harness process; the hooks read it. Without that file the hooks compute usage from the harness's own data and apply the absolute token limits. Hooks reset their level after a compaction, because usage read just afterwards can still show the old figure.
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

**Harness hooks**, for sessions outside Paseo:

- Antigravity hook input carries `transcriptPath` (`…/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`) on every event, but no token usage or window size. Model responses in the sibling `transcript.jsonl` carry `input_tokens`, `cache_read_tokens`, and `output_tokens`. Workspace hooks live in `.agents/hooks.json`; injected `systemMessage` and `userMessage` steps stay in the history ([hooks documentation](https://antigravity.google/docs/hooks.md)).
- Antigravity has no compaction hooks ([#1317](https://github.com/google-antigravity/antigravity-cli/issues/1317), [#1442](https://github.com/google-antigravity/antigravity-cli/issues/1442)).
- Not probed, from documentation only: Claude Code hooks receive `transcript_path` but not the window size, can inject `additionalContext` from `UserPromptSubmit`, `PostToolUse`, and `SessionStart`, and the `compact` matcher on `SessionStart` can restore a checkpoint. [Codex hooks](https://developers.openai.com/codex/hooks) are similar and add `PreCompact` and `PostCompact`. OpenCode runs plugins in-process; its hook names are unchecked.

## Open questions

- When the old agent has live subagents, should handoff refuse (the tool tells the agent to finish or detach them first), or detach them before archiving? Proposed: refuse.
- Which hook event injects text mid-turn in each harness, and where does it read usage? Documentation suggests Claude Code `PostToolUse` (`additionalContext`), Antigravity `PreInvocation` (`PostToolUse` cannot inject), Codex `PostToolUse` with usage stashed from `PostModelRequest`, and OpenCode's `context` hook; none is probed. Whether an Antigravity invocation is one model call or a whole run decides whether its sensing works mid-turn.
- Do plugin tools prompt for permission in default modes (OpenCode's bridge asks for every plugin tool; Claude may prompt for MCP tools)? The probes ran in full-access modes only.
- Do the queue races in the handoff and Codex paths behave as traced from source when a user message is queued during the turn?
- What does `agents.create` let the successor inherit beyond provider, model, mode, and thinking level: system prompt, MCP servers, labels?
- Does Codex report fresh usage after compaction, and does OpenCode's compaction step report a misleading pre-compaction figure?
