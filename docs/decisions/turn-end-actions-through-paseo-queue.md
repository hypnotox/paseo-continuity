---
type: Architecture Decision
title: Turn-end actions through Paseo's message queue
description: How compact_session and handoff_session take effect only after the calling agent's turn ends, using Paseo's per-agent message queue, plugin metadata for pending state, and a separate path for Codex; and why handoff keeps the successor's configuration and refuses while subagents run.
decision_status: accepted
status: draft
---

# Decision: turn-end actions through Paseo's message queue

## Context

An agent calls `compact_session` or `handoff_session` from inside its own turn. Compacting or retiring the agent mid-turn would cut off the call that asked for it, so the action must wait until the turn ends, then let work continue without the user. Probing Paseo 0.19.3 established:

- A tool may call `send(text, { activeTurnBehavior: "queue" })` on its own agent. The call resolves at once, Paseo delivers queued messages after the turn ends in arrival order, and each slash command runs as its own turn. User messages queued around the tool call kept their order on Claude Code.
- Claude Code and Antigravity compact natively on `/compact <instructions>` and honor the instructions. Paseo maps `/compact` to OpenCode's and Codex's compaction APIs, which drop the instructions.
- Codex is the exception to queuing: Paseo offers every queued `/compact` to Codex out of band, so it runs at once, cancels the running turn, overtakes earlier user messages, and leaves the queue held.
- `agent.turn.after` is fire-and-forget and arrives after Paseo has already started delivering the next queued message, so acting there races queued user messages. "Idle" also flickers for about a millisecond at each turn boundary.
- The queue is persisted across daemon restarts; plugin memory is not. Agents carry plugin metadata that a plugin can write mid-turn.
- Archiving an agent archives its live subagents in the same workspace and detaches the others.

## Decision and rationale

The user agreed the behavior below (successor configuration, refusal with subagents, instructions in the continue message); the mechanisms follow the probe evidence.

**Compaction queues two messages.** `compact_session({ instructions })` queues `/compact <instructions>` and then a continue message, tagged with the plugin's own message IDs. The queue delivers them after the turn in order, with no turn-end hook involved. For providers that drop instructions, the continue message carries them. The continue message stays true if compaction failed and tells the agent how to tell: a failed compaction still ends its turn as completed, so the plugin cannot detect it reliably. If the originating turn is stopped, the plugin withdraws both messages, because Paseo holds the queue after a stop and would run them after the user's next prompt; a cancellation that releases the queue, such as an interrupting message, lets the compaction run.

**Codex waits instead of queuing.** For Codex the plugin waits until the agent is idle with an empty queue, confirmed by a second read, sends `/compact`, waits for the compaction turn to end, and then sends the continue message. A user prompt arriving in the remaining gap would be canceled; the plugin resends its text after compaction.

**Handoff waits for an idle agent with an empty queue.** Then the plugin creates the successor with the kickoff as its first prompt, in the same workspace and under the same parent, and archives the old agent. The successor keeps the provider, model, mode, and thinking level; it gets the old agent's system prompt and MCP servers only if the plugin stored them in metadata when that agent was created.

**A queued user message cancels the handoff.** A user who queues a message expects the agent that has the context to answer it, so the handoff gives way: the tool refuses if user messages are already queued, and a user message queued after the call cancels the pending handoff. The plugin then puts a notice that the handoff was canceled because of queued user messages ahead of those messages, so the agent knows why and can ask again later with an updated kickoff.

**Handoff refuses while the agent has live subagents**, because archiving would archive or detach them; the refusal and the tool description point the agent to compaction instead.

**One pending action per agent, recorded in its plugin metadata**, so a request can be settled at the turn end and a second request refused; an entry whose messages have left the queue counts as stale, because a restarted plugin can miss the turn end that would have cleared it.

**Every text the plugin or a sensing hook inserts is wrapped in explicit opening and closing tags** that name its source, such as `<inserted-context source="paseo-continuity/compact">…</inserted-context>`, including the continue message, notices, pressure lines, and the frame around a successor's kickoff. The agent must be able to tell inserted context from user and harness text at a glance; an agent-written kickoff stays intact inside its wrapper.

**The plugin approves its own tools** from `agent.permission.before`, because Claude Code's default mode and Codex's `auto` mode would otherwise prompt and stall unattended work.

## Consequences

- Claude Code, Antigravity, and OpenCode share one simple path; Codex needs a small state machine and keeps a narrow race that is recovered rather than prevented. The root cause, Paseo treating Codex compaction as harmless out-of-band work, is worth reporting upstream.
- User messages queued before the tool call run before compaction, so compaction does not happen at exactly the point the agent chose.
- Orchestrators with running subagents can only compact.
- A successor of an agent created before the plugin was installed starts without the old system prompt and MCP servers.

## Related decisions

- [Actions in one Paseo plugin, sensing in one integration per harness](actions-in-paseo-sensing-per-harness.md) places these actions in the Paseo plugin.

## Material alternatives

- **Act in `agent.turn.after`.** Rejected: the hook arrives after the queue has started the next message, so the action could cancel or overtake a user's message.
- **Archive the old agent from inside `handoff_session`.** Rejected: archiving cancels the running turn, including the tool call, within about two seconds.
- **Let the agent choose the successor's provider or model.** Deferred by the user; the successor keeps its configuration for now.
