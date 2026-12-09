---
type: Architecture Decision
title: Actions in one Paseo plugin, sensing in one integration per harness
description: Why compaction and handoff are agent tools of a single Paseo plugin while context-pressure sensing runs in small per-harness hooks that read a status file from that plugin, and why all of it lives in one repository.
decision_status: active
status: stable
---

# Decision: actions in one Paseo plugin, sensing in one integration per harness

## Context

Agents in long sessions on Claude Code, Antigravity, OpenCode, Codex, and omp need to see their context pressure as it rises and to start compaction or a handoff themselves. Paseo drives all five harnesses. Probing Paseo 0.19.3 established:

- A Paseo plugin can give every agent the same tools, whatever its harness, through `defineAgentTool` and the `agent.open.before` hook. A tool handler gets an SDK that can read its own agent's context usage (`lastUsage.contextWindowUsedTokens` and `contextWindowMaxTokens`), queue messages to it, create agents, and archive them.
- A plugin cannot add text to an agent's requests while a turn runs. It can only append system-prompt text when a session opens and act around tool calls and turn ends. Long autonomous turns are where pressure matters most.
- Each harness has a hook or plugin event that injects text between model calls inside a turn: Claude Code and Codex `PostToolUse`, Antigravity `PreInvocation`, OpenCode's plugin API, and omp's extension `context` hook. Claude Code and Antigravity hooks cannot see the context window size; Codex, OpenCode, and omp expose it (omp also exposes its auto-compaction threshold).
- Paseo sets `PASEO_AGENT_ID` in every harness process, and Claude Code, Antigravity, and Codex hooks inherit it. OpenCode plugins run in the OpenCode server process and do not.

## Decision and rationale

The user agreed this split after the probes.

**One Paseo plugin performs the actions.** It provides `compact_session` and `handoff_session` to every agent and adds cross-harness guidance through `appendSystemPrompt`. Writing the actions once against Paseo gives all five harnesses the same tools and wording; the harness differences that remain (how each handles `/compact`) are handled inside the plugin.

**Each harness gets a small sensing integration.** Claude Code and Antigravity get harness plugins, Codex gets user-level hooks (because Codex ties a plugin's hook trust to a hash of the whole plugin directory and would ask the user to review again after every update, while a user-level hook's trust covers its definition), OpenCode gets a server plugin, and omp gets an in-process extension. Integrations that persist injected text in history emit one line only when the pressure level changes; omp's `context` hook injects transiently per request without storing to history, so it emits on every call while pressure is elevated (`medium`, `high`, or `critical`) and stays silent at `low`.

**The Paseo plugin publishes usage in a status file keyed by `PASEO_AGENT_ID`.** Paseo already measures used tokens and window size for every agent, including the window size that Claude Code and Antigravity hooks cannot see. The file also tells a hook that the continuity tools exist; `PASEO_AGENT_ID` alone does not, because Paseo sets it for every agent. Without the file, a hook computes usage from its harness's own data and applies the absolute token limits. The OpenCode plugin and omp extension read usage and limits directly from their harness and detect the tools from the active tool list.

**One repository holds the Paseo plugin, the shared pressure policy and wording, and every sensing integration**, so the policy and the advice text have one home.

## Consequences

- Sensing works mid-turn on all five harnesses, and also in sessions started outside Paseo, where the advice asks the user to compact instead of naming tools that are not there.
- The repository ships six installable pieces: the Paseo plugin, Claude Code and Antigravity plugins, an OpenCode plugin, an omp extension, and Codex hooks. Installing Codex hooks writes the user's Codex configuration and needs their approval.
- Pressure lines are stored in history on Claude Code, Antigravity, Codex, and OpenCode (OpenCode stores one superseding session instruction entry plus a request-only copy for the immediate call), so their wording and frequency cost context; omp injects transiently per request without storing to history.
- The status file adds a small shared contract between the Paseo plugin and three sensing integrations.

## Related decisions

- [Turn-end actions through Paseo's message queue](turn-end-actions-through-paseo-queue.md) governs how the plugin carries out the actions.

## Material alternatives

- **Sense in the Paseo plugin only**, at tool calls and turn ends. Simplest to ship, but blind during long turns, and useless outside Paseo.
- **Pass the window size to hooks through the launch environment** from `agent.open.before`. Rejected: Codex and Antigravity report their window only after the first model request, the value goes stale when the model changes without a respawn, and any extra environment variable makes Paseo start a separate OpenCode server per agent.
- **One repository per harness.** Rejected: it would split the policy and wording that every integration shares.
- **Codex sensing as a Codex plugin.** Rejected because every update would need the user to re-review its hooks.
