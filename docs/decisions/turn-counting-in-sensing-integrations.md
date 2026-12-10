---
type: Architecture Decision
title: Turn counting in the sensing integrations, placed by time
description: Why the turn counter's model steps and compactions are counted by each harness's sensing integration into counts files, while the Paseo plugin adds input marks, handoffs, and session continuity, and why input marks are times rather than counter snapshots.
decision_status: active
status: stable
---

# Decision: turn counting in the sensing integrations, placed by time

## Context

Each agent shows a turn counter: model steps (one model response with the actions it requests), compactions, and handoffs, since the last input and since its session started. A session continues only through compaction and handoff. Input is a person's message or a parent's prompt to its subagent, but not a message steered into a running turn, a notification, a schedule, or the plugin's own messages.

Reading Paseo 0.20.3's provider adapters and probing it with throwaway agents established:

- Paseo has no per-step signal. Its `lastUsage` updates several times per request on Claude Code and from a timer on `omp`, and plugin hooks run around turns and tool calls, not model calls.
- Its timeline cannot tell sequential tool-only steps from parallel tool calls in one step, so counting from it would only approximate.
- Each harness's sensing integration already runs between model calls ([Actions in Paseo, sensing per harness](actions-in-paseo-sensing-per-harness.md)) and can read exact steps and compactions from its harness: response IDs in Claude Code and Codex transcripts, one `PreInvocation`, `context` hook, or `context` event per model call on Antigravity, OpenCode, and `omp`, and each harness's compaction record or event.
- Some occurrences are seen late. Claude Code runs no hook after a manual `/compact`, so the compaction is counted at the next hook, after the input that followed it.

## Decision and rationale

The user chose exact counting per harness over an approximation from Paseo's timeline, and agreed this design.

**Sensing integrations count steps and compactions.** Each writes `~/.cache/paseo-continuity/counts/<agent id>.json`, keyed by `PASEO_AGENT_ID` like the status file, or by OpenCode session ID, since the shared OpenCode server has no agent ID but Paseo reports that session ID for the agent. A file holds each kind's total and its latest occurrence times. Integrations already have the transcript or event in hand, so exact counting costs a few reads, and every harness gets the same counter.

**The Paseo plugin owns what only Paseo knows.** It classifies input from the timeline at `agent.turn.before`, counts handoffs it performs, carries a predecessor's counts to its successor, and serves the counter to the composer pill.

**Input marks are times.** The plugin records when the input arrived. While the kept times reach back to that mark, it places each counted occurrence before or after it by its time and saves the totals at the mark; once they no longer do, it counts from the saved totals. A snapshot of the totals taken at input time would miscount anything a hook records late, such as Claude Code's manual compaction.

## Consequences

- Counts are exact on all five harnesses, but only where the sensing integration is installed and runs under Paseo. Without it, the counter shows handoffs only; the user accepted this, since the plugin is not used without its integrations.
- Codex needs a `Stop` hook and Claude Code a `Stop` hook to count each turn's final response, which no tool hook sees; existing Codex installs must re-run the installer.
- Counts files are a second contract between the plugin and the integrations, alongside status files. They outlive the plugin process, so the plugin removes them when an agent is archived or removed.
- An occurrence recorded only after the kept times stopped reaching the mark (64 later occurrences of its kind) counts as after the input, whatever its time.

## Related decisions

- [Actions in Paseo, sensing per harness](actions-in-paseo-sensing-per-harness.md) establishes the integrations that count here and the status-file pattern the counts files follow.

## Material alternatives

- **Count in the Paseo plugin from usage updates or the timeline.** No per-harness code, but usage updates are not one per request, and the timeline merges sequential tool-only steps with parallel calls. Rejected by the user in favor of exact counts.
- **Count user-level turns instead of model steps.** Simpler and visible in Paseo, but the user defined a turn as one model response with its actions, which is what shows how hard an agent works between inputs.
- **Mark input with a snapshot of the totals.** Rejected because late-counted occurrences would land on the wrong side of the input.
