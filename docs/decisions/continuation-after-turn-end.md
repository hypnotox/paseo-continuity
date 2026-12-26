---
type: Architecture Decision
title: Continuing work after compaction and handoff
description: Why resume notes are independent of summary instructions, how Paseo confirms delivery, and when a successor takes over the work.
decision_status: active
status: stable
---

# Continuing work after compaction and handoff

The [Paseo plugin](actions-in-paseo-sensing-per-harness.md) tracks each resume message or kickoff until it can confirm delivery or tell the user what needs attention. A peer message can start a turn while the agent's own resume notes remain queued. Work on that turn says nothing about whether the notes arrived.

## Retained decisions

- **Wait for the requesting turn to end.** Compaction and archival can cancel the call that requested them. Keep one pending action per agent in Paseo metadata so a second call cannot replace a live request.
- **Respect the queue.** Paseo can start the next message before reporting the previous turn's end. Keep waiting messages in place. There is no atomic way to withdraw and reinsert them with a notice. Send cancellation notices behind them.
- **Use native compaction.** Queue `/compact` behind earlier prompts on Claude Code, Antigravity and OpenCode. On Codex and omp it can interrupt work even when queued, so require a successful requesting turn and two quiet observations with an empty queue. Cancel if input intervenes before then. Wait for Codex's autonomous compaction turn and recover text it interrupted. On omp the foreground lock serializes the follow-up behind compaction without a turn event.
- **Keep the successor's working environment.** Create it without a prompt in the same workspace and under the same parent. Keep provider, model, mode and thinking level. Carry the system prompt, MCP servers and tool policy captured at creation. Agents that predate capture lack these settings. Preserving tool access means MCP credentials in metadata remain visible to callers of the daemon API.
- **Protect other work.** Refuse handoff with queued messages or unarchived subagents. Archiving the parent would archive or detach them. Recommend compaction in that case. Wait for a successful turn and a quiet agent, recheck after creating the successor and cancel if queued or steered input intervenes before kickoff.
- **Preserve provenance.** Wrap inserted messages in source-labelled `<inserted-context>` tags and keep the agent's kickoff intact. Identify plugin sends by ID. Auto-approve only the plugin's own tools so permission prompts do not stall unattended continuation.

## New decisions

**Respect Stop silently.** A cancellation notice after Stop would start a new turn. Withdraw a waiting compaction command when Stop holds the queue. An interrupting message that releases the queue can still let the command run. After a restart, recover recorded commands and deliveries. A missed turn end alone cannot authorize an interrupting command or fresh handoff.

**Separate summary instructions from resume notes.** Require `afterCompactMessage` on every `compact_session` call. Expose optional `instructions` only where they guide the native summary. Passing them to the agent afterward would change their meaning. Codex and OpenCode discard native instructions.

**Always send the notes after a non-canceled attempt.** A model can keep working during compaction or stop after it. Other input and apparent progress never substitute for the follow-up. Send it after the attempt so a user need not force a waiting message through an active compaction turn. Keep it neutral because failed summaries can look complete. Give newer user instructions priority and guard against repeating work.

**Let the notes join an active turn.** Paseo can start a peer's turn before the compaction hook runs. Sending earlier risks including the notes in the summary, and an ordinary queued prompt can wait through every tool call in the peer turn. Send the notes from the agent to itself. This lets Paseo steer them into active work without immediately replacing the turn when steering is unavailable.

**Allow one guarded interruption.** A provider can leave the notes queued after declining to steer. For a verified peer-only turn, prompt recovery takes priority over preserving that turn. Give steering time to work, then allow one promotion of the existing item, even if it interrupts the peer. Keep the queue untouched on observed Stop, hold, competing prompts, pending permission or uncertain input. Record the decision before acting so a restart or lost reply cannot repeat the interruption.

**Confirm the exact message.** Require the resume notes or kickoff to leave the queue and appear in the intended agent's transcript under their own ID. No model acknowledgment is required. Persist the message, route and attempt before sending. Inspect both sources before retrying an uncertain send once with the same ID and route. Never repeat a known accepted message or replay a native command on recovery. Report stalled or unverifiable delivery in Paseo and retain a warning in the session details.

**Transfer ownership once.** Record the successor before sending its kickoff. Only an unstarted successor can be rolled back. Once delivery is confirmed, retire and archive the predecessor. Forward peer-only wakes to the current successor with the original sender and archive the predecessor again. Keep new human input on the addressed agent. Leave ambiguous input and new subagents for review. A failed archive must never prompt both agents to resume.

## Evidence and limits

Isolated probes on Paseo 0.19.3 established the queue and archive constraints. On 0.20.3, Antigravity 1.5.27 sometimes continued on its own and sometimes stopped. On 0.21.6, scripted peer traffic during compaction reached Claude Code, Codex, OpenCode and omp in different orders relative to the notes. A peer could also wake an archived predecessor. The [plugin topic](../topics/paseo-plugin.md) records provider versions, delivery checks and recovery limits.

On Paseo 0.22.4, isolated Codex tests confirmed both steering into a peer turn and replacement when steering was declined. Paseo has no atomic way to reserve the first prompt after compaction, promote only while the same queue and turn remain eligible, or archive a quiet agent. A Stop, permission request or new prompt after the last check for each can still be missed. The predecessor receives instructions to leave peer-only work to the successor. A Stop while the plugin is offline can look like normal completion, and an already dispatched omp message can still run.

This replaces the earlier queue policy (`git show 7709e7d:docs/decisions/turn-end-actions-through-paseo-queue.md`).
