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

A level is reached at a fraction of the context window or at an absolute token count, whichever comes first: medium at 70% or 150k, high at 80% or 200k, critical at 90% or 250k (`DEFAULT_THRESHOLDS`). The absolute limits matter with 1M-token windows. Without a known window only the absolute limits apply. `parseThresholds` reads an override in the same JSON shape, so end-to-end checks can reach a level without a long session.

## Announcements and reset

`observe` announces a level only when it changes, because the harnesses store the inserted line in the transcript and repeating it costs context. The initial low level is never announced. After a compaction, `afterCompaction` resets to low without an announcement, and samples produced at or before the compaction time are ignored: usage read just afterwards can still show the old figure and would re-raise the level. A sample's time is when the harness or Paseo produced the usage, not when the hook read it; for status files it is when the plugin saw the usage change.

## Advice

`pressureNotice` writes one line with the usage figures, the level, and advice, wrapped as inserted context from `pressure`. The `tools` audience names `compact_session` and `handoff_session`; the `user` audience, for sessions without the Paseo plugin, asks the user to run `/compact`.

## Status files

`shared/status.ts` defines the file the Paseo plugin writes per agent ([Paseo plugin](paseo-plugin.md)): agent ID, used tokens, window size when known, and when the plugin saw that usage. `statusFileName` rejects IDs that could leave the directory, and `parseStatus` rejects anything malformed, so a hook falls back to its harness's own data.
