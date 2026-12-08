---
type: Change Intent
title: Context continuity for long agent sessions
description: Why and how agents driven by Paseo should sense context pressure and compact or hand off on their own, which harnesses are targeted, what direction is settled, and which premises and questions remain open before the architecture is designed.
---

# Intent: context continuity for long agent sessions

## Problem

Agents in long, continuous sessions fill their context window, and the harness then compacts at a point the agent did not choose. Claude Code offers the model no supported way to trigger compaction, and Antigravity has no compaction hooks; whether OpenCode and Codex allow agent-started compaction is unverified.

[pi-tools](https://github.com/hypnotox/pi-tools) solved this for Pi, which is no longer used. Its extensions are a reference, not a base to port.

## Desired outcome

- An agent sees its context pressure as it rises, with advice suited to the level.
- At a safe point it can start compaction with instructions for what to preserve, or a handoff to a fresh agent with a kickoff prompt.
- The action runs only once the agent's turn has settled, and work continues afterwards without the user stepping in, with recovery text if anything fails.

Target harnesses, in priority order:

1. Claude Code and Antigravity (`agy`).
2. OpenCode.
3. Codex, as a nice-to-have.

omp is out of scope.

## Agreed direction

These choices are settled; the mechanisms beneath them still need the probing under [Premises to verify](#premises-to-verify).

- **One Paseo plugin performs the actions.** Paseo drives every target harness. The plugin provides agent-callable tools for compaction and handoff (built with `defineAgentTool` and attached in the `agent.open.before` hook), runs them at the end of a turn in `agent.turn.after`, and adds cross-harness guidance through `appendSystemPrompt`.
- **Compaction** sends `/compact <instructions>` to the agent once its turn has ended, then a message to continue.
- **Handoff** creates a successor agent with the kickoff as its first prompt, possibly in another harness or model, then retires the old one.
- **Sensing defaults to small per-harness hooks**, because Paseo appears not to expose per-agent context usage. Each harness gets a hook that injects a pressure line when the level changes. Hook-injected text stays in the transcript, so a hook must not inject it on every request. If probing shows Paseo can obtain usage, revisit this under the first open question.
- **One repository**, not one per harness, holds the plugin, the shared policy and wording, and every harness's sensing hook.

Probing follows the isolation rules in [AGENTS.md](../../../AGENTS.md#repository-rules).

## Reusable prior work

From [pi-tools](https://github.com/hypnotox/pi-tools) (archived):

- `extensions/context-usage/index.ts`: the pressure policy. Levels are low, medium (≥70% or ≥150k tokens), high (≥80% or ≥200k), and critical (≥90% or ≥250k), each with advice. The absolute limits matter with 1M-token windows. Pi added the advice to each request instead of storing it in the transcript.
- `extensions/compact/index.ts` and `extensions/handoff/index.ts`: the tuned tool descriptions for `compact_session({ instructions })` and `handoff_session({ kickoff })`, the most reusable part of pi-tools.
- `extensions/context-lifecycle.ts` and `docs/architecture.md` ("Context-operation boundaries"): the tool records a request and returns "queued", acts once the turn has settled, then continues automatically. The code is Pi-specific, but the races it handles will recur.
- `README.md`: user-facing behavior, including the `<extension-context source="…">` wrapper for injected text.
- `extensions/handoff-continuity.ts`: carries the successor's model and thinking level, relevant to choosing the successor.

[boundary-edit](https://github.com/hypnotox/boundary-edit) is the reference for shipping one plugin to several harnesses: repository setup, gates, and packaging. Its `docs/topics/harness-loading.md` records how each harness loads plugins and how to verify that without touching live configuration.

## Premises to verify

Mostly from documentation or search results, not from testing. Marked *(observed)* where seen locally rather than read.

- **Paseo plugins** ([reference](https://paseo.sh/docs/plugins/reference.md), [hooks](https://paseo.sh/docs/plugins/hooks), [SDK reference](https://paseo.sh/docs/sdk/reference)): tool handlers get an SDK that can create agents and send prompts; `agent.turn.after` reports `completed`, `failed`, or `canceled`. The docs do not cover archiving or interrupting agents, triggering compaction, idle events, or per-agent context usage, and `paseo inspect` shows `LastUsage` as zeros *(observed)*. The SDK reference, the rest of the plugin reference, and Paseo's built-in `/paseo-handoff` skill are unread; the skill may already cover part of handoff.
- **`/compact` pass-through:** Paseo's Antigravity provider treats `compact` as a native agy command and passes it through ACP *(observed in the provider source)*. Whether the Claude, Codex, and OpenCode providers pass `/compact <instructions>` through is unknown.
- **Claude Code:** hooks receive `transcript_path`, and usage is input + cache read + cache creation tokens of the last assistant message. `UserPromptSubmit`, `PostToolUse`, and `SessionStart` can inject `additionalContext`; `SessionStart` with the `compact` matcher can restore a checkpoint. Hooks do not receive the window size, and the model cannot trigger `/compact` itself.
- **Antigravity:** `hooks.json` supports `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop`, which inject a `systemMessage` or `userMessage`. There are no compaction hooks ([#1317](https://github.com/google-antigravity/antigravity-cli/issues/1317), [#1442](https://github.com/google-antigravity/antigravity-cli/issues/1442)). Whether hook input carries token usage or a transcript path is unknown, and agy's sensing design depends on it. [antigravity-kit](https://github.com/vittoriocompagno/antigravity-kit) compacts by sending `/compact` over `agy acp --stdio`.
- **Codex:** [hooks](https://developers.openai.com/codex/hooks) resemble Claude Code's, including `PreCompact`, `PostCompact`, and `SessionStart` with a `^compact$` matcher.
- **OpenCode:** plugins run in-process, and its SDK can summarize a session. Hook names are unchecked.

## Open questions

To settle with the user after probing:

- Inject pressure through per-harness hooks, or through the plugin if Paseo can obtain usage?
- What format do the checkpoint and kickoff take, and where do they live? AWF effort memory is a candidate.
- What is the fallback when a provider does not pass `/compact` through?
- Which model and harness does the successor use after a handoff?
- How should sessions started outside Paseo behave?
- What counts as done for a first release: Claude Code and Antigravity end to end?
