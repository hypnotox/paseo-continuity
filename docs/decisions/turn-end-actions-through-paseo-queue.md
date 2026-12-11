---
type: Architecture Decision
title: Turn-end actions through Paseo's message queue
description: How compact_session and handoff_session take effect only after the calling agent's turn ends, using Paseo's per-agent message queue, plugin metadata for pending state, and a separate path for Codex and omp; and why handoff keeps the successor's configuration and refuses while subagents run.
decision_status: active
status: stable
---

# Decision: turn-end actions through Paseo's message queue

## Context

An agent calls `compact_session` or `handoff_session` from inside its own turn. Compacting or retiring the agent mid-turn would cut off the call that asked for it, so the action must wait until the turn ends, then let work continue without the user. Probing Paseo 0.19.3 established:

- A tool may call `send(text, { activeTurnBehavior: "queue" })` on its own agent. The call resolves at once, Paseo delivers queued messages after the turn ends in arrival order, and each slash command runs as its own turn. User messages queued around the tool call kept their order on Claude Code.
- Claude Code, Antigravity, and omp honor `/compact <instructions>` natively. Paseo maps `/compact` to OpenCode's and Codex's compaction APIs, which drop the instructions.
- Codex and omp are the exceptions to queuing: Paseo offers every queued `/compact` to both out of band, so it runs at once and cancels or aborts the running turn. On Codex it also overtakes earlier user messages and leaves the queue held; on omp it runs under Paseo's foreground mutation lock without emitting a compaction turn.
- `agent.turn.after` is fire-and-forget and arrives after Paseo has already started delivering the next queued message, so acting there races queued user messages. "Idle" also flickers for about a millisecond at each turn boundary.
- The queue is persisted across daemon restarts; plugin memory is not. Agents carry plugin metadata that a plugin can write mid-turn.
- Archiving an agent archives its live subagents in the same workspace and detaches the others.

## Decision and rationale

The user agreed the behavior below (successor configuration, refusal with subagents, instructions in the continue message); the mechanisms follow the probe evidence.

- **Compaction queues `/compact`; the continue message follows only when needed.** `compact_session({ instructions })` queues `/compact <instructions>` tagged with the plugin's own message ID, so Paseo runs it as its own turn after the requesting turn. When that compaction turn ends, the plugin reads it from the timeline and sends a continue message only if the model did not carry on in it after compacting. Antigravity's model often keeps working inside the compaction turn (established with Antigravity 1.5.27 through Paseo 0.20.3); a continue message queued behind that work was at best redundant and at worst prompted users to send it, cancelling the work. The check applies to every queued provider, because whether a model continues after compaction is harness and model behavior that varies between runs and versions. On providers that drop instructions, the continue message repeats them. Because a failed compaction still ends its turn as completed, the continue message is neutral and tells the agent how to recognize failure. If a stop ends the requesting turn, the plugin withdraws `/compact` so Paseo does not hold it for the user's next prompt; cancellations that release the queue (such as an interrupting message) let compaction run. A canceled compaction turn, or someone else's message taking the next turn, sends no continue message.
- **Codex and omp wait instead of queuing.** On both providers, `compact_session` records the request for its turn and waits until the turn completes and the agent is idle with an empty queue (confirmed by a second read). On Codex, the plugin sends `/compact`, waits for the `autonomous-` compaction turn to finish, recovers any user prompt text canceled in the gap from the timeline, and sends the continue message carrying the instructions. On omp, the plugin sends `/compact <instructions>` (which omp honors) and immediately queues the continue message outside the agent's task chain, where Paseo's foreground mutation lock runs it after compaction finishes. On both, any message arriving before the agent is quiet, or a stopped or failed requesting turn, cancels compaction with a notice; on Codex, a stopped compaction turn ends without a continue message.
- **Handoff waits for an idle agent with an empty queue.** When the requesting turn completes, the plugin waits for a quiet agent, creates the successor without a prompt in the same workspace and under the same parent, reconfirms the old agent is quiet, sends the kickoff, reconfirms the old agent is still quiet, and archives the old agent (if a prompt intervened during creation or kickoff, it archives the successor instead). The successor keeps provider, model, mode, and thinking level, plus system prompt, MCP servers, and tool policy when captured in metadata at creation. Stopped, interrupted, or failed turns cancel with a notice; if archiving fails after handover, the old agent is told not to continue. A prompt arriving in the milliseconds between the final check and archive would lose its turn.
- **Any message reaching the agent cancels the handoff.** Users, orchestrators, and notifications expect the agent holding context to answer them: the tool refuses if messages are already queued, queued messages cancel immediately, and steered messages (detected via last user message time) cancel at turn end. Waiting messages stay untouched in Paseo's queue and the cancellation notice is queued behind them, so user prompts are never withdrawn or lost. Plugin messages are identified by their ID prefix.
- **Handoff refuses while live subagents exist**, because archiving would archive or detach them; the refusal and tool description point the agent to `compact_session` instead.
- **One pending action per agent in plugin metadata**, preventing concurrent requests. A compaction whose messages left the queue, or a handoff whose requesting turn no longer runs, counts as stale and is replaced or cleared.
- **All inserted text is wrapped in explicit opening and closing tags** naming its source (e.g., `<inserted-context source="paseo-continuity/compact">…</inserted-context>`) so agents distinguish inserted context from user and harness text; agent-written kickoffs stay intact inside the wrapper.
- **The plugin auto-approves its own tools** in `agent.permission.before`, because Claude Code's `default` mode, Antigravity's `default` mode, Codex's `auto` mode, and omp's `ask` mode would otherwise prompt and stall unattended work.

