---
type: Project Topic
title: Pressure policy
description: The context pressure levels, the advice wording, the reset after compaction, and the status-file contract shared by the Paseo plugin and the sensing hooks; read before changing thresholds, advice, or what a hook reads.
paths:
  - "shared/pressure.ts"
  - "shared/pressure-state.ts"
  - "shared/advice.ts"
  - "shared/status.ts"
---

# Pressure policy

`shared/` holds the policy every sensing integration applies, so the levels and wording have one home. It must stay free of Node built-ins, because the Paseo plugin compiles it too.

## Levels

A level is reached at a fraction of the context limit or at an absolute token count, whichever comes first: medium at 60% or 250k, high at 70% or 400k, critical at 85% or 500k, or once 32k tokens or fewer remain (`DEFAULT_THRESHOLDS`). The token limits bound quality loss and per-call cost, which grow with the tokens in use whatever the window size, so they decide in 1M-token windows. The fractions decide in smaller windows, and critical's reserve leaves room for a handoff briefing or a compaction in the smallest. The context limit is where the harness compacts on its own or the window ends, whichever comes first, so a level arrives while the agent can still choose its point; the sensing hooks find it ([Sensing hooks](sensing.md)). Without a known limit only the token limits apply. Users override the thresholds with `PASEO_CONTINUITY_THRESHOLDS` (`THRESHOLDS_ENV`), JSON in the shape of `DEFAULT_THRESHOLDS` read by `parseThresholds`; an invalid override is written to the hook's stderr, which harnesses do not show by default, and the defaults apply. End-to-end checks use it to reach a level without a long session.

## Announcements and reset

`observe` announces a level only when it changes, because the harnesses store the inserted line in the transcript and repeating it costs context. The initial low level is never announced. After a compaction, `afterCompaction` resets to low without an announcement, and samples produced at or before the compaction time are ignored: usage read just afterwards can still show the old figure and would re-raise the level. A sample's time is when the harness or Paseo produced the usage, not when the hook read it; for status files it is when the plugin saw the usage change. `sense` (`sensing/sense.ts`) applies these rules for every harness and reports `cleared` when a compaction reset a level the agent had been told about. A harness whose compaction keeps recent messages verbatim, which keeps the last pressure line too, then inserts `pressureResetNotice` so the stale line is superseded; OpenCode is such a harness.

## Advice

`pressureNotice` writes one line with the usage figures, the level, and advice, wrapped as inserted context from `pressure`. The `tools` audience names `compact_session` and `handoff_session`; the `user` audience, for sessions without the Paseo plugin, asks the user to run `/compact`. Each integration decides the audience: the Claude Code and Antigravity hooks from the presence of the Paseo status file, the OpenCode plugin from the request's tool list.

## Status files

`shared/status.ts` defines the file the Paseo plugin writes per agent ([Paseo plugin](paseo-plugin.md)): agent ID, used tokens, window size when known, and when the plugin saw that usage. `statusFileName` rejects IDs that could leave the directory, and `parseStatus` rejects anything malformed, so a hook falls back to its harness's own data.
