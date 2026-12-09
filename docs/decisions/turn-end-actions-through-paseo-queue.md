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

**Codex waits instead of queuing.** For Codex the tool records the request for its turn, like a handoff. When that turn completes, the plugin waits until the agent is idle with an empty queue, confirmed by a second read, sends `/compact`, waits for the compaction turn to end, and then sends the continue message. A user prompt arriving in the remaining gap is canceled by Codex; the plugin reads its text from the timeline and sends it again after the continue notice. As with a handoff, a message that reaches the agent before it is quiet, or a stopped or failed requesting turn, cancels the compaction and the agent is told, so it can ask again; a stopped compaction turn ends the action without a continue message, leaving the agent to the user.

**Handoff waits for an idle agent with an empty queue.** When the requesting turn completes, the plugin waits until the agent is idle with an empty queue, creates the successor without a prompt in the same workspace and under the same parent, checks once more that the old agent is still quiet, then sends the kickoff and archives the old agent; a user prompt that reached the old agent during creation archives the successor instead. The successor keeps the provider, model, mode, and thinking level; it gets the old agent's system prompt, MCP servers, and tool policy only if the plugin stored them in metadata when that agent was created. A stopped, interrupted, or failed turn cancels the handoff, and the agent is told. If archiving the old agent fails after the successor took over, the old agent is told not to continue the task. A user prompt arriving in the milliseconds between the last check and the archive would lose its turn.

**Any message that reaches the agent cancels the handoff.** A user who queues or steers a message expects the agent that has the context to answer it, and the same holds for an orchestrator's message or a notification, so the handoff gives way: the tool refuses if messages are already queued; a message queued after the call cancels the pending handoff at once; and a steered message, detected at the turn end because it moved the agent's last user message time, cancels it then. The agent gets a notice that the handoff was canceled and why, so it can ask again later with an updated kickoff. The queue cannot insert ahead of an item, so when the waiting messages are plain user messages the plugin withdraws them and sends them again, the first with the notice in front. Resending would mark another sender's message as the user's, drop a queued provider switch, and turn a leading slash command into plain text, so in those cases the notice is queued after the messages and they stay untouched. Paseo records the plugin's own sends as user messages too, so the plugin tells its own messages apart by their ID prefix.

**Handoff refuses while the agent has live subagents**, because archiving would archive or detach them; the refusal and the tool description point the agent to compaction instead.

**One pending action per agent, recorded in its plugin metadata**, so a request can be settled at the turn end and a second request refused; a compaction whose messages have left the queue, or a handoff whose requesting turn is no longer running, counts as stale, because a restarted plugin can miss the turn end that would have cleared it. A handoff records the requesting turn's ID and runs only when that turn ends.

**Every text the plugin or a sensing hook inserts is wrapped in explicit opening and closing tags** that name its source, such as `<inserted-context source="paseo-continuity/compact">…</inserted-context>`, including the continue message, notices, pressure lines, and the frame around a successor's kickoff. The agent must be able to tell inserted context from user and harness text at a glance; an agent-written kickoff stays intact inside its wrapper.

**The plugin approves its own tools** from `agent.permission.before`, because Claude Code's default mode and Codex's `auto` mode would otherwise prompt and stall unattended work.

## Consequences

- Claude Code, Antigravity, and OpenCode share one simple path; Codex needs a small state machine and keeps a narrow race that is recovered rather than prevented. The root cause, Paseo treating Codex compaction as harmless out-of-band work, is worth reporting upstream.
- User messages queued before the tool call run before compaction, so compaction does not happen at exactly the point the agent chose.
- Orchestrators with running subagents can only compact.
- A successor of an agent created before the plugin was installed starts without the old system prompt, MCP servers, and tool policy.
- Creation settings are copied into the agent's plugin metadata. Paseo already stores them in its own agent records; the copy also makes them readable through the daemon API, including MCP server definitions with any credentials in their environment or headers.

## Related decisions

- [Actions in one Paseo plugin, sensing in one integration per harness](actions-in-paseo-sensing-per-harness.md) places these actions in the Paseo plugin.

## Material alternatives

- **Act immediately in `agent.turn.after`.** Rejected: the hook arrives after the queue has started the next message, so the action could cancel or overtake a user's message. The handoff still starts from that hook, but only after waiting for a quiet agent, and runs outside it because it can outlast Paseo's 30-second hook timeout.
- **Archive the old agent from inside `handoff_session`.** Rejected: archiving cancels the running turn, including the tool call, within about two seconds.
- **Let the agent choose the successor's provider or model.** Deferred by the user; the successor keeps its configuration for now.