## Consequences

- Claude Code, Antigravity, and OpenCode share one queued path; Codex and omp share the after-turn path (Codex adds an autonomous-turn wait and prompt recovery; omp relies on Paseo's foreground mutation lock). The root cause—Paseo treating compaction as harmless out-of-band work—is worth reporting upstream.
- User messages queued before `compact_session` run before compaction, so compaction does not happen at the exact moment the agent chose.
- Orchestrators with running subagents can only compact.
- On the queued path, the continue message depends on the plugin seeing the compaction turn end; a plugin restart during compaction loses it, and the agent then waits for the user.
- A successor of an agent created before the plugin was installed starts without the old system prompt, MCP servers, and tool policy.
- Copying creation settings into plugin metadata makes them readable through the daemon API, including any credentials in MCP server definitions.

## Related decisions

- [Actions in one Paseo plugin, sensing in one integration per harness](actions-in-paseo-sensing-per-harness.md) places these actions in the Paseo plugin.

## Material alternatives

- **Queue the continue message together with `/compact`.** Superseded: the message waits behind any work the model does in the compaction turn, so on Antigravity it sat in the queue while the agent kept working and invited the user to send it, which force-cancelled that work.
- **Skip the continue message on Antigravity only.** Rejected: whether the model continues varies by run (Antigravity did not continue when its summary told it to wait), so Antigravity needs the check anyway, and one check for every queued provider avoids encoding model behavior per provider.
- **Act immediately in `agent.turn.after`.** Rejected: the hook arrives after the queue has started the next message, so the action could cancel or overtake a user's message. Handoff starts from that hook only after waiting for a quiet agent, and runs outside it because it can outlast Paseo's 30-second hook timeout.
- **Archive the old agent from inside `handoff_session`.** Rejected: archiving cancels the running turn, including the tool call, within about two seconds.
- **Withdraw and resend plain user messages to prepend the cancellation notice.** Rejected: Paseo's queue has no atomic replace or insert-at-front operation, so a failed resend or plugin stop between `withdraw` and `send` drops queued user prompts. Leaving waiting messages untouched and queueing the notice behind them matches how slash commands, non-user senders, provider switches, and already-started turns are handled.
- **Let the agent choose the successor's provider or model.** Deferred by the user; the successor keeps its configuration for now.
