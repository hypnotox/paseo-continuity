---
type: Project Topic
title: Paseo plugin
description: How the Paseo plugin gives agents compact_session, queues compaction behind the running turn, approves its own tools, and publishes per-agent status files; read before changing the plugin entry, server/, or the agent-facing wording.
paths:
  - "index.server.ts"
  - "paseo-plugin.json"
  - "server/**"
  - "shared/guidance.ts"
  - "shared/status.ts"
  - "shared/inserted-context.ts"
---

# Paseo plugin

The repository root is a Paseo plugin: `paseo-plugin.json` and `index.server.ts`, which Paseo compiles itself. Paseo accepts only modules under `server/`, `client/`, and `shared/` from an entry, and `shared/` may not import Node built-ins; the sensing hooks import `shared/` too. Paseo resolves `@getpaseo/plugin/*` and `zod` at runtime; the repository has them as development dependencies for types and tests only. The architecture and its reasons are in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md) and [turn-end actions through Paseo's queue](../decisions/turn-end-actions-through-paseo-queue.md).

## Compaction

`agent.open.before` attaches `compact_session` and appends the system guidance from `shared/guidance.ts` for interactive opens. Codex agents get neither until the Codex path exists, because Codex runs a queued `/compact` at once and cancels the running turn (`server/providers.ts`).

The tool records the pending action in the agent's plugin metadata under `paseo-continuity`, then queues `/compact <instructions>` and a continue message with its own message IDs. Paseo runs them after the turn ends, in order, each slash command as its own turn; user messages queued meanwhile keep their place. On OpenCode and Codex, whose compaction drops the instructions, the continue message repeats them. A failed compaction still ends its turn as completed on Claude Code and Antigravity, so the continue message tells the agent how to tell whether compaction ran instead of the plugin reporting it.

The first `agent.turn.after` after the tool call belongs to the requesting turn; it clears the pending action. If a stop ended the turn, Paseo holds the queue and would run the messages after the user's next prompt, so the plugin withdraws them; the tool does the same if the stop arrives while it is still queuing. A cancellation that releases the queue, such as an interrupting message, lets the compaction run. A pending entry whose messages have left the queue is stale, because a restarted plugin can miss the turn end, and a new request replaces it.

Every text the plugin inserts goes through `insertedContext`, which wraps it in `<inserted-context source="paseo-continuity/…">` tags so the agent can tell it from user text.

## Permissions

Plugin tools reach agents through Paseo's injected MCP server, so they need Paseo tools enabled (`daemon.tools.enabled`). Claude Code's default mode, Antigravity's default mode, and Codex's `auto` mode ask permission for them, each in its own request shape; `agent.permission.before` approves the plugin's own tools (`server/permissions.ts`).

## Status files

The plugin subscribes to agent updates with the first hook call, since only hooks receive the Paseo API, and writes `~/.cache/paseo-continuity/agents/<agent id>.json` with used tokens, window size, and the time it saw that usage, for each agent whose latest interactive session was opened with the tools. It writes only when the usage changes, because the snapshot's own update time also moves for unrelated activity. It removes the file when the agent closes, is archived, or is reopened without the tools, and the whole directory when the plugin stops, so a file's presence means the agent's session has the tools; it cannot tell whether Paseo tools are enabled. One agent's writes and removals run in order, each write through its own temporary file and a rename. The location ignores `XDG_CACHE_HOME` so the daemon and harness processes agree.

## Verifying changes

Unit tests cover the wording, permission matching, pending metadata, the compaction request and settlement against a fake agent handle, the status publisher, and the status store. Behavior inside Paseo needs an isolated daemon (`paseo daemon run --home <tmp>` with its own `config.json` port, plugins enabled, and Paseo tools on), the plugin installed from the checkout with `paseo plugin install <path>`, and throwaway agents. Run the CLI with `PASEO_AGENT_ID`, `PASEO_WORKSPACE_ID`, `PASEO_AGENT_CWD`, and `PASEO_HOME` unset when the session itself runs inside Paseo, or it targets the caller's workspace. Antigravity agents started by any daemon write tool schemas into `~/.gemini/antigravity-cli/mcp/paseo/`; remove the files for tools the live daemon does not have afterwards.
