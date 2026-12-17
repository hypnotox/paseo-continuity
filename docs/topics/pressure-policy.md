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

`shared/` holds the policy every sensing integration applies so levels and wording have one home. It must stay free of Node built-ins (enforced by Biome), because the Paseo plugin compiles it as shared code.

## Levels

A level is reached at a fraction of the context limit, at an absolute token count, or at a remaining-token reserve, whichever comes first (`DEFAULT_THRESHOLDS` in `shared/pressure.ts`):

| Level | Fraction of limit | Absolute tokens | Reserve |
|---|---|---|---|
| `medium` | 60% | 250k | — |
| `high` | 70% | 400k | — |
| `critical` | 90% | 500k | ≤ 32k left, capped at 20% of the limit |

- **Why both:** Absolute token limits bound quality degradation and per-call cost on 1M-token windows; fractions govern smaller windows; `critical`'s reserve leaves room for a handoff briefing or compaction on the smallest windows.
- **Context limit:** Where the harness compacts on its own or the window ends, whichever comes first ([Sensing hooks](sensing.md)). When unknown, only absolute token limits apply.
- **Reserve** — A 32k reserve alone would make small windows critical immediately. The default `reserveFraction` limits it to a fifth of the effective limit. Explicit `reserveTokens` without `reserveFraction` remains fixed. Fractions and absolute token thresholds must each be nondecreasing across levels.
- **Override:** `PASEO_CONTINUITY_THRESHOLDS` (`THRESHOLDS_ENV`) accepts JSON matching `DEFAULT_THRESHOLDS` via `parseThresholds`. All three levels are required; invalid values log to stderr (hidden by default in harnesses) and fall back to defaults. End-to-end checks use this override to trigger levels without long sessions.

## Announcements and reset

- `observe` (`shared/pressure-state.ts`) announces a level only when it changes—harnesses that store inserted lines in transcripts would otherwise waste context repeating them. The initial `low` level is never announced.
- After compaction, `afterCompaction` resets to `low` silently and ignores samples produced at or before the compaction timestamp, preventing stale pre-compaction readings from re-raising the level.
- Sample timestamps represent when the harness or Paseo produced the usage (for status files, when the plugin saw usage change), not when the hook read it.
- `sense` (`sensing/sense.ts`) applies these rules uniformly for stateful hooks and plugins, and returns `cleared` when a compaction reset an announced level. Harnesses whose compaction keeps recent messages verbatim (such as OpenCode) then emit `pressureResetNotice` to supersede the surviving pressure line.
- `omp` injects transiently per model request in `pi.on("context", ...)` (never stored in history), so it emits on every call while `level !== "low"` and needs no persisted level state or post-compaction reset notice.

## Advice

`pressureNotice` (`shared/advice.ts`) wraps usage figures, level, and advice in `<inserted-context source="paseo-continuity/pressure">` tags. Medium and high notices tell agents to keep working and preserve important information. High pressure alone should never prompt compaction or handoff.

Only critical notices tell agents to reduce context at the next safe checkpoint. The audience determines how to act.

- **`tools` audience:** Shares `CONTINUITY_CHOICE` in `shared/advice.ts` with the opening prompt. Prefer handoff between phases when the kickoff and saved state suffice. Compact when the live session matters or unarchived subagents prevent handoff.
- **`user` audience:** For sessions without the Paseo plugin; asks the user to run `/compact`.

Claude Code, Antigravity, and Codex hooks choose the audience from the presence of the Paseo status file; the OpenCode plugin checks the outgoing request's tool list; the `omp` extension checks `pi.getActiveTools()`.

## Status files

`shared/status.ts` defines the per-agent file written by the Paseo plugin ([Paseo plugin](paseo-plugin.md)): `{ agentId, usage? }`, where `usage` (present once Paseo reports usage) holds used tokens, optional window size, and the timestamp when the plugin saw that usage. `statusFileName` rejects path-escaping IDs, and `parseStatus` rejects malformed payloads so hooks fall back cleanly to harness-local data.
