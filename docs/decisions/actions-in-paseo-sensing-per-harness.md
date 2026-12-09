---
type: Architecture Decision
title: Actions in one Paseo plugin, sensing in one integration per harness
description: Why compaction and handoff are agent tools of a single Paseo plugin while context-pressure sensing runs in small per-harness hooks that read a status file from that plugin, and why all of it lives in one repository.
decision_status: active
status: stable
---

# Decision: actions in one Paseo plugin, sensing in one integration per harness

## Context

Agents in long sessions on Claude Code, Antigravity, OpenCode, and Codex need to see their context pressure as it rises and to start compaction or a handoff themselves. Paseo drives all four harnesses. Probing Paseo 0.19.3 established:

- A Paseo plugin can give every agent the same tools, whatever its harness, through `defineAgentTool` and the `agent.open.before` hook. A tool handler gets an SDK that can read its own agent's context usage (`lastUsage.contextWindowUsedTokens` and `contextWindowMaxTokens`), queue messages to it, create agents, and archive them.
- A plugin cannot add text to an agent's requests while a turn runs. It can only append system-prompt text when a session opens and act around tool calls and turn ends. Long autonomous turns are where pressure matters most.
- Each harness has a hook or plugin event that injects text between model calls inside a turn: Claude Code and Codex `PostToolUse`, Antigravity `PreInvocation`, and OpenCode's plugin API. Claude Code and Antigravity hooks cannot see the context window size; Codex and OpenCode expose it.
- Paseo sets `PASEO_AGENT_ID` in every harness process, and Claude Code, Antigravity, and Codex hooks inherit it. OpenCode plugins run in the OpenCode server process and do not.

## Decision and rationale

The user agreed this split after the probes.

**One Paseo plugin performs the actions.** It provides `compact_session` and `handoff_session` to every agent and adds cross-harness guidance through `appendSystemPrompt`. Writing the actions once against Paseo gives all four harnesses the same tools and wording; the harness differences that remain (how each handles `/compact`) are handled inside the plugin.

**Each harness gets a small sensing integration.** Its hooks compute the pressure level and inject one line only when the level changes, because injected text stays in the transcript. Claude Code and Antigravity get harness plugins. Codex gets user-level hooks, because Codex ties a plugin's hook trust to a hash of the whole plugin directory and would ask the user to review again after every update, while a user-level hook's trust covers its definition. OpenCode gets an OpenCode plugin.

**The Paseo plugin publishes usage in a status file keyed by `PASEO_AGENT_ID`.** Paseo already measures used tokens and window size for every agent, including the window size that Claude Code and Antigravity hooks cannot see. The file also tells a hook that the continuity tools exist; `PASEO_AGENT_ID` alone does not, because Paseo sets it for every agent. Without the file, a hook computes usage from its harness's own data and applies the absolute token limits. The OpenCode plugin reads tokens and the window from OpenCode and detects the tools from the request's tool list.

**One repository holds the Paseo plugin, the shared pressure policy and wording, and every sensing integration**, so the policy and the advice text have one home.

## Consequences

- Sensing works mid-turn on all four harnesses, and also in sessions started outside Paseo, where the advice asks the user to compact instead of naming tools that are not there.
- The repository ships five installable pieces: the Paseo plugin, Claude Code and Antigravity plugins, an OpenCode plugin, and Codex hooks. Installing Codex hooks writes the user's Codex configuration and needs their approval.
- Pressure lines are stored in history on every harness (OpenCode stores one superseding session instruction entry plus a request-only copy for the immediate call), so their wording and frequency cost context.
- The status file adds a small shared contract between the Paseo plugin and three sensing integrations.

## Related decisions

- [Turn-end actions through Paseo's message queue](turn-end-actions-through-paseo-queue.md) governs how the plugin carries out the actions.

## Material alternatives

- **Sense in the Paseo plugin only**, at tool calls and turn ends. Simplest to ship, but blind during long turns, and useless outside Paseo.
- **Pass the window size to hooks through the launch environment** from `agent.open.before`. Rejected: Codex and Antigravity report their window only after the first model request, the value goes stale when the model changes without a respawn, and any extra environment variable makes Paseo start a separate OpenCode server per agent.
- **One repository per harness.** Rejected: it would split the policy and wording that every integration shares.
- **Codex sensing as a Codex plugin.** Rejected because every update would need the user to re-review its hooks.
